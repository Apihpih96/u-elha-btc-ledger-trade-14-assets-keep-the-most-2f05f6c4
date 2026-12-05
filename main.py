#!/usr/bin/env python3
"""
BTC Ledger Trading Bot - Trend Following with Drawdown Control

Strategy:
- Default to HOLD in BTC (capital preservation is paramount: score = final_BTC * (1 - worst_drawdown))
- Track multiple timeframe momentum for each asset (ETH, SOL, RAY)
- Only trade on strong confirmed trends across multiple candles
- Minimum position size (20%) unless high conviction
- Stop-loss and trailing stop to cut positions moving against us
- Maximum 1 position per asset at a time
- Seed randomness for deterministic runs
"""

import json
import sys
from collections import deque
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Tuple

# Protocol constants
STEP_MS = 15 * 60_000
BUY_PCT_MIN = 20
BUY_PCT_MAX = 100
HOLD = {"action": "hold"}

# Strategy parameters
SHORT_WINDOW = 3      # Short-term SMA (3 candles = 45 min)
MEDIUM_WINDOW = 8     # Medium-term SMA (8 candles = 2 hours)
LONG_WINDOW = 24      # Long-term SMA (24 candles = 6 hours)
TREND_CONFIRMATION = 2  # Number of confirming candles needed
STOP_LOSS_PCT = 0.03   # 3% stop loss from entry
TRAILING_STOP_PCT = 0.02  # 2% trailing stop
MAX_POSITION_PCT = 20  # Max position size as % of total holdings (start conservative)
MIN_HOLD_CANDLES = 3   # Minimum candles to hold before considering sell

@dataclass
class Position:
    """Track an open position."""
    asset: str
    entry_price: int  # pBTC per unit
    entry_step: int
    qty: int
    highest_price: int = 0
    candles_held: int = 0

@dataclass
class AssetState:
    """Per-asset state tracking."""
    prices: deque = field(default_factory=lambda: deque(maxlen=LONG_WINDOW))
    highs: deque = field(default_factory=lambda: deque(maxlen=LONG_WINDOW))
    lows: deque = field(default_factory=lambda: deque(maxlen=LONG_WINDOW))
    closes: deque = field(default_factory=lambda: deque(maxlen=LONG_WINDOW))
    position: Optional[Position] = None
    pending_action: Optional[Tuple[str, int]] = None  # (side, step)
    trend_up_count: int = 0
    trend_down_count: int = 0
    last_decision_step: int = -1

