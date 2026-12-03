// ============================================================
// CONFLUENCE (confirmation) — scored, on candle close
//
// Single order-flow signals are noisy on their own. When a candle closes,
// this scores every signal that pointed long or short inside it and fires a
// confirmation only when enough of them agree. Each signal has an on/off
// switch and a weight; the threshold and a per-direction cooldown keep it
// quiet in chop. Pure logic: the hook feeds it closed candles and the events
// that happened inside them.
// ============================================================

import { stackedRuns, type ImbalanceMode } from "@/lib/engine/imbalance";
import type { MicroEvent } from "@/lib/engine/microstructure";
import type { BigTrade, FootprintCandle, NormalizedLiquidation } from "@/lib/types/market";

export type ConfluenceSignal =
  | "stacked"
  | "absorption"
  | "cvdDivergence"
  | "deltaDivergence"
  | "bigPrints"
  | "liquidations"
  | "vwap"
  | "bookImbalance";

export const CONFLUENCE_SIGNALS: ConfluenceSignal[] = [
  "stacked",
  "absorption",
  "cvdDivergence",
  "deltaDivergence",
  "bigPrints",
  "liquidations",
  "vwap",
  "bookImbalance",
];

export const CONFLUENCE_LABEL: Record<ConfluenceSignal, string> = {
  stacked: "Stacked imbalance",
  absorption: "Absorption / iceberg",
  cvdDivergence: "CVD divergence",
  deltaDivergence: "Delta divergence",
  bigPrints: "Big prints",
  liquidations: "Liquidations",
  vwap: "VWAP reclaim / loss",
  bookImbalance: "Book imbalance",
};

export const CONFLUENCE_HELP: Record<ConfluenceSignal, string> = {
  stacked: "Consecutive imbalanced levels in the closed candle (aggressive buyers or sellers stepping through price).",
  absorption: "Passive buyers held the bid (or sellers held the offer) inside the candle: absorption or iceberg refills.",
  cvdDivergence: "Price made a new low over the lookback but cumulative delta did not (or the mirror at highs).",
  deltaDivergence: "A new high closed green with negative delta, or a new low closed red with positive delta.",
  bigPrints: "Net direction of the big prints inside the candle.",
  liquidations: "Long liquidations past the threshold inside the candle (capitulation: long), shorts the mirror.",
  vwap: "The candle opened on one side of session VWAP and closed on the other.",
  bookImbalance: "Resting bids outweigh asks (or the reverse) when the candle closes.",
};

export interface ConfluenceSettings {
  enabled: Record<ConfluenceSignal, boolean>;
  weights: Record<ConfluenceSignal, number>;
  /** Score one side must reach (and beat the other side by) to confirm. */
  minScore: number;
  /** Candles to wait before confirming the same direction again. */
  cooldownCandles: number;
  /** Candles of history for the divergence checks. */
  lookback: number;
  /** Order book imbalance (−1…1) that counts as one-sided. */
  bookImbalance: number;
}

export const DEFAULT_CONFLUENCE: ConfluenceSettings = {
  enabled: {
    stacked: true,
    absorption: true,
    cvdDivergence: true,
    deltaDivergence: true,
    bigPrints: true,
    liquidations: true,
    vwap: true,
    bookImbalance: true,
  },
  weights: {
    stacked: 2,
    absorption: 2,
    cvdDivergence: 2,
    deltaDivergence: 1,
    bigPrints: 1,
    liquidations: 1,
    vwap: 1,
    bookImbalance: 1,
  },
  minScore: 4,
  cooldownCandles: 3,
  lookback: 20,
  bookImbalance: 0.3,
};

export interface ConfluenceInput {
  /** Closed candles, oldest first; the last one is the candle being scored. */
  candles: FootprintCandle[];
  timeframeMs: number;
  micro: MicroEvent[];
  bigTrades: BigTrade[];
  liquidations: NormalizedLiquidation[];
  /** Session VWAP at the candle's close. */
  vwap: number | null;
  /** Order book imbalance at the close, −1 (all asks) … 1 (all bids). */
  obi: number | null;
  imbalanceRatio: number;
  stackedLevels: number;
  /** Imbalance rule and the footprint row size it needs (diagonal). */
  imbalanceMode?: ImbalanceMode;
  tickSize?: number;
  /** Liquidation notional (quote) that counts. */
  liquidationNotional: number;
}

export interface ConfluenceReason {
  signal: ConfluenceSignal;
  dir: 1 | -1;
  weight: number;
  text: string;
}

/** A confirmed candle, drawn on the footprint. */
export interface ConfirmationMark {
  openTime: number;
  dir: 1 | -1;
  score: number;
  reasons: string[];
}

export interface ConfluenceResult {
  candleOpen: number;
  long: number;
  short: number;
  reasons: ConfluenceReason[];
}

