#!/usr/bin/env python3
"""
Local backtest harness for BTC Ledger bot.
Replicates the exact logic from sim/btc-ledger/ledger.ts
"""

import gzip
import json
import subprocess
import sys
from pathlib import Path
from dataclasses import dataclass
from typing import Dict, List, Optional, Tuple

# Constants from ledger.ts
PBTC_PER_BTC = 10**12
START_PBTC = PBTC_PER_BTC
QTY_PER_UNIT = 10**12
FEE_BPS = 30
BPS = 10_000
MIN_TRADE_PCT = 20
MAX_TRADE_PCT = 100
STEP_MS = 15 * 60_000

@dataclass
class LedgerCandle:
    asset: str
    t: int
    o: int
    h: int
    l: int
    c: int
    v: int

def value(qty: int, price: int) -> int:
    return (qty * price) // QTY_PER_UNIT

def after_fee(x: int) -> int:
    return (x * (BPS - FEE_BPS)) // BPS

def parse_decision(line: str):
    """Parse decision line, return None if malformed (counts as hold)."""
    try:
        x = json.loads(line)
    except (json.JSONDecodeError, ValueError):
        return None
    if x is None or not isinstance(x, dict) or isinstance(x, list):
        return None
    keys = sorted(x.keys())
    if x.get("action") == "hold":
        return {"action": "hold"} if keys == ["action"] else None
    if x.get("action") not in ("buy", "sell"):
        return None
    if keys != ["action", "pct"]:
        return None
    pct = x.get("pct")
    if not isinstance(pct, int) or pct < MIN_TRADE_PCT or pct > MAX_TRADE_PCT:
        return None
    return {"action": x["action"], "pct": pct}

@dataclass
class Pending:
    asset: str
    side: str
    amount: int
    step: int

@dataclass
class LedgerEvent:
    step: int
    asset: str
    kind: str