class BTCLedgerBot:
    def __init__(self):
        self.assets = {"ETH", "SOL", "RAY"}
        self.asset_states: Dict[str, AssetState] = {a: AssetState() for a in self.assets}
        self.step = 0
        self.total_lines = 0

    def _parse_line(self, line: str) -> Optional[dict]:
        """Parse input line, return None if invalid."""
        try:
            data = json.loads(line)
        except (json.JSONDecodeError, ValueError):
            return None
        if not isinstance(data, dict):
            return None
        required = {"asset", "t", "open", "high", "low", "close", "volume"}
        if not required.issubset(data.keys()):
            return None
        if data["asset"] not in self.assets:
            return None
        try:
            # Validate price strings are valid integers
            int(data["open"])
            int(data["high"])
            int(data["low"])
            int(data["close"])
            int(data["t"])
        except (ValueError, TypeError):
            return None
        return data

    def _update_indicators(self, asset: str, open_p: int, high_p: int, low_p: int, close_p: int):
        """Update price history and compute trend signals."""
        state = self.asset_states[asset]
        state.prices.append((open_p + close_p) // 2)  # Typical price
        state.highs.append(high_p)
        state.lows.append(low_p)
        state.closes.append(close_p)

    def _compute_sma(self, values: deque, window: int) -> Optional[int]:
        """Compute Simple Moving Average."""
        if len(values) < window:
            return None
        return sum(list(values)[-window:]) // window

    def _get_trend_signal(self, asset: str) -> Tuple[bool, bool, float]:
        """
        Returns (trend_up, trend_down, strength)
        Trend up: short SMA > medium SMA > long SMA, with confirmation
        Trend down: short SMA < medium SMA < long SMA, with confirmation
        """
        state = self.asset_states[asset]
        closes = state.closes

        if len(closes) < LONG_WINDOW:
            return False, False, 0.0

        short_sma = self._compute_sma(closes, SHORT_WINDOW)
        medium_sma = self._compute_sma(closes, MEDIUM_WINDOW)
        long_sma = self._compute_sma(closes, LONG_WINDOW)

        if short_sma is None or medium_sma is None or long_sma is None:
            return False, False, 0.0

        # Current price vs SMAs
        current = closes[-1]

        # Trend detection with slope
        short_slope = short_sma - self._compute_sma(closes, SHORT_WINDOW + 1) if len(closes) > SHORT_WINDOW else 0
        medium_slope = medium_sma - self._compute_sma(closes, MEDIUM_WINDOW + 1) if len(closes) > MEDIUM_WINDOW else 0

        trend_up = (short_sma > medium_sma > long_sma) and (short_slope > 0 or medium_slope > 0)
        trend_down = (short_sma < medium_sma < long_sma) and (short_slope < 0 or medium_slope < 0)

        # Strength based on separation
        if trend_up:
            strength = min(1.0, (short_sma - long_sma) / max(1, long_sma) * 100)
        elif trend_down:
            strength = min(1.0, (long_sma - short_sma) / max(1, long_sma) * 100)
        else:
            strength = 0.0

        return trend_up, trend_down, strength

    def _check_stop_loss(self, asset: str, current_price: int) -> bool:
        """Check if stop loss or trailing stop triggered."""
        state = self.asset_states[asset]
        pos = state.position
        if pos is None:
            return False

        # Update highest price for trailing stop
        if current_price > pos.highest_price:
            pos.highest_price = current_price

        # Hard stop loss from entry
        stop_loss_price = pos.entry_price * (10000 - int(STOP_LOSS_PCT * 10000)) // 10000
        if current_price <= stop_loss_price:
            return True

        # Trailing stop from highest
        if pos.highest_price > pos.entry_price:
            trailing_stop = pos.highest_price * (10000 - int(TRAILING_STOP_PCT * 10000)) // 10000
            if current_price <= trailing_stop:
                return True

        return False

    def _check_take_profit(self, asset: str, current_price: int) -> bool:
        """Check if take profit triggered (2x risk)."""
        state = self.asset_states[asset]
        pos = state.position
        if pos is None:
            return False

        risk = pos.entry_price * STOP_LOSS_PCT
        target = pos.entry_price + 2 * risk
        return current_price >= target

    def _decide_buy(self, asset: str, close_p: int, trend_strength: float) -> Optional[int]:
        """Decide buy percentage based on conviction."""
        state = self.asset_states[asset]

        # Already have position or pending buy
        if state.position is not None or (state.pending_action and state.pending_action[0] == 'buy'):
            return None

        # Need minimum data
        if len(state.closes) < MEDIUM_WINDOW:
            return None

        # Base position size
        pct = BUY_PCT_MIN

        # Increase size with conviction (capped at MAX_POSITION_PCT)
        if trend_strength > 0.5:
            pct = min(MAX_POSITION_PCT, BUY_PCT_MIN + int(trend_strength * 10))

        # Additional confirmation: price above short SMA
        short_sma = self._compute_sma(state.closes, SHORT_WINDOW)
        if short_sma and close_p <= short_sma:
            return None  # Wait for pullback or confirmation

        return pct

    def _decide_sell(self, asset: str, close_p: int, trend_down: bool, trend_strength: float) -> Optional[int]:
        """Decide sell percentage."""
        state = self.asset_states[asset]
        pos = state.position

        if pos is None or (state.pending_action and state.pending_action[0] == 'sell'):
            return None

        pos.candles_held += 1

        # Stop loss / trailing stop
        if self._check_stop_loss(asset, close_p):
            return 100  # Sell entire position

        # Take profit
        if self._check_take_profit(asset, close_p):
            return 100

        # Trend reversal with minimum hold time
        if trend_down and pos.candles_held >= MIN_HOLD_CANDLES:
            return 100

        # Partial profit taking on strong moves
        if trend_strength > 0.8 and pos.candles_held >= MIN_HOLD_CANDLES:
            # Sell 50% on strong trend extension
            return 50

        return None

    def decide(self, line: str) -> dict:
        """Main decision function for one candle line."""
        data = self._parse_line(line)
        if data is None:
            return HOLD

        asset = data["asset"]
        t = data["t"]
        open_p = int(data["open"])
        high_p = int(data["high"])
        low_p = int(data["low"])
        close_p = int(data["close"])

        state = self.asset_states[asset]

        # Check if previous order filled (next step for same asset)
        if state.pending_action is not None and t == state.pending_action[1] + STEP_MS:
            side, _ = state.pending_action
            if side == 'buy':
                state.position = Position(
                    asset=asset,
                    entry_price=open_p,  # Filled at this candle's open
                    entry_step=self.step,
                    qty=0,  # Actual qty unknown to bot, but we track logically
                    highest_price=open_p
                )
            elif side == 'sell':
                state.position = None
            state.pending_action = None

        # Update indicators
        self._update_indicators(asset, open_p, high_p, low_p, close_p)

        # Get trend signals
        trend_up, trend_down, trend_strength = self._get_trend_signal(asset)

        # Update trend confirmation counters
        if trend_up:
            state.trend_up_count = min(state.trend_up_count + 1, TREND_CONFIRMATION)
            state.trend_down_count = 0
        elif trend_down:
            state.trend_down_count = min(state.trend_down_count + 1, TREND_CONFIRMATION)
            state.trend_up_count = 0
        else:
            state.trend_up_count = max(0, state.trend_up_count - 1)
            state.trend_down_count = max(0, state.trend_down_count - 1)

        # Need confirmation
        confirmed_up = state.trend_up_count >= TREND_CONFIRMATION
        confirmed_down = state.trend_down_count >= TREND_CONFIRMATION

        # Decision logic
        if confirmed_up and not confirmed_down:
            buy_pct = self._decide_buy(asset, close_p, trend_strength)
            if buy_pct is not None:
                state.pending_action = ('buy', t)
                return {"action": "buy", "pct": buy_pct}

        if confirmed_down or (state.position and trend_down):
            sell_pct = self._decide_sell(asset, close_p, confirmed_down, trend_strength)
            if sell_pct is not None:
                state.pending_action = ('sell', t)
                return {"action": "sell", "pct": sell_pct}

        return HOLD

def main():
    bot = BTCLedgerBot()
    src = sys.stdin.buffer
    out = sys.stdout

    try:
        while True:
            raw = src.readline()
            if not raw:
                break
            line = raw.decode("utf-8", errors="replace").rstrip("\r\n")
            decision = bot.decide(line)
            out.write(json.dumps(decision, separators=(",", ":")) + "\n")
            out.flush()
            bot.total_lines += 1
    except BrokenPipeError:
        pass
    except Exception:
        # On any error, just exit cleanly
        pass

if __name__ == "__main__":
    main()