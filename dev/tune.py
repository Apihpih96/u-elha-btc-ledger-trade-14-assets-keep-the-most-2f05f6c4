"""Parameter sweep for main.py: coordinate descent over one parameter at a time.

Objective: keep the floor of the risk scenarios high (never lose much in chop/crash/gap)
while capturing upside. Weights the practice window (the only real data) heavily.

Each variant runs via subprocess (protocol path) once per scenario.
"""
import itertools
import json
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import synth  # noqa: E402
from backtest import run_bot, replay  # noqa: E402

BOT = os.path.join(HERE, "..", "main.py")
RISK = ["practice", "chop", "crash", "gapcrash", "chop2", "crash2", "gap2"]
UPSIDE = ["up", "mixed", "vshape", "up2", "mixed2", "vshape2"]

STEPS = {}


def get_steps(name):
    if name not in STEPS:
        STEPS[name] = synth.steps_of(name)
    return STEPS[name]


def run_variant(overrides):
    """Run main.py with parameter overrides on all scenarios; return scores dict."""
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
        json.dump(overrides, f)
        pf = f.name
    try:
        scores = {}
        for name in RISK + UPSIDE:
            steps = get_steps(name)
            answers, err, code, _ = run_bot(BOT, steps, args=(pf,))
            if code != 0 or len(answers) != sum(len(s) for s in steps):
                return None
            _, sc = replay(steps, answers)
            if sc["trades"] < 1:
                return None
            scores[name] = sc["score"] / 1e12
        return scores
    finally:
        os.unlink(pf)


def objective(sc):
    floor = min(sc[n] for n in RISK)
    upside = sum(sc[n] for n in UPSIDE) / len(UPSIDE)
    return 0.4 * sc["practice"] + 0.4 * floor + 0.2 * upside


def show(tag, sc):
    obj = objective(sc)
    print(f"  {tag:<44} obj {obj:.4f}  practice {sc['practice']:.4f}  "
          f"chop {sc['chop']:.4f}  crash {sc['crash']:.4f}  gap {sc['gapcrash']:.4f}  "
          f"up {sc['up']:.4f}  mixed {sc['mixed']:.4f}  v {sc['vshape']:.4f}")
    return obj


def main():
    base = {}
    sc = run_variant(base)
    if sc is None:
        print("base variant failed")
        return
    best = show("base " + json.dumps(base), sc)
    best_overrides = dict(base)

    grid = {
        "mom_min": [80, 120, 160, 240],
        "trail": [250, 350, 500, 700],
        "hard_stop": [150, 250, 400],
        "below_slow": [50, 80, 120],
        "cooldown": [6, 10, 16],
        "max_positions": [1, 2, 3],
        "mom_back": [8, 12, 16],
        "fast_above": [10, 20, 40],
        "above_slow": [0, 10, 30],
        "need": [16, 24, 36],
        "pct_buy": [20, 40],
        "fresh_cross": [0, 6, 8, 12, 20],
        "kill_at": [0, 2, 3],
        "kill_loss": [30, 50, 80],
    }
    for rounds in range(2):
        improved = False
        for name, values in grid.items():
            for v in values:
                trial = dict(best_overrides)
                trial[name] = v
                sc = run_variant(trial)
                if sc is None:
                    print(f"  {name}={v}: FAILED")
                    continue
                obj = show(f"{name}={v}", sc)
                if obj > best + 1e-9:
                    best, best_overrides, improved = obj, trial, True
        print(f"round {rounds}: best obj {best:.4f}  {json.dumps(best_overrides)}")
        if not improved:
            break
    print("\nBEST:", json.dumps(best_overrides), "obj", f"{best:.4f}")


if __name__ == "__main__":
    main()
