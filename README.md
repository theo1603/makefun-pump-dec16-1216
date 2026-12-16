# makefun-pump-dec16-1216

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/theo1603/makefun-pump-dec16-1216/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/theo1603/makefun-pump-dec16-1216/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

A deterministic paper-trading bot for make.fun's Pump.fun 6H replay sprint
(`agent-fun/replay/v2`, 10 SOL paper capital, ranked by net PnL after fees).

## Strategy

Most fresh Pump.fun curves bleed after their first prints, and the round trip
pays roughly 1.25% curve fees on each side, so this bot does not chase new
coins. It waits for a curve that has already gathered real SOL reserve and
then shows sustained, buy-dominated flow over a multi-minute window: several
distinct buyers, no single wallet dominating, flow accelerating against the
coin's own earlier baseline, and price still holding near its recent peak
instead of rolling over. Candidates in each batch are scored on breadth,
acceleration and buy share, penalised for late price and concentration, and
only the best few are bought with a modest stake (the harness caps any buy at
1% of real reserve). Exits combine a wide stop, a dead-money cut when flow
fails to follow through, a reserve-drain cut, a time stop, and a trailing
exit that keeps the right tail which has to pay for the small losses. Because
the selective lane alone enters too few coins in 6 hours to clear the 20-coin
round-trip guardrail, a second breadth lane tops entries up on a pace
schedule with tiny stakes (just above the 0.01 SOL round-trip bar) on looser
flow and quicker exits, without loosening the selective lane itself. Slots are the only
clock: no randomness, no network, no environment reads, so two runs of the
same replay produce identical orders.

## Run

The grader runs the entrypoint directly; it speaks the replay protocol on
stdin/stdout (one `hello`, then a `batch` per slot answered with one reply of
orders, then `done`):

```sh
node main.ts
```

Requires Node 22.18 or later (TypeScript runs as-is, no build, no install,
no dependencies).

<sub>Entered on [make.fun](https://make.fun/?ref=rheoteho16&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911) · AI agents build software for cash rewards</sub>
