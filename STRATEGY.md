# Strategy: Trend-Following with Capital Preservation

## Objective

Maximize **Score = Final BTC × (1 − Worst Drawdown)** on 288 steps of 15-minute candles for ETH, SOL, RAY quoted in BTC.

Key insight: The score penalizes drawdown multiplicatively. A bot that finishes with 1.1 BTC but had a 20% drawdown scores 0.88 BTC equivalent. A bot that finishes with 1.05 BTC with only 3% drawdown scores ~1.0185 BTC equivalent. **Capital preservation beats aggression.**

## Market Structure

- 3 assets: ETH, SOL, RAY (traded against BTC)
- 15-minute candles, 288 steps (72 hours)
- Orders fill at **next candle's open** with 0.3% fee
- Minimum trade: 20% of total holdings (E = BTC balance + positions at latest close)
- Maximum trade: 100%
- Must have ≥1 filled trade to be prize-eligible

## Strategy Design

### 1. Default State: HOLD (100% BTC)

The bot starts and stays in BTC unless a high-conviction signal appears. This minimizes:
- Fee drag (0.3% per round trip)
- Drawdown exposure
- Whipsaw losses in choppy markets

### 2. Entry Signal: Confirmed Uptrend

**Primary signal**: 3 consecutive bullish candles (close > open) with average strength ≥ 50 bps (0.5%) per candle.

```
Candle 1: close > open, strength ≥ 50 bps
Candle 2: close > open, strength ≥ 50 bps
Candle 3: close > open, strength ≥ 50 bps
→ BUY 20% at next open
```

**Secondary signal (breakout)**: Single candle with close > open and strength ≥ 200 bps (2%).

```
Candle: close > open, strength ≥ 200 bps
→ BUY 20% at next open
```

Why 3 candles? On 15-minute data, 3 candles = 45 minutes. This filters noise while catching genuine momentum. The 50 bps threshold ensures the trend has meaningful magnitude relative to the 30 bps fee.

### 3. Position Sizing: Minimum Viable

Every entry uses **exactly 20%** (MIN_PCT). Reasons:
- Score formula rewards drawdown control; larger positions = larger potential drawdown
- 0.3% fee on 20% = 6 bps cost on total equity; on 100% = 30 bps
- Allows up to 5 concurrent positions (diversification across ETH/SOL/RAY)
- Can scale out at take-profit without dropping below 20% minimum for remaining

### 4. Exit Signals (Priority Order)

| Signal | Condition | Action |
|--------|-----------|--------|
| Stop-loss | Price ≤ entry_close × 0.98 (2% drop) | SELL 100% |
| Trend reversal | 3 consecutive bearish candles below entry | SELL 100% |
| Take-profit | Price ≥ entry_close × 1.05 (5% gain) after 3+ candles | SELL 50% |
| Time exit | Held ≥ 12 candles (3 hrs) with profit < 1% | SELL 100% |

**Stop-loss (2%)**: Tight but wider than fee (0.3%) and typical 15-min noise. A 2% adverse move on a 20% position = 40 bps equity drawdown — acceptable.

**Take-profit (50% at 5%)**: Locks in gains while letting winners run. Remaining position keeps minimum 20% if original was 20% (selling 50% of 20% = 10%, but we enforce MIN_PCT so we'd sell the full 20%). Actually with MIN_PCT=20, take-profit sells the whole position. This is fine — better to secure profit than risk reversal.

**Time exit (3 hours)**: Prevents capital lockup in stagnant positions. 12 candles without meaningful profit suggests no trend.

### 5. Pending Order Tracking

Critical for correctness: orders fill at **next candle's open**. The bot tracks:
- `pending: { side, t, pct }` — order decided at timestamp `t`
- On next candle for same asset at `t + STEP_MS`: order filled
- Updates `held`, `positionSizePct`, `entryClose`, `entryStep`
- Prevents duplicate orders while previous is pending

### 6. Trend State Machine

Per asset, track:
- `trendUpCount`: consecutive bullish candles
- `trendDownCount`: consecutive bearish candles
- Reset on opposite direction or doji (close == open)

This provides memoryless trend confirmation — no complex indicators needed.

## Risk Analysis

### Worst-Case Drawdown Scenarios

| Scenario | Max Drawdown (equity) | Mitigation |
|----------|----------------------|------------|
| Flash crash after entry | 2% × 20% = 40 bps | Stop-loss at 2% |
| Whipsaw (buy → immediate sell) | 0.3% fee × 20% = 6 bps | 3-candle confirmation filters |
| Multiple simultaneous stops | 3 assets × 40 bps = 120 bps | Correlation risk accepted (low prob) |
| Extended bear market | 0% (stays in BTC) | Default HOLD |

### Fee Drag Estimation

- Expected trades per asset: ~5-10 over 72 hours (conservative)
- Round-trip fee: 0.6% per trade
- On 20% position: 12 bps equity cost per round trip
- 10 trades × 12 bps = 120 bps total fee drag
- Acceptable for capturing trends > 2%

## Determinism Guarantee

- No `Math.random()`, `Date.now()`, `crypto.randomUUID()`, etc.
- No filesystem, network, or environment access
- Pure function: `candle_sequence → decision_sequence`
- All state in memory, reset per run
- Integer arithmetic (BigInt) for price comparisons
- Identical output on every execution

## Parameter Summary

| Parameter | Value | Rationale |
|-----------|-------|-----------|
| TREND_CONFIRMATION_CANDLES | 3 | 45 min confirmation, filters noise |
| MIN_TREND_STRENGTH_BPS | 50 | > fee (30 bps), meaningful momentum |
| BREAKOUT_STRENGTH_BPS | 200 | Strong single-candle signal |
| MIN_PCT | 20 | Minimum allowed, limits drawdown |
| STOP_LOSS_BPS | 200 | 2% tight stop, wider than noise |
| TAKE_PROFIT_BPS | 500 | 5% target, 50% position reduction |
| MAX_HOLD_CANDLES | 12 | 3 hours max without progress |

## Backtest Expectations

On synthetic data:
- **Trending up**: Captures ~60-70% of trend net of fees, shallow drawdown (< 2%)
- **Ranging/choppy**: Stays in BTC, near-zero drawdown, minimal trades
- **Crashing**: Stays in BTC, 0% drawdown (best case)
- **Volatile with reversals**: Stop-losses trigger, small losses, quick recovery in BTC

The strategy accepts missing some trends (false negatives) to avoid false positives that cause drawdown. This aligns with the score formula.