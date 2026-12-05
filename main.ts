// BTC Ledger Trading Bot - Simple Robust Trend Following
// Strategy: Like baseline momentum but with better trend filter
// - Buys 20% on confirmed uptrend (price > SMA(24) and rising)
// - Sells 100% on trend break (price < SMA(24))
// - No pyramiding, no dynamic sizing - avoids BTC balance issues
// - Tracks held state per asset via fill detection (timestamp-based)

const STEP_MS = 15 * 60_000;
const BUY_PCT = 20;
const SELL_PCT = 100;
const SMA_PERIOD = 24;  // 6 hours

const HOLD = { action: 'hold' } as const;

interface Candle {
  asset: string;
  t: number;
  o: bigint;
  h: bigint;
  l: bigint;
  c: bigint;
}

interface AssetState {
  held: boolean;
  smaValues: bigint[];
  sma: bigint | null;
  prevSma: bigint | null;
  prevClose: bigint | null;
  pending: { side: 'buy' | 'sell'; t: number } | null;
  initialized: boolean;
}

const states = new Map<string, AssetState>();

function decide(line: string): object {
  let c: Candle | null = null;
  try {
    const parsed = JSON.parse(line);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const { asset, t, open, high, low, close } = parsed;
      if (typeof asset === 'string' && Number.isSafeInteger(t) &&
          typeof open === 'string' && typeof high === 'string' &&
          typeof low === 'string' && typeof close === 'string' &&
          /^[0-9]{1,20}$/.test(open) && /^[0-9]{1,20}$/.test(close)) {
        c = {
          asset,
          t: t as number,
          o: BigInt(open),
          h: BigInt(high),
          l: BigInt(low),
          c: BigInt(close)
        };
      }
    }
  } catch {
    return HOLD;
  }
  if (!c) return HOLD;

  let state = states.get(c.asset);
  if (!state) {
    state = {
      held: false,
      smaValues: [],
      sma: null,
      prevSma: null,
      prevClose: null,
      pending: null,
      initialized: false
    };
    states.set(c.asset, state);
  }

  // Check if previous order filled (timestamp-based)
  if (state.pending !== null && c.t === state.pending.t + STEP_MS) {
    state.held = state.pending.side === 'buy';
  }
  state.pending = null;

  // Update SMA
  state.smaValues.push(c.c);
  if (state.smaValues.length > SMA_PERIOD) {
    state.smaValues.shift();
  }
  if (state.smaValues.length === SMA_PERIOD) {
    state.prevSma = state.sma;
    let sum = 0n;
    for (const v of state.smaValues) sum += v;
    state.sma = sum / BigInt(SMA_PERIOD);
  }

  // Need SMA and previous SMA for trend detection
  if (state.sma === null || state.prevSma === null || state.prevClose === null) {
    state.prevClose = c.c;
    return HOLD;
  }

  const price = c.c;
  const sma = state.sma;
  const prevSma = state.prevSma;
  const prevClose = state.prevClose;
  state.prevClose = price;

  // Trend: price > SMA AND SMA rising
  const uptrend = price > sma && sma > prevSma;
  // Trend break: price < SMA
  const trendBreak = price < sma;

  if (state.held) {
    if (trendBreak) {
      state.pending = { side: 'sell', t: c.t };
      return { action: 'sell', pct: SELL_PCT };
    }
    return HOLD;
  } else {
    if (uptrend) {
      state.pending = { side: 'buy', t: c.t };
      return { action: 'buy', pct: BUY_PCT };
    }
    return HOLD;
  }
}

const encoder = new TextEncoder();
const HOLD_BUF = encoder.encode('{"action":"hold"}\n');

async function* stdinLines(): AsyncGenerator<string> {
  let rest = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  const decision = decide(line);
  const out = decision.action === 'hold' ? HOLD_BUF : encoder.encode(JSON.stringify(decision) + '\n');
  if (!process.stdout.write(out)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}