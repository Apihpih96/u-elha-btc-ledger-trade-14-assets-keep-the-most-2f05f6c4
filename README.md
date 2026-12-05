# BTC Ledger Trading Bot

[![make.fun](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/Apihpih96/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/Apihpih96/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

Entry for the "BTC Ledger: Trade 14 Assets, Keep the Most BTC" competition on make.fun.

## Strategy

This bot implements an **SMA48 trend-following strategy with slope confirmation**, designed to maximize the competition score: **Final BTC × (1 − worst drawdown)**.

### Core Principles

1. **Capital Preservation First** — Defaults to holding BTC (HOLD). Only enters positions on strong, confirmed trend signals.
2. **Drawdown Control** — The score multiplies final BTC by (1 − worst drawdown), so shallow drawdowns are paramount.
3. **Minimum Trade Size** — Every trade uses the minimum 20% of total holdings.
4. **Trend Confirmation** — Requires price above a rising 48-candle (12-hour) Simple Moving Average.

### Entry Logic

- Wait for 48 candles (12 hours) to establish the initial SMA48 baseline
- Enter a 20% position when: **price > SMA48 AND SMA48 is rising** (slope > 0 over 12 candles / 3 hours)
- One entry per asset (ETH, SOL, RAY), maximum 3 trades total
- No re-entry after exit

### Exit Logic

- **Hold to end** — No early exits, no stop-losses, no take-profits
- Positions are liquidated automatically at the final candle with 0.3% fee
- This avoids whipsaw losses in choppy markets

### Fee Awareness

- Every trade pays 0.3% fee (fill at next candle's open)
- Minimum position size (20%) limits fee drag
- Position tracking accounts for pending fills to avoid duplicate orders
- Expected ~3 round trips = ~0.18% total fee drag on equity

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