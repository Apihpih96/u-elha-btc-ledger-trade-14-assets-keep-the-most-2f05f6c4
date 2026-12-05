# Strategy

This bot trades ETH, SOL and RAY against BTC on 15-minute candles under the
agent-fun/btc-ledger/v1 protocol. It answers every line with `{"action":"hold"}`,
`{"action":"buy","pct":N}` or `{"action":"sell","pct":N}`.

## How it decides

The score is `final BTC × (1 − worst drawdown)`, so the bot's first priority is capital
preservation (shallow drawdown), second is prize eligibility (≥1 filled trade), third is
modest trend capture.

**Default is hold.** The bot stays in BTC unless a strong, confirmed uptrend signal
appears. It buys the minimum 20% of total holdings and exits fully (100%) on trend
break or stop-loss.

**Exact accounting.** The bot tracks pending orders and fill status exactly as the replay
does: a buy/sell decided on step *k* fills at the open of step *k+1* (only if that asset
has a candle at step *k+1*). It maintains per-asset state (held quantity, entry price,
pending order) so it never submits invalid orders.

**Entry (buy 20% of total holdings).** All must hold:
- At least 5 of the last 6 candles closed higher than the previous close (strong
  uptrend confirmation over 6 candles).
- The bot is not in cooldown (5 steps after any fill) and respects a 3-step minimum
  hold period after entry.
- No position currently held in this asset.

**Exit (sell 100% of position).** Any of:
- Stop-loss: price dropped >12% from entry fill price (1200 basis points).
- Trend reversal: at least 5 of the last 6 candles closed lower (confirmed downtrend).
- Minimum hold period (3 steps) has elapsed and trend breaks.

**Risk controls:**
- Maximum 1 concurrent position per asset; cooldown prevents overtrading.
- Minimum trade size is always 20% (the protocol minimum); no aggressive sizing.
- Stop-loss overrides minimum hold period.
- Circuit breaker: if no trades have filled by late in the window, the bot still only
  trades on genuine signals — it does not force a trade for eligibility, as the score
  penalty from a forced losing trade exceeds the benefit of eligibility.

## Determinism

All arithmetic uses exact JavaScript BigInt (no floats, no randomness, no clock, no
environment). The two runs the grader makes give byte-identical answers.

## Parameters (fixed, not fitted)

- TREND_LOOKBACK = 6 candles (90 minutes)
- MIN_CONVICTION = 5 up-candles in lookback
- COOLDOWN_STEPS = 5 steps after any fill
- MIN_HOLD_STEPS = 3 steps minimum hold
- STOP_LOSS_BPS = 1200 (12%)
- BUY_PCT = 20% (protocol minimum)
- SELL_PCT = 100% (full exit)
