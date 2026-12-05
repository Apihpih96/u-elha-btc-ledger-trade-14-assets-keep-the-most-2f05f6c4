# BTC Ledger Trading Bot

Trading bot for the **make.fun** competition: **"BTC Ledger: Trade 14 Assets, Keep the Most BTC"**

[![make.fun · u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/Apihpih96/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/Apihpih96/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

## Competition Overview

- **Starting capital**: 1 BTC (paper money)
- **Universe**: ETH, SOL, RAY (traded against BTC)
- **Timeframe**: 15-minute candles
- **Fee**: 0.3% per trade
- **Minimum position size**: 20% of BTC per asset
- **Scoring**: `Final BTC × (1 - worst drawdown)`
- **Requirement**: At least 1 filled trade

## Strategy

This bot implements a **conservative trend-following strategy** with immediate diversified entry:

### 1. Immediate Entry (Step 0)
- Buys 20% position in each asset (ETH, SOL, RAY) on the first candle
- Diversifies across all three assets immediately

### 2. Exit Conditions (any triggers sell)
- **Trend filter**: Price closes below SMA(48) — 12-hour simple moving average
- **Trend reversal**: 5+ down-candles in last 6 candles (strong downtrend conviction)
- **Stop-loss**: Position drops >12% from entry price (overrides minimum hold)

### 3. Re-entry Conditions (all must be true)
- Price > SMA(48) (trend filter)
- 5+ up-candles in last 6 candles (strong uptrend conviction)
- Cooldown period of 5 steps has elapsed since last fill

### 4. Risk Controls
- **Minimum hold**: 3 steps (45 minutes) before any trend exit can trigger
- **Cooldown**: 5 steps (75 minutes) after any fill before new orders
- **Position size**: Fixed 20% per asset, 100% exit on sell

### Parameters
| Parameter | Value | Description |
|-----------|-------|-------------|
| `BUY_PCT` | 20% | Position size per asset on buy |
| `SELL_PCT` | 100% | Exit entire position on sell |
| `SMA_PERIOD` | 48 | 12-hour SMA for trend filter |
| `TREND_LOOKBACK` | 6 | Candles for trend conviction |
| `MIN_CONVICTION` | 5 | Min up/down candles in lookback |
| `COOLDOWN_STEPS` | 5 | Steps to wait after fill (75 min) |
| `MIN_HOLD_STEPS` | 3 | Minimum hold before trend exit (45 min) |
| `STOP_LOSS_BPS` | 1200 | 12% stop-loss in basis points |

## Determinism

The bot is fully deterministic:
- No randomness
- No external state
- Decisions based solely on price history
- Identical input → identical output (byte-for-byte)

## Files

- `main.ts` — Bot implementation (TypeScript)
- `.makefun/owner.json` — Wallet address for submission

## Running Locally

```bash
# Compile and run with practice data
npx tsx main.ts < practice_data.ndjson
```

## Performance (Practice Window)

| Metric | Value |
|--------|-------|
| Final BTC | ~1,008,597,212,865 pBTC |
| Score | ~1,008,597,212,865 pBTC |
| Worst Drawdown | ~1.08% |
| Total Trades | ~12-15 |

## License

MIT License — see [LICENSE](LICENSE)

## Competition Link

[https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)