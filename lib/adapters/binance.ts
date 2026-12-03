// ============================================================
// BINANCE ADAPTERS (Siebly `binance`)
//
// USD-M futures: aggTrade, markPrice@1s and forceOrder live on Binance's
// /market route and the diff depth stream on /public; the SDK's "usdm" key
// routes each topic to the right one. The full-depth local book is the diff
// stream applied on top of a REST snapshot (see binanceDepthSync.ts). Open
// interest, the book snapshot and the funding interval come from REST through
// the app's /api/binance relay.
// ============================================================

import type { WebsocketClient } from "binance";
import { num } from "./base";
import { emitBook } from "./book";
import { BinanceDepthSync, type DepthDiffEvent, type DepthSnapshot } from "./binanceDepthSync";
import { fetchBinance } from "./binanceRest";
import { quietLogger, SieblyAdapter, type AckResult, type SieblyEventNames } from "./siebly";
import type { Venue } from "@/lib/types/market";

const OI_POLL_MS = 5_000;
/** Depth of the REST snapshot the diff stream is applied to. */
const SNAPSHOT_LIMIT = 1000;
/** Let the stream buffer a few events before asking for the snapshot. */
const SNAPSHOT_DELAY_MS = 250;
/** Back-off after a failed snapshot or a gap loop. */
const SNAPSHOT_RETRY_MS = 1_000;

/* eslint-disable @typescript-eslint/no-explicit-any -- Binance payloads are flat, loosely typed objects */
type BinanceMessage = Record<string, any>;

abstract class BinanceAdapter extends SieblyAdapter<WebsocketClient, string> {
  protected abstract readonly wsKey: "main" | "usdm";
  protected abstract readonly depthTopic: string;
  /** binance emits raw stream data as "message" ("formattedMessage" when beautify is on). */
  protected readonly events: SieblyEventNames = { data: "message", reconnecting: "reconnecting" };

  constructor(symbol: string) { super(symbol.toUpperCase()); }

  protected async createClient(): Promise<WebsocketClient> {
    const { WebsocketClient } = await import("binance");
    return new WebsocketClient({ beautify: false, pingInterval: 10_000, pongTimeout: 5_000, reconnectTimeout: 1_000 }, quietLogger("binance"));
  }

  protected bookTopics(): string[] { return [this.depthTopic]; }
  protected subscribeTopics(client: WebsocketClient, topics: string[]) { return client.subscribe(topics, this.wsKey); }
  protected unsubscribeTopics(client: WebsocketClient, topics: string[]) { return client.unsubscribe(topics, this.wsKey); }

  /** Binance answers SUBSCRIBE with { result: null, id }; errors arrive as exceptions. */
  protected ackOf(response: unknown): AckResult {
    const res = response as { result?: unknown; id?: unknown };
    return "result" in (res ?? {}) && res.result === null && res.id !== undefined ? { ok: true } : null;
  }

  /** Partial depth: every message is a full top-N snapshot. */
  protected applyDepth(msg: BinanceMessage): void {
    this.bids.clear();
    this.asks.clear();
    for (const [p, q] of (msg.b ?? msg.bids) as [string, string][]) { const price = parseFloat(p), qty = parseFloat(q); if (qty > 0) this.bids.set(price, qty); }
    for (const [p, q] of (msg.a ?? msg.asks) as [string, string][]) { const price = parseFloat(p), qty = parseFloat(q); if (qty > 0) this.asks.set(price, qty); }
    emitBook(this, this.bids, this.asks, (b) => this.emitOrderBook(b));
  }
}

export class BinanceSpotAdapter extends BinanceAdapter {
  readonly venue: Venue = "binance-spot";
  protected readonly wsKey = "main";
  protected get depthTopic(): string { return `${this.symbol.toLowerCase()}@depth20@100ms`; }

  protected topics(): string[] { return [`${this.symbol.toLowerCase()}@trade`, this.depthTopic]; }

