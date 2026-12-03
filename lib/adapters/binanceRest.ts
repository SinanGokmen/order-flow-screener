// Binance public REST, shared by the browser code and the /api/binance relay.
//
// The browser always calls the relay (same origin, no CORS). The relay maps
// an allowlisted path to its Binance host and forwards only allowlisted
// query parameters.

const HOSTS = {
  futures: "https://fapi.binance.com",
  spot: "https://api.binance.com",
} as const;

/** Allowlisted public endpoints and the host that serves each. */
const PATHS: Record<string, keyof typeof HOSTS> = {
  "fapi/v1/klines": "futures",
  "fapi/v1/aggTrades": "futures",
  "fapi/v1/openInterest": "futures",
  "fapi/v1/depth": "futures",
  "fapi/v1/fundingInfo": "futures",
  "fapi/v1/time": "futures",
  "futures/data/openInterestHist": "futures",
  "api/v3/klines": "spot",
  "api/v3/aggTrades": "spot",
};

const PARAMS = new Set(["symbol", "interval", "period", "limit", "startTime", "endTime", "fromId"]);
const SYMBOL = /^[A-Z0-9]{2,30}$/;
const INTERVAL = /^[0-9]{1,2}[smhdwM]$/;
const INTEGER = /^[0-9]{1,15}$/;

export type BinanceRestPath = keyof typeof PATHS;
export type BinanceRestParams = Record<string, string | number | undefined>;

/** Same-origin relay URL for a Binance public endpoint. */
export function binanceRestUrl(path: BinanceRestPath, params: BinanceRestParams = {}): string {
  const query = new URLSearchParams({ path });
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) query.set(key, String(value));
  }
  return `/api/binance?${query.toString()}`;
}

/** Fetch a Binance public endpoint through the relay. */
export function fetchBinance(path: BinanceRestPath, params?: BinanceRestParams, init?: RequestInit): Promise<Response> {
  return fetch(binanceRestUrl(path, params), init);
}

function validParam(key: string, value: string): boolean {
  if (key === "symbol") return SYMBOL.test(value);
  if (key === "interval" || key === "period") return INTERVAL.test(value);
  return INTEGER.test(value);
}

/**
 * Server side: the upstream Binance URL for a relay request, or null when the
 * path or any parameter is not allowlisted.
 */
export function resolveBinanceUpstream(search: URLSearchParams): string | null {
  const path = search.get("path") ?? "";
  const host = Object.prototype.hasOwnProperty.call(PATHS, path) ? PATHS[path] : undefined;
  if (!host) return null;
  const query = new URLSearchParams();
  for (const [key, value] of search) {
    if (key === "path") continue;
    if (!PARAMS.has(key) || !validParam(key, value)) return null;
    query.set(key, value);
  }
  const qs = query.toString();
  return `${HOSTS[host]}/${path}${qs ? `?${qs}` : ""}`;
}
