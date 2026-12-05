"""Backtest a bot file against scenario steps through the real protocol path.

Spawns `python3 -P -s <bot>` exactly as the grader does, feeds candle lines
(strings, in universe order), reads one answer per line, replays the answers
through the exact engine replica (dev/ledger.py) and reports score, final BTC,
worst drawdown, trades and rejections. Runs the bot twice per scenario and
checks the answers match byte for byte (the harness's determinism rule).
"""
import argparse
import json
import os
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from ledger import LedgerEngine, score_of  # noqa: E402
import synth  # noqa: E402


def candle_line(cd):
    return json.dumps({
        "asset": cd.asset, "t": cd.t,
        "open": str(cd.o), "high": str(cd.h), "low": str(cd.l),
        "close": str(cd.c), "volume": "0",
    }, separators=(",", ":"))


def run_bot(bot, steps, timeout=120, args=()):
    """Feed steps to the bot; return (answers, stderr, exit_code, elapsed)."""
    p = subprocess.Popen(
        [sys.executable, "-P", "-s", bot, *args],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )
    answers = []
    t0 = time.time()
    try:
        for step in steps:
            for cd in step:
                p.stdin.write((candle_line(cd) + "\n").encode())
                p.stdin.flush()
                ans = p.stdout.readline()
                if not ans:
                    raise RuntimeError(f"bot produced no answer for {cd.asset}@{cd.t}")
                answers.append(ans.decode("utf-8").strip())
        p.stdin.close()
        p.wait(timeout=timeout)
    finally:
        err = p.stderr.read().decode("utf-8", errors="replace")
        try:
            p.kill()
        except Exception:
            pass
    return answers, err, p.returncode, time.time() - t0


def replay(steps, answers):
    """Replay recorded answers through the exact engine replica."""
    engine = LedgerEngine(synth.UNIVERSE, steps)
    it = iter(answers)

    def decide(k, cd):
        line = next(it)
        obj = json.loads(line)
        # strict self-check of the bot's format: keys exactly action(+pct), no extras
        if obj.get("action") == "hold":
            assert set(obj.keys()) == {"action"}, obj
        else:
            assert set(obj.keys()) == {"action", "pct"}, obj
            assert type(obj["pct"]) is int and 20 <= obj["pct"] <= 100, obj
        return obj

    engine.run(decide)
    return engine, score_of(engine.curve, engine.trades)


def summarize(name, steps, answers, err, code, elapsed):
    engine, sc = replay(steps, answers)
    kinds = {}
    for ev in engine.log:
        key = ev["kind"] + (":" + ev.get("reason", "") if ev["kind"] == "rejected" else "")
        kinds[key] = kinds.get(key, 0) + 1
    sides = {}
    for ev in engine.log:
        if ev["kind"] == "fill":
            sides[ev["side"]] = sides.get(ev["side"], 0) + 1
    print(f"  {name}: score {sc['score']:,}  final {sc['final']:,}  dd {sc['drawdown_ppm']} ppm  "
          f"trades {sc['trades']}  fills {sides}  rejects {kinds.get('rejected', 0)} {dict((k, v) for k, v in kinds.items() if k.startswith('rejected'))}  "
          f"rc={code}  {elapsed:.1f}s  stderr {len(err)}B")
    return sc


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--bot", required=True)
    ap.add_argument("--scenarios", default="practice,up,chop,crash,mixed,vshape,gapcrash")
    ap.add_argument("--repeat", type=int, default=2)
    args = ap.parse_args()

    results = {}
    for name in args.scenarios.split(","):
        name = name.strip()
        steps = synth.steps_of(name)
        all_answers = []
        for r in range(args.repeat):
            answers, err, code, elapsed = run_bot(args.bot, steps)
            if code != 0:
                print(f"  {name}: RUN FAILED rc={code}\n    stderr: {err[:2000]}")
                break
            all_answers.append(answers)
            sc = summarize(name, steps, answers, err, code, elapsed)
            results[name] = sc
        if len(all_answers) == args.repeat and any(a != all_answers[0] for a in all_answers):
            print(f"  {name}: NON-DETERMINISTIC ANSWERS")
            results[name] = None
    print("\nsummary:")
    ok = all(v is not None and v["trades"] >= 1 for v in results.values())
    for name, sc in results.items():
        if sc is None:
            print(f"  {name}: FAILED/NONDETERMINISTIC")
        else:
            print(f"  {name}: score {sc['score']:,}  final {sc['final']:,}  dd {sc['drawdown_ppm']} ppm  trades {sc['trades']}")
    print(f"  eligible everywhere (>=1 filled trade): {ok}")


if __name__ == "__main__":
    main()
