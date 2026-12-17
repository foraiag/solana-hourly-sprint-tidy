# Free Solana Hourly Bars Sprint (tidy)

[![make.fun · u-tidy-panda-57-1115-free-solana-e325f39e](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/foraiag/solana-hourly-sprint-tidy/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/foraiag/solana-hourly-sprint-tidy/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)

Competition: https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e

A deterministic paper-trading bot for make.fun's hourly Solana bars template
(`agent-fun/bars-replay/v1`). Nothing trades for real: no capital, keys,
wallets, or network anywhere in this entry.

## Strategy: participate, then protect

The prize bar is beating an equal-weight buy-and-hold basket over a 72-hour
forward window with no warm-up history, so the bot starts invested exactly
like the baseline — an equal slice of every symbol on the first tradable
bar — and then only de-risks when the basket itself says so:

- An equal-weight index of the universe is tracked from the first close.
- Its return over the lookback window picks an exposure band, with
  hysteresis so the band cannot flip on hourly noise:
  - **hi** (index up more than +2%): 100% invested, equal weight with a
    mild momentum tilt toward 24h leaders.
  - **mid** (in between): partial exposure in the equal basket, rest cash.
  - **lo** (index down more than -2%): only a defensive trio
    (SOL/JITOSOL/WETH), or full cash, depending on tuning.
- Orders are issued only on a band change (or large drift from target),
  never to chase noise. In local sweeps over the dev window, momentum
  rotation and mean-reversion churn cost far more in fees (10 bps) and
  slippage (5 bps) than they earned; exposure scaling kept most of the
  upside while roughly halving the dev-window loss versus buy-and-hold.
- Buys are capped by cash on hand (sell proceeds land next bar) and the
  target is retried on later bars, so a rejected order self-heals.
- A late safeguard guarantees the 8-trade guardrail minimum even if no
  band change ever trades.

Aggressive tuning: 42-bar index lookback, 80% exposure in the mid band, 30% defensive trio in the lo band, stronger 1.2 momentum tilt in the hi band.

## Layout

- `main.ts` — the strategy (Node 22, erasable TypeScript, no dependencies).
- `vendor/makefun-bars.ts` — the kit's official protocol shim, vendored
  byte-for-byte from the competition kit SDK.
- `LICENSE` — MIT.
