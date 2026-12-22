// Senja Breakout Compass — hourly Solana bars, long-only, deterministic.
//
// Idea in one breath: buy-and-hold spreads the book evenly over all seven
// names, so the edge has to come from *where* the money sits, not from
// timing the whole tape. This bot concentrates on the four names that are
// simultaneously (a) breaking toward their recent highs, (b) trending up
// faster than their own hourly noise, and (c) doing so while the rest of
// the board agrees (breadth). Position sizes shrink as a name gets jumpier
// (volatility targeting), incumbents get a small loyalty bonus so the book
// does not churn on every wiggle, and a portfolio drawdown brake cuts
// exposure before a bad tape can compound. No randomness, no clock, no
// network: the same bars always produce the same orders.

import { createInterface } from "node:readline";

// ---- wire shapes (agent-fun/bars-replay/v1), only what we actually read --
type HelloSymbol = { symbol: string; price_scale: number; qty_scale: number };
type Hello = {
  type: "hello";
  symbols: HelloSymbol[];
  capital: { quote_units: string };
  caps: { max_weight_bps: number; max_orders_per_bar: number };
  fees: { min_notional_quote_units: string };
  warmup_bars?: number;
};
type Bar = { symbol: string; t: number; o: string; h: string; l: string; c: string };
type Position = { symbol: string; qty: string; cost_quote_units: string };
type Batch = {
  type: "batch";
  seq: number;
  bars: Bar[];
  account: { cash_quote_units: string; equity_quote_units: string; positions: Position[] };
};
type Order =
  | { side: "buy"; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

// ---- small numeric helpers -------------------------------------------------
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

function mean(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
}

function stdev(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) * (x - m))));
}

/** Cross-sectional rank in [0,1]; ties share the average of their slots. */
function ranks(values: Map<string, number>): Map<string, number> {
  const sorted = [...values.entries()].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1));
  const out = new Map<string, number>();
  const n = sorted.length;
  sorted.forEach(([sym], i) => out.set(sym, n <= 1 ? 0.5 : i / (n - 1)));
  return out;
}

// ---- per-symbol memory ------------------------------------------------------
type Tape = {
  closes: number[]; // raw scaled closes; ratios cancel the scale
  highs: number[];
  lows: number[];
  opens: number[];
  peakSinceEntry: number; // best close seen while we hold it (0 = flat)
};

type Reading = {
  symbol: string;
  score: number; // blended cross-sectional rank, higher is stronger
  hourlyVol: number; // stdev of recent hourly log returns
  trend6: number; // 12h return (or since first bar, early on)
  trend3: number; // 3h return, the fast risk-off lens
  breaking: boolean; // close is at/above the prior window high
};

// ---- the compass ------------------------------------------------------------
class Compass {
  private hello: Hello | null = null;
  private tapes = new Map<string, Tape>();
  private scales = new Map<string, HelloSymbol>();
  private peakEquity = 0;
  private ordersSent = 0;
  private smoothedScore = new Map<string, number>();
  private lastBar = new Map<string, Bar>();

  onHello(hello: Hello): void {
    this.hello = hello;
    for (const s of hello.symbols) {
      this.scales.set(s.symbol, s);
      this.tapes.set(s.symbol, { closes: [], highs: [], lows: [], opens: [], peakSinceEntry: 0 });
    }
    this.peakEquity = Number(hello.capital.quote_units);
  }

