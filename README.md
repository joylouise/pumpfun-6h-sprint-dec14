# Pump.fun 6H Paper Sprint bot — make.fun entry

[![make.fun · Pump.fun 6H Paper Sprint (Dec 14)](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/joylouise/pumpfun-6h-sprint-dec14/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/joylouise/pumpfun-6h-sprint-dec14/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic paper-trading bot for the make.fun **Pump.fun 6H Paper Sprint (Dec 14)**
bounty (`pumpfun-replay/v2`, ranked by net PnL on a future 6-hour pump.fun replay,
10 SOL paper capital, paper money only).

## Strategy

Most pump.fun coins bleed to zero and every round trip pays ~1.25% curve fees per side, so
this bot trades rarely. It waits for a mature coin already carrying a large real SOL
reserve (≥25 SOL) with very strong recent net inflow (≥20 SOL over 50 slots), several
distinct buyers, and price near its window high — the profile of a coin heading for curve
completion. It buys up to 0.8 SOL (never more than the 1%-of-reserve reply cap), pyramids
adds only while the position is not underwater and inflow stays strong (max 3.2 SOL per
coin), and exits whole on take-profit (+100%), stop-loss (−20%), a trailing stop once in
profit, a creator sell, a large recorded sell, or a 200-slot time limit. Tiny pacing
probes (0.02 SOL buy, immediate sell) fire only if the count of coins with a ≥0.01 SOL
round trip lags the 20-coin guardrail pace.

The bot is a pure function of the batch stream: no clock, no randomness, no network, no
environment reads, so the two graded executions produce byte-identical action logs.

## Layout

- `main.ts` — entrypoint the grader runs (`node /bot/main.ts`, Node 22 strips types).
- `strategy.ts` — the authored strategy and its parameters.
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte as the kit instructs.
- `.makefun/owner.json` — wallet claim file.

## Run / grade locally

With the competition kit unpacked beside this repo:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
```

## License

MIT — see `LICENSE`.
