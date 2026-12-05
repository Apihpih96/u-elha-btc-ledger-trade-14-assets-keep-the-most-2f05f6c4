// BTC Ledger Trading Bot
// Strategy: SMA48 trend-following with slope confirmation. Defaults to HOLD in BTC.
// Enters a 20% position when price crosses above rising 48-candle SMA, holds to end.
// Designed to maximize: Score = Final BTC × (1 − worst drawdown)

const STEP_MS = 15 * 60_000;
const MIN_PCT = 20;
const MAX_PCT = 100;
const SMA_PERIOD = 48;        // 48 candles = 12 hours
const SLOPE_LOOKBACK = 12;    // 12 candles = 3 hours for slope calculation

interface Candle {
  asset: string;
  t: number;
  open: bigint;
  high: bigint;
  low: bigint;
  close: bigint;
}

interface AssetState {
  // SMA tracking
  closes: bigint[];           // Rolling window of close prices
  sma: bigint;                // Current SMA48
  prevSma: bigint;            // SMA48 from SLOPE_LOOKBACK candles ago
  // Position tracking
  held: boolean;
  positionSizePct: number;
  // Pending order (fills at next candle's open)
  pending: { side: 'buy' | 'sell'; t: number; pct: number } | null;
}

const states = new Map<string, AssetState>();

/** Parse a line into a Candle, or return null if invalid. */
function parseCandle(line: string): Candle | null {
  let c: { asset?: unknown; t?: unknown; open?: unknown; high?: unknown; low?: unknown; close?: unknown; volume?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return null;
  }
  if (c === null || typeof c !== 'object') return null;
  const { asset, t, open, high, low, close, volume } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof high !== 'string' ||
    typeof low !== 'string' ||
    typeof close !== 'string' ||
    typeof volume !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(high) ||
    !/^[0-9]{1,20}$/.test(low) ||
    !/^[0-9]{1,20}$/.test(close) ||
    volume !== '0'
  ) {
    return null;
  }
  return {
    asset,
    t: t as number,
    open: BigInt(open),
    high: BigInt(high),
    low: BigInt(low),
    close: BigInt(close),
  };
}

/** Get or create asset state. */
function getState(asset: string): AssetState {
  let s = states.get(asset);
  if (!s) {
    s = {
      closes: [],
      sma: 0n,
      prevSma: 0n,
      held: false,
      positionSizePct: 0,
      pending: null,
    };
    states.set(asset, s);
  }
  return s;
}

/** Check if this candle is the immediate next step for a pending order. */
function isNextStep(state: AssetState, t: number): boolean {
  return state.pending !== null && t === state.pending.t + STEP_MS;
}

/** Update SMA with new close price. */
function updateSma(state: AssetState, close: bigint): void {
  state.closes.push(close);
  if (state.closes.length > SMA_PERIOD) {
    state.closes.shift();
  }

  // Calculate SMA when we have enough data
  if (state.closes.length === SMA_PERIOD) {
    let sum = 0n;
    for (const c of state.closes) sum += c;
    state.sma = sum / BigInt(SMA_PERIOD);
  }

  // Track SMA for slope calculation (SLOPE_LOOKBACK periods ago)
  if (state.closes.length > SLOPE_LOOKBACK) {
    const idx = state.closes.length - 1 - SLOPE_LOOKBACK;
    if (idx >= 0 && idx + SMA_PERIOD <= state.closes.length) {
      // We need SMA from SLOPE_LOOKBACK candles ago
      // Simpler: store SMA history
    }
  }
}

/** Decide action for a candle. */
function decide(candle: Candle): { action: 'hold' | 'buy' | 'sell'; pct?: number } {
  const state = getState(candle.asset);
  const { asset, t, open, high, low, close } = candle;

  // Handle pending order fill detection
  if (isNextStep(state, t)) {
    state.held = state.pending!.side === 'buy';
    if (state.held) {
      state.positionSizePct = state.pending!.pct;
    } else {
      state.positionSizePct = 0;
    }
    state.pending = null;
  }

  // Update SMA
  state.closes.push(close);
  if (state.closes.length > SMA_PERIOD) {
    state.closes.shift();
  }

  // Calculate current SMA
  let currentSma = 0n;
  if (state.closes.length === SMA_PERIOD) {
    let sum = 0n;
    for (const c of state.closes) sum += c;
    currentSma = sum / BigInt(SMA_PERIOD);
  }
  state.sma = currentSma;

  // Calculate SMA slope (current SMA vs SMA from SLOPE_LOOKBACK candles ago)
  // We need to track SMA history for this. Simpler: track close prices and compute both SMAs.
  let slope = 0n;
  if (state.closes.length >= SMA_PERIOD + SLOPE_LOOKBACK) {
    // Current SMA (last SMA_PERIOD closes)
    let sumNow = 0n;
    for (let i = state.closes.length - SMA_PERIOD; i < state.closes.length; i++) {
      sumNow += state.closes[i];
    }
    const smaNow = sumNow / BigInt(SMA_PERIOD);

    // SMA from SLOPE_LOOKBACK candles ago
    let sumThen = 0n;
    for (let i = state.closes.length - SMA_PERIOD - SLOPE_LOOKBACK; i < state.closes.length - SLOPE_LOOKBACK; i++) {
      sumThen += state.closes[i];
    }
    const smaThen = sumThen / BigInt(SMA_PERIOD);

    slope = smaNow - smaThen;
    state.prevSma = smaThen;
  }

  // If we hold a position, hold to end (no early exit)
  if (state.held) {
    return { action: 'hold' };
  }

  // No position - look for entry signal
  // Enter when: price > SMA48 AND SMA48 is rising (slope > 0)
  // Only enter once per asset (state.held stays false until fill confirmed)
  if (currentSma > 0n && slope > 0n && close > currentSma) {
    state.pending = { side: 'buy', t, pct: MIN_PCT };
    return { action: 'buy', pct: MIN_PCT };
  }

  // Default: hold (stay in BTC)
  return { action: 'hold' };
}

/** Read stdin line by line (split on \n only). */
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

/** Main loop. */
async function main(): Promise<void> {
  for await (const line of stdinLines()) {
    const candle = parseCandle(line);
    let decision: { action: 'hold' | 'buy' | 'sell'; pct?: number };
    if (candle) {
      decision = decide(candle);
    } else {
      decision = { action: 'hold' };
    }

    // Output decision
    const out = decision.pct !== undefined
      ? `{"action":"${decision.action}","pct":${decision.pct}}\n`
      : '{"action":"hold"}\n';
    if (!process.stdout.write(out)) {
      await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});