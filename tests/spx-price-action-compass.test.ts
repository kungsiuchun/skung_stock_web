import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isStrictIsoDate, onRequest as getSpxPriceActionCompassApi, shouldCacheSpxPriceActionResponse } from "../functions/api/spx-price-action-compass";
import {
  fetchZeroDteSpxCurrentSession,
  normalizeZeroDteSpxOneMinuteCandles,
  refreshZeroDteSpxIntradayFreshness,
  retainZeroDteSpxIntradayContext,
  resolveZeroDteSpxSession,
  ZERO_DTE_SPX_EM_LAG_TOLERANCE_MS,
  ZeroDteSpxError,
} from "../functions/api/_0dtespx";
import {
  resolveSpxZeroDteSharedCache,
  SPX_0DTE_SHARED_REFRESH_MS,
} from "../functions/api/_spx-0dte-shared-cache";
import type { D1DatabaseLike } from "../src/lib/spx-recap-d1";
import { fetchNativeYahooHistory } from "../src/lib/stocks-native-yahoo";
import {
  aggregateSpxOneMinutePriceActionCandles,
  aggregateSpxPriceActionCandles,
  buildSpxPriceActionCompassRequestUrl,
  formatSpxCandleTime,
  buildSpxPriceActionCompassResponse,
  deriveSpxSupportResistanceZones,
  detectSpxPriceActionPatterns,
  findSpxPriceActionSwingPoints,
  projectSpxChartClientPoint,
  selectActionablePatterns,
  sortSpxPriceActionPatternsLatestFirst,
  advanceSpxPriceActionRefreshState,
  getSpxPriceActionRefreshDelay,
  shouldRefreshSpxCurrentSession,
  SPX_0DTE_FUTURE_SKEW_TOLERANCE_MS,
  toSpxPriceActionCandles,
  type SpxPriceActionCandle,
  type SpxPriceActionPattern,
  type SpxPriceActionZone,
} from "../src/lib/spx-price-action-compass";

const hourlySession = (start: string, count = 7, base = 6000): SpxPriceActionCandle[] =>
  Array.from({ length: count }, (_, index) => ({
    time: Date.parse(start) + index * 3_600_000,
    date_iso: start.slice(0, 10),
    open: base + index, high: base + index + 2, low: base + index - 1,
    close: base + index + 0.5, volume: index + 1,
  }));

describe("Yahoo hourly timestamps and SPX RTH 4h aggregation", () => {
  it("preserves all fourteen hourly timestamps through the public Yahoo mapper and produces four same-session candles", async (t) => {
    const source = [...hourlySession("2026-10-20T13:30:00Z"), ...hourlySession("2026-10-21T13:30:00Z", 7, 6100)];
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
      assert.match(String(input), /interval=1h/);
      return Response.json({ chart: { result: [{ meta: { symbol: "^SPX" },
        timestamp: source.map((row) => row.time / 1000),
        indicators: { quote: [{
          open: source.map((row) => row.open), high: source.map((row) => row.high), low: source.map((row) => row.low),
          close: source.map((row) => row.close), volume: source.map((row) => row.volume),
        }] },
      }] } });
    });
    const rows = await fetchNativeYahooHistory("SPX", "1y", "1h");
    assert.deepEqual(rows.map((row) => Date.parse(row.date)), source.map((row) => row.time));
    assert.equal(new Set(rows.map((row) => row.date)).size, 14);
    const aggregated = aggregateSpxPriceActionCandles(toSpxPriceActionCandles(rows), "4h");
    assert.deepEqual(aggregated, [
      { time: source[0].time, date_iso: "2026-10-20", open: 6000, high: 6005, low: 5999, close: 6003.5, volume: 10 },
      { time: source[4].time, date_iso: "2026-10-20", open: 6004, high: 6008, low: 6003, close: 6006.5, volume: 18 },
      { time: source[7].time, date_iso: "2026-10-21", open: 6100, high: 6105, low: 6099, close: 6103.5, volume: 10 },
      { time: source[11].time, date_iso: "2026-10-21", open: 6104, high: 6108, low: 6103, close: 6106.5, volume: 18 },
    ]);
    assert.ok(aggregated.every((row, index) => index === 0 || row.time > aggregated[index - 1].time));
    const response = await getSpxPriceActionCompassApi({
      request: new Request("https://example.com/api/spx-price-action-compass?timeframe=4h&date=2026-10-21"),
      env: { SPX_PRICE_ACTION_TEST_NOW_MS: Date.parse("2026-10-22T21:00:00Z") },
    });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json() as { candles: SpxPriceActionCandle[] }).candles, aggregated);
  });

  it("anchors missing-hour buckets to 09:30 and never borrows the next session's bars", () => {
    const first = hourlySession("2026-10-20T13:30:00Z").filter((_, index) => index !== 0 && index !== 2);
    const next = hourlySession("2026-10-21T13:30:00Z", 7, 6100);
    const result = aggregateSpxPriceActionCandles([...next, ...first].reverse(), "4h");
    assert.deepEqual(result.map((row) => new Date(row.time).toISOString()), [
      "2026-10-20T13:30:00.000Z", "2026-10-20T17:30:00.000Z", "2026-10-21T13:30:00.000Z", "2026-10-21T17:30:00.000Z",
    ]);
    assert.equal(result[0].open, first[0].open);
    assert.equal(result[0].close, first[1].close);
    assert.equal(result[0].volume, first[0].volume + first[1].volume);
    assert.equal(result[1].close, 6006.5);
    assert.equal(result[2].open, 6100);
  });

  it("keeps a 13:00 early close in one shortened bucket and excludes pre/postmarket, holidays and UTC-next-day rows", () => {
    const early = hourlySession("2026-11-27T14:30:00Z", 7);
    const result = aggregateSpxPriceActionCandles([
      ...early,
      ...hourlySession("2026-11-27T14:00:00Z", 1, 7000),
      ...hourlySession("2026-11-27T18:00:00Z", 1, 7000),
      ...hourlySession("2026-11-28T00:30:00Z", 1, 7000),
      ...hourlySession("2026-11-26T14:30:00Z", 7, 7000),
    ], "4h");
    assert.deepEqual(result, [{
      time: early[0].time, date_iso: "2026-11-27", open: 6000, high: 6005, low: 5999, close: 6003.5, volume: 10,
    }]);
  });

  it("uses the correct UTC anchors on both sides of spring and autumn DST without joining ET dates", () => {
    const starts = ["2026-03-06T14:30:00Z", "2026-03-09T13:30:00Z", "2026-10-30T13:30:00Z", "2026-11-02T14:30:00Z"];
    const source = starts.flatMap((start, index) => hourlySession(start, 7, 6000 + index * 100));
    const result = aggregateSpxPriceActionCandles(source, "4h");
    assert.deepEqual(result.map((row) => row.time), starts.flatMap((start) => [Date.parse(start), Date.parse(start) + 4 * 3_600_000]));
    assert.deepEqual(result.map((row) => row.date_iso), starts.flatMap((start) => [start.slice(0, 10), start.slice(0, 10)]));
    assert.equal(result.reduce((sum, row) => sum + row.volume, 0), source.reduce((sum, row) => sum + row.volume, 0));
  });

  it("keeps July 2 2026 as a normal 16:00 session and excludes the observed July 3 holiday", () => {
    const regular = hourlySession("2026-07-02T13:30:00Z");
    const result = aggregateSpxPriceActionCandles([...regular, ...hourlySession("2026-07-03T13:30:00Z", 7, 7000)], "4h");
    assert.deepEqual(result.map((row) => row.time), [regular[0].time, regular[4].time]);
    assert.equal(result[1].close, regular[6].close);
    assert.equal(result.reduce((sum, row) => sum + row.volume, 0), 28);
  });

  it("preserves existing minute timestamps, daily dates and non-4h aggregation", async (t) => {
    const source = hourlySession("2026-10-20T13:30:00Z", 1);
    t.mock.method(globalThis, "fetch", async () => Response.json({ chart: { result: [{ meta: { symbol: "^SPX" },
      timestamp: [source[0].time / 1000], indicators: { quote: [{ open: [6000], high: [6002], low: [5999], close: [6000.5], volume: [1] }] },
    }] } }));
    for (const interval of ["1m", "5m", "15m", "1d", "1wk"]) {
      const rows = await fetchNativeYahooHistory("SPX", "1y", interval);
      assert.equal(rows[0].date, interval.endsWith("m") ? "2026-10-20T13:30:00.000Z" : "2026-10-20");
    }
    for (const timeframe of ["1m", "5m", "15m", "1d"] as const) {
      assert.equal(aggregateSpxPriceActionCandles(source, timeframe), source);
    }
  });
});

const candle = (
  index: number,
  open: number,
  high: number,
  low: number,
  close: number,
  volume = 1000,
): SpxPriceActionCandle => ({
  time: Date.parse("2026-06-01T14:30:00Z") + index * 5 * 60 * 1000,
  date_iso: new Date(Date.parse("2026-06-01T14:30:00Z") + index * 5 * 60 * 1000).toISOString().slice(0, 10),
  open,
  high,
  low,
  close,
  volume,
});

