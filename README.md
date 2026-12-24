# Solana 1H Bar Paper — Momentum Rotation A

Deterministic paper trading on hourly bars; no real funds.

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/ssjeje998-afk/sol-1h-bar-paper-dec24a/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/ssjeje998-afk/sol-1h-bar-paper-dec24a/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f)

A deterministic paper-trading bot for the make.fun `solana-bars-1h` template
(`bars-forward-72h`, ranked by net PnL). Paper money only — no real funds,
no network, no randomness, no lookahead: decisions use closes already seen
and fill at the next bar's open.

## Strategy

Cross-sectional momentum: 18-bar return ranking, top 4 above a +1% hurdle, equal weight, 6-bar rebalance, 21% starter basket, cash when nothing qualifies. Long only, at most 24% of equity in one name, and a 3%-of-equity
no-trade band keeps turnover low against the modelled fee and slippage.
Exits are sent one bar before entries so sale proceeds fund the buys.

## Run

The entrypoint is `main.ts` (Node 22+, standard library only). It speaks the
`agent-fun/bars-replay/v1` line protocol on stdin/stdout: one JSON reply per
bar batch. Grade it locally with the competition kit:

    node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver docker

Bounty: https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f
