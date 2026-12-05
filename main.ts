// BTC Ledger Trading Bot: Buy-and-hold with long-term trend protection
// Protocol: agent-fun/btc-ledger/v1
// Strategy:
// 1. Immediate diversified entry: 20% in each asset at step 0 (60% allocated, 40% BTC reserve)
// 2. Long-term trend exit: SMA(96) = 24 hours - only exit on major trend break
// 3. Catastrophic stop-loss: 15% to limit worst-case drawdown
// 4. No re-entry - simple and robust
// 5. Minimum hold 10 steps to avoid early whipsaw

const STEP_MS = 15 * 60_000;
const BUY_PCT = 20;
const SELL_PCT = 100;
const SMA_PERIOD = 96;       // 24 hours for major trend filter
const MIN_HOLD_STEPS = 10;   // minimum steps to hold
const STOP_LOSS_BPS = 1500n; // 15% stop-loss in basis points

const HOLD = { action: 'hold' } as const;

interface AssetState {
  held: boolean;
  entryPrice: bigint | null;
  pending: { side: 'buy' | 'sell'; t: number } | null;
  smaValues: bigint[];
  sma: bigint | null;
  lastFillStep: number;
  holdUntil: number;
  initialized: boolean;
}

const states = new Map<string, AssetState>();

function getState(asset: string): AssetState {
  let s = states.get(asset);
  if (!s) {
    s = { held: false, entryPrice: null, pending: null, smaValues: [], sma: null, lastFillStep: -1, holdUntil: 0, initialized: false };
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

function checkStopLoss(entryPrice: bigint, currentPrice: bigint): boolean {
  if (entryPrice === 0n) return false;
  const dropBps = ((entryPrice - currentPrice) * 10000n) / entryPrice;
  return dropBps > STOP_LOSS_BPS;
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
      state.holdUntil = currentStep + MIN_HOLD_STEPS;
    } else {
      state.entryPrice = null;
      state.holdUntil = 0;
    }
  }
  state.pending = null;

  // Update SMA for trend filter
  state.smaValues.push(price);
  if (state.smaValues.length > SMA_PERIOD) {
    state.smaValues.shift();
  }
  if (state.smaValues.length === SMA_PERIOD) {
    let sum = 0n;
    for (const v of state.smaValues) sum += v;
    state.sma = sum / BigInt(SMA_PERIOD);
  }

  // Immediate entry at step 0 (first candle for this asset)
  if (!state.initialized && !state.held && state.smaValues.length === 1) {
    state.initialized = true;
    state.pending = { side: 'buy', t: candle.t };
    return { action: 'buy', pct: BUY_PCT };
  }

  // If holding, check exit conditions
  if (state.held && state.entryPrice !== null) {
    // Catastrophic stop-loss: always exit if position dropped significantly
    if (checkStopLoss(state.entryPrice, price)) {
      state.pending = { side: 'sell', t: candle.t };
      return { action: 'sell', pct: SELL_PCT };
    }
    // Respect minimum hold period
    if (currentStep < state.holdUntil) {
      return HOLD;
    }
    // Major trend break: price below SMA(96)
    if (state.sma !== null && price < state.sma) {
      state.pending = { side: 'sell', t: candle.t };
      return { action: 'sell', pct: SELL_PCT };
    }
    return HOLD;
  }

  // Not holding - no re-entry (simple buy-and-hold with trend protection)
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