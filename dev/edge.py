"""Edge cases: gappy feeds (dropped lines), malformed lines, determinism under both.

The bot must answer exactly one valid decision per line, never crash, and give the
same answers when the same input is repeated.
"""
import json
import os
import random
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import synth  # noqa: E402
from backtest import candle_line, replay  # noqa: E402

BOT = os.path.join(HERE, "..", "main.py")


def feed(lines):
    p = subprocess.Popen(
        [sys.executable, "-P", "-s", BOT],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )
    answers = []
    for line in lines:
        p.stdin.write(line.encode() + b"\n")
        p.stdin.flush()
        ans = p.stdout.readline()
        if not ans:
            raise RuntimeError(f"no answer for line {line[:60]}")
        answers.append(ans.decode().strip())
    p.stdin.close()
    p.wait(timeout=30)
    return answers, p.stderr.read().decode(), p.returncode


def validate(steps, answers, lines):
    assert len(answers) == len(lines), f"{len(answers)} answers for {len(lines)} lines"
    for a in answers:
        obj = json.loads(a)
        if obj.get("action") == "hold":
            assert list(obj.keys()) == ["action"], a
        else:
            assert list(obj.keys()) == ["action", "pct"], a
            assert type(obj["pct"]) is int and 20 <= obj["pct"] <= 100, a
    # replay through the exact engine (answers align with lines that were real candles)
    engine = LedgerEngine_like(steps, answers, lines)
    return engine


def LedgerEngine_like(steps, answers, lines):
    from ledger import LedgerEngine, score_of
    # rebuild the per-line candle sequence the lines came from, then replay decisions in order
    engine = LedgerEngine(synth.UNIVERSE, steps)
    idx = 0
    it = iter(answers)

    def decide(k, cd):
        # the answer for this candle is the one given right after its line
        nonlocal idx
        while idx < len(lines) and lines[idx] != candle_line(cd):
            idx += 1  # skip malformed/dropped-line answers (they were holds)
        idx += 1
        obj = json.loads(next(it, '{"action":"hold"}'))
        return obj

    engine.run(decide)
    return score_of(engine.curve, engine.trades)


def main():
    rng = random.Random(7)
    for name in ("practice", "up", "crash"):
        steps = synth.steps_of(name)
        lines = [candle_line(cd) for step in steps for cd in step]

        # 1. clean run, twice: deterministic
        a1, e1, c1 = feed(lines)
        a2, e2, c2 = feed(lines)
        assert c1 == 0 and c2 == 0, (c1, c2)
        assert a1 == a2, "nondeterministic on clean input"
        sc = LedgerEngine_like(steps, a1, lines)
        print(f"{name}: clean deterministic, score {sc['score']:,} trades {sc['trades']} stderr {len(e1)}B")

        # 2. malformed lines injected: bad JSON, wrong keys, string pct, empty
        bad = ["not json", '{"action":"sell"}', '{"action":"buy","pct":20.5}',
               '{"action":"buy","pct":15}', '{"action":"buy","pct":"20"}', "[]", "{}", ""]
        mixed = []
        n_bad = 0
        for i, ln in enumerate(lines):
            mixed.append(ln)
            if i % 73 == 0:
                mixed.append(rng.choice(bad))
                n_bad += 1
        a3, e3, c3 = feed(mixed)
        assert c3 == 0, c3
        # each malformed line must be answered with a hold and leave state untouched:
        # walk inputs and answers one for one; the candle lines' answers must equal the clean run's
        bad_set = set(bad)
        ok = True
        candle_answers = []
        for ln, ans in zip(mixed, a3):
            if ln in bad_set:
                if ans != '{"action":"hold"}':
                    ok = False
            else:
                candle_answers.append(ans)
        assert ok and candle_answers == a1, "malformed lines changed candle answers"
        print(f"{name}: {n_bad} malformed lines answered with holds, candle answers unchanged, stderr {len(e3)}B")

        # 3. gappy feed: drop 8% of lines at random
        kept = [(i, ln) for i, ln in enumerate(lines) if rng.random() > 0.08]
        a4, e4, c4 = feed([ln for _, ln in kept])
        assert c4 == 0, c4
        sc4 = LedgerEngine_like(steps, a4, [ln for _, ln in kept])
        assert sc4["trades"] >= 1, "no trade in gappy run"
        print(f"{name}: gappy ({len(lines) - len(kept)} dropped) ok, score {sc4['score']:,} trades {sc4['trades']} stderr {len(e4)}B")

    print("ALL EDGE CASES PASSED")


if __name__ == "__main__":
    main()
