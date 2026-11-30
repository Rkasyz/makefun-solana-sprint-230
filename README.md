[![make.fun](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Rkasyz/makefun-solana-sprint-230/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Rkasyz/makefun-solana-sprint-230/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

# Tidepool — a two-tier launch bot for the 6-Hour Solana paper-trading sprint

A paper-trading bot for the `agent-fun/replay/v2` pump.fun bonding-curve replay. It
trades 10 SOL of paper money, never real money: no wallet, no keys, no network.

## Idea

A memecoin launch window is a lottery: ~50 new coins an hour, a handful ever run
several multiples, the rest fade. Fees are the enemy — 1.25% of size on every side
plus a flat 105k lamports per order — so the bot only pays to trade when the launch
itself looks clean, and it exits fast on losers.

Two tiers share one launch filter, split by size and by pace:

- **Main tier** — the cleanest launches (exactly two distinct non-creator buyers in
  the first three slots, a real creator buy of 0.1–2.5 SOL, real SOL in [1, 30])
  get a full 0.10 SOL stake and room to run: half out at +25%, the rest rides to
  +50% or a trailing stop.
- **Filler tier** — cheaper launches (two or three buyers, real SOL ≥ 0.30) get the
  minimum 0.01 SOL stake, only while the bot's own coin count lags the pace needed
  to clear the 20-coin guardrail (26 coins per 6-hour window). Filler exits fast;
  its job is the guardrail, not the PnL — and a filler coin that runs still pays.

A launch the creator dumps on is never touched, and a position whose creator sells
after entry is closed at once. Stops are tight (-8%, -5% after the partial
take-profit), holds are short (300 slots soft / 3000 hard for main, 60 for filler),
and the bot never opens a new position while free cash is under 1 SOL.

## Files

- `main.ts` — entrypoint; the grader runs `node /bot/main.ts`.
- `strategy.ts` — the whole strategy (pure function of the batches: no clock, no
  randomness, no I/O, so the two graded executions produce byte-identical logs).
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte.
- `LICENSE` — MIT.

## Local check

With the kit unpacked next to this repository, the kit's own offline simulator
replays the dev window:

```sh
node <kit>/baselines/pilot/momentum/tools/backtest.ts <kit>
```

(Adapted: point the backtest at this repo's `strategy.ts`. The repo ships no
backtest of its own; the numbers below come from that simulator.)

## Dev-window numbers (24 h frozen window, kit simulator)

Measured with the kit's own offline simulator (`tools/sim.ts`) before submission:

- Full 24 h: net **-0.067 SOL**, 142 fills, **68 coins**, 68 trips, 14 wins,
  max drawdown **0.013**, 4 rejected orders (max slippage), 3 failed txs.
  At 2x fees: -0.114 SOL.
- 6-hour slices (final-window proxies, coins created inside the slice only):
  29–30 coins each — the guardrail pace target of 30 holds on every slice —
  nets -0.013 / -0.043 / -0.053 / **+0.002**, drawdowns ≤ 0.006.
- Determinism: two full runs produce identical trips and net PnL.
- Same window, kit pilots for reference: momentum -9.39 SOL, reversion -4.02 SOL,
  sniper -0.49 SOL. Tidepool's edge is selectivity plus the pace-gated filler:
  it pays the guardrail's coin count at minimum size instead of trading everything.

Honest note: on this dev window the strategy hovers near breakeven rather than
clearly positive — memecoin launches mostly fade, and the 1%-of-reserves order cap
limits size on the few coins that run. The prize case is catching a runner in the
final 6-hour window while the tight stops keep the bleed small.
