// ============================================================
// FEED LATENCY
//
// Exchange timestamp → local receive time, per venue, for trades and book
// updates. Keeps a rolling window of recent samples and reports the median,
// p99 and max, which say far more than the lag of the last print alone.
//
// The numbers include any offset between the exchange clock and this
// computer's clock. macOS keeps its clock NTP-synced, usually within a few
// milliseconds, so the figures are close to the true network + processing
// delay. Negative samples (local clock behind) are kept as measured.
// ============================================================

export type LatencyKind = "trade" | "book";

export interface LatencyStat {
  p50: number;
  p99: number;
  max: number;
  samples: number;
}

export interface LatencySummary {
  trade: Record<string, LatencyStat>;
  book: Record<string, LatencyStat>;
  /** Worst median trade latency across venues, for the status bar. */
  worstTradeP50: number | null;
  worstTradeP99: number | null;
}

const WINDOW = 1_000;

class Ring {
  private readonly values = new Float64Array(WINDOW);
  private count = 0;
  private next = 0;

  push(value: number): void {
    this.values[this.next] = value;
    this.next = (this.next + 1) % WINDOW;
    if (this.count < WINDOW) this.count++;
  }

  stat(): LatencyStat | null {
    if (this.count === 0) return null;
    const sorted = Array.from(this.values.subarray(0, this.count)).sort((a, b) => a - b);
    const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
    return { p50: at(0.5), p99: at(0.99), max: sorted[sorted.length - 1], samples: this.count };
  }
}

export class LatencyTracker {
  private readonly rings: Record<LatencyKind, Map<string, Ring>> = { trade: new Map(), book: new Map() };

  record(kind: LatencyKind, venue: string, exchangeTs: number, localTs: number): void {
    if (!(exchangeTs > 0) || !(localTs > 0)) return;
    const lag = localTs - exchangeTs;
    // Ignore nonsense (e.g. seconds-based timestamps or a badly wrong clock).
    if (Math.abs(lag) > 60_000) return;
    const map = this.rings[kind];
    let ring = map.get(venue);
    if (!ring) map.set(venue, (ring = new Ring()));
    ring.push(lag);
  }

  reset(): void {
    this.rings.trade.clear();
    this.rings.book.clear();
  }

  summary(): LatencySummary {
    const collect = (kind: LatencyKind) => {
      const out: Record<string, LatencyStat> = {};
      for (const [venue, ring] of this.rings[kind]) {
        const stat = ring.stat();
        if (stat) out[venue] = stat;
      }
      return out;
    };
    const trade = collect("trade");
    const book = collect("book");
    const tradeStats = Object.values(trade);
    return {
      trade,
      book,
      worstTradeP50: tradeStats.length ? Math.max(...tradeStats.map((s) => s.p50)) : null,
      worstTradeP99: tradeStats.length ? Math.max(...tradeStats.map((s) => s.p99)) : null,
    };
  }
}
