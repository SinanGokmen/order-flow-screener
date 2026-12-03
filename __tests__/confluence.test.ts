import { ConfluenceMonitor, DEFAULT_CONFLUENCE, scoreCandle, type ConfluenceInput } from "@/lib/engine/confluence";
import type { BigTrade, FootprintCandle, FootprintLevel, NormalizedLiquidation } from "@/lib/types/market";
import type { MicroEvent } from "@/lib/engine/microstructure";

const TF = 60_000;
const T0 = Date.UTC(2026, 11, 3, 9, 0);

function level(price: number, bid: number, ask: number): FootprintLevel {
  return { price, bidVolume: bid, askVolume: ask, totalVolume: bid + ask, delta: ask - bid, tradeCount: 1, buyTrades: 1, sellTrades: 1, maxTradeSize: 1, imbalance: "neutral", isHighVolume: false, zScore: 0 } as FootprintLevel;
}

function candle(i: number, o: number, h: number, l: number, c: number, delta: number, cvd: number, levels: FootprintLevel[] = [level(l, 1, 1), level(h, 1, 1)], vwap?: number): FootprintCandle {
  const map = new Map(levels.map((x) => [x.price, x]));
  return {
    openTime: T0 + i * TF, closeTime: T0 + (i + 1) * TF - 1, open: o, high: h, low: l, close: c,
    volume: levels.reduce((s, x) => s + x.totalVolume, 0), delta, cumulativeDelta: cvd, levels: map,
    sortedPrices: [...map.keys()].sort((a, b) => a - b), tradeCount: 10, maxVolumeAtLevel: 1, complete: true, vwap, vwapStd: 0, venueVolumes: {},
  };
}

/** Ten quiet candles drifting down from 100 to ~95, CVD falling with them. */
function history(): FootprintCandle[] {
  const out: FootprintCandle[] = [];
  for (let i = 0; i < 10; i++) {
    const o = 100 - i * 0.5;
    out.push(candle(i, o, o + 0.3, o - 0.6, o - 0.5, -2, -2 * (i + 1)));
  }
  return out;
}

function input(candles: FootprintCandle[], extra: Partial<ConfluenceInput> = {}): ConfluenceInput {
  return { candles, timeframeMs: TF, micro: [], bigTrades: [], liquidations: [], vwap: null, obi: null, imbalanceRatio: 3, stackedLevels: 3, liquidationNotional: 250_000, ...extra };
}

describe("confluence scoring", () => {
  it("scores a textbook long reversal candle from every agreeing signal", () => {
    const h = history();
    const t = T0 + 10 * TF;
    // New low (94.0) but CVD (-15) above the prior low's CVD (-20); closes back up through VWAP 95.
    const stacked = [level(94.2, 1, 5), level(94.3, 1, 6), level(94.4, 1, 7)];
    const reversal = candle(10, 94.8, 95.4, 94.0, 95.3, 5, -15, [level(94.0, 3, 1), ...stacked, level(95.3, 1, 2)], 95.0);
    const micro: MicroEvent[] = [{ id: "a", kind: "absorption", side: "bid", price: 94.0, time: t + 20_000, start: t + 5_000, volume: 30, notional: 2_800_000, ratio: 2.5 }];
    const bigTrades = [{ timestamp: t + 30_000, side: "buy", quoteVolume: 900_000 }] as BigTrade[];
    const liquidations = [{ timestamp: t + 10_000, side: "long", quoteVolume: 400_000 }] as NormalizedLiquidation[];

    const result = scoreCandle(input([...h, reversal], { micro, bigTrades, liquidations, vwap: 95.0, obi: 0.45 }), DEFAULT_CONFLUENCE)!;
    const signals = result.reasons.filter((r) => r.dir === 1).map((r) => r.signal).sort();
    expect(signals).toEqual(["absorption", "bigPrints", "bookImbalance", "cvdDivergence", "liquidations", "stacked", "vwap"].sort());
    expect(result.long).toBe(2 + 2 + 2 + 1 + 1 + 1 + 1);
    expect(result.short).toBe(0);

    const monitor = new ConfluenceMonitor();
    expect(monitor.judge(result, DEFAULT_CONFLUENCE, TF)).toBe(1);
    // The same candle is never judged twice.
    expect(monitor.judge(result, DEFAULT_CONFLUENCE, TF)).toBe(0);
  });

  it("ignores events outside the candle and stays quiet below the threshold", () => {
    const h = history();
    const quiet = candle(10, 95.2, 95.4, 95.0, 95.3, 1, -19); // low stays above the prior low
    const early = T0 + 9 * TF; // previous candle
    const micro: MicroEvent[] = [{ id: "a", kind: "absorption", side: "bid", price: 95, time: early, start: early, volume: 1, notional: 1, ratio: 1 }];
    const result = scoreCandle(input([...h, quiet], { micro, obi: 0.5 }), DEFAULT_CONFLUENCE)!;
    expect(result.reasons.map((r) => r.signal)).toEqual(["bookImbalance"]);
    expect(new ConfluenceMonitor().judge(result, DEFAULT_CONFLUENCE, TF)).toBe(0);
  });

  it("detects the bearish mirror: new high, green candle, negative delta, CVD lower", () => {
    const rising: FootprintCandle[] = [];
    for (let i = 0; i < 10; i++) rising.push(candle(i, 100 + i, 100.6 + i, 99.8 + i, 100.5 + i, 3, 3 * (i + 1)));
    const top = candle(10, 110, 111.5, 109.9, 110.4, -4, 20);
    const result = scoreCandle(input([...rising, top]), DEFAULT_CONFLUENCE)!;
    const shorts = result.reasons.filter((r) => r.dir === -1).map((r) => r.signal).sort();
    expect(shorts).toEqual(["cvdDivergence", "deltaDivergence"]);
    expect(result.short).toBe(3);
  });

  it("respects switches, weights and the per-side cooldown", () => {
    const h = history();
    const stacked = [level(94.2, 1, 5), level(94.3, 1, 6), level(94.4, 1, 7)];
    const make = (i: number) => candle(i, 94.8, 95.4, 94.0 - i * 0.01, 95.3, 5, -25 + i, [level(94.0, 3, 1), ...stacked], 95);
    const settings = { ...DEFAULT_CONFLUENCE, enabled: { ...DEFAULT_CONFLUENCE.enabled, vwap: false }, weights: { ...DEFAULT_CONFLUENCE.weights, stacked: 3 }, minScore: 5, cooldownCandles: 3 };
    const monitor = new ConfluenceMonitor();
    const first = scoreCandle(input([...h, make(10)], { vwap: 95 }), settings)!;
    expect(first.reasons.some((r) => r.signal === "vwap")).toBe(false);
    expect(first.long).toBe(3 + 2); // stacked (weight 3) + CVD divergence
    expect(monitor.judge(first, settings, TF)).toBe(1);
    // Two candles later: still inside the 3-candle cooldown.
    const second = scoreCandle(input([...h, make(10), make(11), make(12)].slice(1), { vwap: 95 }), settings)!;
    expect(second.long).toBeGreaterThanOrEqual(5);
    expect(monitor.judge(second, settings, TF)).toBe(0);
    const third = scoreCandle(input([...h, make(10), make(11), make(12), make(13)].slice(2), { vwap: 95 }), settings)!;
    expect(monitor.judge(third, settings, TF)).toBe(1);
  });

  it("needs a few candles of history before scoring", () => {
    expect(scoreCandle(input(history().slice(0, 4)), DEFAULT_CONFLUENCE)).toBeNull();
  });
});
