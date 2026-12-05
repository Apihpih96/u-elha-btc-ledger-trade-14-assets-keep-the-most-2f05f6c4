"""Debug: run one scenario and print every fill and the equity curve's worst points."""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import synth  # noqa: E402
from backtest import run_bot, replay  # noqa: E402

name = sys.argv[1] if len(sys.argv) > 1 else "chop"
pf = sys.argv[2] if len(sys.argv) > 2 else None
steps = synth.steps_of(name)
answers, err, code, _ = run_bot(os.path.join(HERE, "..", "main.py"), steps, args=(pf,) if pf else ())
engine, sc = replay(steps, answers)
print(f"score {sc['score']:,}  final {sc['final']:,}  dd {sc['drawdown_ppm']} ppm  trades {sc['trades']}")
spend = {}
for ev in engine.log:
    if ev["kind"] == "fill":
        if ev["side"] == "buy":
            spend[ev["asset"]] = ev["btc"]
            print(f"  step {ev['step']:3d} {ev['asset']:<4} BUY  fill@{ev['price']:>12,} spend {ev['btc']:>12,} qty {ev['qty']:>12,}")
        else:
            pnl = ev["btc"] - spend.get(ev["asset"], 0)
            print(f"  step {ev['step']:3d} {ev['asset']:<4} SELL fill@{ev['price']:>12,} got   {ev['btc']:>12,}  pnl {pnl:+,}  ({1000*pnl/max(1,spend.get(ev['asset'],1))/10:.2f}%)")
# equity curve lows
curve = engine.curve
peak = curve[0]
worst = []
for i, e in enumerate(curve):
    if e > peak:
        peak = e
    worst.append((peak - e) / peak)
top = sorted(range(len(worst)), key=lambda i: -worst[i])[:5]
print("  worst curve points (step, dd):", [(i, f"{worst[i]*100:.2f}%") for i in top])
