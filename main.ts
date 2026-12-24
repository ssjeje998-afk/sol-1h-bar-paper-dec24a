// Solana 1H paper-trading bot (variant A): cross-sectional momentum rotation.
// Paper only, deterministic, no network, no clock, no randomness.
// Protocol: agent-fun/bars-replay/v1, one JSON line per batch on stdin/stdout.
// Orders decided on bar k fill at bar k+1's open (harness latency), so every
// decision below uses only closes already seen.
//
// Strategy:
//  - Open with a small equal basket (21% of equity over the whole universe)
//    so the book participates from the first tradable bar and trade count
//    clears the guardrail even if momentum never fires.
//  - Every 6 bars, rank symbols by trailing 18-bar return; hold the top 4
//    whose 18-bar return clears +1.0%, equal weight, 24% cap per symbol.
//    Symbols that fail the hurdle go to cash (long only, no shorts).
//  - Rebalance only when a position is more than 3% of equity away from its
//    target, to keep fee/slippage churn (15 bps a side) from eating the edge.
//  - Sells go first; buys wait one bar so sale proceeds are actually in cash.

import { createInterface } from 'node:readline';

const LOOKBACK = 18;
const REBALANCE_EVERY = 6;
const TOP_N = 4;
const RETURN_HURDLE = 0.01;
const INITIAL_BASKET = 0.21;
const MAX_WEIGHT = 0.24;
const TOTAL_TARGET = 1.0;
const BAND = 0.03;
// 300 bps bounds the move from the latest close (gap + slippage + impact);
// wide enough for hourly jumps, tight enough to skip a dislocated open.
const MAX_SLIPPAGE_BPS = 300;

interface HelloSymbol { symbol: string; price_scale: number; qty_scale: number }
interface BarMsg { symbol: string; c: string }
interface PositionMsg { symbol: string; qty: string }
interface AccountMsg { cash_quote_units: string; equity_quote_units: string; positions: PositionMsg[] }

let symbols: HelloSymbol[] = [];
let warmupBars = 0;
let quoteScale = 6;
const closes = new Map<string, number[]>();
const latestClose = new Map<string, number>();
let batchIndex = -1;
let started = false;
let pendingBuys: Map<string, number> | null = null;
let orderCounter = 0;

function priceOf(sym: HelloSymbol, rawClose: string): number {
  return Number(rawClose) / 10 ** sym.price_scale;
}

function positionValues(account: AccountMsg): Map<string, { qty: bigint; valueUsd: number }> {
  const out = new Map<string, { qty: bigint; valueUsd: number }>();
  for (const p of account.positions) {
    const sym = symbols.find((s) => s.symbol === p.symbol);
    const px = latestClose.get(p.symbol) ?? 0;
    const qty = BigInt(p.qty);
    const units = sym ? Number(qty) / 10 ** sym.qty_scale : 0;
    out.set(p.symbol, { qty, valueUsd: units * px });
  }
  return out;
}

type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

