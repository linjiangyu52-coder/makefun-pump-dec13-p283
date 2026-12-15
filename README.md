# Late-Breadth Scalper

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/linjiangyu52-coder/makefun-pump-dec13-p283/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/linjiangyu52-coder/makefun-pump-dec13-p283/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by `net_pnl`). Paper money only; no real
funds are traded.

## Strategy

A new bonding curve only earns capital once a crowd has actually shown up:
many distinct buyers, recent buyer breadth, buy flow dominating sell flow,
and real SOL reserve already banked. Because one reply may spend at most
1% of a mint's real reserve, position size is built as a ladder — a small
first ring, then further rungs each time the reserve steps up, up to a
per-coin exposure ceiling.

Exits are mechanical: the creator selling is an alarm that closes the
position, a hard stop sits below average cost, a trailing stop arms once a
position is well in profit, staged harvests bank part of large gains, flow
reversal with a drop from peak leaves early, and a time stop closes
positions that go nowhere. An exited mint is never re-entered. Late in the
window, small guardrail probes keep the distinct-coin count above the bar.

## Layout

- `main.ts` — the strategy (entrypoint, run by the grader with Node).
- `vendor/makefun-bot.ts` — the official make.fun replay SDK shim.
- `LICENSE` — MIT.

The bot reads only the hello / batch / slot stream, uses no clock and no
randomness, and answers every batch with deterministic orders.
