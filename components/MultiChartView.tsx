"use client";

import React, { useLayoutEffect } from "react";
import { MarketSessionProvider, useMarketSession, useSessionStore } from "@/lib/session/SessionContext";
import { useMarketData } from "@/hooks/useMarketData";
import { useConfluenceAlerts } from "@/hooks/useConfluenceAlerts";
import { useUIStore, MULTI_LAYOUTS, type MultiLayout } from "@/lib/store/uiStore";
import FootprintChart from "@/components/FootprintChart";
import { Segmented } from "@/components/ui/Primitives";
import type { MarketType, Timeframe, Venue, VenueSelection } from "@/lib/types/market";

// ─── Multi-timeframe view ────────────────────────────────────────
// Up to four footprint charts of the instrument chosen in the top bar, each
// on its own candle interval. Every pane runs its own market session
// (candles, profile, VWAP, bubbles, heatmap, absorption and iceberg markers)
// while the exchange connections are shared through the adapter pool, so
// four panes cost no extra sockets.

const TIMEFRAMES: { value: Timeframe; label: string }[] = [
  { value: "1m", label: "1m" },
  { value: "5m", label: "5m" },
  { value: "15m", label: "15m" },
  { value: "30m", label: "30m" },
  { value: "1h", label: "1H" },
  { value: "4h", label: "4H" },
];

interface MarketSettings {
  symbol: string;
  venue: VenueSelection;
  selectedVenues: Venue[];
  marketType: MarketType;
  tickSize: number;
  imbalanceThreshold: number;
}

export default function MultiChartView() {
  // Instrument and venues follow the top bar (the main session).
  const symbol = useSessionStore((s) => s.symbol);
  const venue = useSessionStore((s) => s.venue);
  const selectedVenues = useSessionStore((s) => s.selectedVenues);
  const marketType = useSessionStore((s) => s.marketType);
  const tickSize = useSessionStore((s) => s.tickSize);
  const imbalanceThreshold = useSessionStore((s) => s.imbalanceThreshold);
  const timeframes = useUIStore((s) => s.multiTimeframes);
  const layout = useUIStore((s) => s.multiLayout);
  const setMultiTimeframe = useUIStore((s) => s.setMultiTimeframe);
  const setMultiLayout = useUIStore((s) => s.setMultiLayout);

  const settings: MarketSettings = { symbol, venue, selectedVenues, marketType, tickSize, imbalanceThreshold };
  const count = MULTI_LAYOUTS[layout].panes;

  return (
    <div className="multi-view">
      <div className="multi-toolbar">
        <span className="multi-toolbar-label">Layout</span>
        <Segmented
          size="xs"
          value={layout}
          onChange={setMultiLayout}
          ariaLabel="Chart layout"
          options={(Object.keys(MULTI_LAYOUTS) as MultiLayout[]).map((key) => ({ value: key, label: MULTI_LAYOUTS[key].label, title: MULTI_LAYOUTS[key].title }))}
        />
        <span className="multi-toolbar-hint">Each pane keeps its own interval · instrument and venue follow the top bar</span>
      </div>
      <div className={`multi-grid multi-grid-${layout}`}>
        {timeframes.slice(0, count).map((timeframe, index) => (
          // A pane's session lives as long as its slot; changing its interval resubscribes it.
          <ChartPane key={index} index={index} timeframe={timeframe} settings={settings} onTimeframe={(tf) => setMultiTimeframe(index, tf)} />
        ))}
      </div>
    </div>
  );
}

function ChartPane(props: { index: number; timeframe: Timeframe; settings: MarketSettings; onTimeframe: (tf: Timeframe) => void }) {
  return (
    <MarketSessionProvider>
      <PaneContent {...props} />
    </MarketSessionProvider>
  );
}

function PaneContent({ index, timeframe, settings, onTimeframe }: { index: number; timeframe: Timeframe; settings: MarketSettings; onTimeframe: (tf: Timeframe) => void }) {
  const session = useMarketSession();
  const { symbol, venue, selectedVenues, marketType, tickSize, imbalanceThreshold } = settings;
  const venuesKey = selectedVenues.join(",");

  // Mirror the main session's instrument into this pane before it subscribes.
  useLayoutEffect(() => {
    session.store.setState({ symbol, venue, selectedVenues: [...selectedVenues], marketType, tickSize, imbalanceThreshold, timeframe });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- selectedVenues is tracked by venuesKey
  }, [session, symbol, venue, venuesKey, marketType, tickSize, imbalanceThreshold, timeframe]);

  // Subscribe only once the pane carries the right settings, so it never
  // opens (and immediately drops) a feed for the default instrument.
  const ready = useSessionStore((s) => s.symbol === symbol && s.venue === venue && s.marketType === marketType && s.timeframe === timeframe);

  return (
    <div className="multi-pane" data-pane={index + 1}>
      {ready && <PaneFeed />}
      <div className="multi-pane-bar">
        <span className="multi-pane-index">{index + 1}</span>
        <Segmented size="xs" accent value={timeframe} onChange={onTimeframe} options={TIMEFRAMES} ariaLabel={`Pane ${index + 1} interval`} />
      </div>
      <div className="multi-pane-chart">
        <FootprintChart />
      </div>
    </div>
  );
}

function PaneFeed() {
  useMarketData();
  useConfluenceAlerts();
  return null;
}
