# BTC Ledger Trading Bot

Entry for the "BTC Ledger: Trade 14 Assets, Keep the Most BTC" competition on make.fun.

## Strategy

This bot implements a trend-following strategy with strict risk management, designed to maximize the competition score: **Final BTC × (1 − worst drawdown)**.

### Core Principles

1. **Capital Preservation First** — Defaults to holding BTC (HOLD). Only enters positions on strong, confirmed signals.
2. **Drawdown Control** — The score multiplies final BTC by (1 − worst drawdown), so shallow drawdowns are paramount.
3. **Minimum Trade Size** — Every trade uses the minimum 20% of total holdings unless conviction is very high.
4. **Strict Risk Management** — Stop-loss at 2%, take-profit at 5%, maximum hold time of 3 hours without favorable movement.

### Entry Logic

- Requires **3 consecutive up candles** (15-min each) with average strength ≥ 0.5% per candle
- Or a **single very strong breakout candle** (≥ 2% move)
- Enters with minimum 20% position size

### Exit Logic

- **Stop-loss**: Exit entire position if price drops 2% from entry
- **Take-profit**: Sell 50% of position at 5% profit (after minimum 3 candles held)
- **Time exit**: Close position after 12 candles (3 hours) if profit < 1%
- **Trend reversal**: Exit on 3 consecutive down candles below entry price

### Fee Awareness

- Every trade pays 0.3% fee (fill at next candle's open)
- Minimum position size (20%) limits overtrading and fee drag
- Position tracking accounts for pending fills to avoid duplicate orders

### Determinism

- No randomness, no external data, no system time dependence
- Pure function of candle sequence → identical decisions on every run

## Build & Run

```bash
# Run locally with the kit's grader (from kit directory)
node cli/makefun.mjs grade-local --kit . --bot ../u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4-bot --driver docker
```

## Files

- `main.ts` — Entry point (Node 22, erasable TypeScript)
- `STRATEGY.md` — Detailed strategy documentation
- `LICENSE` — MIT License
- `.makefun/owner.json` — Wallet claim file

## Licence

MIT — see [LICENSE](LICENSE).