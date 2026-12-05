"""Analyse the practice window: BTC-quoted returns, autocorrelation, trend runs, vol structure."""
import json
import math
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from ledger import load_dataset  # noqa: E402

CANDLES = os.environ.get("CANDLES", "/tmp/candles-dev")


def main():
    steps = load_dataset(CANDLES)
    print(f"steps: {len(steps)}, lines: {sum(len(s) for s in steps)}")
    for asset in ("ETH", "SOL", "RAY"):
        series = [next(cd for cd in step if cd.asset == asset) for step in steps if any(cd.asset == asset for cd in step)]
        o = [cd.o for cd in series]
        c = [cd.c for cd in series]
        # per-step simple return in basis points, from open of this candle to close of this candle
        rets = []
        for i in range(len(series)):
            rets.append((c[i] - o[i]) / o[i])
        # close-to-close
        cc = []
        for i in range(1, len(series)):
            cc.append((c[i] - c[i - 1]) / c[i - 1])
        n = len(rets)
        mu = sum(rets) / n
        var = sum((r - mu) ** 2 for r in rets) / n
        sd = math.sqrt(var)
        up = sum(1 for r in rets if r > 0)
        print(f"\n{asset}: n={n}")
        print(f"  open->close rets: mean {mu*1e4:+.1f} bps, sd {sd*1e4:.1f} bps, min {min(rets)*1e4:.0f}, max {max(rets)*1e4:+.0f}, up-candles {up}/{n} ({100*up/n:.0f}%)")
        print(f"  close->close: mean {sum(cc)/len(cc)*1e4:+.1f} bps, sd {math.sqrt(sum((r-sum(cc)/len(cc))**2 for r in cc)/len(cc))*1e4:.1f} bps")
        # autocorrelation of close-to-close returns at lags 1..6
        for lag in (1, 2, 3, 6):
            xs = cc[:-lag]
            ys = cc[lag:]
            mx, my = sum(xs) / len(xs), sum(ys) / len(ys)
            cov = sum((a - mx) * (b - my) for a, b in zip(xs, ys))
            vx = sum((a - mx) ** 2 for a in xs)
            vy = sum((b - my) ** 2 for b in ys)
            ac = cov / math.sqrt(vx * vy) if vx > 0 and vy > 0 else 0.0
            print(f"  ac lag{lag}: {ac:+.3f}", end="")
        print()
        # open->next open (the tradeable round trip: buy fills at next open)
        on = []
        for i in range(1, len(series)):
            on.append((o[i] - c[i - 1]) / c[i - 1])
        mu2 = sum(on) / len(on)
        sd2 = math.sqrt(sum((r - mu2) ** 2 for r in on) / len(on))
        print(f"  close->next open (fill move): mean {mu2*1e4:+.2f} bps, sd {sd2*1e4:.1f} bps, mean|.| {sum(abs(r) for r in on)/len(on)*1e4:.1f} bps")
        # run lengths of up/down close-to-close
        runs = []
        cur = 0
        sign = 0
        for r in cc:
            s = 1 if r > 0 else -1
            if s == sign:
                cur += 1
            else:
                if cur:
                    runs.append(cur)
                sign, cur = s, 1
        if cur:
            runs.append(cur)
        if runs:
            runs.sort()
            print(f"  runs: max {runs[-1]}, median {runs[len(runs)//2]}, mean {sum(runs)/len(runs):.1f}")
        # whole-window move
        print(f"  window move: {100*(c[-1]/series[0].o-1):+.2f}%  (start o={series[0].o}, end c={c[-1]})")
        # largest 1-step and 4-step drops/spikes
        worst = min(rets)
        best = max(rets)
        print(f"  worst single candle {worst*100:+.2f}%, best {best*100:+.2f}%")
    # cross-asset correlation of close->close returns
    print("\ncross-asset correlation (close-to-close):")
    series = {}
    for asset in ("ETH", "SOL", "RAY"):
        series[asset] = [cd.c for step in steps if any(cd.asset == asset for cd in step) for cd in step if cd.asset == asset]
    for a in ("ETH", "SOL", "RAY"):
        for b in ("ETH", "SOL", "RAY"):
            if a >= b:
                continue
            ra = [(series[a][i] - series[a][i - 1]) / series[a][i - 1] for i in range(1, len(series[a]))]
            rb = [(series[b][i] - series[b][i - 1]) / series[b][i - 1] for i in range(1, len(series[b]))]
            n = min(len(ra), len(rb))
            ra, rb = ra[:n], rb[:n]
            ma, mb = sum(ra) / n, sum(rb) / n
            cov = sum((x - ma) * (y - mb) for x, y in zip(ra, rb))
            vx = sum((x - ma) ** 2 for x in ra)
            vy = sum((y - mb) ** 2 for y in rb)
            print(f"  {a}/{b}: {cov/math.sqrt(vx*vy):+.3f}")
    # gaps: steps with missing lines
    per_step = {}
    for k, step in enumerate(steps):
        per_step[k] = tuple(cd.asset for cd in step)
    full = sum(1 for v in per_step.values() if v == ("ETH", "SOL", "RAY"))
    print(f"\nfull steps: {full}/{len(steps)}")


if __name__ == "__main__":
    main()
