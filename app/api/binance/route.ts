// Binance public REST calls relayed through the app's own server.
//
// Browsers on some networks receive Binance REST responses without CORS
// headers, which silently broke open interest, the deep book, funding info,
// liquidation history and prior-session levels. The WebSocket feeds are not
// affected. This relay forwards a strict allowlist of public, unauthenticated
// endpoints and query parameters; nothing else is reachable through it.
//
//   GET /api/binance?path=fapi/v1/klines&symbol=BTCUSDT&interval=5m&limit=500

import type { NextRequest } from "next/server";
import { resolveBinanceUpstream } from "@/lib/adapters/binanceRest";

export async function GET(request: NextRequest) {
  const upstream = resolveBinanceUpstream(request.nextUrl.searchParams);
  if (!upstream) return Response.json({ error: "Unsupported request" }, { status: 400 });
  try {
    const response = await fetch(upstream, { cache: "no-store", signal: AbortSignal.timeout(8_000) });
    return new Response(await response.text(), {
      status: response.status,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  } catch {
    return Response.json({ error: "Binance is unreachable" }, { status: 502 });
  }
}
