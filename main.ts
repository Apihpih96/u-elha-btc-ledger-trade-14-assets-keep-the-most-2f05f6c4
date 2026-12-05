// BTC Ledger Trading Bot: SMA Crossover Trend Following
// Protocol: agent-fun/btc-ledger/v1
// Strategy:
// - Uses SMA(12) = 3 hours as trend filter
// - Enters 20% on golden cross (price crosses above SMA)
// - Exits 100% on death cross (price crosses below SMA)
// - Immediate diversified entry at step 0 (20% each asset)
// - Minimum hold 3 steps to avoid whipsaw
// - Cooldown 5 steps after fill

const STEP_MS = 15 * 60_000;
const BUY_PCT = 20;
const SELL_PCT = 100;
const SMA_PERIOD = 12;       // 3 hours
const MIN_HOLD_STEPS = 3;
const COOLDOWN_STEPS = 5;
const IMMEDIATE_ENTRY = true;  // Enter 20% each at step 0

const HOLD = { action: 'hold' } as const;

interface AssetState {
  held: boolean;
  entryPrice: bigint | null;
  pending: { side: 'buy' | 'sell'; t: number } | null;
  smaValues: bigint[];
  sma: bigint | null;
  prevPrice: bigint | null;
  prevSma: bigint | null;
  lastFillStep: number;
  cooldownUntil: number;
  holdUntil: number;
  initialized: boolean;
}

const states = new Map<string, AssetState>();

function getState(asset: string): AssetState {
  let s = states.get(asset);
  if (!s) {
    s = { held: false, entryPrice: null, pending: null, smaValues: [], sma: null, prevPrice: null, prevSma: null, lastFillStep: -1, cooldownUntil: 0, holdUntil: 0, initialized: false };
    states.set(asset, s);
  }
  return s;
}

function parseLine(line: string): { asset: string; t: number; open: bigint; high: bigint; low: bigint; close: bigint } | null {
  try {
    const c = JSON.parse(line);
    if (c === null || typeof c !== 'object' || Array.isArray(c)) return null;
    const { asset, t, open, high, low, close } = c;
    if (typeof asset !== 'string' || !Number.isSafeInteger(t)) return null;
    if (typeof open !== 'string' || typeof high !== 'string' || typeof low !== 'string' || typeof close !== 'string') return null;
    if (!/^[0-9]{1,20}$/.test(open) || !/^[0-9]{1,20}$/.test(high) || !/^[0-9]{1,20}$/.test(low) || !/^[0-9]{1,20}$/.test(close)) return null;
    return { asset, t, open: BigInt(open), high: BigInt(high), low: BigInt(low), close: BigInt(close) };
  } catch {
    return null;
  }
}

function decide(candle: ReturnType<typeof parseLine>, currentStep: number): object {
  if (!candle) return HOLD;
  const state = getState(candle.asset);
  const price = candle.close;

  // Check if pending order filled at this candle's open
  if (state.pending !== null && candle.t === state.pending.t + STEP_MS) {
    state.held = state.pending.side === 'buy';
    if (state.held) {
      state.entryPrice = candle.open;
      state.lastFillStep = currentStep;
      state.cooldownUntil = currentStep + COOLDOWN_STEPS;
      state.holdUntil = currentStep + MIN_HOLD_STEPS;
    } else {
      state.entryPrice = null;
      state.cooldownUntil = currentStep + COOLDOWN_STEPS;
      state.holdUntil = 0;
    }
  }
  state.pending = null;

  // Update SMA
  state.smaValues.push(price);
  if (state.smaValues.length > SMA_PERIOD) {
    state.smaValues.shift();
  }
  if (state.smaValues.length === SMA_PERIOD) {
    state.prevSma = state.sma;
    let sum = 0n;
    for (const v of state.smaValues) sum += v;
    state.sma = sum / BigInt(SMA_PERIOD);
  }

  // Immediate entry at step 0 (first candle for this asset)
  if (IMMEDIATE_ENTRY && !state.initialized && !state.held && state.smaValues.length === 1) {
    state.initialized = true;
    state.pending = { side: 'buy', t: candle.t };
    return { action: 'buy', pct: BUY_PCT };
  }

  // Need SMA for crossover detection
  if (state.sma === null || state.prevSma === null || state.prevPrice === null) {
    state.prevPrice = price;
    return HOLD;
  }

  const sma = state.sma;
  const prevSma = state.prevSma;
  const prevPrice = state.prevPrice;
  state.prevPrice = price;

  // Golden cross: price was below SMA, now above
  const goldenCross = prevPrice <= prevSma && price > sma;
  // Death cross: price was above SMA, now below
  const deathCross = prevPrice >= prevSma && price < sma;

  if (state.held) {
    // Respect minimum hold period
    if (currentStep < state.holdUntil) {
      return HOLD;
    }
    // Exit on death cross
    if (deathCross) {
      state.pending = { side: 'sell', t: candle.t };
      return { action: 'sell', pct: SELL_PCT };
    }
    return HOLD;
  }

  // Not holding - check entry conditions
  if (currentStep < state.cooldownUntil) {
    return HOLD;
  }

  // Enter on golden cross
  if (goldenCross) {
    state.pending = { side: 'buy', t: candle.t };
    return { action: 'buy', pct: BUY_PCT };
  }

  return HOLD;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

// Track global step index
let globalStep = 0;
let lastStepTime = -1;

for await (const line of stdinLines()) {
  const candle = parseLine(line);
  if (candle) {
    // Detect step boundaries: each step sends ETH, SOL, RAY in order
    // We increment step when we see ETH (first asset in universe)
    if (candle.asset === 'ETH' && candle.t !== lastStepTime) {
      globalStep++;
      lastStepTime = candle.t;
    }
  }
  const decision = candle ? decide(candle, globalStep) : HOLD;
  if (!process.stdout.write(`${JSON.stringify(decision)}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}