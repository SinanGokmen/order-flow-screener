import { levelImbalance, stackedRuns } from "@/lib/engine/imbalance";
import { roundToTick } from "@/lib/engine/orderFlowEngine";
import type { FootprintCandle, FootprintLevel } from "@/lib/types/market";

const TICK = 0.1;
function candle(rows: [number, number, number][]): FootprintCandle {
  const levels = rows.map(([price, bid, ask]) => ({ price: roundToTick(price, TICK), bidVolume: bid, askVolume: ask, totalVolume: bid + ask, delta: ask - bid } as FootprintLevel));
  const map = new Map(levels.map((l) => [l.price, l]));
  return { levels: map, sortedPrices: [...map.keys()].sort((a, b) => a - b), volume: levels.reduce((s, l) => s + l.totalVolume, 0) } as FootprintCandle;
}
const at = (c: FootprintCandle, price: number) => c.levels.get(roundToTick(price, TICK))!;

describe("diagonal imbalance", () => {
  // price, bid (sells), ask (buys)
  const c = candle([
    [100.0, 10, 2],
    [100.1, 6, 31], // ask 31 vs bid one tick below (10): 3.1× → buy
    [100.2, 5, 4], // ask 4 vs 6 below: no
    [100.3, 30, 9], // bid 30 vs ask one tick above (8): 3.75× → sell
    [100.4, 1, 8],
  ]);

  it("compares ask with the bid one tick below and bid with the ask one tick above", () => {
    expect(levelImbalance(c, at(c, 100.1), 3, "diagonal", TICK)).toBe("buy");
    expect(levelImbalance(c, at(c, 100.2), 3, "diagonal", TICK)).toBeNull();
    expect(levelImbalance(c, at(c, 100.3), 3, "diagonal", TICK)).toBe("sell");
    // The same rows read horizontally give different answers.
    expect(levelImbalance(c, at(c, 100.1), 3, "horizontal", TICK)).toBe("buy");
    expect(levelImbalance(c, at(c, 100.3), 3, "horizontal", TICK)).toBe("sell");
    expect(levelImbalance(c, at(c, 100.4), 3, "horizontal", TICK)).toBe("buy");
    expect(levelImbalance(c, at(c, 100.4), 3, "diagonal", TICK)).toBeNull(); // 8 vs 30 below
  });

  it("needs the neighbouring level and a minimum size", () => {
    // Edge levels have no neighbour on the compared side.
    expect(levelImbalance(c, at(c, 100.0), 3, "diagonal", TICK)).toBeNull();
    const thin = candle([[50.0, 0, 40], [50.1, 0, 0.5], [50.2, 40, 0]]);
    // 0.5 bought above zero selling is "infinite" but far below the size floor.
    expect(levelImbalance(thin, at(thin, 50.1), 3, "diagonal", TICK)).toBeNull();
  });

  it("finds diagonal stacks the horizontal rule misses", () => {
    const s = candle([
      [200.0, 5, 1],
      [200.1, 9, 16], // 16 ≥ 3×5
      [200.2, 9, 28], // 28 ≥ 3×9
      [200.3, 9, 28],
      [200.4, 2, 3],
    ]);
    expect(stackedRuns(s, 3, 3, "diagonal", TICK)).toEqual([{ dir: "buy", start: 200.1, end: 200.3 }]);
    expect(stackedRuns(s, 3, 3, "horizontal", TICK)).toEqual([]);
  });
});
