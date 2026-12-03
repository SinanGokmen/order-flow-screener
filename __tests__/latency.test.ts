import { LatencyTracker } from "@/lib/engine/latency";

describe("LatencyTracker", () => {
  it("reports per-venue percentiles and the worst venue", () => {
    const t = new LatencyTracker();
    for (let i = 1; i <= 100; i++) t.record("trade", "binance-futures", 1_000_000, 1_000_000 + i); // 1..100 ms
    for (let i = 0; i < 50; i++) t.record("trade", "bybit-futures", 1_000_000, 1_000_000 + 300);
    t.record("book", "binance-futures", 1_000_000, 1_000_040);
    const s = t.summary();
    expect(s.trade["binance-futures"]).toMatchObject({ p50: 51, p99: 100, max: 100, samples: 100 });
    expect(s.trade["bybit-futures"].p50).toBe(300);
    expect(s.book["binance-futures"].p50).toBe(40);
    expect(s.worstTradeP50).toBe(300);
    expect(s.worstTradeP99).toBe(300);
  });

  it("ignores missing or absurd timestamps and keeps a bounded window", () => {
    const t = new LatencyTracker();
    t.record("trade", "okx-futures", 0, 1_000);
    t.record("trade", "okx-futures", 1_000, 1_000 + 120_000);
    expect(t.summary().worstTradeP50).toBeNull();
    for (let i = 0; i < 2_500; i++) t.record("trade", "okx-futures", 1_000_000, 1_000_000 + (i < 1_500 ? 999 : 10));
    expect(t.summary().trade["okx-futures"]).toMatchObject({ samples: 1_000, p50: 10 });
  });
});
