// ============================================================
// BINANCE USDⓈ-M LOCAL ORDER BOOK
//
// Keeps a full-depth book from the diff stream (<symbol>@depth@100ms) and a
// REST snapshot, following Binance's documented procedure:
//
//   1. Open the stream and buffer events.
//   2. Fetch a snapshot (lastUpdateId = L).
//   3. Drop buffered events with u < L.
//   4. The first applied event must satisfy U <= L <= u.
//   5. Every later event's pu must equal the previous event's u; otherwise
//      the book has a gap and must be rebuilt from a new snapshot.
//   6. A quantity of 0 removes the level.
//
// Pure logic with no I/O, so it can be unit tested with fixtures.
// ============================================================

type Level = [string, string];

export interface DepthDiffEvent {
  /** First update id in the event. */
  U: number;
  /** Final update id in the event. */
  u: number;
  /** Final update id of the previous event. */
  pu?: number;
  b: Level[];
  a: Level[];
  /** Event time (ms). */
  E?: number;
  /** Transaction time (ms). */
  T?: number;
}

export interface DepthSnapshot {
  lastUpdateId: number;
  bids: Level[];
  asks: Level[];
  E?: number;
  T?: number;
}

export type DepthSyncState = "buffering" | "synced";
/** applied: book changed · buffered: waiting for a snapshot · ignored: older than the book · gap: rebuild needed */
export type DepthEventResult = "applied" | "buffered" | "ignored" | "gap";
/** synced: book usable · stale: snapshot is older than the buffered stream, fetch again · gap: buffered events are broken */
export type DepthSnapshotResult = "synced" | "stale" | "gap";

const MAX_BUFFER = 5_000;

export class BinanceDepthSync {
  readonly bids = new Map<number, number>();
  readonly asks = new Map<number, number>();
  private buffer: DepthDiffEvent[] = [];
  private state: DepthSyncState = "buffering";
  /** u of the last applied event, or null right after a snapshot. */
  private lastU: number | null = null;
  private snapshotId = 0;
  /** Exchange time of the latest applied update (ms), 0 if unknown. */
  exchangeTime = 0;

  get synced(): boolean {
    return this.state === "synced";
  }

  get buffered(): number {
    return this.buffer.length;
  }

  /** Drop the book and start buffering for a new snapshot. */
  reset(): void {
    this.bids.clear();
    this.asks.clear();
    this.buffer = [];
    this.state = "buffering";
    this.lastU = null;
    this.snapshotId = 0;
    this.exchangeTime = 0;
  }

  onEvent(event: DepthDiffEvent): DepthEventResult {
    if (this.state === "buffering") {
      this.buffer.push(event);
      if (this.buffer.length > MAX_BUFFER) this.buffer.shift();
      return "buffered";
    }
    return this.applyInOrder(event);
  }

  onSnapshot(snapshot: DepthSnapshot): DepthSnapshotResult {
    this.bids.clear();
    this.asks.clear();
    setLevels(this.bids, snapshot.bids);
    setLevels(this.asks, snapshot.asks);
    this.snapshotId = snapshot.lastUpdateId;
    this.lastU = null;
    this.exchangeTime = snapshot.T ?? snapshot.E ?? 0;

    const pending = this.buffer.filter((e) => e.u >= this.snapshotId);
    // The stream already moved past the snapshot: it is too old to bridge.
    if (pending.length > 0 && pending[0].U > this.snapshotId) {
      this.reset();
      return "stale";
    }
    this.buffer = [];
    this.state = "synced";
    for (const event of pending) {
      if (this.applyInOrder(event) === "gap") return "gap";
    }
    return "synced";
  }

  private applyInOrder(event: DepthDiffEvent): DepthEventResult {
    if (this.lastU === null) {
      // First event after the snapshot must straddle lastUpdateId.
      if (event.u < this.snapshotId) return "ignored";
      if (event.U > this.snapshotId) return this.fail();
    } else if (event.pu !== undefined ? event.pu !== this.lastU : event.U !== this.lastU + 1) {
      if (event.u <= this.lastU) return "ignored";
      return this.fail();
    }
    setLevels(this.bids, event.b);
    setLevels(this.asks, event.a);
    this.lastU = event.u;
    this.exchangeTime = event.T ?? event.E ?? this.exchangeTime;
    return "applied";
  }

  private fail(): DepthEventResult {
    this.reset();
    return "gap";
  }
}

function setLevels(side: Map<number, number>, levels: ReadonlyArray<Level>): void {
  for (const [p, q] of levels) {
    const price = parseFloat(p);
    const qty = parseFloat(q);
    if (!Number.isFinite(price)) continue;
    if (qty > 0) side.set(price, qty);
    else side.delete(price);
  }
}