class LedgerEngine:
    def __init__(self, universe: List[str], steps: List[List[LedgerCandle]]):
        self.universe = universe
        self.steps = steps
        self.btc = START_PBTC
        self.qty: Dict[str, int] = {a: 0 for a in universe}
        self.latest: Dict[str, int] = {}
        self.log: List[dict] = []
        self.curve: List[int] = [START_PBTC]
        self.trades = 0
        self.pending: List[Pending] = []

    def equity(self) -> int:
        e = self.btc
        for a, q in self.qty.items():
            if q > 0:
                e += value(q, self.latest[a])
        return e

    def run(self, bot_process: subprocess.Popen):
        last = len(self.steps) - 1
        for k, step in enumerate(self.steps):
            # Fill pending orders at this step's opens
            self.fill(k, step)

            for cd in step:
                self.latest[cd.asset] = cd.c
                # Send candle to bot
                line = json.dumps({
                    "asset": cd.asset,
                    "t": cd.t,
                    "open": str(cd.o),
                    "high": str(cd.h),
                    "low": str(cd.l),
                    "close": str(cd.c),
                    "volume": "0"
                }, separators=(",", ":")) + "\n"

                bot_process.stdin.write(line.encode())
                bot_process.stdin.flush()

                # Read bot's response
                response = bot_process.stdout.readline().decode().strip()
                self.decide_one(k, cd, response, k == last)

            self.curve.append(self.equity())

        # Reject pending orders after end
        for p in self.pending:
            self.log.append({"step": last, "asset": p.asset, "kind": "rejected", "reason": "after_end"})
        self.pending = []

        # Close all positions at latest close
        for a in self.universe:
            q = self.qty[a]
            if q == 0:
                continue
            price = self.latest[a]
            gross = value(q, price)
            btc = after_fee(gross)
            self.btc += btc
            self.qty[a] = 0
            self.log.append({
                "step": last, "asset": a, "kind": "close",
                "price": price, "qty": q, "btc": btc, "fee": gross - btc
            })

        self.curve.append(self.btc)

    def decide_one(self, k: int, cd: LedgerCandle, line: str, is_last: bool):
        d = parse_decision(line)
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
            waiting = sum(p.amount for p in self.pending if p.side == "buy")
            if want > self.btc - waiting:
                self.log.append({"step": k, "asset": cd.asset, "kind": "rejected", "reason": "insufficient_btc"})
                return
            self.pending.append(Pending(cd.asset, "buy", want, k))
            return

        # Sell
        selling = sum(p.amount for p in self.pending if p.side == "sell" and p.asset == cd.asset)
        left = self.qty[cd.asset] - selling
        if left <= 0:
            self.log.append({"step": k, "asset": cd.asset, "kind": "rejected", "reason": "no_position"})
            return
        qty = (want * QTY_PER_UNIT) // cd.c
        if qty == 0:
            self.log.append({"step": k, "asset": cd.asset, "kind": "rejected", "reason": "zero_qty"})
            return
        self.pending.append(Pending(cd.asset, "sell", left if qty >= left else qty, k))

    def fill(self, k: int, step: List[LedgerCandle]):
        opens = {cd.asset: cd.o for cd in step}
        for p in self.pending:
            open_p = opens.get(p.asset)
            if open_p is None:
                self.log.append({"step": k, "asset": p.asset, "kind": "rejected", "reason": "no_candle"})
                continue

            if p.side == "buy":
                spent_after_fee = after_fee(p.amount)
                qty = (spent_after_fee * QTY_PER_UNIT) // open_p
                if qty == 0:
                    self.log.append({"step": k, "asset": p.asset, "kind": "rejected", "reason": "zero_qty"})
                    continue
                self.btc -= p.amount
                self.qty[p.asset] += qty
                self.log.append({
                    "step": k, "asset": p.asset, "kind": "fill", "side": "buy",
                    "price": open_p, "qty": qty, "btc": p.amount,
                    "fee": p.amount - spent_after_fee, "decided": p.step
                })
            else:
                gross = value(p.amount, open_p)
                btc = after_fee(gross)
                self.btc += btc
                self.qty[p.asset] -= p.amount
                self.log.append({
                    "step": k, "asset": p.asset, "kind": "fill", "side": "sell",
                    "price": open_p, "qty": p.amount, "btc": btc,
                    "fee": gross - btc, "decided": p.step
                })
            self.trades += 1
        self.pending = []

def score_of(curve: List[int], trades: int):
    if len(curve) < 2:
        raise ValueError("curve too short")
    peak = curve[0]
    if peak <= 0:
        raise ValueError("peak <= 0")
    num = 1
    den = 1
    for e in curve:
        if e < 0:
            raise ValueError("equity < 0")
        if e > peak:
            peak = e
        if e * den < num * peak:
            num = e
            den = peak
    final = curve[-1]
    score = (final * num) // den
    drawdown_ppm = ((den - num) * 1_000_000) // den
    return {
        "final": final,
        "keep_num": num,
        "keep_den": den,
        "score": score,
        "drawdown_ppm": drawdown_ppm,
        "trades": trades
    }