  protected handleMessage(raw: unknown): void {
    const msg = raw as BinanceMessage;
    if (msg.e === "trade") {
      const price = parseFloat(msg.p), qty = parseFloat(msg.q);
      this.emitTrade({ id: `bs-${msg.t}`, venue: this.venue, symbol: msg.s, timestamp: msg.T, localTimestamp: Date.now(), price, quantity: qty, quoteVolume: price * qty, side: msg.m ? "sell" : "buy", marketType: "spot", sequence: msg.t });
    } else if (msg.lastUpdateId && msg.bids && msg.asks) {
      this.applyDepth(msg);
    }
  }
}

export class BinanceFuturesAdapter extends BinanceAdapter {
  readonly venue: Venue = "binance-futures";
  protected readonly wsKey = "usdm";
  /** Diff depth: every level change, applied to a REST snapshot. */
  protected get depthTopic(): string { return `${this.symbol.toLowerCase()}@depth@100ms`; }
  private oiTimer: ReturnType<typeof setInterval> | null = null;
  private snapshotTimer: ReturnType<typeof setTimeout> | null = null;
  private snapshotInFlight = false;
  private readonly depth = new BinanceDepthSync();
  private fundingIntervalHours: number | undefined;
  private active = false;

  protected topics(): string[] {
    const s = this.symbol.toLowerCase();
    return [`${s}@aggTrade`, `${s}@markPrice@1s`, `${s}@forceOrder`, this.depthTopic];
  }

  connect(): void {
    this.active = true;
    super.connect();
    this.startOpenInterestPolling();
    void this.loadFundingInterval();
  }

  disconnect(): void {
    this.active = false;
    if (this.oiTimer) clearInterval(this.oiTimer);
    this.oiTimer = null;
    this.clearSnapshotTimer();
    super.disconnect();
  }

  /** A reconnect or resubscribe drops the book; the next diff event starts a new sync. */
  protected onBookReset(): void {
    this.depth.reset();
    this.clearSnapshotTimer();
  }

  private clearSnapshotTimer(): void {
    if (this.snapshotTimer) clearTimeout(this.snapshotTimer);
    this.snapshotTimer = null;
  }

  private scheduleSnapshot(delayMs: number): void {
    if (this.snapshotTimer || this.snapshotInFlight || !this.active) return;
    this.snapshotTimer = setTimeout(() => {
      this.snapshotTimer = null;
      void this.loadSnapshot();
    }, delayMs);
  }

  private async loadSnapshot(): Promise<void> {
    if (this.snapshotInFlight || !this.active || typeof fetch === "undefined") return;
    this.snapshotInFlight = true;
    try {
      const response = await fetchBinance("fapi/v1/depth", { symbol: this.symbol, limit: SNAPSHOT_LIMIT });
      if (!response.ok) throw new Error(`depth snapshot HTTP ${response.status}`);
      const snapshot = (await response.json()) as DepthSnapshot;
      if (!this.active || typeof snapshot?.lastUpdateId !== "number") throw new Error("invalid depth snapshot");
      const result = this.depth.onSnapshot(snapshot);
      if (result === "synced") {
        this.awaitingSnapshot = false;
        this.emitDepth();
      } else {
        // Snapshot older than the stream, or a broken buffer: try again.
        this.scheduleSnapshotAfterGap();
      }
    } catch (error) {
      if (this.active) {
        this.reportError(`${this.venue}: ${error instanceof Error ? error.message : String(error)}`, "book-snapshot");
        this.snapshotInFlight = false;
        this.scheduleSnapshot(SNAPSHOT_RETRY_MS);
        return;
      }
    } finally {
      this.snapshotInFlight = false;
    }
  }

  private scheduleSnapshotAfterGap(): void {
    this.awaitingSnapshot = true;
    this.scheduleSnapshot(SNAPSHOT_RETRY_MS);
  }

