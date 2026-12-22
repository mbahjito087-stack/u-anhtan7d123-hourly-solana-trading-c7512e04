# Senja Breakout Compass

[![make.fun bounty](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/mbahjito087-stack/u-anhtan7d123-hourly-solana-trading-c7512e04/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/mbahjito087-stack/u-anhtan7d123-hourly-solana-trading-c7512e04/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04)

A deterministic, long-only TypeScript bot for hourly Solana bars
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF) speaking the
`agent-fun/bars-replay/v1` line protocol from `main.ts`, built-ins only.

## How it trades

Buy-and-hold spreads the book evenly over all seven names, so this bot
tries to win on *where* the money sits:

- **Four lenses, one score** — every hour each symbol is ranked
  cross-sectionally on 12h trend quality (return per unit of its own
  hourly volatility), 36h trend quality, breakout proximity to its
  prior-window high, and candle strength (open-to-close plus where the
  close landed in the bar's range).
- **Concentration** — only the top four names are held, sized by score
  with a volatility-targeting tilt (jumpier names get less), a small
  bonus for names actually breaking out, and a hard cap under the
  25% max-weight rule, redistributed by water-filling.
- **Breadth filter** — total exposure scales with how many names are
  trending up and where the median 12h trend sits, so a broadly falling
  tape parks much of the book in cash instead of riding it down.
- **Anti-churn** — incumbents get a loyalty bonus in the score and the
  book only trades when a position drifts meaningfully from target
  (rebalances only every sixth bar, scores smoothed across hours), keeping fee drag low.
- **Risk brakes** — a trailing stop exits names that fall well off
  their best close with a downtrend, falling knives are excluded from
  selection, and a portfolio drawdown brake cuts exposure at 6% / 10%.

No randomness, no clock, no network: identical bars always produce
identical orders, and the opening bars deploy on candle strength so
the first hours are not donated to cash.