  /** Read every symbol's tape and blend the four lenses into one score. */
  private readBoard(held: Set<string>): Reading[] {
    const trendQ = new Map<string, number>();
    const longQ = new Map<string, number>();
    const breakQ = new Map<string, number>();
    const candleQ = new Map<string, number>();
    const partial = new Map<string, { vol: number; trend6: number; trend3: number; breaking: boolean }>();

    for (const [symbol, tape] of this.tapes) {
      const n = tape.closes.length;
      if (n === 0) continue;
      const last = tape.closes[n - 1];
      const logRets: number[] = [];
      for (let i = Math.max(1, n - 24); i < n; i++) {
        if (tape.closes[i - 1] > 0) logRets.push(Math.log(tape.closes[i] / tape.closes[i - 1]));
      }
      const vol = clamp(stdev(logRets), 0.0015, 0.05);
      const k6 = Math.min(12, n - 1);
      const kLong = Math.min(36, n - 1);
      const trend6 = k6 > 0 ? last / tape.closes[n - 1 - k6] - 1 : 0;
      const trendLong = kLong > 0 ? last / tape.closes[n - 1 - kLong] - 1 : 0;
      // Breakout lens: how close is this close to the best high of the
      // bars *before* it, measured in units of the name's own noise.
      const priorHighs = tape.highs.slice(Math.max(0, n - 25), n - 1);
      const priorHigh = priorHighs.length ? Math.max(...priorHighs) : last;
      const proximity = priorHigh > 0 ? last / priorHigh - 1 : 0;
      // Candle lens: did buyers finish the hour in charge?
      const bar = this.lastBar.get(symbol);
      let candle = 0;
      if (bar) {
        const o = Number(bar.o), h = Number(bar.h), l = Number(bar.l), c = Number(bar.c);
        const location = h > l ? (c - l) / (h - l) : 0.5;
        candle = (o > 0 ? (c - o) / o / vol : 0) + (location - 0.5);
      }
      trendQ.set(symbol, k6 > 0 ? trend6 / (vol * Math.sqrt(k6)) : 0);
      longQ.set(symbol, kLong > 0 ? trendLong / (vol * Math.sqrt(kLong)) : 0);
      breakQ.set(symbol, proximity / vol);
      candleQ.set(symbol, candle);
      const k3 = Math.min(3, n - 1);
      const trend3 = k3 > 0 ? last / tape.closes[n - 1 - k3] - 1 : 0;
      partial.set(symbol, { vol, trend6, trend3, breaking: proximity >= -0.001 });
    }

    const rTrend = ranks(trendQ), rLong = ranks(longQ), rBreak = ranks(breakQ), rCandle = ranks(candleQ);
    const readings: Reading[] = [];
    for (const [symbol, p] of partial) {
      const instant =
        0.42 * (rTrend.get(symbol) ?? 0.5) +
        0.3 * (rLong.get(symbol) ?? 0.5) +
        0.2 * (rBreak.get(symbol) ?? 0.5) +
        0.08 * (rCandle.get(symbol) ?? 0.5);
      // Smooth the score across hours: hourly ranks flicker, and trading
      // every flicker pays the fee toll for noise. The EMA keeps only
      // strength that persists.
      const prior = this.smoothedScore.get(symbol);
      const smoothed = prior === undefined ? instant : prior + 0.3 * (instant - prior);
      this.smoothedScore.set(symbol, smoothed);
      let score = smoothed;
      if (held.has(symbol)) score += 0.08; // loyalty: don't churn on noise
      readings.push({ symbol, score, hourlyVol: p.vol, trend6: p.trend6, trend3: p.trend3, breaking: p.breaking });
    }
    // Deterministic order: score desc, then symbol name.
    readings.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
    return readings;
  }

  /** How much of the book should be invested at all, given the board. */
  private exposureFor(board: Reading[], equity: number): number {
    if (board.length === 0) return 0;
    // Opening bars have no trend to read yet; deploy most of the book on
    // candle strength alone rather than donating the first hours to cash.
    const barsSeen = Math.max(...[...this.tapes.values()].map((t) => t.closes.length), 0);
    if (barsSeen < 3) return 0.65;
    const upCount = board.filter((r) => r.trend6 > 0).length;
    const breadth = upCount / board.length;
    const medianTrend = [...board.map((r) => r.trend6)].sort((a, b) => a - b)[Math.floor(board.length / 2)];
    let exposure: number;
    if (breadth >= 0.7) exposure = 0.97;
    else if (breadth >= 0.55) exposure = 0.9;
    else if (breadth >= 0.42) exposure = 0.68;
    else if (breadth >= 0.28) exposure = 0.45;
    else exposure = 0.25;
    if (medianTrend > 0.01) exposure = Math.min(0.98, exposure + 0.03);
    if (medianTrend < -0.015) exposure *= 0.65;
    // Fast risk-off: a board falling together over 3h is a crash in
    // progress, not a dip to average into. Cap exposure hard until the
    // short lens stabilises; the 6h cadence re-enters if it was a fake-out.
    const median3 = [...board.map((r) => r.trend3)].sort((a, b) => a - b)[Math.floor(board.length / 2)];
    const breadth3 = board.filter((r) => r.trend3 > 0).length / board.length;
    if (median3 < -0.02) exposure = Math.min(exposure, 0.2);
    else if (median3 < -0.01) exposure = Math.min(exposure, 0.35);
    else if (breadth3 <= 0.3 && median3 < 0) exposure = Math.min(exposure, 0.45);
    // Drawdown brake: protect the guardrail, keep some skin in the game.
    const drawdown = this.peakEquity > 0 ? 1 - equity / this.peakEquity : 0;
    if (drawdown > 0.1) exposure *= 0.3;
    else if (drawdown > 0.06) exposure *= 0.45;
    else if (drawdown > 0.035) exposure *= 0.65;
    return clamp(exposure, 0.15, 0.98);
  }

