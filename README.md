# solana-1h-paper-20261221

[![make.fun · u-bryanphan-solana-1h-bar-paper-1071b92d](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/Hellboys87/solana-1h-paper-20261221/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-1071b92d/Hellboys87/solana-1h-paper-20261221/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-1071b92d?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-1071b92d)

Entry for the make.fun competition **Solana 1H Bar Paper Sprint (Dec 21)**
(`u-bryanphan-solana-1h-bar-paper-1071b92d`): a deterministic paper-trading bot on
hourly Solana bars (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), 10,000 USDC
paper capital, long only, max 25% weight per symbol, ranked by net PnL over the
72-hour forward window and required to beat buy-and-hold with at least 8 trades
and at most 25% max drawdown.

## Strategy

Breadth-scaled cross-sectional momentum with cash defense:

- Rank the universe by volatility-adjusted blended 12h/36h momentum (lookbacks
  shrink to the available history early in a window with no warm-up).
- Hold only names with positive momentum above their EMA12. How many names pass
  both filters (breadth) sets the regime: 5+ passing → up to 4 names at 25% of
  equity each; 3–4 → up to 4 at 21%; 1–2 → up to 2 at 15%; none → cash.
- Rebalance every 12 bars with incumbent hysteresis to cut churn; sells fill at
  the next bar's open and fund buys decided on the following batch.
- Opening probe: with no warm-up, buy SOL and WETH at 12.5% each on the first
  batch so an immediate rally is not missed while history accumulates.
- Every bar, exit any position down 6% from its fill price or 9% from its peak
  close. A minimum-activity rotation keeps the trade count above the guardrail.

## Run

The grader runs the bot over the `agent-fun/bars-replay/v1` line protocol
(JSON lines on stdin/stdout) via the vendored SDK in `vendor/makefun-bars.ts`:

```sh
node main.ts
```

To grade locally against the dev dataset, from the competition kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/solana-1h-paper-20261221 --driver process
```

<sub>Built for [make.fun](https://make.fun/?ref=9xcq3bkm) · referral `9xcq3bkm`</sub>