  private onDepthEvent(msg: BinanceMessage): void {
    const event: DepthDiffEvent = { U: msg.U, u: msg.u, pu: msg.pu, b: msg.b ?? [], a: msg.a ?? [], E: msg.E, T: msg.T };
    const result = this.depth.onEvent(event);
    if (result === "applied") this.emitDepth();
    else if (result === "buffered") this.scheduleSnapshot(SNAPSHOT_DELAY_MS);
    else if (result === "gap") {
      // A missed update: the book is wrong from here on. Rebuild it.
      this.setStatus("stale");
      this.scheduleSnapshotAfterGap();
      this.depth.onEvent(event); // buffer the event that revealed the gap
    }
  }

  private emitDepth(): void {
    if (!this.depth.synced) return;
    emitBook(this, this.depth.bids, this.depth.asks, (b) => this.emitOrderBook(b), this.depth.exchangeTime);
  }

  private startOpenInterestPolling(): void {
    if (this.oiTimer || typeof fetch === "undefined") return;
    const poll = async () => {
      try {
        const response = await fetchBinance("fapi/v1/openInterest", { symbol: this.symbol });
        if (!response.ok) return;
        const body = (await response.json()) as { openInterest?: string; time?: number };
        if (this.active) this.emitDerivatives({ openInterest: num(body.openInterest), timestamp: body.time });
      } catch { /* transient network failure — next poll retries */ }
    };
    void poll();
    this.oiTimer = setInterval(poll, OI_POLL_MS);
  }

  /** The whole local book: the diff stream keeps every level, not just the top 20. */
  depthSides(): { bids: ReadonlyMap<number, number>; asks: ReadonlyMap<number, number> } | null {
    if (!this.depth.synced || (!this.depth.bids.size && !this.depth.asks.size)) return null;
    return { bids: this.depth.bids, asks: this.depth.asks };
  }

  /** Most symbols fund every 8h; some use 4h or 1h, listed in fundingInfo. */
  private async loadFundingInterval(): Promise<void> {
    if (typeof fetch === "undefined") return;
    try {
      const response = await fetchBinance("fapi/v1/fundingInfo");
      if (!response.ok) return;
      const list = (await response.json()) as Array<{ symbol: string; fundingIntervalHours?: number }>;
      this.fundingIntervalHours = list.find((item) => item.symbol === this.symbol)?.fundingIntervalHours ?? 8;
    } catch {
      this.fundingIntervalHours = 8;
    }
  }

  protected handleMessage(raw: unknown): void {
    const msg = raw as BinanceMessage;
    if (msg.e === "aggTrade") {
      const price = parseFloat(msg.p), qty = parseFloat(msg.q);
      this.emitTrade({ id: `bf-${msg.a}`, venue: this.venue, symbol: msg.s, timestamp: msg.T, localTimestamp: Date.now(), price, quantity: qty, quoteVolume: price * qty, side: msg.m ? "sell" : "buy", marketType: "perpetual", sequence: msg.a });
    } else if (msg.e === "depthUpdate") {
      this.onDepthEvent(msg);
    } else if (msg.e === "markPriceUpdate") {
      this.emitDerivatives({
        markPrice: num(msg.p),
        indexPrice: num(msg.i),
        fundingRate: num(msg.r),
        nextFundingTime: num(msg.T),
        fundingIntervalHours: this.fundingIntervalHours,
        timestamp: num(msg.E),
      });
    } else if (msg.e === "forceOrder" && msg.o) {
      const o = msg.o;
      const price = num(o.ap) || num(o.p) || 0;
      const quantity = num(o.z) || num(o.q) || 0;
      // A forced SELL closes a long position. Two liquidations can share a
      // millisecond, so the id also carries price and quantity.
      this.emitLiquidation({ id: `bfl-${o.s}-${o.T}-${o.S}-${o.ap ?? o.p}-${o.z ?? o.q}`, symbol: o.s, timestamp: o.T, price, quantity, side: o.S === "SELL" ? "long" : "short" });
    }
  }
}
