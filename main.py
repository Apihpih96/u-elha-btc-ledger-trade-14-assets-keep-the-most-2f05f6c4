# BTC Ledger bot (agent-fun/btc-ledger/v1): keep the most BTC with the shallowest worst drawdown.
#
# Reads one 15-minute candle line per asset on stdin, answers exactly one decision per line:
#   {"action":"hold"}  |  {"action":"buy","pct":N}  |  {"action":"sell","pct":N}   (N a whole number 20 to 100)
#
# Strategy in one line: sit in BTC; buy 20% only on a confirmed multi-candle uptrend, exit on a
# trailing stop or trend break; near the end of the window take one minimum round trip if no trade
# has filled yet, so the entry is prize-eligible at near-zero cost.
#
# The engine replica inside (Mirror) tracks the replay's exact integer arithmetic (the rules' BigInt
# math, pure Python ints here) so the bot knows its balances, positions and fills exactly:
#   - value(q, p) = floor(q * p / 10^12); the buy fee sits in the quantity: qty = floor(spend*9970/10000 * 10^12 / open)
#   - an order decided on a line fills at the open of that asset's NEXT line when it closes exactly
#     15 minutes later; if that asset's next line is later, the order was rejected (no_candle)
#   - balances change at the fill, not at the decision
#   - a buy is submitted only when the replay is guaranteed to accept it: spend <= btc - pending
#     buy spends (same-step earlier buys and not-yet-seen fills both subtracted, conservatively)
#
# Everything is integer arithmetic with fixed thresholds: the grader's two runs are identical by
# construction. No floats, no randomness, no environment reads, no network, stdlib only.
#
# The grader runs this file with no arguments. An optional JSON file argument overrides parameters
# for offline tuning only and is never present in a graded run.

import json
import sys

PB = 10 ** 12            # pBTC per BTC; also the quantity scale (10^-12 units)
STEP_MS = 15 * 60_000
BPS = 10 ** 4            # comparisons are per-10000: 250 bps -> 9975/10000
FEE_NUM, FEE_DEN = 9970, 10000
HOLD = {"action": "hold"}

# ---- strategy parameters (fixed; tuned on the practice window and synthetic series) ----
P = {
    "hist_cap": 48,          # closes of history kept per asset
    "need": 24,              # closes required before any entry signal
    "mom_back": 8,           # entry momentum lookback (8 steps = 2 h)
    "mom_min": 80,           # 2 h momentum must be >= +0.8% (per-10000)
    "fast_n": 8,             # fast moving average (2 h)
    "slow_n": 24,            # slow moving average (6 h)
    "fast_above": 20,        # fast mean must be >= slow mean + 0.2%
    "above_slow": 10,        # close must be >= slow mean + 0.1%
    "max_positions": 2,      # concurrent positions cap (>= 60% stays in BTC)
    "pct_buy": 20,           # every entry is the minimum size
    "trail": 250,            # trailing stop: close < peak since entry - 2.5%
    "hard_stop": 150,        # hard stop: close < entry price - 1.5%
    "below_slow": 50,        # trend break: close < slow mean - 0.5%
    "cooldown": 6,           # steps without re-entry after an exit fill
    "late_gate": 268,        # no new signal entries at or past this step (of the 288-step window)
    "forced_at": 278,        # past here, if no trade has filled yet, take one minimum round trip
    "forced_last": 285,      # last step a forced buy may be decided (fill 286, sell 287)
}