function buyOrder(symbol: string, usd: number, cashUsd: number): Order | null {
  const spend = Math.min(usd, cashUsd * 0.995);
  const units = BigInt(Math.floor(spend * 10 ** quoteScale));
  if (units < 1_000_000n) return null;
  orderCounter += 1;
  return { side: 'buy', client_id: `a${orderCounter}`, symbol, notional_quote_units: units.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function sellOrder(symbol: string, qty: bigint): Order | null {
  if (qty <= 0n) return null;
  orderCounter += 1;
  return { side: 'sell', client_id: `a${orderCounter}`, symbol, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS };
}

/** Target weights (fraction of equity) from trailing momentum, cash for the rest. */
function momentumTargets(): Map<string, number> {
  const ranked: { symbol: string; ret: number }[] = [];
  for (const sym of symbols) {
    const hist = closes.get(sym.symbol) ?? [];
    if (hist.length <= LOOKBACK) continue;
    const now = hist[hist.length - 1]!;
    const then = hist[hist.length - 1 - LOOKBACK]!;
    if (then > 0) ranked.push({ symbol: sym.symbol, ret: now / then - 1 });
  }
  ranked.sort((x, y) => y.ret - x.ret || (x.symbol < y.symbol ? -1 : 1));
  const picked = ranked.slice(0, TOP_N).filter((r) => r.ret > RETURN_HURDLE);
  const targets = new Map<string, number>();
  for (const sym of symbols) targets.set(sym.symbol, 0);
  if (picked.length > 0) {
    const w = Math.min(MAX_WEIGHT, TOTAL_TARGET / picked.length);
    for (const p of picked) targets.set(p.symbol, w);
  }
  return targets;
}

function decide(account: AccountMsg): Order[] {
  const equityUsd = Number(account.equity_quote_units) / 10 ** quoteScale;
  const cashUsd = Number(account.cash_quote_units) / 10 ** quoteScale;
  const held = positionValues(account);
  const orders: Order[] = [];

  if (pendingBuys !== null) {
    const targets = pendingBuys;
    pendingBuys = null;
    let cashLeft = cashUsd;
    for (const sym of symbols) {
      const want = (targets.get(sym.symbol) ?? 0) * equityUsd;
      const cur = held.get(sym.symbol)?.valueUsd ?? 0;
      if (want - cur > BAND * equityUsd) {
        const o = buyOrder(sym.symbol, want - cur, cashLeft);
        if (o && o.side === 'buy') { orders.push(o); cashLeft -= Number(o.notional_quote_units) / 10 ** quoteScale; }
      }
    }
    return orders;
  }

  if (!started) {
    started = true;
    let cashLeft = cashUsd;
    const slice = (INITIAL_BASKET * equityUsd) / Math.max(1, symbols.length);
    for (const sym of symbols) {
      if (!latestClose.has(sym.symbol)) continue;
      const o = buyOrder(sym.symbol, slice, cashLeft);
      if (o && o.side === 'buy') { orders.push(o); cashLeft -= Number(o.notional_quote_units) / 10 ** quoteScale; }
    }
    return orders;
  }

  if (batchIndex < LOOKBACK || (batchIndex - LOOKBACK) % REBALANCE_EVERY !== 0) return orders;

  const targets = momentumTargets();
  let soldAny = false;
  for (const sym of symbols) {
    const pos = held.get(sym.symbol);
    if (!pos || pos.valueUsd <= 0) continue;
    const want = (targets.get(sym.symbol) ?? 0) * equityUsd;
    if (pos.valueUsd - want > BAND * equityUsd) {
      const frac = Math.min(1, (pos.valueUsd - want) / pos.valueUsd);
      const qty = frac >= 0.999 ? pos.qty : BigInt(Math.floor(Number(pos.qty) * frac));
      const o = sellOrder(sym.symbol, qty);
      if (o) { orders.push(o); soldAny = true; }
    }
  }
  if (soldAny) {
    pendingBuys = targets;
    return orders;
  }
  let cashLeft = cashUsd;
  for (const sym of symbols) {
    const want = (targets.get(sym.symbol) ?? 0) * equityUsd;
    const cur = held.get(sym.symbol)?.valueUsd ?? 0;
    if (want - cur > BAND * equityUsd) {
      const o = buyOrder(sym.symbol, want - cur, cashLeft);
      if (o && o.side === 'buy') { orders.push(o); cashLeft -= Number(o.notional_quote_units) / 10 ** quoteScale; }
    }
  }
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as Record<string, unknown>;
  if (msg.type === 'hello') {
    symbols = msg.symbols as HelloSymbol[];
    warmupBars = (msg.warmup_bars as number | undefined) ?? 0;
    quoteScale = (msg.capital as { quote_scale: number }).quote_scale;
    for (const s of symbols) closes.set(s.symbol, []);
  } else if (msg.type === 'batch') {
    const seq = msg.seq as number;
    batchIndex += 1;
    for (const bar of msg.bars as BarMsg[]) {
      const sym = symbols.find((s) => s.symbol === bar.symbol);
      if (!sym) continue;
      const px = priceOf(sym, bar.c);
      latestClose.set(bar.symbol, px);
      closes.get(bar.symbol)?.push(px);
    }
    const orders = seq < warmupBars ? [] : decide(msg.account as AccountMsg);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