const buildDetectorFixture = () => {
  const rows: SpxPriceActionCandle[] = [];
  for (let index = 0; index < 40; index += 1) {
    const base = 100 + Math.sin(index / 2) * 2 + index * 0.04;
    rows.push(candle(index, base, base + 1, base - 1, base + (index % 2 === 0 ? 0.25 : -0.25)));
  }

  rows.push(candle(40, 104, 104.4, 96.5, 104.1)); // bullish pin bar
  rows.push(candle(41, 105.5, 106, 102.5, 103)); // prior bearish body
  rows.push(candle(42, 102.8, 107.2, 102.4, 106.4)); // bullish engulfing
  rows.push(candle(43, 106.2, 106.8, 104.4, 105.8));
  rows.push(candle(44, 105.9, 106.4, 104.8, 106.0)); // inside bar
  rows.push(candle(45, 106, 108, 104, 106.1)); // doji

  return rows;
};

const buildZoneFixture = () => [
  candle(0, 100, 101, 99, 100),
  candle(1, 100, 105.0, 99, 101),
  candle(2, 101, 102, 98, 100),
  candle(3, 100, 104.9, 99, 101),
  candle(4, 101, 102, 97.8, 100),
  candle(5, 100, 105.1, 99, 101),
  candle(6, 101, 102, 98.1, 100),
  candle(7, 100, 103, 97.9, 101),
  candle(8, 101, 102, 99, 100),
];

const sessionMetadata = (startMs: number, endMs: number, flags: { current?: boolean; upcoming?: boolean } = {}) => ({
  "start-time": new Date(startMs).toISOString(),
  "end-time": new Date(endMs).toISOString(),
  "data-start-time": new Date(startMs + 60_000).toISOString(),
  "data-end-time": new Date(endMs).toISOString(),
  ...flags,
});

interface SharedCacheTestRow {
  payload_json: string;
  cached_at: string;
  expires_at: string;
  last_refresh_error: string | null;
  scope: string;
  symbol: string;
}

class SharedCacheMemoryD1 implements D1DatabaseLike {
  private readonly rows = new Map<string, SharedCacheTestRow>();

  prepare(query: string) {
    let values: unknown[] = [];
    const statement = {
      bind: (...next: unknown[]) => {
        values = next;
        return statement;
      },
      first: async <T>() => {
        if (query.includes("'market-cache-quota'")) {
          return { payload_json: String(values[1]) } as T;
        }
        const [key, scope, symbol] = values;
        const row = this.rows.get(String(key));
        if (!row || (scope && row.scope !== scope) || (symbol && row.symbol !== symbol)) return null;
        return row as T;
      },
      all: async <T>() => ({ results: [] as T[] }),
      run: async () => {
        if (query.includes("__spx-0dtespx-refresh-lease__") || query.includes("WHERE market_cache_entries.expires_at <= ?")) {
          const [key, scope, symbol, cachedAt, expiresAt, , compareAt] = values;
          const existing = this.rows.get(String(key));
          if (existing && Date.parse(existing.expires_at) > Date.parse(String(compareAt))) return { meta: { changes: 0 } };
          this.rows.set(String(key), {
            payload_json: "{}", cached_at: String(cachedAt), expires_at: String(expiresAt),
            last_refresh_error: null, scope: String(scope), symbol: String(symbol),
          });
          return { meta: { changes: 1 } };
        }
        if (query.includes("INSERT INTO market_cache_entries")) {
          const [key, scope, symbol, payloadJson, , cachedAt, expiresAt] = values;
          this.rows.set(String(key), {
            payload_json: String(payloadJson), cached_at: String(cachedAt), expires_at: String(expiresAt),
            last_refresh_error: null, scope: String(scope), symbol: String(symbol),
          });
          return { meta: { changes: 1 } };
        }
        if (query.includes("SET expires_at = ?")) {
          const [expiresAt, , key] = values;
          const row = this.rows.get(String(key));
          if (row) row.expires_at = String(expiresAt);
          return { meta: { changes: row ? 1 : 0 } };
        }
        if (query.includes("UPDATE market_cache_entries")) {
          const [error, , key] = values;
          const row = this.rows.get(String(key));
          if (row) row.last_refresh_error = String(error);
          return { meta: { changes: row ? 1 : 0 } };
        }
        return { meta: { changes: 0 } };
      },
    };
    return statement;
  }
}

const sharedCacheValue = (sampleMs: number, price: number, expectedMove: number) => ({
  candles: [{
    time: sampleMs,
    date_iso: new Date(sampleMs).toISOString().slice(0, 10),
    open: price,
    high: price,
    low: price,
    close: price,
    volume: 0,
  }],
  latestSampleAt: new Date(sampleMs).toISOString(),
  priceAgeMs: 0,
  expectedMove: {
    status: "READY" as const,
    value: expectedMove,
    sampleAt: new Date(sampleMs).toISOString(),
    ageMs: 0,
    lagMs: 0,
    errorCode: null,
  },
});

const sharedCacheLoad = (sampleMs: number, price: number, expectedMove: number) => {
  const tradingDate = new Date(sampleMs).toISOString().slice(0, 10);
  return {
    session: {
      sessionDate: tradingDate,
      state: "LIVE" as const,
      startAt: `${tradingDate}T13:30:00.000Z`,
      endAt: `${tradingDate}T20:00:00.000Z`,
      dataStartAt: `${tradingDate}T13:30:00.000Z`,
      dataEndAt: `${tradingDate}T20:00:00.000Z`,
    },
    value: sharedCacheValue(sampleMs, price, expectedMove),
  };
};

describe("SPX shared 0DTESPX cache", () => {
  it("waits for a session transition instead of returning a fresh pre-close snapshot", async () => {
    const db = new SharedCacheMemoryD1();
    const close = Date.parse("2026-09-09T20:00:00Z");
    await resolveSpxZeroDteSharedCache({ db, tradingDate: "2026-09-09", nowMs: close - 30_000,
      load: async () => sharedCacheLoad(close - 30_000, 6000, 20) });
    const background: Promise<unknown>[] = [];
    const result = await resolveSpxZeroDteSharedCache({ db, tradingDate: "2026-09-09", nowMs: close + 1,
      waitUntil: p => background.push(p),
      load: async () => { const loaded = sharedCacheLoad(close, 6001, 21); return { ...loaded, session: { ...loaded.session, state: "CLOSED" } }; } });
    assert.equal(result.session.state, "CLOSED");
    assert.equal(result.value!.latestSampleAt, new Date(close).toISOString());
    assert.equal(background.length, 0, "The closing response must contain the completed refresh");
  });

  it("preserves a background refresh failure for subsequent readers and clears it on recovery", async () => {
    const db = new SharedCacheMemoryD1();
    const start = Date.parse("2026-09-09T14:00:00Z");
    const date = "2026-09-09";
    await resolveSpxZeroDteSharedCache({ db, tradingDate: date, nowMs: start, load: async () => sharedCacheLoad(start, 6000, 20) });
    const background: Promise<unknown>[] = [];
    await resolveSpxZeroDteSharedCache({ db, tradingDate: date, nowMs: start + 61_000,
      waitUntil: p => background.push(p), load: async () => { throw new ZeroDteSpxError("ZERO_DTE_SPX_STALE"); } });
    await Promise.all(background);
    const next = await resolveSpxZeroDteSharedCache({ db, tradingDate: date, nowMs: start + 62_000,
      waitUntil: p => background.push(p), load: async () => sharedCacheLoad(start + 60_000, 6001, 21) });
    assert.equal(next.cache.refreshError, "ZERO_DTE_SPX_STALE");
    await Promise.all(background);
    const recovered = await resolveSpxZeroDteSharedCache({ db, tradingDate: date, nowMs: start + 63_000,
      load: async () => { throw new Error("fresh hit must not fetch"); } });
    assert.equal(recovered.cache.refreshError, undefined);
  });

  it("serves one D1 snapshot to readers and performs one stale-while-revalidate refresh", async () => {
    const db = new SharedCacheMemoryD1();
    const date = "2026-09-09";
    const start = Date.parse("2026-09-09T13:30:00.000Z");
    let loads = 0;
    const cold = await resolveSpxZeroDteSharedCache({
      db,
      tradingDate: date,
      nowMs: start,
      reserveRefresh: async () => ({ allow: true, reason: "within_budget" }),
      load: async () => {
        loads += 1;
        return sharedCacheLoad(start, 6000, 20);
      },
    });
    assert.equal(cold.cache.status, "REFRESHED");
    assert.equal(loads, 1);

    const hit = await resolveSpxZeroDteSharedCache({
      db,
      tradingDate: date,
      nowMs: start + 30_000,
      load: async () => { throw new Error("fresh D1 hit must not reach upstream"); },
    });
    assert.equal(hit.cache.status, "HIT");

    const background: Promise<unknown>[] = [];
    const staleAt = start + SPX_0DTE_SHARED_REFRESH_MS + 1;
    const stale = await resolveSpxZeroDteSharedCache({
      db,
      tradingDate: date,
      nowMs: staleAt,
      waitUntil: (promise) => background.push(promise),
      reserveRefresh: async () => ({ allow: true, reason: "within_budget" }),
      load: async () => {
        loads += 1;
        return sharedCacheLoad(start + 60_000, 6001, 21);
      },
    });
    const concurrent = await resolveSpxZeroDteSharedCache({
      db,
      tradingDate: date,
      nowMs: staleAt,
      load: async () => { throw new Error("lease loser must not reach upstream"); },
    });
    assert.equal(stale.cache.status, "STALE");
    assert.equal(stale.cache.refreshing, true);
    assert.equal(concurrent.cache.status, "STALE");
    assert.equal(background.length, 1);
    await Promise.all(background);

    const refreshed = await resolveSpxZeroDteSharedCache({
      db,
      tradingDate: date,
      nowMs: staleAt + 1,
      load: async () => { throw new Error("refreshed D1 hit must not reach upstream"); },
    });
    assert.equal(refreshed.cache.status, "HIT");
    assert.equal(refreshed.value.candles.length, 2);
    assert.equal(refreshed.value.expectedMove.value, 21);
    assert.equal(loads, 2);
  });

  it("releases a failed refresh lease so the next request can retry immediately", async () => {
    const db = new SharedCacheMemoryD1();
    const date = "2026-09-09";
    const start = Date.parse("2026-09-09T13:30:00.000Z");
    const seed = () => resolveSpxZeroDteSharedCache({
      db,
      tradingDate: date,
      nowMs: start,
      load: async () => sharedCacheLoad(start, 6000, 20),
    });
    await seed();

    const staleAt = start + SPX_0DTE_SHARED_REFRESH_MS + 1;
    const failed = await resolveSpxZeroDteSharedCache({
      db,
      tradingDate: date,
      nowMs: staleAt,
      reserveRefresh: async () => ({ allow: true, reason: "within_budget" }),
      load: async () => { throw new Error("provider timeout"); },
    });
    assert.equal(failed.cache.status, "STALE");
    assert.equal(failed.cache.refreshing, false);

    let retried = 0;
    const recovered = await resolveSpxZeroDteSharedCache({
      db,
      tradingDate: date,
      nowMs: staleAt + 1,
      reserveRefresh: async () => ({ allow: true, reason: "within_budget" }),
      load: async () => {
        retried += 1;
        return sharedCacheLoad(start + 60_000, 6001, 21);
      },
    });
    assert.equal(recovered.cache.status, "REFRESHED");
    assert.equal(retried, 1);
  });

  it("fails closed on refresh quota while retaining the last shared snapshot", async () => {
    const db = new SharedCacheMemoryD1();
    const date = "2026-09-09";
    const start = Date.parse("2026-09-09T13:30:00.000Z");
    await resolveSpxZeroDteSharedCache({
      db,
      tradingDate: date,
      nowMs: start,
      load: async () => sharedCacheLoad(start, 6000, 20),
    });

    let loads = 0;
    const stale = await resolveSpxZeroDteSharedCache({
      db,
      tradingDate: date,
      nowMs: start + SPX_0DTE_SHARED_REFRESH_MS + 1,
      reserveRefresh: async () => ({ allow: false, reason: "rows_written_threshold" }),
      load: async () => {
        loads += 1;
        return sharedCacheLoad(start + 60_000, 6001, 21);
      },
    });
    assert.equal(stale.cache.status, "STALE");
    assert.equal(stale.cache.refreshError, "SPX_0DTE_SHARED_CACHE_QUOTA_BLOCKED");
    assert.equal(stale.value.expectedMove.value, 20);
    assert.equal(loads, 0);
  });
});