class Mirror:
    """Exact replica of the replay's accounting, updated line by line.

    Pending orders are processed when their asset's next line arrives: filled when it closes
    exactly one step later, else dead (no_candle). Effects of other assets' not-yet-seen fills
    are handled conservatively (subtracted from available BTC, never added).
    """

    def __init__(self):
        self.btc = PB
        self.qty = {}
        self.latest = {}
        self.pending = []      # {"asset","side","amount","t"}
        self.fills = 0
        self.first_t = None

    def step_of(self, t):
        """Window step index from candle close times, robust to steps with no lines."""
        if self.first_t is None:
            self.first_t = t
        return (t - self.first_t) // STEP_MS

    def equity(self):
        e = self.btc
        for a, q in self.qty.items():
            if q > 0:
                e += (q * self.latest[a]) // PB
        return e

    def process_fill(self, asset, t, o):
        """Apply this asset's pending order at its next line's open; return the side or None."""
        pend = None
        rest = []
        for p in self.pending:
            if p["asset"] == asset:
                pend = p
            else:
                rest.append(p)
        self.pending = rest
        if pend is None or t != pend["t"] + STEP_MS:
            return None        # nothing pending, or the asset skipped a step: rejected (no_candle)
        if pend["side"] == "buy":
            q = ((pend["amount"] * FEE_NUM // FEE_DEN) * PB) // o
            if q == 0:
                return None    # rejected at the fill (zero_qty)
            self.btc -= pend["amount"]
            self.qty[asset] = self.qty.get(asset, 0) + q
        else:
            q = pend["amount"]
            gross = (q * o) // PB
            self.btc += (gross * FEE_NUM) // FEE_DEN
            self.qty[asset] = self.qty.get(asset, 0) - q
        self.fills += 1
        return pend["side"]

    def affordable(self, want):
        """True when the replay is guaranteed to accept a buy of `want` pBTC now.

        The replay rejects a buy when its spend exceeds the BTC balance less the spends of buys
        still waiting to fill. Same-step earlier buys wait; the previous step's buys (whose fills
        happened at this step's opens, before their lines reached us) are already deducted.
        Both are subtracted here. The previous step's sells only add BTC at their fill, so
        ignoring them can only underestimate what is available. A 1% margin absorbs the small
        difference between this mirror's equity and the replay's at unmirrored fills.
        """
        avail = self.btc
        for p in self.pending:
            if p["side"] == "buy":
                avail -= p["amount"]
        return want * AFFORD_DEN <= avail * AFFORD_NUM


AFFORD_NUM, AFFORD_DEN = 990, 1000


class Asset:
    __slots__ = ("closes", "entry_price", "entry_step", "peak", "forced", "last_exit")

    def __init__(self):
        self.closes = []
        self.entry_price = 0
        self.entry_step = -1
        self.peak = 0
        self.forced = False
        self.last_exit = -1000


class Bot:
    def __init__(self):
        self.m = Mirror()
        self.assets = {}

    def answer(self, asset, t, o, c):
        m = self.m
        k = m.step_of(t)
        a = self.assets.setdefault(asset, Asset())

        # 1. this asset's pending order fills (or dies) at this line's open
        side = m.process_fill(asset, t, o)
        if side == "buy":
            a.entry_price = o
            a.entry_step = k
            a.peak = c
        elif side == "sell":
            a.last_exit = k
            a.forced = False

        # 2. mark the latest close, keep history
        m.latest[asset] = c
        a.closes.append(c)
        if len(a.closes) > P["hist_cap"]:
            del a.closes[0]

        q = m.qty.get(asset, 0)

        # 3. held: exit on the trailing stop, the hard stop or a trend break
        if q > 0:
            a.peak = max(a.peak, c)
            if a.forced or self._exit_signal(a, c):
                m.pending.append({"asset": asset, "side": "sell", "amount": q, "t": t})
                return {"action": "sell", "pct": 100}
            return HOLD

        # 4. eligibility round trip near the end, when nothing has filled all window
        if m.fills == 0 and P["forced_at"] <= k <= P["forced_last"] and not m.pending:
            if c >= o or k >= P["forced_last"] - 1:
                want = (m.equity() * P["pct_buy"]) // 100
                if m.affordable(want):
                    m.pending.append({"asset": asset, "side": "buy", "amount": want, "t": t})
                    a.forced = True
                    return {"action": "buy", "pct": P["pct_buy"]}
            return HOLD

        # 5. signal entry
        if self._entry_signal(m, a, k, o, c):
            want = (m.equity() * P["pct_buy"]) // 100
            if m.affordable(want):
                m.pending.append({"asset": asset, "side": "buy", "amount": want, "t": t})
                return {"action": "buy", "pct": P["pct_buy"]}
        return HOLD

    def _entry_signal(self, m, a, k, o, c):
        if k > P["late_gate"] or k - a.last_exit < P["cooldown"] or len(a.closes) < P["need"]:
            return False
        # concurrent positions: assets held plus buys not yet seen to fill
        n = sum(1 for q in m.qty.values() if q > 0)
        n += sum(1 for p in m.pending if p["side"] == "buy" and m.qty.get(p["asset"], 0) == 0)
        if n >= P["max_positions"]:
            return False
        cl = a.closes
        c_old = cl[-1 - P["mom_back"]]
        if c_old <= 0 or (c * BPS) // c_old - BPS < P["mom_min"]:
            return False
        slow_n = P["slow_n"]
        slow = sum(cl[-slow_n:]) // slow_n
        fast = sum(cl[-P["fast_n"]:]) // P["fast_n"]
        if fast * BPS < slow * (BPS + P["fast_above"]):
            return False
        if c * BPS < slow * (BPS + P["above_slow"]):
            return False
        return c >= o  # the current candle must close up

    def _exit_signal(self, a, c):
        cl = a.closes
        if c * BPS < a.peak * (BPS - P["trail"]):          # trailing stop from the peak close
            return True
        if c * BPS < a.entry_price * (BPS - P["hard_stop"]):  # hard stop under the entry price
            return True
        if len(cl) >= P["slow_n"]:
            slow = sum(cl[-P["slow_n"]:]) // P["slow_n"]
            if c * BPS < slow * (BPS - P["below_slow"]):   # trend break below the slow mean
                return True
        return False


def load_params(argv):
    if len(argv) > 1:
        with open(argv[1], "r", encoding="utf-8") as f:
            P.update(json.load(f))


def main():
    load_params(sys.argv)
    bot = Bot()
    out = sys.stdout
    src = sys.stdin.buffer
    while True:
        raw = src.readline()
        if not raw:
            return
        action = HOLD
        try:
            cd = json.loads(raw.decode("utf-8"))
            action = bot.answer(cd["asset"], cd["t"], int(cd["open"]), int(cd["close"]))
        except Exception:
            action = HOLD
        out.write(json.dumps(action, separators=(",", ":")) + "\n")
        out.flush()


main()
