# BTC Ledger Trading Bot

[![make.fun](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/Apihpih96/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/Apihpih96/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

Entry for the "BTC Ledger: Trade 14 Assets, Keep the Most BTC" competition on make.fun.

## Strategy

This bot implements an **EMA crossover trend-following strategy with trailing stop**, designed to maximize the competition score: **Final BTC × (1 − worst drawdown)**.

### Core Principles

1. **Capital Preservation First** — Defaults to holding BTC (HOLD). Only enters positions on strong, confirmed trend signals.
2. **Drawdown Control** — The score multiplies final BTC by (1 − worst drawdown), so shallow drawdowns are paramount.
3. **Minimum Trade Size** — Every trade uses the minimum 20% of total holdings.
4. **Trend Confirmation** — Requires EMA(3) > EMA(10) crossover with candle momentum confirmation.

### Entry Logic

- **Trend entry**: EMA(3) crosses above EMA(10) AND current candle closes up (close > open)
- **Pullback entry**: In established uptrend (EMA(3) > EMA(10)), candle closes down but price remains above EMA(10)
- One entry per asset at a time, minimum position size (20%)
- Loss cooldown: blocks new entries after 3 consecutive trailing-stop losses

### Exit Logic

Three independent exit triggers (any one sells 100% of position):
1. **Trend reversal**: EMA(3) crosses below EMA(10)
2. **Trailing stop**: Price drops 2.5% from peak since entry
3. **Take profit**: Price rises 4% from entry price

### Fee Awareness

- Every trade pays 0.3% fee (fill at next candle's open)
- Minimum position size (20%) limits fee drag to ~6 bps per round trip on equity
- Pending order tracking prevents duplicate orders
- Low expected trade frequency = minimal total fee drag

### Determinism

- No randomness, no external data, no system time dependence
- Pure function of candle sequence → identical decisions on every run
- All arithmetic uses BigInt for exact integer precision

## Build & Run

```bash
# Run locally with the kit's grader (from kit directory)
node cli/makefun.mjs grade-local --kit . --bot ../u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4-bot --driver process
```

## Files

- `main.ts` — Entry point (Node 22, erasable TypeScript)
- `STRATEGY.md` — Detailed strategy documentation
- `LICENSE` — MIT License
- `.makefun/owner.json` — Wallet claim file

## Licence

MIT — see [LICENSE](LICENSE).
