// BTC Ledger Trading Bot v5: Slightly more aggressive trend-following
// Based on v1 (score 1.0086) with relaxed parameters for more trades

const STEP_MS = 15 * 60_000;
const BUY_PCT = 20;           // minimum allowed — conservative sizing
const SELL_PCT = 100;         // full exit on signal
const TREND_LOOKBACK = 5;     // reduced from 6
const MIN_CONVICTION = 4;     // reduced from 5 (4/5 up-candles to buy)
const COOLDOWN_STEPS = 3;     // reduced from 5
const MIN_HOLD_STEPS = 2;     // reduced from 3
const STOP_LOSS_BPS = 800n;   // reduced from 12% to 8%
const TRAILING_STOP_BPS = 1000n; // 10% trailing stop (activated after profit)

const HOLD = { action: 'hold' } as const;

interface AssetState {
  held: boolean;
  entryPrice: bigint | null;
  pending: { side: 'buy' | 'sell'; t: number } | null;
  closes: bigint[];
  lastFillStep: number;
  cooldownUntil: number;
  holdUntil: number;
  highestClose: bigint | null; // for trailing stop
  trailingActive: boolean;     // trailing stop activated after 2% profit
}

interface CandleLine {
  asset: string;
  t: number;
  open: bigint;
  high: bigint;
  low: bigint;
  close: bigint;
}

const states = new Map<string, AssetState>();

function getState(asset: string): AssetState {
  let s = states.get(asset);
  if (!s) {
    s = { held: false, entryPrice: null, pending: null, closes: [], lastFillStep: -1, cooldownUntil: 0, holdUntil: 0, highestClose: null, trailingActive: false };
    states.set(asset, s);
  }
  return s;
}

function parseLine(line: string): CandleLine | null {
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

function isUptrend(closes: bigint[]): boolean {
  if (closes.length < TREND_LOOKBACK) return false;
  const recent = closes.slice(-TREND_LOOKBACK);
  let upCount = 0;
  for (let i = 1; i < recent.length; i++) {
    if (recent[i] > recent[i - 1]) upCount++;
  }
  return upCount >= MIN_CONVICTION;
}

function isDowntrend(closes: bigint[]): boolean {
  if (closes.length < TREND_LOOKBACK) return false;
  const recent = closes.slice(-TREND_LOOKBACK);
  let downCount = 0;
  for (let i = 1; i < recent.length; i++) {
    if (recent[i] < recent[i - 1]) downCount++;
  }
  return downCount >= MIN_CONVICTION;
}

function checkStopLoss(entryPrice: bigint, currentPrice: bigint): boolean {
  if (entryPrice === 0n) return false;
  const dropBps = ((entryPrice - currentPrice) * 10000n) / entryPrice;
  return dropBps > STOP_LOSS_BPS;
}

function checkTrailingStop(state: AssetState, currentPrice: bigint): boolean {
  if (!state.trailingActive || state.highestClose === null) return false;
  const dropBps = ((state.highestClose - currentPrice) * 10000n) / state.highestClose;
  return dropBps > TRAILING_STOP_BPS;
}

function updateTrailingStop(state: AssetState, currentPrice: bigint): void {
  if (!state.held || state.entryPrice === null) return;
  // Activate trailing stop after 2% profit
  const profitBps = ((currentPrice - state.entryPrice) * 10000n) / state.entryPrice;
  if (profitBps >= 200n) { // 2% profit
    state.trailingActive = true;
  }
  if (state.trailingActive) {
    if (state.highestClose === null || currentPrice > state.highestClose) {
      state.highestClose = currentPrice;
    }
  }
}

function decide(candle: CandleLine, currentStep: number): object {
  const state = getState(candle.asset);

  // Check if pending order filled at this candle's open
  if (state.pending !== null && candle.t === state.pending.t + STEP_MS) {
    state.held = state.pending.side === 'buy';
    if (state.held) {
      state.entryPrice = candle.open;
      state.highestClose = candle.close;
      state.trailingActive = false;
      state.lastFillStep = currentStep;
      state.cooldownUntil = currentStep + COOLDOWN_STEPS;
      state.holdUntil = currentStep + MIN_HOLD_STEPS;
    } else {
      state.entryPrice = null;
      state.highestClose = null;
      state.trailingActive = false;
      state.cooldownUntil = currentStep + COOLDOWN_STEPS;
      state.holdUntil = 0;
    }
  }
  state.pending = null;

  // Record close for trend analysis
  state.closes.push(candle.close);
  if (state.closes.length > TREND_LOOKBACK + 2) {
    state.closes.shift();
  }

  // If holding, check exit conditions
  if (state.held && state.entryPrice !== null) {
    // Update trailing stop
    updateTrailingStop(state, candle.close);

    // Stop-loss: always exit if position dropped significantly (overrides min hold)
    if (checkStopLoss(state.entryPrice, candle.close)) {
      state.pending = { side: 'sell', t: candle.t };
      return { action: 'sell', pct: SELL_PCT };
    }

    // Trailing stop (overrides min hold)
    if (checkTrailingStop(state, candle.close)) {
      state.pending = { side: 'sell', t: candle.t };
      return { action: 'sell', pct: SELL_PCT };
    }

    // Respect minimum hold period
    if (currentStep < state.holdUntil) {
      return HOLD;
    }

    // Trend reversal: confirmed downtrend
    if (isDowntrend(state.closes)) {
      state.pending = { side: 'sell', t: candle.t };
      return { action: 'sell', pct: SELL_PCT };
    }
    return HOLD;
  }

  // Not holding — check entry conditions (respect cooldown)
  if (currentStep < state.cooldownUntil) {
    return HOLD;
  }

  // Buy only on confirmed uptrend
  if (isUptrend(state.closes)) {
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