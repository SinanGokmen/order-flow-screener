// Footprint imbalance rules, evaluated at render / alert time so the ratio
// and minimum stack size can change without recomputing candles.

import type { FootprintCandle, FootprintLevel } from "@/lib/types/market";
import { roundToTick } from "@/lib/engine/orderFlowEngine";

/**
 * horizontal: ask vs bid at the same price.
 * diagonal: buyers lift the offer and sellers hit the bid, so the aggressive
 * buying at a price is compared with the selling one tick below it, and the
 * selling with the buying one tick above (the convention of most
 * professional footprint tools).
 */
export type ImbalanceMode = "horizontal" | "diagonal";

/** Horizontal imbalance at a level for the chosen ratio (engine rule, evaluated at render time). */
export function imbalanceOf(level: FootprintLevel, ratio: number): "buy" | "sell" | null {
  if (level.bidVolume > 0 && level.askVolume / level.bidVolume >= ratio) return "buy";
  if (level.askVolume > 0 && level.bidVolume / level.askVolume >= ratio) return "sell";
  return null;
}

/**
 * Imbalance of one level in its candle. Diagonal needs the neighbouring level
 * (one tick away) to exist, and the dominant side to carry at least a quarter
 * of the candle's average level volume, so a thin print next to an empty
 * level is not flagged.
 */
export function levelImbalance(
  candle: FootprintCandle,
  level: FootprintLevel,
  ratio: number,
  mode: ImbalanceMode = "horizontal",
  tickSize = 0
): "buy" | "sell" | null {
  if (mode !== "diagonal" || !(tickSize > 0)) return imbalanceOf(level, ratio);
  const below = candle.levels.get(roundToTick(level.price - tickSize, tickSize));
  const above = candle.levels.get(roundToTick(level.price + tickSize, tickSize));
  const floor = (candle.volume / Math.max(1, candle.sortedPrices.length)) * 0.25;
  const buy = below !== undefined && level.askVolume > 0 && level.askVolume >= floor && level.askVolume >= ratio * below.bidVolume;
  const sell = above !== undefined && level.bidVolume > 0 && level.bidVolume >= floor && level.bidVolume >= ratio * above.askVolume;
  if (buy && sell) return level.askVolume >= level.bidVolume ? "buy" : "sell";
  return buy ? "buy" : sell ? "sell" : null;
}

/** Runs of ≥ minLevels consecutive traded levels imbalanced in the same direction. */
export function stackedRuns(candle: FootprintCandle, ratio: number, minLevels: number, mode: ImbalanceMode = "horizontal", tickSize = 0) {
  const out: { dir: "buy" | "sell"; start: number; end: number }[] = [];
  const prices = candle.sortedPrices;
  let dir: "buy" | "sell" | null = null;
  let startIndex = 0;
  const flush = (endIndex: number) => {
    if (dir && endIndex - startIndex + 1 >= minLevels) out.push({ dir, start: prices[startIndex], end: prices[endIndex] });
  };
  for (let i = 0; i < prices.length; i++) {
    const level = candle.levels.get(prices[i]);
    const d = level ? levelImbalance(candle, level, ratio, mode, tickSize) : null;
    if (d !== dir) {
      flush(i - 1);
      dir = d;
      startIndex = i;
    }
  }
  flush(prices.length - 1);
  return out;
}