describe("SPX Price Action Compass detector", () => {
  it("keeps current-session polling healthy and recovery bounded", () => {
    let state = { result: "IDLE" as const, recoveryAttempts: 0 };
    state = advanceSpxPriceActionRefreshState(state, "FAILED");
    assert.deepEqual(state, { result: "FAILED", recoveryAttempts: 0 });
    state = advanceSpxPriceActionRefreshState(state, "FAILED");
    state = advanceSpxPriceActionRefreshState(state, "FAILED");
    state = advanceSpxPriceActionRefreshState(state, "FAILED");
    assert.deepEqual(state, { result: "FAILED", recoveryAttempts: 3 });
    assert.deepEqual(advanceSpxPriceActionRefreshState(state, "READY"), { result: "READY", recoveryAttempts: 0 });
    assert.equal(getSpxPriceActionRefreshDelay("READY", 0), 60_000);
    assert.deepEqual([0, 1, 2].map(attempt => getSpxPriceActionRefreshDelay("FAILED", attempt)), [3_000, 15_000, 60_000]);
    assert.equal(getSpxPriceActionRefreshDelay("FAILED", 3), null);
    assert.equal(getSpxPriceActionRefreshDelay("IDLE", 0), null);
    assert.equal(shouldRefreshSpxCurrentSession({ selectedDate: "2026-07-13", tradingDate: "2026-07-13", minuteEt: 570, visible: true }), true);
    assert.equal(shouldRefreshSpxCurrentSession({ selectedDate: "2026-07-13", tradingDate: "2026-07-13", minuteEt: 959, visible: true }), true);
    assert.equal(shouldRefreshSpxCurrentSession({ selectedDate: "2026-07-13", tradingDate: "2026-07-13", minuteEt: 960, visible: true }), false);
    assert.equal(shouldRefreshSpxCurrentSession({ selectedDate: "2026-11-27", tradingDate: "2026-11-27", minuteEt: 779, visible: true }), true);
    assert.equal(shouldRefreshSpxCurrentSession({ selectedDate: "2026-11-27", tradingDate: "2026-11-27", minuteEt: 780, visible: true }), false);
    assert.equal(shouldRefreshSpxCurrentSession({ selectedDate: "2026-07-11", tradingDate: "2026-07-11", minuteEt: 600, visible: true }), false);
    assert.equal(shouldRefreshSpxCurrentSession({ selectedDate: "2026-12-25", tradingDate: "2026-12-25", minuteEt: 600, visible: true }), false);
    assert.equal(shouldRefreshSpxCurrentSession({ selectedDate: "2026-07-12", tradingDate: "2026-07-13", minuteEt: 600, visible: true }), false);
    assert.equal(shouldRefreshSpxCurrentSession({ selectedDate: "2026-07-13", tradingDate: "2026-07-13", minuteEt: 600, visible: false }), false);
  });

  it("sorts Signal Monitor patterns latest-first with deterministic ties without mutating input", () => {
    const pattern = (id: string, toIndex: number, fromIndex: number, confidence: number): SpxPriceActionPattern => ({
      id, type: "DOJI", name: id, label: id, category: "candle", direction: "neutral",
      candleIndices: [toIndex], fromIndex, toIndex, price: 100, confidence, description: id,
    });
    const input = [pattern("z", 8, 8, 0.9), pattern("b", 10, 9, 0.8), pattern("a", 10, 9, 0.8), pattern("c", 10, 8, 0.99)];
    const before = input.map((item) => item.id);

    assert.deepEqual(sortSpxPriceActionPatternsLatestFirst(input).map((item) => item.id), ["a", "b", "c", "z"]);
    assert.deepEqual(
      sortSpxPriceActionPatternsLatestFirst(input.filter((item) => item.id !== "a")).map((item) => item.id),
      ["b", "c", "z"],
    );
    assert.deepEqual(input.map((item) => item.id), before);
  });

  it("projects fullscreen coordinates and clamps pointer boundaries", () => {
    assert.deepEqual(projectSpxChartClientPoint({
      clientX: 800,
      clientY: 500,
      rect: { left: 0, top: 0, width: 1600, height: 1000 },
      viewBoxWidth: 1200,
      viewBoxHeight: 750,
    }), { x: 600, y: 375, scaleX: 0.75, scaleY: 0.75 });
    assert.deepEqual(projectSpxChartClientPoint({
      clientX: -40,
      clientY: 1200,
      rect: { left: 0, top: 0, width: 1600, height: 1000 },
      viewBoxWidth: 1200,
      viewBoxHeight: 750,
    }), { x: 0, y: 750, scaleX: 0.75, scaleY: 0.75 });
  });

  it("projects client coordinates through SVG offsets and CSS scaling", () => {
    assert.deepEqual(projectSpxChartClientPoint({
      clientX: 550,
      clientY: 360,
      rect: { left: 100, top: 60, width: 900, height: 600 },
      viewBoxWidth: 1800,
      viewBoxHeight: 1200,
    }), { x: 900, y: 600, scaleX: 2, scaleY: 2 });
  });

  it("detects deterministic candle patterns from source OHLCV geometry", () => {
    const patterns = detectSpxPriceActionPatterns(buildDetectorFixture());
    const types = new Set(patterns.map((pattern) => pattern.type));

    assert.equal(types.has("PIN_BAR_BULLISH"), true);
    assert.equal(types.has("ENGULFING_BULLISH"), true);
    assert.equal(types.has("INSIDE_BAR"), true);
    assert.equal(types.has("DOJI"), true);
    assert.ok(patterns.every((pattern) => pattern.confidence >= 0 && pattern.confidence <= 1));
  });

  it("derives support and resistance zones from clustered swing touches", () => {
    const fixture = buildZoneFixture();
    const swings = findSpxPriceActionSwingPoints(fixture, 1, 1);
    const zones = deriveSpxSupportResistanceZones(fixture, { swingStrength: 1, tolerancePercent: 0.003 });

    assert.ok(swings.highs.length >= 2);
    assert.ok(swings.lows.length >= 2);
    assert.ok(zones.some((zone) => zone.type === "resistance" && Math.abs(zone.price - 105) < 0.4));
    assert.ok(zones.some((zone) => zone.type === "support" && Math.abs(zone.price - 98) < 0.4));
  });

  it("builds a stable analysis response shape", () => {
    const payload = buildSpxPriceActionCompassResponse({
      timeframe: "5m",
      candles: buildDetectorFixture(),
      source: {
        provider: "test",
        label: "Fixture",
        symbol: "SPX",
        range: "fixture",
        interval: "5m",
        fetchedAt: "2026-06-01T15:00:00.000Z",
        note: "test",
      },
    });

    assert.equal(payload.ticker, "SPX");
    assert.equal(payload.timeframe, "5m");
    assert.ok(payload.candles.length > 0);
    assert.ok(Array.isArray(payload.patterns));
    assert.ok(Array.isArray(payload.zones));
    assert.equal(typeof payload.summary.patternCounts, "object");
    assert.equal(payload.source.provider, "test");
  });
});

