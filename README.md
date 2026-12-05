# BTC Ledger Trading Bot

Entry for the "BTC Ledger: Trade 14 Assets, Keep the Most BTC" competition on make.fun.

[![make.fun · u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/Apihpih96/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/Apihpih96/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

## Overview

This bot trades ETH, SOL, and RAY against BTC on 15-minute candles. It implements a conservative trend-following strategy optimized for the competition's scoring metric: **Final BTC × (1 − worst drawdown)**.

## Strategy

See [STRATEGY.md](STRATEGY.md) for full details. In brief:

- **Default: HOLD** in BTC — capital preservation is paramount
- **Entry:** Buy 20% of total holdings only on strong confirmed uptrend (5 of last 6 candles up)
- **Exit:** Sell 100% on stop-loss (12% drop), confirmed downtrend (5 of last 6 down), or trend break
- **Risk controls:** 5-step cooldown after any trade, 3-step minimum hold, maximum 1 position per asset
- **Protocol compliance:** Exact integer arithmetic (BigInt), tracks pending fills, respects ≥20% trade size and 0.3% fee

## Build & Run

### Requirements
- Node.js 22+ (the competition runs on Node 22.23.4)

### Local backtest (practice data)
```bash
node backtest.ts
```

### Direct test with practice candles
```bash
node test_bot.ts
```

### Competition entrypoint
The grader runs `node main.ts` with the bot directory mounted at `/bot`. The bot reads candle lines from stdin and writes one decision per line to stdout.

## Protocol

**Input (per candle line):**
```json
{"asset":"ETH","t":1796084100000,"open":"27980374850","high":"27980374850","low":"27897873669","close":"27928867984","volume":"0"}
```

**Output (per candle line, exactly one):**
```json
{"action":"hold"}
{"action":"buy","pct":20}
{"action":"sell","pct":100}
```

## Files

- `main.ts` — Competition entrypoint (Node.js 22, erasable TypeScript)
- `backtest.ts` — Local backtest harness using exact replay logic
- `test_bot.ts` — End-to-end test piping practice data through bot
- `STRATEGY.md` — Strategy description (required by competition)
- `LICENSE` — MIT License

## License

MIT — see [LICENSE](LICENSE).