/** Score the last candle of `input.candles`. Needs a little history first. */
export function scoreCandle(input: ConfluenceInput, settings: ConfluenceSettings): ConfluenceResult | null {
  const { candles } = input;
  const c = candles[candles.length - 1];
  if (!c || c.volume <= 0) return null;
  const prev = candles.slice(Math.max(0, candles.length - 1 - settings.lookback), candles.length - 1);
  if (prev.length < 5) return null;

  const reasons: ConfluenceReason[] = [];
  const add = (signal: ConfluenceSignal, dir: 1 | -1, text: string) => {
    if (!settings.enabled[signal]) return;
    const weight = Number(settings.weights[signal]) || 0;
    if (weight > 0) reasons.push({ signal, dir, weight, text });
  };
  const from = c.openTime;
  const to = c.openTime + input.timeframeMs;
  const inside = (t: number) => t >= from && t < to;

  // Stacked imbalances (strongest run per side).
  const runs = stackedRuns(c, input.imbalanceRatio, input.stackedLevels, input.imbalanceMode ?? "horizontal", input.tickSize ?? 0);
  const buyRuns = runs.filter((r) => r.dir === "buy");
  const sellRuns = runs.filter((r) => r.dir === "sell");
  if (buyRuns.length > sellRuns.length) add("stacked", 1, `${buyRuns.length} buy stack${buyRuns.length > 1 ? "s" : ""}`);
  else if (sellRuns.length > buyRuns.length) add("stacked", -1, `${sellRuns.length} sell stack${sellRuns.length > 1 ? "s" : ""}`);

  // Passive defense: absorption or iceberg refills inside the candle.
  let bid = 0, ask = 0;
  for (const ev of input.micro) {
    if (!inside(ev.time)) continue;
    if (ev.side === "bid") bid += ev.notional || 1;
    else ask += ev.notional || 1;
  }
  if (bid > ask) add("absorption", 1, "bid held (absorption / iceberg)");
  else if (ask > bid) add("absorption", -1, "offer held (absorption / iceberg)");

  // CVD divergence against the lookback's extreme.
  let low = prev[0], high = prev[0];
  for (const x of prev) {
    if (x.low < low.low) low = x;
    if (x.high > high.high) high = x;
  }
  if (c.low < low.low && c.cumulativeDelta > low.cumulativeDelta) add("cvdDivergence", 1, "lower low, higher CVD");
  if (c.high > high.high && c.cumulativeDelta < high.cumulativeDelta) add("cvdDivergence", -1, "higher high, lower CVD");

  // Delta divergence at a 10-candle extreme.
  const recent = prev.slice(-10);
  const absDelta = recent.reduce((s, x) => s + Math.abs(x.delta), 0) / recent.length;
  const newHigh = c.high >= Math.max(...recent.map((x) => x.high));
  const newLow = c.low <= Math.min(...recent.map((x) => x.low));
  if (absDelta > 0) {
    if (newHigh && c.close > c.open && c.delta < 0 && -c.delta >= 0.5 * absDelta) add("deltaDivergence", -1, "new high, green candle, negative delta");
    if (newLow && c.close < c.open && c.delta > 0 && c.delta >= 0.5 * absDelta) add("deltaDivergence", 1, "new low, red candle, positive delta");
  }

  // Net big-print direction.
  let bigBuy = 0, bigSell = 0;
  for (const t of input.bigTrades) {
    if (!inside(t.timestamp)) continue;
    if (t.side === "buy") bigBuy += t.quoteVolume;
    else bigSell += t.quoteVolume;
  }
  if (bigBuy > bigSell) add("bigPrints", 1, `net big buying $${compact(bigBuy - bigSell)}`);
  else if (bigSell > bigBuy) add("bigPrints", -1, `net big selling $${compact(bigSell - bigBuy)}`);

  // Liquidation clusters: forced sellers at a low often mark the turn.
  let longLiq = 0, shortLiq = 0;
  for (const l of input.liquidations) {
    if (!inside(l.timestamp)) continue;
    if (l.side === "long") longLiq += l.quoteVolume;
    else shortLiq += l.quoteVolume;
  }
  if (longLiq >= input.liquidationNotional && longLiq > shortLiq) add("liquidations", 1, `longs liquidated $${compact(longLiq)}`);
  else if (shortLiq >= input.liquidationNotional && shortLiq > longLiq) add("liquidations", -1, `shorts liquidated $${compact(shortLiq)}`);

  // VWAP reclaim / loss within the candle.
  if (input.vwap && Number.isFinite(input.vwap)) {
    if (c.open < input.vwap && c.close > input.vwap) add("vwap", 1, "closed back above VWAP");
    else if (c.open > input.vwap && c.close < input.vwap) add("vwap", -1, "closed below VWAP");
  }

  // Resting book at the close.
  if (input.obi !== null && Number.isFinite(input.obi)) {
    if (input.obi >= settings.bookImbalance) add("bookImbalance", 1, `book ${Math.round(input.obi * 100)}% bid-heavy`);
    else if (input.obi <= -settings.bookImbalance) add("bookImbalance", -1, `book ${Math.round(-input.obi * 100)}% ask-heavy`);
  }

  let long = 0, short = 0;
  for (const r of reasons) {
    if (r.dir > 0) long += r.weight;
    else short += r.weight;
  }
  return { candleOpen: c.openTime, long, short, reasons };
}

/** Decides whether a scored candle confirms, with a per-direction cooldown. */
export class ConfluenceMonitor {
  private lastConfirmed: Record<"1" | "-1", number> = { "1": -Infinity, "-1": -Infinity };
  private lastScored = -Infinity;

  reset(): void {
    this.lastConfirmed = { "1": -Infinity, "-1": -Infinity };
    this.lastScored = -Infinity;
  }

  /** Returns the confirmed direction, or 0. Each candle is judged once. */
  judge(result: ConfluenceResult, settings: ConfluenceSettings, timeframeMs: number): 1 | -1 | 0 {
    if (result.candleOpen <= this.lastScored) return 0;
    this.lastScored = result.candleOpen;
    for (const dir of [1, -1] as const) {
      const score = dir > 0 ? result.long : result.short;
      const other = dir > 0 ? result.short : result.long;
      const since = (result.candleOpen - this.lastConfirmed[String(dir) as "1" | "-1"]) / timeframeMs;
      if (score >= settings.minScore && score > other && since >= settings.cooldownCandles) {
        this.lastConfirmed[String(dir) as "1" | "-1"] = result.candleOpen;
        return dir;
      }
    }
    return 0;
  }
}

function compact(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 1e9) return `${(value / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${(value / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${(value / 1e3).toFixed(1)}K`;
  return value.toFixed(0);
}
