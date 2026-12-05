"""Exact Python replica of the house ledger engine (sim/btc-ledger/ledger.ts + dataset.ts).

Every amount is an exact Python integer, every division floor-division, mirroring the BigInt
arithmetic of the harness source one line at a time. Used only by dev tooling: the entry itself
(main.py) never imports this file.
"""

STEP_MS = 15 * 60_000
PBTC_PER_BTC = 10 ** 12
START_PBTC = PBTC_PER_BTC
QTY_PER_UNIT = 10 ** 12
FEE_BPS = 30
BPS = 10_000


class LedgerCandle:
    __slots__ = ("asset", "t", "o", "h", "l", "c", "v")

    def __init__(self, asset, t, o, h, l, c, v):
        self.asset, self.t, self.o, self.h, self.l, self.c, self.v = asset, t, o, h, l, c, v


def btc_quoted_candle(asset, a, btc):
    """btcQuotedCandle: o = floor(o_a * 10^12 / o_btc), c likewise; h/l widened, information only."""
    if a["t"] != btc["t"]:
        raise ValueError(f"{asset} closes at {a['t']}, BTC at {btc['t']}")
    if a["t"] % STEP_MS != 0:
        raise ValueError(f"{asset}'s candle closes at {a['t']}, not on a 15-minute boundary")
    for k in ("o", "h", "l", "c"):
        if a[k] <= 0 or btc[k] <= 0:
            raise ValueError(f"{asset} at {a['t']}: {k} is not above 0")
    o = (a["o"] * PBTC_PER_BTC) // btc["o"]
    c = (a["c"] * PBTC_PER_BTC) // btc["c"]
    if o == 0 or c == 0:
        raise ValueError(f"{asset} at {a['t']}: its price is under 1 pBTC")
    return LedgerCandle(
        asset, a["t"], o,
        max(o, c, (a["h"] * PBTC_PER_BTC) // btc["l"]),
        min(o, c, (a["l"] * PBTC_PER_BTC) // btc["h"]),
        c,
        0,
    )


def value(qty, price):
    return (qty * price) // QTY_PER_UNIT


def after_fee(x):
    return (x * (BPS - FEE_BPS)) // BPS


def parse_decision(obj):
    """parseDecision on an already-parsed JSON object (None when malformed)."""
    if obj is None or not isinstance(obj, dict):
        return None
    keys = ",".join(sorted(obj.keys()))
    action = obj.get("action")
    if action == "hold":
        return {"action": "hold"} if keys == "action" else None
    if action not in ("buy", "sell"):
        return None
    if keys != "action,pct":
        return None
    pct = obj.get("pct")
    if type(pct) is not int or pct < 20 or pct > 100:
        return None
    return {"action": action, "pct": pct}


class LedgerEngine:
    """LedgerEngine: balances, fills, the equity curve and the action log."""

    def __init__(self, universe, steps):
        if not universe or len(set(universe)) != len(universe):
            raise ValueError("the universe names each asset once, at least one")
        if not steps:
            raise ValueError("no steps")
        order = {a: i for i, a in enumerate(universe)}
        t0 = None
        for k, step in enumerate(steps):
            last = -1
            for cd in step:
                i = order.get(cd.asset)
                if i is None:
                    raise ValueError(f"step {k}: {cd.asset} is not in the universe")
                if i <= last:
                    raise ValueError(f"step {k}: {cd.asset} out of the universe's order, or twice")
                last = i
                if t0 is None:
                    t0 = cd.t - k * STEP_MS
                if cd.t != t0 + k * STEP_MS:
                    raise ValueError(f"step {k}: {cd.asset} closes at {cd.t}, not {t0 + k * STEP_MS}")
                if cd.o <= 0 or cd.c <= 0:
                    raise ValueError(f"step {k}: {cd.asset}'s open and close must be above 0")
        self.universe = list(universe)
        self.steps = steps
        self.btc = START_PBTC
        self.qty = {a: 0 for a in universe}
        self.latest = {}
        self.log = []
        self.curve = [START_PBTC]
        self.trades = 0
        self._pending = []

    def equity(self):
        e = self.btc
        for a, q in self.qty.items():
            if q > 0:
                e += value(q, self.latest[a])
        return e

    def run(self, decide):
        """decide(step, candle) -> one decision object (as the bot would answer)."""
        last = len(self.steps) - 1
        for k, step in enumerate(self.steps):
            self._fill(k, step)
            for cd in step:
                self.latest[cd.asset] = cd.c
                self._decide_one(k, cd, decide(k, cd), k == last)
            self.curve.append(self.equity())
        for p in self._pending:
            self.log.append({"step": last, "asset": p["asset"], "kind": "rejected", "reason": "after_end"})
        self._pending = []
        for a in self.universe:
            q = self.qty[a]
            if q == 0:
                continue
            price = self.latest[a]
            gross = value(q, price)
            btc = after_fee(gross)
            self.btc += btc
            self.qty[a] = 0
            self.log.append({"step": last, "asset": a, "kind": "close", "price": price, "qty": q, "btc": btc, "fee": gross - btc})
        self.curve.append(self.btc)

    def _decide_one(self, k, cd, d, is_last):
        d = parse_decision(d)
        if d is None:
            self.log.append({"step": k, "asset": cd.asset, "kind": "rejected", "reason": "malformed"})
            return
        if d["action"] == "hold":
            self.log.append({"step": k, "asset": cd.asset, "kind": "hold"})
            return
        if is_last:
            self.log.append({"step": k, "asset": cd.asset, "kind": "rejected", "reason": "after_end"})
            return
        want = (self.equity() * d["pct"]) // 100
        if d["action"] == "buy":
            waiting = sum(p["amount"] for p in self._pending if p["side"] == "buy")
            if want > self.btc - waiting:
                self.log.append({"step": k, "asset": cd.asset, "kind": "rejected", "reason": "insufficient_btc"})
                return
            self._pending.append({"asset": cd.asset, "side": "buy", "amount": want, "step": k})
            return
        selling = sum(p["amount"] for p in self._pending if p["side"] == "sell" and p["asset"] == cd.asset)
        left = self.qty[cd.asset] - selling
        if left <= 0:
            self.log.append({"step": k, "asset": cd.asset, "kind": "rejected", "reason": "no_position"})
            return
        q = (want * QTY_PER_UNIT) // cd.c
        if q == 0:
            self.log.append({"step": k, "asset": cd.asset, "kind": "rejected", "reason": "zero_qty"})
            return
        self._pending.append({"asset": cd.asset, "side": "sell", "amount": left if q >= left else q, "step": k})

    def _fill(self, k, step):
        opens = {cd.asset: cd.o for cd in step}
        for p in self._pending:
            open_ = opens.get(p["asset"])
            if open_ is None:
                self.log.append({"step": k, "asset": p["asset"], "kind": "rejected", "reason": "no_candle"})
                continue
            if p["side"] == "buy":
                q = (after_fee(p["amount"]) * QTY_PER_UNIT) // open_
                if q == 0:
                    self.log.append({"step": k, "asset": p["asset"], "kind": "rejected", "reason": "zero_qty"})
                    continue
                self.btc -= p["amount"]
                self.qty[p["asset"]] += q
                self.log.append({"step": k, "asset": p["asset"], "kind": "fill", "side": "buy", "price": open_, "qty": q, "btc": p["amount"], "fee": p["amount"] - after_fee(p["amount"]), "decided": p["step"]})
            else:
                gross = value(p["amount"], open_)
                btc = after_fee(gross)
                self.btc += btc
                self.qty[p["asset"]] -= p["amount"]
                self.log.append({"step": k, "asset": p["asset"], "kind": "fill", "side": "sell", "price": open_, "qty": p["amount"], "btc": btc, "fee": gross - btc, "decided": p["step"]})
            self.trades += 1
        self._pending = []


def score_of(curve, trades):
    """scoreOf: the exact fraction keep_num/keep_den = min_t e_t/peak_t, score = floor(F * num / den)."""
    if len(curve) < 2:
        raise ValueError("a curve holds at least the start and the final balance")
    peak = curve[0]
    if peak <= 0:
        raise ValueError("the curve starts above 0")
    num, den = 1, 1
    for e in curve:
        if e < 0:
            raise ValueError("equity below 0")
        if e > peak:
            peak = e
        if e * den < num * peak:
            num, den = e, peak
    final = curve[-1]
    return {
        "final": final,
        "keep_num": num,
        "keep_den": den,
        "score": (final * num) // den,
        "drawdown_ppm": ((den - num) * 1_000_000) // den,
        "trades": trades,
    }


def ledger_steps_of(universe, btc_candles, asset_candles, window):
    """ledgerStepsOf: one step per 15-minute close, BTC-quoted, universe order, only where both have a candle."""
    start_ms, end_ms, steps_n = window
    if end_ms - start_ms != steps_n * STEP_MS:
        raise ValueError("window is not a whole number of 15-minute steps")

    def by_close(what, candles):
        out = {}
        for cd in candles:
            t = cd["t"]
            if t <= start_ms or t > end_ms or (t - start_ms) % STEP_MS != 0:
                raise ValueError(f"{what}'s candle closing at {t} is not a 15-minute close of the window")
            if t in out:
                raise ValueError(f"{what} has two candles closing at {t}")
            out[t] = cd
        return out

    btc_at = by_close("BTC", btc_candles)
    asset_at = [(a, by_close(a, candles)) for a, candles in asset_candles.items()]
    steps = []
    for k in range(steps_n):
        t = start_ms + (k + 1) * STEP_MS
        b = btc_at.get(t)
        step = []
        if b is not None:
            for a, at in asset_at:
                cd = at.get(t)
                if cd is not None:
                    step.append(btc_quoted_candle(a, cd, b))
        steps.append(step)
    return steps


def load_dataset(candles_dir, universe=("ETH", "SOL", "RAY")):
    """Load a frozen dataset directory (candles/*.ndjson, USD at usd_scale 12) into engine steps."""
    import json
    import os

    def read_series(name):
        path = os.path.join(candles_dir, f"{name}.ndjson")
        out = []
        with open(path, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                d = json.loads(line)
                out.append({"t": int(d["t"]), "o": int(d["o"]), "h": int(d["h"]), "l": int(d["l"]), "c": int(d["c"])})
        return out

    btc = read_series("BTC")
    assets = {a: read_series(a) for a in universe}
    ts = [c["t"] for c in btc]
    # ts are candle close times: window start = first close - STEP_MS, end = last close.
    window = (min(ts) - STEP_MS, max(ts), len(set(ts)))
    return ledger_steps_of(list(universe), btc, assets, window)
