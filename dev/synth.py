"""Synthetic BTC-quoted candle scenarios for backtesting, in the engine's own shape.

Each scenario is a list of steps; each step a list of LedgerCandle-like objects
(asset, t, o, h, l, c, v) with integer pBTC prices, ETH/SOL/RAY order, 15-minute
closes. Prices are the BTC-quoted ratio directly (no USD leg needed).

A seeded PRNG drives every path, so scenarios are identical run to run.
"""
import random

STEP_MS = 15 * 60_000
UNIVERSE = ("ETH", "SOL", "RAY")


class Candle:
    __slots__ = ("asset", "t", "o", "h", "l", "c", "v")

    def __init__(self, asset, t, o, h, l, c):
        self.asset, self.t, self.o, self.h, self.l, self.c, self.v = asset, t, o, h, l, c, 0


def _path(n, p0, drift_bps, vol_bps, rng, events=()):
    """One asset's close path: multiplicative drift + noise, integer pBTC per unit.

    events: list of (start_step, end_step, drift_bps) overriding the base drift.
    """
    p = p0
    out = []
    ev = list(events)
    for k in range(n):
        d = drift_bps
        for (s, e, db) in ev:
            if s <= k < e:
                d = db
        z = rng.gauss(0.0, 1.0)
        step = (d + vol_bps * z) / 10_000.0
        p = max(1, int(round(p * (1.0 + step))))
        out.append(p)
    return out


def _candles(asset, t0, closes, wick_bps, rng):
    """Build candles from a close path: open = previous close, wicks around both."""
    out = []
    prev = None
    for k, c in enumerate(closes):
        o = prev if prev is not None else c
        w_hi = 1.0 + abs(rng.gauss(0.0, wick_bps)) / 10_000.0
        w_lo = 1.0 - abs(rng.gauss(0.0, wick_bps)) / 10_000.0
        h = max(o, c, int(o * w_hi), int(c * w_hi))
        l = min(o, c, max(1, int(o * w_lo)), max(1, int(c * w_lo)))
        out.append(Candle(asset, t0 + (k + 1) * STEP_MS, o, h, l, c))
        prev = c
    return out


def _scenario(n, p0s, drifts, vols, seed, events=(), corr=0.6):
    """All three assets, correlated: common factor + idiosyncratic noise."""
    rng = random.Random(seed)
    t0 = 1_800_000_000_000
    # Draw a common factor per step, then per-asset idiosyncratic noise.
    zc = [rng.gauss(0.0, 1.0) for _ in range(n)]
    closes = {}
    for i, a in enumerate(UNIVERSE):
        rng_a = random.Random(seed * 1000 + i)
        # effective vol with correlation: vol_a * (corr*z_c + sqrt(1-corr^2)*z_i)
        path = []
        p = p0s[i]
        ev = events.get(a, ()) if events else ()
        for k in range(n):
            d = drifts[i]
            for (s, e, db) in ev:
                if s <= k < e:
                    d = db
            z = corr * zc[k] + (1.0 - corr * corr) ** 0.5 * rng_a.gauss(0.0, 1.0)
            step_ret = (d + vols[i] * z) / 10_000.0
            p = max(1, int(round(p * (1.0 + step_ret))))
            path.append(p)
        closes[a] = path
    return [
        [_candles(a, t0, closes[a], vols[i] * 0.4, random.Random(seed * 77 + i))[k] for i, a in enumerate(UNIVERSE)]
        for k in range(n)
    ]


def up(n=288, seed=11):
    """Sustained uptrend with pullbacks, like the practice window's better days."""
    return _scenario(n, [4.7e10, 1.2e9, 2.3e7], [28, 25, 30], [32, 37, 46], seed)


def chop(n=288, seed=22):
    """Range-bound noise, no drift."""
    return _scenario(n, [4.7e10, 1.2e9, 2.3e7], [0, 0, 0], [34, 38, 47], seed)


def crash(n=288, seed=33):
    """Two calm days, then a fast -25% leg over ~5 hours, then drifting down."""
    events = {a: [(120, 140, -160), (140, 288, -8)] for a in UNIVERSE}
    return _scenario(n, [4.7e10, 1.2e9, 2.3e7], [12, 10, 14], [33, 38, 48], seed, events)


def mixed(n=288, seed=44):
    """ETH trends up, SOL chops, RAY crashes then recovers."""
    return _scenario(
        n, [4.7e10, 1.2e9, 2.3e7], [30, 0, 0], [32, 38, 47], seed,
        events={"RAY": [(100, 125, -120), (125, 160, 25), (160, 288, 10)]},
    )


def vshape(n=288, seed=55):
    """Down 12% over 60 steps, back up 14% over 90, then flat."""
    events = {a: [(0, 60, -22), (60, 150, 16), (150, 288, 0)] for a in UNIVERSE}
    return _scenario(n, [4.7e10, 1.2e9, 2.3e7], [0, 0, 0], [34, 38, 47], seed, events)


def gapcrash(n=288, seed=66):
    """Calm, then a single -9% gap candle, then calm down-drift. Tests gap survival."""
    events = {a: [(150, 151, -900), (151, 288, -5)] for a in UNIVERSE}
    return _scenario(n, [4.7e10, 1.2e9, 2.3e7], [10, 8, 12], [25, 28, 35], seed, events)


SCENARIOS = {
    "up": up, "chop": chop, "crash": crash, "mixed": mixed, "vshape": vshape, "gapcrash": gapcrash,
}

# Multi-seed variants of the same regimes: parameters must hold across realizations, not one path.
VARIANTS = {
    "up2": lambda n=288: up(n, 12), "up3": lambda n=288: up(n, 13),
    "chop2": lambda n=288: chop(n, 23), "chop3": lambda n=288: chop(n, 24),
    "crash2": lambda n=288: crash(n, 34), "crash3": lambda n=288: crash(n, 35),
    "gap2": lambda n=288: gapcrash(n, 67),
    "mixed2": lambda n=288: mixed(n, 45),
    "vshape2": lambda n=288: vshape(n, 56),
}


def steps_of(name):
    if name == "practice":
        import os
        import sys
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        from ledger import load_dataset
        return load_dataset(os.environ.get("CANDLES", "/tmp/candles-dev"))
    if name in VARIANTS:
        return VARIANTS[name]()
    return SCENARIOS[name]()