def load_dataset(dataset_dir: Path) -> Tuple[List[str], List[List[LedgerCandle]]]:
    """Load and convert USD candles to BTC-quoted candles."""
    manifest_path = dataset_dir / "manifest.json"
    with open(manifest_path) as f:
        manifest = json.load(f)

    universe = manifest["universe"]
    window = manifest["window"]
    usd_scale = manifest["usd_scale"]

    # Load USD candles
    btc_candles = {}
    asset_candles = {a: {} for a in universe}

    for file_info in manifest["files"]:
        series = file_info["series"]
        path = dataset_dir / file_info["path"]
        with gzip.open(path, "rt") as f:
            for line in f:
                c = json.loads(line)
                quote_candle = {
                    "t": c["t"],
                    "o": int(c["o"]),
                    "h": int(c["h"]),
                    "l": int(c["l"]),
                    "c": int(c["c"]),
                    "v": 0  # volume not in recordings
                }
                if series == "BTC":
                    btc_candles[c["t"]] = quote_candle
                elif series in asset_candles:
                    asset_candles[series][c["t"]] = quote_candle

    # Build BTC-quoted steps (same logic as ledgerStepsOf)
    steps: List[List[LedgerCandle]] = []
    for k in range(window["steps"]):
        t = window["start_ms"] + (k + 1) * STEP_MS
        btc = btc_candles.get(t)
        step: List[LedgerCandle] = []
        if btc is not None:
            for asset in universe:
                a = asset_candles[asset].get(t)
                if a is not None:
                    # btcQuotedCandle logic
                    o = (a["o"] * PBTC_PER_BTC) // btc["o"]
                    c = (a["c"] * PBTC_PER_BTC) // btc["c"]
                    h = max(o, c, (a["h"] * PBTC_PER_BTC) // btc["l"])
                    l = min(o, c, (a["l"] * PBTC_PER_BTC) // btc["h"])
                    v = (a["v"] * PBTC_PER_BTC) // btc["c"]
                    step.append(LedgerCandle(asset, t, o, h, l, c, v))
        steps.append(step)

    return universe, steps

def run_backtest(bot_path: Path, dataset_dir: Path):
    """Run bot against dataset and print results."""
    universe, steps = load_dataset(dataset_dir)
    print(f"Loaded dataset: {len(steps)} steps, {sum(len(s) for s in steps)} lines")
    print(f"Universe: {universe}")

    # Start bot process
    bot_proc = subprocess.Popen(
        [sys.executable, "-P", "-s", str(bot_path)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )

    try:
        engine = LedgerEngine(universe, steps)
        engine.run(bot_proc)

        # Wait for bot to exit
        bot_proc.wait(timeout=5)

        # Score
        result = score_of(engine.curve, engine.trades)

        print("\n=== BACKTEST RESULTS ===")
        print(f"Final BTC:     {result['final']:,} pBTC ({result['final'] / PBTC_PER_BTC:.6f} BTC)")
        print(f"Score:         {result['score']:,} pBTC ({result['score'] / PBTC_PER_BTC:.6f} BTC)")
        print(f"Drawdown:      {result['drawdown_ppm']:,} ppm ({result['drawdown_ppm'] / 10_000:.2f}%)")
        print(f"Trades:        {result['trades']}")
        print(f"Keep fraction: {result['keep_num']}/{result['keep_den']} = {result['keep_num']/result['keep_den']:.6f}")
        print(f"Equity curve:  {len(engine.curve)} points")

        # Per-asset stats
        per_asset = {}
        for e in engine.log:
            if e["kind"] in ("fill", "close"):
                a = e["asset"]
                if a not in per_asset:
                    per_asset[a] = {"trades": 0, "fees": 0, "buys": 0, "sells": 0}
                if e["kind"] == "fill":
                    per_asset[a]["trades"] += 1
                    per_asset[a]["fees"] += e["fee"]
                    if e["side"] == "buy":
                        per_asset[a]["buys"] += 1
                    else:
                        per_asset[a]["sells"] += 1

        print("\nPer-asset:")
        for a in universe:
            if a in per_asset:
                pa = per_asset[a]
                print(f"  {a}: trades={pa['trades']} (buy={pa['buys']}, sell={pa['sells']}), fees={pa['fees']:,} pBTC")

        return result

    finally:
        bot_proc.terminate()
        stderr = bot_proc.stderr.read().decode()
        if stderr:
            print(f"\nBot stderr:\n{stderr}")

if __name__ == "__main__":
    bot_path = Path(__file__).parent / "main.py"
    dataset_dir = Path("/home/hatch/workspace/makefun/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4-kit/dataset")
    run_backtest(bot_path, dataset_dir)