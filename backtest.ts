// Local backtest harness for BTC Ledger bot
// Loads practice dataset, runs bot decisions through the exact ledger engine logic

import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';

const PBTC_PER_BTC = 10n ** 12n;
const START_PBTC = PBTC_PER_BTC;
const QTY_PER_UNIT = 10n ** 12n;
const FEE_BPS = 30n;
const BPS = 10_000n;
const MIN_TRADE_PCT = 20;
const MAX_TRADE_PCT = 100;
const STEP_MS = 15 * 60_000;

interface LedgerCandle {
  asset: string;
  t: number;
  o: bigint;
  h: bigint;
  l: bigint;
  c: bigint;
  v: bigint;
}

interface QuoteCandle {
  t: number;
  o: bigint;
  h: bigint;
  l: bigint;
  c: bigint;
  v: bigint;
}

interface UsdCandleInput {
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
}

const value = (qty: bigint, price: bigint): bigint => (qty * price) / QTY_PER_UNIT;
const afterFee = (x: bigint): bigint => (x * (BPS - FEE_BPS)) / BPS;

const max = (...xs: bigint[]): bigint => xs.reduce((a, b) => (b > a ? b : a));
const min = (...xs: bigint[]): bigint => xs.reduce((a, b) => (b < a ? b : a));

function btcQuotedCandle(asset: string, a: QuoteCandle, btc: QuoteCandle): LedgerCandle {
  const o = (a.o * PBTC_PER_BTC) / btc.o;
  const c = (a.c * PBTC_PER_BTC) / btc.c;
  return {
    asset,
    t: a.t,
    o,
    h: max(o, c, (a.h * PBTC_PER_BTC) / btc.l),
    l: min(o, c, (a.l * PBTC_PER_BTC) / btc.h),
    c,
    v: (a.v * PBTC_PER_BTC) / btc.c,
  };
}

function quoteCandleOf(line: UsdCandleInput): QuoteCandle {
  return { t: line.t, o: BigInt(line.o), h: BigInt(line.h), l: BigInt(line.l), c: BigInt(line.c), v: 0n };
}

function byClose(what: string, candles: readonly QuoteCandle[], windowStart: number, windowEnd: number): Map<number, QuoteCandle> {
  const out = new Map<number, QuoteCandle>();
  for (const cd of candles) {
    if (!Number.isSafeInteger(cd.t) || cd.t <= windowStart || cd.t > windowEnd || (cd.t - windowStart) % STEP_MS !== 0) {
      throw new Error(`${what}'s candle closing at ${cd.t} is not a 15-minute close of the window`);
    }
    if (out.has(cd.t)) throw new Error(`${what} has two candles closing at ${cd.t}`);
    out.set(cd.t, cd);
  }
  return out;
}

function ledgerStepsOf(universe: readonly string[], btc: readonly QuoteCandle[], assets: ReadonlyMap<string, readonly QuoteCandle[]>, windowStart: number, windowEnd: number, steps: number): LedgerCandle[][] {
  if (!Number.isSafeInteger(steps) || steps < 1 || windowEnd - windowStart !== steps * STEP_MS) {
    throw new Error(`the window (${windowStart}, ${windowEnd}] is not ${steps} 15-minute steps`);
  }
  const btcAt = byClose('BTC', btc, windowStart, windowEnd);
  const assetAt = universe.map((asset) => {
    const series = assets.get(asset);
    if (series === undefined) throw new Error(`the window carries no candles of ${asset}`);
    return [asset, byClose(asset, series, windowStart, windowEnd)] as const;
  });
  const result: LedgerCandle[][] = [];
  for (let k = 0; k < steps; k++) {
    const t = windowStart + (k + 1) * STEP_MS;
    const b = btcAt.get(t);
    const step: LedgerCandle[] = [];
    if (b !== undefined) {
      for (const [asset, at] of assetAt) {
        const a = at.get(t);
        if (a !== undefined) step.push(btcQuotedCandle(asset, a, b));
      }
    }
    result.push(step);
  }
  return result;
}