describe("SPX Price Action Compass API", () => {
  it("checks live samples against receipt time after slow requests without widening freshness limits", async (t) => {
    const start = Date.parse("2026-11-23T16:00:00.000Z");
    let clock = start;
    let sampleAgeMs = 0;
    t.mock.method(Date, "now", () => clock);
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
      clock += 4_000;
      if (String(input).endsWith("/market-data/sessions")) {
        return Response.json({ "2026-11-23": sessionMetadata(start - 3_600_000, start + 3_600_000, { current: true }) });
      }
      return Response.json([{ datetimeUnix: (clock - sampleAgeMs) / 1_000, spx: "6000", spxExpectedMove: "25" }]);
    });
    for (const query of ["timeframe=5m", "view=price-overlay"]) {
      for (const age of [0, 600_001, -5_001]) {
        clock = start;
        sampleAgeMs = age;
        const response = await getSpxPriceActionCompassApi({
          request: new Request(`https://example.com/api/spx-price-action-compass?${query}&date=2026-11-23`),
          env: { ZERO_DTE_SPX_API_TOKEN: "secret-token" },
        });
        const body = await response.json() as { errorCode?: string; source: { priceAgeMs: number } };
        assert.equal(response.status, age === 0 ? 200 : 502, `${query}, sample age ${age}ms after receipt`);
        if (age === 0) assert.equal(body.source.priceAgeMs, 0);
        else assert.equal(body.errorCode, "ZERO_DTE_SPX_STALE");
      }
    }
  });

  it("bounds dated Yahoo history to the selected ET session and excludes later candles", async () => {
    const priorFetch = globalThis.fetch;
    const times = ["2026-07-09T14:00:00Z", "2026-07-10T14:00:00Z", "2026-07-13T14:00:00Z"].map(t => Date.parse(t) / 1000);
    globalThis.fetch = (async () => Response.json({chart:{result:[{meta:{symbol:"^SPX"},
      timestamp:times, indicators:{quote:[{open:[6000,6001,6002],high:[6002,6003,6004],low:[5998,5999,6000],close:[6001,6002,6003],volume:[10,20,30]}]},
    }]}})) as typeof fetch;
    try {
      for (const view of ["timeframe=5m", "view=price-overlay"]) {
        const response = await getSpxPriceActionCompassApi({request:new Request(`https://example.com/api/spx-price-action-compass?${view}&date=2026-07-10`),env:{SPX_PRICE_ACTION_TEST_NOW_MS:Date.parse("2026-07-14T14:00:00Z")}});
        const payload = await response.json() as {candles:SpxPriceActionCandle[]};
        assert.equal(response.status,200);
        assert.ok(payload.candles.length>0);
        assert.ok(payload.candles.every(c => c.time < Date.parse("2026-07-11T04:00:00Z")));
        if(view.startsWith("view=")) assert.equal(payload.candles.length,1);
      }
    } finally {globalThis.fetch=priorFetch;}
  });
  it("returns an explicit empty window when Yahoo has no candle for the selected ET session", async () => {
    const priorFetch = globalThis.fetch;
    const times = ["2026-07-09T14:00:00Z", "2026-07-10T14:00:00Z", "2026-07-13T14:00:00Z"].map(t => Date.parse(t) / 1000);
    globalThis.fetch = (async () => Response.json({chart:{result:[{meta:{symbol:"^SPX"},
      timestamp:times, indicators:{quote:[{open:[6000,6001,6002],high:[6002,6003,6004],low:[5998,5999,6000],close:[6001,6002,6003],volume:[10,20,30]}]},
    }]}})) as typeof fetch;
    try {
      for (const query of ["timeframe=1m", "timeframe=5m", "timeframe=15m", "timeframe=4h", "timeframe=1d", "timeframe=5m&view=price-overlay"]) {
        const response = await getSpxPriceActionCompassApi({request:new Request(`https://example.com/api/spx-price-action-compass?${query}&date=2026-07-12`),env:{SPX_PRICE_ACTION_TEST_NOW_MS:Date.parse("2026-07-14T14:00:00Z")}});
        const payload = await response.json() as {candles:SpxPriceActionCandle[]; warnings:string[]};
        assert.equal(response.status,200);
        assert.deepEqual(payload.candles,[]);
        assert.ok(payload.warnings.some(warning => /No SPX OHLCV candles/.test(warning)));
      }
    } finally {globalThis.fetch=priorFetch;}
  });
  it("daily candle labels retain the trading date across DST while intraday labels use ET", () => {
    const candle = (date: string) => ({ date_iso: date, time: Date.parse(date + "T00:00:00Z"), open: 100, high: 102, low: 99, close: 101, volume: 1000 });
    for (const date of ["2026-07-13", "2026-11-02", "2026-03-09"]) assert.equal(formatSpxCandleTime(candle(date), "1d", true), `${date} session`);
    assert.equal(formatSpxCandleTime({ ...candle("2026-07-13"), time: Date.parse("2026-07-13T14:30:00Z") }, "5m"), "2026-07-13 10:30 ET");
    assert.equal(formatSpxCandleTime({ ...candle("2026-11-02"), time: Date.parse("2026-11-02T14:30:00Z") }, "5m", true), "2026-11-02 09:30:00 ET");
  });
  it("builds a Compass request for the Board-selected session date", () => {
    assert.equal(
      buildSpxPriceActionCompassRequestUrl("5m", "2026-09-25"),
      "/api/spx-price-action-compass?timeframe=5m&date=2026-09-25",
    );
    assert.equal(
      buildSpxPriceActionCompassRequestUrl("15m", null),
      "/api/spx-price-action-compass?timeframe=15m",
    );
  });

  it("requires a real YYYY-MM-DD selected date before any upstream or cache lookup", async () => {
    assert.equal(isStrictIsoDate("2026-02-28"), true);
    assert.equal(isStrictIsoDate("2026-02-30"), false);
    assert.equal(isStrictIsoDate("2026-2-08"), false);
    let calls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      calls += 1;
      throw new Error("must not fetch");
    }) as typeof fetch;
    try {
      for (const query of ["view=price-overlay", "view=price-overlay&date=2026-02-30", "timeframe=5m&date=2026-02-30"]) {
        const response = await getSpxPriceActionCompassApi({
          request: new Request(`https://example.com/api/spx-price-action-compass?${query}`),
          env: { ZERO_DTE_SPX_API_TOKEN: "secret-token" },
        });
        assert.equal(response.status, 400);
        assert.equal(response.headers.get("cache-control"), "no-store");
      }
      assert.equal(calls, 0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("returns source, candles, patterns, zones, trend, and summary in the API response", async () => {
    const response = await getSpxPriceActionCompassApi({
      request: new Request("https://example.com/api/spx-price-action-compass?timeframe=5m"),
      env: { SPX_PRICE_ACTION_TEST_CANDLES: buildDetectorFixture() },
    });
    const payload = await response.json() as {
      ticker: string;
      timeframe: string;
      candles: SpxPriceActionCandle[];
      patterns: unknown[];
      zones: unknown[];
      trend: { direction: string; labels: unknown[] };
      summary: { latestClose: number | null; latestPattern: unknown | null };
      source: { provider: string; interval: string };
    };

    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") || "", /application\/json; charset=utf-8/);
    assert.equal(payload.ticker, "SPX");
    assert.equal(payload.timeframe, "5m");
    assert.ok(payload.candles.length > 0);
    assert.ok(payload.patterns.length > 0);
    assert.ok(Array.isArray(payload.zones));
    assert.ok(Array.isArray(payload.trend.labels));
    assert.equal(typeof payload.summary.latestClose, "number");
    assert.ok(payload.summary.latestPattern);
    assert.equal(payload.source.provider, "test");
  });

  it("returns a compact dense 1-minute series for the GEX pressure overlay without pattern payload", async () => {
    const fixture = buildDetectorFixture();
    const response = await getSpxPriceActionCompassApi({
      request: new Request("https://example.com/api/spx-price-action-compass?timeframe=15m&view=price-overlay&date=2026-08-20"),
      env: { SPX_PRICE_ACTION_TEST_CANDLES: fixture },
    });
    const payload = await response.json() as {
      timeframe: string;
      candles: SpxPriceActionCandle[];
      source: { provider: string; note: string };
      patterns?: unknown[];
    };

    assert.equal(response.status, 200);
    assert.equal(payload.timeframe, "1m");
    assert.equal(payload.candles.length, fixture.length);
    assert.equal(payload.patterns, undefined);
    assert.equal(payload.source.provider, "test");
    assert.match(payload.source.note, /GEX pressure overlay/);
  });

  it("selects a compact ranked actionable subset without changing detector patterns", () => {
    const candles = Array.from({ length: 100 }, (_, index) => candle(index, 100, 101, 99, 100));
    const pattern = (id: string, toIndex: number, confidence: number, direction: SpxPriceActionPattern["direction"], type: SpxPriceActionPattern["type"], price = 100): SpxPriceActionPattern => ({
      id, type, name: id, label: id, category: "candle", direction,
      candleIndices: [toIndex], fromIndex: toIndex, toIndex, price, confidence, description: id,
    });
    const patterns = [
      pattern("selected-old", 4, 0.4, "neutral", "DOJI"),
      pattern("old", 18, 0.95, "bullish", "ENGULFING_BULLISH"),
      pattern("low-confidence", 99, 0.79, "bullish", "ENGULFING_BULLISH"),
      pattern("neutral", 99, 0.99, "neutral", "DOJI"),
      pattern("duplicate-weaker", 90, 0.8, "bullish", "ENGULFING_BULLISH"),
      pattern("duplicate-winner", 96, 0.82, "bullish", "ENGULFING_BULLISH"),
      pattern("near-resistance", 94, 0.8, "bearish", "PIN_BAR_BEARISH", 105),
      pattern("third", 93, 0.8, "bullish", "PIN_BAR_BULLISH"),
      pattern("fourth", 92, 0.8, "bearish", "ENGULFING_BEARISH"),
    ];
    const zones: SpxPriceActionZone[] = [{
      id: "resistance-105", type: "resistance", price: 105, minPrice: 104.8, maxPrice: 105.2,
      strength: 4, touches: [], distanceToLastPercent: 0,
    }];
    const before = patterns.map((item) => item.id);

    const selected = selectActionablePatterns({ patterns, candles, zones, selectedPatternId: "selected-old" });

    assert.deepEqual(selected.map((item) => item.pattern.id), ["near-resistance", "duplicate-winner", "third", "selected-old"]);
    assert.equal(selected[0].confluenceZone?.id, "resistance-105");
    assert.equal(selected.some((item) => item.pattern.id === "old"), false);
    assert.equal(selected.some((item) => item.pattern.id === "low-confidence"), false);
    assert.equal(selected.some((item) => item.pattern.id === "neutral"), false);
    assert.equal(selected.some((item) => item.pattern.id === "duplicate-weaker"), false);
    assert.deepEqual(patterns.map((item) => item.id), before);
  });

  it("uses 0DTESPX during an active session when its upcoming marker is stale", async () => {
    const originalFetch = globalThis.fetch;
    // Pin a real trading day and keep all fixture seconds inside one completed
    // minute so this source-contract test is independent of wall-clock date.
    const now = Date.parse("2026-09-09T15:00:50.000Z");
    const datetime = new Date(now).toISOString();
    const sessionDate = "2026-09-09";
    const calls: Array<{ url: string; authorization: string | null }> = [];
    globalThis.fetch = (async (input, init) => {
      const url = String(input);
      calls.push({ url, authorization: new Headers(init?.headers).get("authorization") });
      if (url.endsWith("/market-data/sessions")) return Response.json({ [sessionDate]: sessionMetadata(now - 3_600_000, now + 3_600_000, { upcoming: true }) });
      return Response.json([
        { datetime, datetimeUnix: Math.floor(now / 1000) - 2, spx: "6000.25", spx_expected_move: "42.5" },
        { datetime: new Date(now - 1_000).toISOString(), datetimeUnix: Math.floor(now / 1000) - 1, spx: "6001.50", spx_expected_move: "42.75" },
        { datetime: new Date(now).toISOString(), datetimeUnix: Math.floor(now / 1000), spx: "5999.75", spx_expected_move: "43" },
      ]);
    }) as typeof fetch;
    try {
      const response = await getSpxPriceActionCompassApi({
        request: new Request(`https://example.com/api/spx-price-action-compass?view=price-overlay&date=${sessionDate}`),
        env: { ZERO_DTE_SPX_API_TOKEN: "secret-token", SPX_PRICE_ACTION_TEST_NOW_MS: now },
      });
      const payload = await response.json() as { source: { provider: string; interval: string; latestSampleAt: string; status: string; sessionState: string; sessionStartAt: string; expectedMove: { status: string; value: number; sampleAt: string; ageMs: number; lagMs: number; errorCode: string | null } }; candles: SpxPriceActionCandle[] };

      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "public, max-age=15");
      assert.equal(payload.source.provider, "0dtespx");
      assert.equal(payload.source.sessionState, "LIVE");
      assert.equal(payload.source.sessionStartAt, new Date(now - 3_600_000).toISOString());
      assert.equal(payload.source.interval, "1s->1m");
      assert.equal(payload.source.status, "READY");
      assert.ok(payload.source.latestSampleAt);
      assert.equal(payload.source.expectedMove.status, "READY");
      assert.equal(payload.source.expectedMove.value, 43);
      assert.equal(payload.source.expectedMove.sampleAt, new Date(now).toISOString());
      assert.ok(payload.source.expectedMove.ageMs >= 0 && payload.source.expectedMove.ageMs <= 10 * 60_000);
      assert.equal(payload.source.expectedMove.lagMs, 0);
      assert.equal(payload.source.expectedMove.errorCode, null);
      assert.equal(shouldCacheSpxPriceActionResponse(true, payload.source), true);
      assert.equal(payload.candles.length, 1);
      assert.equal(payload.candles[0].open, 6000.25);
      assert.equal(payload.candles[0].high, 6001.5);
      assert.equal(payload.candles[0].low, 5999.75);
      assert.deepEqual(calls.map((call) => call.authorization), ["secret-token", "secret-token"]);
      assert.match(calls[1].url, new RegExp(`/market-data/historical/${sessionDate}`));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("shares both 0DTESPX session metadata and intraday history across visitors", async () => {
    const originalFetch = globalThis.fetch;
    const db = new SharedCacheMemoryD1();
    const now = Date.parse("2026-09-09T15:00:50.000Z");
    const sessionDate = "2026-09-09";
    let sessionLoads = 0;
    let historyLoads = 0;
    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url.endsWith("/market-data/sessions")) {
        sessionLoads += 1;
        return Response.json({ [sessionDate]: sessionMetadata(now - 3_600_000, now + 3_600_000, { current: true }) });
      }
      historyLoads += 1;
      return Response.json([{
        datetimeUnix: Math.floor(now / 1_000),
        spx: "6000",
        spx_expected_move: "25",
      }]);
    }) as typeof fetch;
    try {
      const call = async (at: number) => {
        const response = await getSpxPriceActionCompassApi({
          request: new Request(`https://example.com/api/spx-price-action-compass?view=price-overlay&date=${sessionDate}`),
          env: {
            ZERO_DTE_SPX_API_TOKEN: "secret-token",
            MARKET_CACHE_DB: db,
            SPX_PRICE_ACTION_TEST_NOW_MS: at,
          },
        });
        assert.equal(response.status, 200);
        return response.json() as Promise<{ source: { sharedCache: { status: string } } }>;
      };
      const first = await call(now);
      const second = await call(now + 30_000);
      assert.equal(first.source.sharedCache.status, "REFRESHED");
      assert.equal(second.source.sharedCache.status, "HIT");
      assert.equal(sessionLoads, 1, "shared-cache readers must not refetch provider session metadata");
      assert.equal(historyLoads, 1, "shared-cache readers must not refetch provider intraday history");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("serves an existing shared snapshot as explicit stale pressure-map context when provider refresh is stale", async () => {
    const originalFetch = globalThis.fetch;
    const db = new SharedCacheMemoryD1();
    const sampleMs = Date.parse("2026-09-09T15:00:00.000Z");
    const sessionDate = "2026-09-09";
    const session = sessionMetadata(sampleMs - 3_600_000, sampleMs + 3_600_000, { current: true });
    globalThis.fetch = (async (input) => String(input).endsWith("/market-data/sessions")
      ? Response.json({ [sessionDate]: session })
      : Response.json([{ datetimeUnix: Math.floor(sampleMs / 1_000), spx: "6000", spx_expected_move: "25" }])) as typeof fetch;
    try {
      const request = new Request(`https://example.com/api/spx-price-action-compass?view=price-overlay&date=${sessionDate}`);
      const first = await getSpxPriceActionCompassApi({
        request,
        env: { ZERO_DTE_SPX_API_TOKEN: "secret-token", MARKET_CACHE_DB: db, SPX_PRICE_ACTION_TEST_NOW_MS: sampleMs },
      });
      assert.equal(first.status, 200);

      const stale = await getSpxPriceActionCompassApi({
        request,
        env: { ZERO_DTE_SPX_API_TOKEN: "secret-token", MARKET_CACHE_DB: db, SPX_PRICE_ACTION_TEST_NOW_MS: sampleMs + 11 * 60_000 },
      });
      const payload = await stale.json() as {
        candles: SpxPriceActionCandle[];
        source: { status: string; routingReason: string; expectedMove: { status: string; value: number }; sharedCache: { status: string; refreshError?: string } };
        warnings: string[];
      };
      assert.equal(stale.status, 200);
      assert.equal(stale.headers.get("cache-control"), "public, max-age=15");
      assert.equal(payload.source.status, "STALE");
      assert.match(payload.source.routingReason, /RETAINED_STALE_SHARED_CACHE$/);
      assert.equal(payload.source.expectedMove.status, "STALE");
      assert.equal(payload.source.expectedMove.value, 25);
      assert.equal(payload.source.sharedCache.status, "STALE");
      assert.equal(payload.source.sharedCache.refreshError, "ZERO_DTE_SPX_STALE");
      assert.equal(payload.candles.length, 1);
      assert.match(payload.warnings.join(" "), /context only/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("keeps a cold stale 0DTESPX response fail-closed when no verified shared snapshot exists", async () => {
    const originalFetch = globalThis.fetch;
    const db = new SharedCacheMemoryD1();
    const nowMs = Date.parse("2026-09-09T15:00:00.000Z");
    const sampleMs = nowMs - 11 * 60_000;
    const sessionDate = "2026-09-09";
    globalThis.fetch = (async (input) => String(input).endsWith("/market-data/sessions")
      ? Response.json({ [sessionDate]: sessionMetadata(nowMs - 3_600_000, nowMs + 3_600_000, { current: true }) })
      : Response.json([{ datetimeUnix: Math.floor(sampleMs / 1_000), spx: "6000", spx_expected_move: "25" }])) as typeof fetch;
    try {
      const response = await getSpxPriceActionCompassApi({
        request: new Request(`https://example.com/api/spx-price-action-compass?view=price-overlay&date=${sessionDate}`),
        env: { ZERO_DTE_SPX_API_TOKEN: "secret-token", MARKET_CACHE_DB: db, SPX_PRICE_ACTION_TEST_NOW_MS: nowMs },
      });
      const payload = await response.json() as { errorCode: string; candles: SpxPriceActionCandle[]; source: { status: string }; warnings: string[] };
      assert.equal(response.status, 502);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(payload.source.status, "STALE");
      assert.deepEqual(payload.candles, []);
      assert.equal(payload.errorCode, "ZERO_DTE_SPX_STALE");
      assert.deepEqual(payload.warnings, ["SPX source is unavailable; no verified candles are available."]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("still edge-caches current SPX prices when Expected Move is unavailable", async () => {
    const originalFetch = globalThis.fetch;
    const now = Date.parse("2026-09-09T15:00:50.000Z");
    const sessionDate = "2026-09-09";
    globalThis.fetch = (async (input) => String(input).endsWith("/market-data/sessions")
      ? Response.json({ [sessionDate]: sessionMetadata(now - 3_600_000, now + 3_600_000, { current: true }) })
      : Response.json([
        { datetimeUnix: Math.floor((now - 1_000) / 1_000), spx: "6000.25", spx_expected_move: "42.5" },
        { datetimeUnix: Math.floor(now / 1_000), spx: "6001.50", spx_expected_move: "bad" },
      ])) as typeof fetch;
    try {
      const response = await getSpxPriceActionCompassApi({
        request: new Request(`https://example.com/api/spx-price-action-compass?view=price-overlay&date=${sessionDate}`),
        env: { ZERO_DTE_SPX_API_TOKEN: "secret-token", SPX_PRICE_ACTION_TEST_NOW_MS: now },
      });
      const payload = await response.json() as { source: { provider: "0dtespx"; expectedMove: { status: "UNAVAILABLE"; value: null } } };

      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "public, max-age=15");
      assert.equal(payload.source.expectedMove.status, "UNAVAILABLE");
      assert.equal(shouldCacheSpxPriceActionResponse(true, payload.source), true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("fails closed with a safe 0DTESPX error when the current-session source is rate limited", async () => {
    const originalFetch = globalThis.fetch;
    const sessionDate = "2026-09-09";
    const now = Date.parse("2026-09-09T15:00:00.000Z");
    globalThis.fetch = (async (input) => String(input).endsWith("/market-data/sessions")
      ? Response.json({ [sessionDate]: sessionMetadata(now - 3_600_000, now + 3_600_000, { current: true }) })
      : Response.json({ error: "rate_limit_exceeded" }, { status: 429 })) as typeof fetch;
    try {
      const response = await getSpxPriceActionCompassApi({
        request: new Request("https://example.com/api/spx-price-action-compass?timeframe=1m"),
        env: { ZERO_DTE_SPX_API_TOKEN: "secret-token", SPX_PRICE_ACTION_TEST_NOW_MS: now },
      });
      const payload = await response.json() as { errorCode: string; source: { provider: string; status: string; range: string; interval: string }; warnings: string[] };
      assert.equal(response.status, 502);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(payload.source.provider, "0dtespx");
      assert.equal(payload.source.status, "UNAVAILABLE");
      assert.equal(payload.source.range, "current RTH session");
      assert.equal(payload.source.interval, "1s->1m");
      assert.equal(payload.errorCode, "ZERO_DTE_SPX_RATE_LIMITED");
      assert.deepEqual(payload.warnings, ["SPX source is unavailable; no verified candles are available."]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("keeps the same ET date on 0DTESPX at 15:59, 16:01, and 16:15 without regressing the final timestamp", async () => {
    const originalFetch = globalThis.fetch;
    const date = "2026-07-13";
    const startMs = Date.parse("2026-07-13T13:30:00.000Z");
    const endMs = Date.parse("2026-07-13T20:00:00.000Z");
    const samples = [
      { nowMs: Date.parse("2026-07-13T19:59:00.000Z"), current: true, latestMs: Date.parse("2026-07-13T19:59:00.000Z"), state: "LIVE", cache: "public, max-age=15" },
      { nowMs: Date.parse("2026-07-13T20:01:00.000Z"), current: false, latestMs: endMs, state: "CLOSED", cache: "public, max-age=3600" },
      { nowMs: Date.parse("2026-07-13T20:15:00.000Z"), current: false, latestMs: endMs, state: "CLOSED", cache: "public, max-age=3600" },
    ] as const;
    const latestTimes: string[] = [];
    try {
      for (const sample of samples) {
        const calls: string[] = [];
        globalThis.fetch = (async (input) => {
          const url = String(input);
          calls.push(url);
          if (url.endsWith("/market-data/sessions")) {
            return Response.json({ [date]: sessionMetadata(startMs, endMs, sample.current ? { current: true } : {}) });
          }
          if (url.includes(`/market-data/historical/${date}`)) {
            return Response.json([
              { datetime: new Date(startMs + 60_000).toISOString(), spx: 6000, spx_expected_move: 25 },
              { datetime: new Date(sample.latestMs).toISOString(), spx: 6010, spx_expected_move: 26 },
            ]);
          }
          throw new Error(`unexpected Yahoo fallback: ${url}`);
        }) as typeof fetch;
        const response = await getSpxPriceActionCompassApi({
          request: new Request(`https://example.com/api/spx-price-action-compass?view=price-overlay&date=${date}`),
          env: { ZERO_DTE_SPX_API_TOKEN: "secret-token", SPX_PRICE_ACTION_TEST_NOW_MS: sample.nowMs },
        });
        const payload = await response.json() as { source: { provider: string; sessionState: string; latestSampleAt: string; priceAgeMs: number; routingReason: string }; candles: SpxPriceActionCandle[] };
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("cache-control"), sample.cache);
        assert.equal(payload.source.provider, "0dtespx");
        assert.equal(payload.source.sessionState, sample.state);
        assert.match(payload.source.routingReason, /CURRENT_ET_SESSION_(LIVE|CLOSED_HISTORICAL)/);
        assert.equal(payload.candles.at(-1)?.time, sample.latestMs);
        latestTimes.push(payload.source.latestSampleAt);
        assert.deepEqual(calls.map((url) => new URL(url).hostname), ["api.0dtespx.com", "api.0dtespx.com"]);
      }
      assert.deepEqual(latestTimes, [
        "2026-07-13T19:59:00.000Z",
        "2026-07-13T20:00:00.000Z",
        "2026-07-13T20:00:00.000Z",
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("uses provider metadata for a half-day close and never falls back to Yahoo when post-close history fails", async () => {
    const originalFetch = globalThis.fetch;
    const date = "2026-11-27";
    const startMs = Date.parse("2026-11-27T14:30:00.000Z");
    const endMs = Date.parse("2026-11-27T18:00:00.000Z");
    const nowMs = Date.parse("2026-11-27T18:15:00.000Z");
    const calls: string[] = [];
    globalThis.fetch = (async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/market-data/sessions")) return Response.json({ [date]: sessionMetadata(startMs, endMs) });
      if (url.includes(`/market-data/historical/${date}`)) return Response.json({ error: "finalization" }, { status: 503 });
      throw new Error(`unexpected Yahoo fallback: ${url}`);
    }) as typeof fetch;
    try {
      const response = await getSpxPriceActionCompassApi({
        request: new Request(`https://example.com/api/spx-price-action-compass?view=price-overlay&date=${date}`),
        env: { ZERO_DTE_SPX_API_TOKEN: "secret-token", SPX_PRICE_ACTION_TEST_NOW_MS: nowMs },
      });
      const payload = await response.json() as { errorCode: string; source: { provider: string; sessionState: string; sessionEndAt: string; routingReason: string }; warnings: string[] };
      assert.equal(response.status, 502);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(payload.source.provider, "0dtespx");
      assert.equal(payload.source.sessionState, "CLOSED");
      assert.equal(payload.source.sessionEndAt, new Date(endMs).toISOString());
      assert.equal(payload.source.routingReason, "CURRENT_ET_SESSION_CLOSED_HISTORICAL");
      assert.equal(payload.errorCode, "ZERO_DTE_SPX_UPSTREAM_UNAVAILABLE");
      assert.deepEqual(payload.warnings, ["SPX source is unavailable; no verified candles are available."]);
      assert.equal(calls.length, 2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("fails closed instead of using Yahoo when today's provider session metadata is missing", async () => {
    const originalFetch = globalThis.fetch;
    const date = "2026-07-13";
    const nowMs = Date.parse("2026-07-13T20:15:00.000Z");
    const calls: string[] = [];
    globalThis.fetch = (async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/market-data/sessions")) return Response.json({});
      throw new Error(`unexpected Yahoo fallback: ${url}`);
    }) as typeof fetch;
    try {
      const response = await getSpxPriceActionCompassApi({
        request: new Request(`https://example.com/api/spx-price-action-compass?view=price-overlay&date=${date}`),
        env: { ZERO_DTE_SPX_API_TOKEN: "secret-token", SPX_PRICE_ACTION_TEST_NOW_MS: nowMs },
      });
      const payload = await response.json() as { errorCode: string; source: { provider: string; sessionState: string }; warnings: string[] };
      assert.equal(response.status, 502);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(payload.source.provider, "0dtespx");
      assert.equal(payload.source.sessionState, "UNAVAILABLE");
      assert.equal(payload.errorCode, "ZERO_DTE_SPX_RESPONSE_INVALID");
      assert.deepEqual(payload.warnings, ["SPX source is unavailable; no verified candles are available."]);
      assert.equal(calls.length, 1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("routes a non-trading current ET date to Yahoo without calling 0DTESPX", async () => {
    const originalFetch = globalThis.fetch;
    const nowMs = Date.parse("2026-09-26T16:00:00.000Z");
    const yahooPayload = { chart: { result: [{ meta: { symbol: "^SPX" },
      timestamp: [Math.floor(Date.parse("2026-09-25T20:00:00.000Z") / 1_000)],
      indicators: { quote: [{ open: [6660], high: [6670], low: [6650], close: [6665], volume: [10] }] },
    }] } };
    const urls: string[] = [];
    globalThis.fetch = (async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.includes("query1.finance.yahoo.com")) return Response.json(yahooPayload);
      throw new Error(`unexpected non-trading-day route: ${url}`);
    }) as typeof fetch;
    try {
      const response = await getSpxPriceActionCompassApi({
        request: new Request("https://example.com/api/spx-price-action-compass?timeframe=5m"),
        env: { ZERO_DTE_SPX_API_TOKEN: "secret-token", SPX_PRICE_ACTION_TEST_NOW_MS: nowMs },
      });
      const payload = await response.json() as { source: { provider: string; routingReason: string }; candles: SpxPriceActionCandle[] };
      assert.equal(response.status, 200);
      assert.equal(payload.source.provider, "yahoo");
      assert.equal(payload.source.routingReason, "NON_TRADING_DAY_USES_YAHOO");
      assert.equal(payload.candles.length, 1);
      assert.equal(urls.filter((url) => url.endsWith("/market-data/sessions")).length, 0);
      assert.equal(urls.filter((url) => url.includes("query1.finance.yahoo.com")).length, 1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("marks the post-close provider race FINALIZING and refuses an incomplete final sample", async () => {
    const originalFetch = globalThis.fetch;
    const date = "2026-07-13";
    const startMs = Date.parse("2026-07-13T13:30:00.000Z");
    const endMs = Date.parse("2026-07-13T20:00:00.000Z");
    const nowMs = endMs + 60_000;
    globalThis.fetch = (async (input) => String(input).endsWith("/market-data/sessions")
      ? Response.json({ [date]: sessionMetadata(startMs, endMs, { current: true }) })
      : Response.json([{ datetime: new Date(endMs - 60_001).toISOString(), spx: 6000, spx_expected_move: 25 }])) as typeof fetch;
    try {
      const response = await getSpxPriceActionCompassApi({
        request: new Request(`https://example.com/api/spx-price-action-compass?view=price-overlay&date=${date}`),
        env: { ZERO_DTE_SPX_API_TOKEN: "secret-token", SPX_PRICE_ACTION_TEST_NOW_MS: nowMs },
      });
      const payload = await response.json() as { errorCode: string; source: { provider: string; sessionState: string; routingReason: string }; warnings: string[] };
      assert.equal(response.status, 502);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(payload.source.provider, "0dtespx");
      assert.equal(payload.source.sessionState, "FINALIZING");
      assert.equal(payload.source.routingReason, "CURRENT_ET_SESSION_FINALIZING");
      assert.equal(payload.errorCode, "ZERO_DTE_SPX_FINALIZING");
      assert.deepEqual(payload.warnings, ["SPX source is unavailable; no verified candles are available."]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("routes pre-open and older-date 1m plus 4h/1d to Yahoo", async () => {
    const originalFetch = globalThis.fetch;
    const date = "2026-07-13";
    const olderDate = "2026-07-10";
    const startMs = Date.parse("2026-07-13T13:30:00.000Z");
    const endMs = Date.parse("2026-07-13T20:00:00.000Z");
    const nowMs = Date.parse("2026-07-13T12:00:00.000Z");
    const yahooPayload = { chart: { result: [{ meta: { symbol: "^SPX" },
      timestamp: [Math.floor(startMs / 1_000)],
      indicators: { quote: [{ open: [6000], high: [6002], low: [5998], close: [6001], volume: [10] }] },
    }] } };
    const urls: string[] = [];
    globalThis.fetch = (async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith("/market-data/sessions")) return Response.json({ [date]: sessionMetadata(startMs, endMs, { upcoming: true }) });
      if (url.includes("query1.finance.yahoo.com")) return Response.json(yahooPayload);
      throw new Error(`unexpected route: ${url}`);
    }) as typeof fetch;
    try {
      const requests = [
        `view=price-overlay&date=${date}`,
        `view=price-overlay&date=${olderDate}`,
        `timeframe=5m&date=${olderDate}`,
        "timeframe=4h",
        "timeframe=1d",
      ];
      for (const query of requests) {
        const response = await getSpxPriceActionCompassApi({
          request: new Request(`https://example.com/api/spx-price-action-compass?${query}`),
          env: { ZERO_DTE_SPX_API_TOKEN: "secret-token", SPX_PRICE_ACTION_TEST_NOW_MS: nowMs },
        });
        const payload = await response.json() as { source: { provider: string; sessionState?: string; routingReason: string } };
        assert.equal(response.status, 200);
        assert.equal(payload.source.provider, "yahoo");
      }
      assert.equal(urls.filter((url) => url.endsWith("/market-data/sessions")).length, 1);
      assert.equal(urls.filter((url) => url.includes("/market-data/historical/")).length, 0);
      assert.equal(urls.filter((url) => url.includes("query1.finance.yahoo.com")).length, 5);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("0DTESPX intraday normalization", () => {
  it("fails closed when a retained live shared-cache price becomes stale", () => {
    const sampleMs = Date.parse("2026-09-09T14:30:00.000Z");
    assert.throws(
      () => refreshZeroDteSpxIntradayFreshness(
        sharedCacheValue(sampleMs, 6000, 25),
        sampleMs + 11 * 60_000,
        { state: "LIVE", dataEndAt: "2026-09-09T20:00:00.000Z" },
      ),
      (error: unknown) => error instanceof ZeroDteSpxError && error.code === "ZERO_DTE_SPX_STALE",
    );
  });

  it("reclassifies a verified retained price and Expected Move as stale display context", () => {
    const sampleMs = Date.parse("2026-09-09T14:30:00.000Z");
    const retained = retainZeroDteSpxIntradayContext(
      sharedCacheValue(sampleMs, 6000, 25),
      sampleMs + 11 * 60_000,
      { state: "LIVE", dataEndAt: "2026-09-09T20:00:00.000Z" },
    );
    assert.equal(retained.priceAgeMs, 11 * 60_000);
    assert.equal(retained.expectedMove.status, "STALE");
    assert.equal(retained.expectedMove.value, 25);
    assert.equal(retained.expectedMove.errorCode, "ZERO_DTE_SPX_EXPECTED_MOVE_STALE");
  });

  it("classifies live, finalizing, closed, upcoming, and half-day sessions from provider metadata", () => {
    const date = "2026-11-27";
    const startMs = Date.parse("2026-11-27T14:30:00.000Z");
    const endMs = Date.parse("2026-11-27T18:00:00.000Z");
    assert.equal(resolveZeroDteSpxSession({ [date]: sessionMetadata(startMs, endMs, { upcoming: true }) }, date, startMs - 1)?.state, "UPCOMING");
    assert.equal(resolveZeroDteSpxSession({ [date]: sessionMetadata(startMs, endMs, { upcoming: true }) }, date, startMs + 1)?.state, "LIVE");
    assert.equal(resolveZeroDteSpxSession({ [date]: sessionMetadata(startMs, endMs, { current: true }) }, date, endMs - 1)?.state, "LIVE");
    assert.equal(resolveZeroDteSpxSession({ [date]: sessionMetadata(startMs, endMs, { current: true }) }, date, endMs + 1)?.state, "FINALIZING");
    assert.equal(resolveZeroDteSpxSession({ [date]: sessionMetadata(startMs, endMs) }, date, endMs + 1)?.state, "CLOSED");
    assert.throws(
      () => resolveZeroDteSpxSession({ [date]: sessionMetadata(startMs, endMs, { current: true, upcoming: true }) }, date, startMs),
      /ZERO_DTE_SPX_RESPONSE_INVALID/,
    );
  });

  it("accepts only missing/null newest-row EM backfill within 60,000ms", () => {
    const now = Date.parse("2026-08-20T14:31:03.001Z");
    const row = (time: number, spx: number | undefined, em: unknown, include = true) => ({
      datetime: new Date(time).toISOString(),
      ...(spx === undefined ? {} : { spx }),
      ...(include ? { spx_expected_move: em } : {}),
    });
    const acceptedMissing = normalizeZeroDteSpxOneMinuteCandles([
      row(now - ZERO_DTE_SPX_EM_LAG_TOLERANCE_MS, 6000, 25),
      row(now, 6001, undefined, false),
    ], now);
    assert.equal(acceptedMissing.expectedMove.status, "READY");
    assert.equal(acceptedMissing.expectedMove.lagMs, 60_000);

    const acceptedNull = normalizeZeroDteSpxOneMinuteCandles([
      row(now - 30_000, 6000, 25),
      row(now, 6001, null),
    ], now);
    assert.equal(acceptedNull.expectedMove.status, "READY");
    assert.equal(acceptedNull.expectedMove.sampleAt, new Date(now - 30_000).toISOString());

    const lagged = normalizeZeroDteSpxOneMinuteCandles([
      row(now - 60_001, 6000, 25),
      row(now, 6001, undefined, false),
    ], now);
    assert.equal(lagged.expectedMove.status, "STALE");
    assert.equal(lagged.expectedMove.value, 25);
    assert.equal(lagged.expectedMove.errorCode, "ZERO_DTE_SPX_EXPECTED_MOVE_LAGGED");

    const invalidNewest = normalizeZeroDteSpxOneMinuteCandles([
      row(now - 30_000, 6000, 25),
      row(now - 1, undefined, "bad"),
      row(now, 6001, undefined, false),
    ], now);
    assert.equal(invalidNewest.expectedMove.errorCode, "ZERO_DTE_SPX_EXPECTED_MOVE_INVALID");
    for (const invalidValue of [0, -1]) {
      const invalidNonPositive = normalizeZeroDteSpxOneMinuteCandles([
        row(now - 30_000, 6000, 25),
        row(now, 6001, invalidValue),
      ], now);
      assert.equal(invalidNonPositive.expectedMove.errorCode, "ZERO_DTE_SPX_EXPECTED_MOVE_INVALID");
    }

    const future = normalizeZeroDteSpxOneMinuteCandles([
      row(now, 6001, undefined, false),
      row(now + 1, undefined, 25),
    ], now);
    assert.equal(future.expectedMove.errorCode, "ZERO_DTE_SPX_EXPECTED_MOVE_FUTURE");
  });

  it("validates a completed session against data-end-time instead of wall-clock age", () => {
    const dataEndAt = "2026-07-13T20:00:00.000Z";
    const weeksLater = Date.parse("2026-08-01T20:00:00.000Z");
    const closed = normalizeZeroDteSpxOneMinuteCandles([
      { datetime: dataEndAt, spx: 6000, spx_expected_move: 25 },
    ], weeksLater, { state: "CLOSED", dataEndAt });
    assert.equal(closed.latestSampleAt, dataEndAt);
    assert.equal(closed.expectedMove.status, "READY");
    assert.ok(closed.priceAgeMs > 10 * 60_000);
    assert.throws(
      () => normalizeZeroDteSpxOneMinuteCandles([
        { datetime: "2026-07-13T19:58:59.999Z", spx: 6000 },
      ], weeksLater, { state: "CLOSED", dataEndAt }),
      (error: unknown) => error instanceof ZeroDteSpxError && error.code === "ZERO_DTE_SPX_SESSION_INCOMPLETE",
    );
  });

  it("builds a minute OHLC candle from valid second prices, including a partial latest minute", () => {
    const now = Date.parse("2026-08-20T14:31:03.000Z");
    const result = normalizeZeroDteSpxOneMinuteCandles([
      { datetimeUnix: 1_787_236_260, spx: "6000" },
      { datetimeUnix: 1_787_236_261, spx: "6002" },
      { datetimeUnix: 1_787_236_262, spx: "5998" },
    ], now);
    assert.equal(result.candles.length, 1);
    assert.deepEqual(result.candles[0], {
      time: 1_787_236_260_000, date_iso: "2026-08-20", open: 6000, high: 6002, low: 5998, close: 5998, volume: 0,
    });
  });

  it("aggregates normalized 1-minute context into the requested 5-minute PA candle", () => {
    const minute = 60_000;
    const source = [
      { time: 0, date_iso: "2026-08-20", open: 100, high: 102, low: 99, close: 101, volume: 0 },
      { time: minute, date_iso: "2026-08-20", open: 101, high: 104, low: 100, close: 103, volume: 0 },
      { time: 2 * minute, date_iso: "2026-08-20", open: 103, high: 105, low: 102, close: 104, volume: 0 },
    ];
    assert.deepEqual(aggregateSpxOneMinutePriceActionCandles(source, "5m"), [{
      time: 0, date_iso: "1970-01-01", open: 100, high: 105, low: 99, close: 104, volume: 0,
    }]);
  });

  it("rejects stale and malformed 0DTESPX samples without producing fake candles", () => {
    assert.throws(
      () => normalizeZeroDteSpxOneMinuteCandles([{ datetimeUnix: 1_787_236_000, spx: "6000" }], 1_787_236_700_000),
      (error: unknown) => error instanceof ZeroDteSpxError && error.code === "ZERO_DTE_SPX_STALE",
    );
    assert.throws(
      () => normalizeZeroDteSpxOneMinuteCandles([{ datetimeUnix: "bad", spx: "n/a" }], Date.now()),
      (error: unknown) => error instanceof ZeroDteSpxError && error.code === "ZERO_DTE_SPX_RESPONSE_INVALID",
    );
    assert.throws(
      () => normalizeZeroDteSpxOneMinuteCandles([{ datetimeUnix: 1_787_237_300, spx: "6000" }], 1_787_236_700_000),
      (error: unknown) => error instanceof ZeroDteSpxError && error.code === "ZERO_DTE_SPX_STALE",
    );
  });

  it("accepts only bounded provider clock skew for live 0DTESPX samples", () => {
    const now = Date.parse("2026-08-20T14:31:00.000Z");
    const withinTolerance = normalizeZeroDteSpxOneMinuteCandles([{
      datetimeUnix: (now + SPX_0DTE_FUTURE_SKEW_TOLERANCE_MS) / 1_000,
      spx: "6000",
      spx_expected_move: "25",
    }], now);
    assert.equal(withinTolerance.latestSampleAt, "2026-08-20T14:31:05.000Z");
    assert.equal(withinTolerance.expectedMove.status, "READY");

    assert.throws(
      () => normalizeZeroDteSpxOneMinuteCandles([{
        datetimeUnix: (now + SPX_0DTE_FUTURE_SKEW_TOLERANCE_MS + 1_000) / 1_000,
        spx: "6000",
      }], now),
      (error: unknown) => error instanceof ZeroDteSpxError && error.code === "ZERO_DTE_SPX_STALE",
    );
  });

  it("keeps valid SPX candles when expected move is absent or stale", () => {
    const now = Date.parse("2026-08-20T14:31:03.000Z");
    const unavailable = normalizeZeroDteSpxOneMinuteCandles([
      { datetimeUnix: Math.floor((now - 1_000) / 1_000), spx: "6000", spxExpectedMove: "0" },
      { datetimeUnix: Math.floor(now / 1_000), spx: "6001", spxExpectedMove: "bad" },
    ], now);
    assert.equal(unavailable.candles.length, 1);
    assert.deepEqual(unavailable.expectedMove, {
      status: "UNAVAILABLE", value: null, sampleAt: new Date(now).toISOString(), ageMs: 0, lagMs: 0,
      errorCode: "ZERO_DTE_SPX_EXPECTED_MOVE_INVALID",
    });

    const staleExpectedMove = normalizeZeroDteSpxOneMinuteCandles([
      { datetimeUnix: Math.floor((now - 11 * 60_000) / 1_000), spx: "5999", spxExpectedMove: "30" },
      { datetimeUnix: Math.floor(now / 1_000), spx: "6001" },
    ], now);
    assert.equal(staleExpectedMove.candles.length, 2);
    assert.equal(staleExpectedMove.expectedMove.status, "STALE");
    assert.equal(staleExpectedMove.expectedMove.value, 30);
    assert.equal(staleExpectedMove.expectedMove.errorCode, "ZERO_DTE_SPX_EXPECTED_MOVE_LAGGED");

    const latestInvalidExpectedMove = normalizeZeroDteSpxOneMinuteCandles([
      { datetimeUnix: Math.floor((now - 60_000) / 1_000), spx: "6000", spxExpectedMove: "30" },
      { datetimeUnix: Math.floor(now / 1_000), spx: "6001", spxExpectedMove: "bad" },
    ], now);
    assert.deepEqual(latestInvalidExpectedMove.expectedMove, {
      status: "UNAVAILABLE", value: null, sampleAt: new Date(now).toISOString(), ageMs: 0, lagMs: 0,
      errorCode: "ZERO_DTE_SPX_EXPECTED_MOVE_INVALID",
    });

    const futureExpectedMove = normalizeZeroDteSpxOneMinuteCandles([
      { datetimeUnix: Math.floor((now - 1_000) / 1_000), spx: "6000" },
      { datetimeUnix: Math.floor(now / 1_000), spx: "6001" },
      { datetimeUnix: Math.floor((now + 60_000) / 1_000), spxExpectedMove: "30" },
    ], now);
    assert.equal(futureExpectedMove.candles.length, 1);
    assert.equal(futureExpectedMove.expectedMove.status, "UNAVAILABLE");
    assert.equal(futureExpectedMove.expectedMove.errorCode, "ZERO_DTE_SPX_EXPECTED_MOVE_FUTURE");
  });

  it("requires a server-side token before making a 0DTESPX request", async () => {
    await assert.rejects(
      () => fetchZeroDteSpxCurrentSession(undefined),
      (error: unknown) => error instanceof ZeroDteSpxError && error.code === "ZERO_DTE_SPX_TOKEN_MISSING",
    );
  });
});