  /** Target weights: top four names, vol-targeted, capped, water-filled. */
  private targetsFor(board: Reading[], exposure: number): Map<string, number> {
    const cap = Math.min(0.24, (this.hello?.caps.max_weight_bps ?? 2500) / 10000 - 0.01);
    // Falling knives sit out unless that would leave the book nearly empty.
    let contenders = board.filter((r) => r.trend6 > -0.05);
    if (contenders.length < 2) contenders = board;
    const picked = contenders.slice(0, 4);
    const raw = new Map<string, number>();
    for (const r of picked) {
      const volTilt = clamp(0.007 / r.hourlyVol, 0.55, 1.6);
      const breakoutBonus = r.breaking ? 1.12 : 1;
      raw.set(r.symbol, (0.55 + r.score) * volTilt * breakoutBonus);
    }
    const weights = new Map<string, number>();
    let remaining = exposure;
    let pool = [...raw.entries()];
    // Water-filling: hand out weight pro-rata, freeze anyone at the cap,
    // then redistribute what is left among the rest.
    while (pool.length > 0 && remaining > 1e-9) {
      const totalRaw = pool.reduce((a, [, v]) => a + v, 0);
      const capped = pool.filter(([, v]) => (remaining * v) / totalRaw > cap);
      if (capped.length === 0) {
        for (const [sym, v] of pool) weights.set(sym, (remaining * v) / totalRaw);
        break;
      }
      for (const [sym] of capped) {
        weights.set(sym, cap);
        remaining -= cap;
      }
      pool = pool.filter(([sym]) => !weights.has(sym));
    }
    return weights;
  }