async function loadCandles(filePath: string): Promise<QuoteCandle[]> {
  const candles: QuoteCandle[] = [];
  const stream = createReadStream(filePath).pipe(createGunzip());
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of rl) {
    if (line.trim()) {
      try {
        const parsed = JSON.parse(line);
        candles.push(quoteCandleOf(parsed));
      } catch {
        // skip malformed
      }
    }
  }
  return candles;
}

// Bot decision logic (mirrors main.ts)
interface AssetState {
  held: boolean;
  entryPrice: bigint | null;
  pending: { side: 'buy' | 'sell'; t: number } | null;
  closes: bigint[];
  lastFillStep: number;
  cooldownUntil: number;
  holdUntil: number;
}

const BUY_PCT = 20;
const SELL_PCT = 100;
const TREND_LOOKBACK = 6;
const MIN_CONVICTION = 5;
const COOLDOWN_STEPS = 5;
const MIN_HOLD_STEPS = 3;
const STOP_LOSS_BPS = 1200n;

const states = new Map<string, AssetState>();

function getState(asset: string): AssetState {
  let s = states.get(asset);
  if (!s) {
    s = { held: false, entryPrice: null, pending: null, closes: [], lastFillStep: -1, cooldownUntil: 0, holdUntil: 0 };
    states.set(asset, s);
  }
  return s;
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

type Decision = { action: 'hold' } | { action: 'buy' | 'sell'; pct: number };

function decide(candle: LedgerCandle, currentStep: number): Decision {
  const state = getState(candle.asset);

  // Check if pending order filled
  if (state.pending !== null && candle.t === state.pending.t + STEP_MS) {
    state.held = state.pending.side === 'buy';
    if (state.held) {
      state.entryPrice = candle.o;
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

  // Record close
  state.closes.push(candle.c);
  if (state.closes.length > TREND_LOOKBACK + 2) {
    state.closes.shift();
  }

  // Exit logic if holding
  if (state.held && state.entryPrice !== null) {
    // Stop-loss: always exit if position dropped significantly (overrides min hold)
    if (checkStopLoss(state.entryPrice, candle.c)) {
      state.pending = { side: 'sell', t: candle.t };
      return { action: 'sell', pct: SELL_PCT };
    }
    // Respect minimum hold period
    if (currentStep < state.holdUntil) {
      return { action: 'hold' };
    }
    // Trend reversal: confirmed downtrend
    if (isDowntrend(state.closes)) {
      state.pending = { side: 'sell', t: candle.t };
      return { action: 'sell', pct: SELL_PCT };
    }
    return { action: 'hold' };
  }

  // Entry logic if not holding (respect cooldown)
  if (currentStep < state.cooldownUntil) {
    return { action: 'hold' };
  }

  // Buy only on strong confirmed uptrend
  if (isUptrend(state.closes)) {
    state.pending = { side: 'buy', t: candle.t };
    return { action: 'buy', pct: BUY_PCT };
  }

  return { action: 'hold' };
}

// Ledger Engine
interface Pending {
  asset: string;
  side: 'buy' | 'sell';
  amount: bigint;
  step: number;
}

interface LedgerEvent {
  step: number;
  asset: string;
  kind: 'hold' | 'rejected' | 'fill' | 'close';
  reason?: string;
  side?: 'buy' | 'sell';
  price?: bigint;
  qty?: bigint;
  btc?: bigint;
  fee?: bigint;
  decided?: number;
}

class LedgerEngine {
  readonly universe: readonly string[];
  readonly steps: readonly (readonly LedgerCandle[])[];
  btc = START_PBTC;
  readonly qty = new Map<string, bigint>();
  readonly latest = new Map<string, bigint>();
  readonly log: LedgerEvent[] = [];
  readonly curve: bigint[] = [START_PBTC];
  trades = 0;
  private pending: Pending[] = [];

  constructor(universe: readonly string[], steps: readonly (readonly LedgerCandle[])[]) {
    this.universe = universe;
    this.steps = steps;
    for (const a of universe) this.qty.set(a, 0n);
  }

  equity(): bigint {
    let e = this.btc;
    for (const [a, q] of this.qty) if (q > 0n) e += value(q, this.latest.get(a)!);
    return e;
  }

  run(decide: (step: number, candle: LedgerCandle) => Decision): void {
    const last = this.steps.length - 1;
    this.steps.forEach((step, k) => {
      this.fill(k, step);
      for (const cd of step) {
        this.latest.set(cd.asset, cd.c);
        this.decideOne(k, cd, decide(k, cd), k === last);
      }
      this.curve.push(this.equity());
    });
    for (const p of this.pending) this.log.push({ step: last, asset: p.asset, kind: 'rejected', reason: 'after_end' });
    this.pending = [];
    for (const a of this.universe) {
      const q = this.qty.get(a)!;
      if (q === 0n) continue;
      const price = this.latest.get(a)!;
      const gross = value(q, price);
      const btc = afterFee(gross);
      this.btc += btc;
      this.qty.set(a, 0n);
      this.log.push({ step: last, asset: a, kind: 'close', price, qty: q, btc, fee: gross - btc });
    }
    this.curve.push(this.btc);
  }

  private decideOne(k: number, cd: LedgerCandle, d: Decision, isLast: boolean): void {
    if (d.action === 'hold') return void this.log.push({ step: k, asset: cd.asset, kind: 'hold' });
    if (isLast) return void this.log.push({ step: k, asset: cd.asset, kind: 'rejected', reason: 'after_end' });
    const want = (this.equity() * BigInt(d.pct)) / 100n;
    if (d.action === 'buy') {
      const waiting = this.pending.reduce((s, p) => (p.side === 'buy' ? s + p.amount : s), 0n);
      if (want > this.btc - waiting) return void this.log.push({ step: k, asset: cd.asset, kind: 'rejected', reason: 'insufficient_btc' });
      this.pending.push({ asset: cd.asset, side: 'buy', amount: want, step: k });
      return;
    }
    const selling = this.pending.reduce((s, p) => (p.side === 'sell' && p.asset === cd.asset ? s + p.amount : s), 0n);
    const left = this.qty.get(cd.asset)! - selling;
    if (left <= 0n) return void this.log.push({ step: k, asset: cd.asset, kind: 'rejected', reason: 'no_position' });
    const q = (want * QTY_PER_UNIT) / cd.c;
    if (q === 0n) return void this.log.push({ step: k, asset: cd.asset, kind: 'rejected', reason: 'zero_qty' });
    this.pending.push({ asset: cd.asset, side: 'sell', amount: q >= left ? left : q, step: k });
  }

  private fill(k: number, step: readonly LedgerCandle[]): void {
    const opens = new Map(step.map((cd) => [cd.asset, cd.o]));
    for (const p of this.pending) {
      const open = opens.get(p.asset);
      if (open === undefined) {
        this.log.push({ step: k, asset: p.asset, kind: 'rejected', reason: 'no_candle' });
        continue;
      }
      if (p.side === 'buy') {
        const q = (afterFee(p.amount) * QTY_PER_UNIT) / open;
        if (q === 0n) {
          this.log.push({ step: k, asset: p.asset, kind: 'rejected', reason: 'zero_qty' });
          continue;
        }
        this.btc -= p.amount;
        this.qty.set(p.asset, this.qty.get(p.asset)! + q);
        this.log.push({ step: k, asset: p.asset, kind: 'fill', side: 'buy', price: open, qty: q, btc: p.amount, fee: p.amount - afterFee(p.amount), decided: p.step });
      } else {
        const gross = value(p.amount, open);
        const btc = afterFee(gross);
        this.btc += btc;
        this.qty.set(p.asset, this.qty.get(p.asset)! - p.amount);
        this.log.push({ step: k, asset: p.asset, kind: 'fill', side: 'sell', price: open, qty: p.amount, btc, fee: gross - btc, decided: p.step });
      }
      this.trades += 1;
    }
    this.pending = [];
  }
}

function scoreOf(curve: readonly bigint[], trades: number) {
  if (curve.length < 2) throw new Error('curve too short');
  let peak = curve[0]!;
  if (peak <= 0n) throw new Error('curve starts at or below 0');
  let num = 1n;
  let den = 1n;
  for (const e of curve) {
    if (e < 0n) throw new Error('equity below 0');
    if (e > peak) peak = e;
    if (e * den < num * peak) {
      num = e;
      den = peak;
    }
  }
  const final = curve[curve.length - 1]!;
  const score = (final * num) / den;
  const drawdown_ppm = Number(((den - num) * 1_000_000n) / den);
  return { final, keep_num: num, keep_den: den, score, drawdown_ppm, trades };
}

async function main() {
  const kitDir = '/home/hatch/workspace/makefun/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4-kit';
  const datasetDir = join(kitDir, 'dataset');

  // Load manifest
  const manifest = JSON.parse(await readFile(join(datasetDir, 'manifest.json'), 'utf8'));
  const universe = manifest.universe as string[];
  const window = manifest.window as { start_ms: number; end_ms: number; steps: number };

  console.log(`Loading practice dataset: ${window.steps} steps, universe: ${universe.join(', ')}`);

  // Load candles
  const btcCandles = await loadCandles(join(datasetDir, 'candles/BTC.ndjson.gz'));
  const assets = new Map<string, QuoteCandle[]>();
  for (const asset of universe) {
    assets.set(asset, await loadCandles(join(datasetDir, `candles/${asset}.ndjson.gz`)));
  }

  console.log(`BTC candles: ${btcCandles.length}, ETH: ${assets.get('ETH')?.length}, SOL: ${assets.get('SOL')?.length}, RAY: ${assets.get('RAY')?.length}`);

  // Build steps
  const steps = ledgerStepsOf(universe, btcCandles, assets, window.start_ms, window.end_ms, window.steps);
  const totalLines = steps.reduce((n, s) => n + s.length, 0);
  console.log(`Total candle lines: ${totalLines}`);

  // Run engine
  const engine = new LedgerEngine(universe, steps);
  engine.run((step, candle) => decide(candle, step));

  // Score
  const score = scoreOf(engine.curve, engine.trades);

  console.log('\n=== BACKTEST RESULTS ===');
  console.log(`Final BTC: ${score.final} pBTC (${Number(score.final) / 1e12} BTC)`);
  console.log(`Score: ${score.score} pBTC (${Number(score.score) / 1e12} BTC)`);
  console.log(`Worst drawdown: ${score.drawdown_ppm} ppm (${(score.drawdown_ppm / 1e6 * 100).toFixed(4)}%)`);
  console.log(`Trades: ${score.trades}`);
  console.log(`Keep fraction: ${score.keep_num} / ${score.keep_den} = ${Number(score.keep_num) / Number(score.keep_den)}`);

  // Print some trade details
  const fills = engine.log.filter(e => e.kind === 'fill');
  console.log('\n=== FILLED TRADES ===');
  for (const f of fills.slice(0, 30)) {
    console.log(`Step ${f.step}: ${f.side} ${f.asset} @ ${f.price} qty=${f.qty} btc=${f.btc} fee=${f.fee}`);
  }
  if (fills.length > 30) console.log(`  ... and ${fills.length - 30} more`);

  const rejected = engine.log.filter(e => e.kind === 'rejected');
  console.log(`\nRejected orders: ${rejected.length}`);
  const rejectReasons = new Map<string, number>();
  for (const r of rejected) {
    rejectReasons.set(r.reason!, (rejectReasons.get(r.reason!) || 0) + 1);
  }
  for (const [reason, count] of rejectReasons) {
    console.log(`  ${reason}: ${count}`);
  }

  // Equity curve summary
  console.log('\n=== EQUITY CURVE (first 10, last 10) ===');
  const curve = engine.curve;
  for (let i = 0; i < Math.min(10, curve.length); i++) {
    console.log(`  e_${i}: ${curve[i]} pBTC`);
  }
  console.log('  ...');
  for (let i = Math.max(10, curve.length - 10); i < curve.length; i++) {
    console.log(`  e_${i}: ${curve[i]} pBTC`);
  }
}

main().catch(console.error);
