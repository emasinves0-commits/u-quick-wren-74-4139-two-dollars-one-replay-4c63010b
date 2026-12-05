# Ladderline — Probe Cheap, Scale the Proof, Bank the Peak

[![make.fun bounty](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/emasinves0-commits/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/rank.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/emasinves0-commits/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/reward.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

A paper-trading bot for the make.fun pump.fun replay (`agent-fun/replay/v2`):
10 SOL of paper money, bonding-curve coins only, scored on net PnL over a
fresh 6-hour window recorded after entries close.

## How it trades

The dev window's arithmetic is asymmetric: a coin bought at 5 SOL of real
reserve finishes at a median 0.71x and dies, but the few percent that
complete pay a median 8.4x, and completion odds climb steeply with reserve
(about 46% at 40 SOL, 74% at 60 SOL). Round-trip curve fees alone are 2.5%,
so small quick trades bleed. Ladderline therefore refuses to bet big early:

1. **Probe.** A small buy on young coins whose last 60 slots show broad,
   rising buy flow (net inflow, several distinct buyers, price near its
   window high, creator still holding), judged once per launch. Tight buy
   slippage (1.5%) is a free "don't chase" filter: refused orders cost
   nothing.
2. **Scale.** Only held coins earn more capital, and only as the curve
   proves itself: each real-reserve milestone crossed (8 / 15 / 25 / 40 /
   60 SOL) while the price holds above the average entry unlocks one more
   tranche at the 1% order cap, bounded by a per-coin share of equity.
   Winners compound; losers stay small. A tranche counts only when it
   fills — refusals retry.
3. **Bank and trail.** The first time the price is up 30% over the average
   entry, 60% is sold (dev coins peak at a median +40% and then die); the
   remainder trails 30% below its peak price for the rare completer.
   Exits key on price versus average entry, never on liquidation value,
   which whipsaws with price impact on thin curves. A hard stop,
   creator-sell, flow-collapse, stall and max-hold exits bound downside.
4. **Relaunch.** A coin that crashes back under 1 SOL of reserve and
   launches again is judged again — some of the biggest completers are
   second launches.
5. **Pace.** A guardrail pacer opens minimum-size probes when the count of
   traded coins lags the pace a 6-hour window needs (20 round trips of at
   least 0.01 SOL).

Two lanes were built, backtested and removed on evidence: dip-buying
established coins (a dip on a bonding curve is usually a death, not a
discount) and late entries for coins that outran the probe window (churn
crowded the five position slots).

## Determinism

Pure function of the batch stream: no clock, no randomness, no I/O. Two
runs produce byte-identical order logs (verified by the official grader's
regrade). Runs on Node 22+ (`node main.ts`) and Bun.

## Backtest (dev window, official grader)

See the build report for the full evidence: net PnL, 90% interval,
drawdown, guardrails, fail-key sweep and 6-hour slice checks.