  onBatch(batch: Batch): Order[] {
    if (!this.hello) return [];
    for (const bar of batch.bars) {
      const tape = this.tapes.get(bar.symbol);
      if (!tape) continue;
      tape.opens.push(Number(bar.o));
      tape.highs.push(Number(bar.h));
      tape.lows.push(Number(bar.l));
      tape.closes.push(Number(bar.c));
      this.lastBar.set(bar.symbol, bar);
    }
    const warmup = this.hello.warmup_bars ?? 0;
    if (batch.seq < warmup) return [];

    const equity = Number(batch.account.equity_quote_units);
    const cash = Number(batch.account.cash_quote_units);
    if (!(equity > 0)) return [];
    this.peakEquity = Math.max(this.peakEquity, equity);

    // Current weights from live position values.
    const heldQty = new Map<string, bigint>();
    const current = new Map<string, number>();
    for (const pos of batch.account.positions) {
      const qty = BigInt(pos.qty);
      if (qty <= 0n) continue;
      heldQty.set(pos.symbol, qty);
      const scale = this.scales.get(pos.symbol);
      const tape = this.tapes.get(pos.symbol);
      if (!scale || !tape || tape.closes.length === 0) continue;
      const lastClose = tape.closes[tape.closes.length - 1];
      const valueQuote = (Number(qty) * lastClose) / 10 ** (scale.qty_scale + scale.price_scale - 6);
      current.set(pos.symbol, valueQuote / equity);
      tape.peakSinceEntry = Math.max(tape.peakSinceEntry, lastClose);
    }
    for (const [symbol, tape] of this.tapes) {
      if (!heldQty.has(symbol)) tape.peakSinceEntry = 0;
    }

    const board = this.readBoard(new Set(heldQty.keys()));
    const bySymbol = new Map(board.map((r) => [r.symbol, r]));
    const targets = this.targetsFor(board, this.exposureFor(board, equity));

    // Trailing-stop override: a held name that has fallen well off its best
    // close while its 12h trend is down gets shown the door, score or not.
    const forcedExit = new Set<string>();
    for (const symbol of heldQty.keys()) {
      const tape = this.tapes.get(symbol);
      const reading = bySymbol.get(symbol);
      if (!tape || !reading || tape.peakSinceEntry <= 0) continue;
      const last = tape.closes[tape.closes.length - 1];
      const tolerance = Math.max(0.025, 3 * reading.hourlyVol);
      if (last < tape.peakSinceEntry * (1 - tolerance) && reading.trend6 < 0) {
        targets.delete(symbol);
        forcedExit.add(symbol);
      }
    }

    // Trading cadence: rebalances happen every sixth bar; between them
    // only a trailing-stop exit may trade. Hourly re-ranking mostly
    // manufactures turnover, and each round trip pays ~30 bps of fees.
    const onCadence = (batch.seq - warmup) % 6 === 0;
    const currentTotal = [...current.values()].reduce((a, b) => a + b, 0);
    const targetTotal = [...targets.values()].reduce((a, b) => a + b, 0);
    const emergencyTrim = targetTotal < currentTotal - 0.25;
    if (!onCadence && forcedExit.size === 0 && !emergencyTrim) return [];

    // Drift band: only trade when the book is meaningfully off target.
    // Late in a quiet run it tightens so the minimum-trades guardrail
    // is never in doubt.
    let band = 0.055;
    if (this.ordersSent < 10 && batch.seq >= 24) band = 0.025;
    const minNotional = Number(this.hello.fees.min_notional_quote_units);

    type Planned = { symbol: string; delta: number }; // +buy / -sell, in quote units
    const sells: Planned[] = [];
    const buys: Planned[] = [];
    const symbols = new Set([...current.keys(), ...targets.keys()]);
    for (const symbol of [...symbols].sort()) {
      if (!onCadence && !forcedExit.has(symbol) && !emergencyTrim) continue;
      const cur = current.get(symbol) ?? 0;
      const tgt = targets.get(symbol) ?? 0;
      const reading = bySymbol.get(symbol);
      const weakExit = tgt === 0 && cur > 0 && ((reading?.score ?? 0) < 0.4 || (reading?.trend6 ?? 0) < 0);
      if (forcedExit.has(symbol) || weakExit) {
        if (cur > 0.005) sells.push({ symbol, delta: -cur * equity });
        continue;
      }
      const drift = tgt - cur;
      if (Math.abs(drift) < band) continue;
      if (drift > 0) buys.push({ symbol, delta: drift * equity });
      else if (cur > 0) sells.push({ symbol, delta: drift * equity });
    }

    const orders: Order[] = [];
    let sellProceeds = 0;
    for (const plan of sells) {
      const qty = heldQty.get(plan.symbol);
      const cur = current.get(plan.symbol) ?? 0;
      if (!qty || cur <= 0) continue;
      const fraction = clamp(-plan.delta / (cur * equity), 0, 1);
      const sellQty = fraction >= 0.999 ? qty : (qty * BigInt(Math.floor(fraction * 1e6))) / 1000000n;
      if (sellQty <= 0n) continue;
      if (fraction < 0.999 && -plan.delta < minNotional * 1.5) continue;
      sellProceeds += -plan.delta;
      orders.push({
        side: "sell",
        client_id: `sbc-${batch.seq}-${plan.symbol}-sell`,
        symbol: plan.symbol,
        qty: sellQty.toString(),
        max_slippage_bps: 100,
      });
    }
    // Buys may lean on most of the sell proceeds (same fill bar) but never
    // assume all of them; anything rejected is retried next bar by drift.
    let buyBudget = cash * 0.99 + sellProceeds * 0.6;
    const totalBuys = buys.reduce((a, b) => a + b.delta, 0);
    const buyScale = totalBuys > buyBudget && totalBuys > 0 ? buyBudget / totalBuys : 1;
    for (const plan of buys) {
      if (!onCadence) break; // off-cadence bars may only de-risk, never add
      const notional = Math.floor(plan.delta * buyScale);
      if (notional < Math.max(minNotional * 1.5, equity * 0.012)) continue;
      buyBudget -= notional;
      orders.push({
        side: "buy",
        client_id: `sbc-${batch.seq}-${plan.symbol}-buy`,
        symbol: plan.symbol,
        notional_quote_units: String(notional),
        max_slippage_bps: 100,
      });
    }
    const capped = orders.slice(0, this.hello.caps.max_orders_per_bar);
    this.ordersSent += capped.length;
    return capped;
  }
}

// ---- line loop ---------------------------------------------------------------
async function main(): Promise<void> {
  const compass = new Compass();
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const msg = JSON.parse(trimmed) as { type: string; seq?: number };
    if (msg.type === "hello") {
      compass.onHello(msg as unknown as Hello);
    } else if (msg.type === "batch") {
      const batch = msg as unknown as Batch;
      const orders = compass.onBatch(batch);
      process.stdout.write(JSON.stringify({ type: "reply", seq: batch.seq, orders }) + "\n");
    } else if (msg.type === "done") {
      break;
    }
  }
}

await main();
