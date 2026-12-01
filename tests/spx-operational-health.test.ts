import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { classifySpxOperationalFailure, D1SpxOperationalHealthStore } from "../src/lib/spx-operational-health";
import { isUsableCanonicalSpxGexHeatmap, reconcileMissedSpxScheduledWork, runSupervisedSpxMarketTick } from "../scripts/worker-spx-bot";
import { D1SpxGexCollectionStore } from "../src/lib/spx-gex-collection-lifecycle";
import type { D1DatabaseLike } from "../src/lib/spx-recap-d1";

function ledgerFixture() {
  const sql = new DatabaseSync(":memory:");
  for (const name of ["0007_spx_decision_pipeline.sql", "0008_spx_gex_collection_lifecycle.sql", "0010_spx_operational_health.sql", "0017_spx_delivery_recovery.sql"]) {
    sql.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), "utf8"));
  }
  const db: D1DatabaseLike = { prepare(query) {
    const statement = sql.prepare(query);
    let values: any[] = [];
    const prepared = {
      bind(...params: unknown[]) { values = params; return prepared; },
      async first<T>() { return (statement.get(...values) || null) as T | null; },
      async all<T>() { return { results: statement.all(...values) as T[] }; },
      async run() { return { meta: { changes: Number(statement.run(...values).changes) } }; },
    };
    return prepared;
  } };
  return { sql, db, env: { SPX_RECAP_DB: db } as Parameters<typeof runSupervisedSpxMarketTick>[0] };
}

test("a source collection failure reaches the existing decision risk gates and remains visible in health", async (t) => {
  const { sql, db, env } = ledgerFixture();
  t.after(() => sql.close());
  const now = new Date("2026-11-23T15:00:00.000Z");
  let decisions = 0;
  let collected = false;
  const result = await runSupervisedSpxMarketTick(env, now, {
    collectGex: async () => {
      collected = true;
      return { status: "FAILED", failureCode: "GEX_COLLECTION_FAILED", retryableOpeningFailure: false };
    },
    trade: async (_env, _now, options) => {
      decisions++;
      assert.equal(collected, true, "collection must settle before decision reads");
      assert.equal(options?.gexCollectionFailure, "GEX_COLLECTION_FAILED");
      return { status: "SUCCEEDED", runId: "test-run", failureCode: null } as const;
    },
  });
  assert.equal(decisions, 1);
  assert.equal(result.status, "DEGRADED");
  const health = await new D1SpxOperationalHealthStore(db).getTick(`tick-${now.toISOString()}`);
  assert.equal(health?.status, "FAILED");
  assert.equal(health?.stage, "GEX_FAILED_DECISION_COMPLETED");
  assert.equal(health?.failureCode, "GEX_COLLECTION_FAILED");
});

test("retrying the same tick preserves its alert receipt and deduplication window", async (t) => {
  const { sql, db } = ledgerFixture();
  t.after(() => sql.close());
  const health = new D1SpxOperationalHealthStore(db);
  const input = { tickId: "tick-2026-11-23T18:15:00.000Z", job: "GEX_COLLECTION" as const, runId: null, stage: "STARTED" };
  await health.begin(input, "2026-11-23T18:15:00.000Z");
  await health.markAlertSent(input.tickId, input.job, "2026-11-23T18:15:10.000Z");
  await health.begin(input, "2026-11-23T18:16:00.000Z");
  assert.equal(await health.hasRecentAlert(input.job, "2026-11-23T17:46:00.000Z"), true);
  const row = sql.prepare("SELECT created_at,alert_sent_at FROM spx_operational_health WHERE tick_id=?").get(input.tickId);
  assert.equal(row?.created_at, "2026-11-23T18:15:00.000Z");
  assert.equal(row?.alert_sent_at, "2026-11-23T18:15:10.000Z");
});

test("storage and exhausted Worker limits still stop before any decision call", async (t) => {
  for (const failureCode of ["D1_OPERATION_FAILED", "D1_SAFETY_CUTOFF", "WORKER_SUBREQUEST_LIMIT"]) {
    const { sql, env } = ledgerFixture();
    t.after(() => sql.close());
    const result = await runSupervisedSpxMarketTick(env, new Date("2026-11-23T15:00:00Z"), {
      collectGex: async () => ({ status: "FAILED", failureCode, retryableOpeningFailure: false }),
      trade: async () => { throw new Error("Must not start decisions after a storage or runtime-limit failure"); },
    });
    assert.equal(result.status, "FAILED");
    assert.equal(result.failureCode, failureCode);
  }
});

test("watchdog distinguishes an observed failed tick, an active tick and a genuinely absent tick", async (t) => {
  for (const observedStatus of ["FAILED", "STARTED", "STALE_STARTED", null] as const) {
    const { sql, db, env } = ledgerFixture();
    t.after(() => sql.close());
    const at = "2026-11-23T15:00:00.000Z";
    const health = new D1SpxOperationalHealthStore(db);
    const collections = new D1SpxGexCollectionStore(db);
    await collections.scheduleDate("2026-11-23", at);
    for (const minute of [570, 585]) await collections.appendStage(`2026-11-23:${minute}`, "FAILED", { error: "source_failed" }, at);
    if (observedStatus) {
      await health.begin({ tickId: `tick-${at}`, job: "MARKET_TICK", runId: null, stage: "STARTED" }, at);
      if (observedStatus === "FAILED") await health.finish({ tickId: `tick-${at}`, job: "MARKET_TICK", runId: null, status: "FAILED", stage: "GEX_FAILED", failureCode: "GEX_COLLECTION_FAILED" }, at);
    }
    const result = await reconcileMissedSpxScheduledWork(env, new Date(observedStatus === "STALE_STARTED" ? "2026-11-23T15:14:00Z" : "2026-11-23T15:03:00Z"), health, "watchdog-test");
    const rows = sql.prepare("SELECT degraded_reason FROM spx_decision_runs").all();
    if (observedStatus === "STARTED") assert.equal(rows.length, 0, "active work must not be sealed by the watchdog");
    else {
      assert.equal(rows.length, 1);
      assert.equal(rows[0].degraded_reason, observedStatus === "FAILED" ? "scheduled_tick_blocked:GEX_COLLECTION_FAILED" : observedStatus === "STALE_STARTED" ? "scheduled_tick_blocked:STARTED" : "cron_invocation_missed");
    }
    assert.equal(result.runIds.length, observedStatus === null ? 1 : 0);
    assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM spx_delivery_outbox").get()?.n, 0, "watchdog must not replay or enqueue Telegram");
  }
});

test("operational health classifies failures without persisting raw error text", () => {
  assert.equal(classifySpxOperationalFailure(new Error("Yahoo request failed HTTP 401.")), "YAHOO_HTTP_401");
  assert.equal(classifySpxOperationalFailure(new Error("Yahoo crumb request failed HTTP 429.")), "YAHOO_HTTP_429");
  assert.equal(classifySpxOperationalFailure(new Error("Cboe delayed options request failed after 2 attempts: HTTP 403")), "CBOE_HTTP_403");
  assert.equal(classifySpxOperationalFailure(new Error("Yahoo returned an invalid session crumb.")), "YAHOO_SESSION_INVALID");
  assert.equal(classifySpxOperationalFailure(new Error("Body exceeds its byte limit.")), "UPSTREAM_BODY_TOO_LARGE");
  assert.equal(classifySpxOperationalFailure(new Error("Too many subrequests by single Worker invocation."), "GEX_COLLECTION_FAILED"), "WORKER_SUBREQUEST_LIMIT");
  assert.equal(classifySpxOperationalFailure(new Error("canonical GEX heatmap is malformed")), "CANONICAL_GEX_UNAVAILABLE");
  assert.equal(classifySpxOperationalFailure(new Error("D1 SQLITE_ERROR")), "D1_OPERATION_FAILED");
  assert.equal(classifySpxOperationalFailure(new Error("D1 SQLITE_ERROR in spx_gex_collection_runs")), "D1_OPERATION_FAILED");
  assert.equal(classifySpxOperationalFailure(new Error("Cboe GEX timeout")), "UPSTREAM_TIMEOUT");
  assert.equal(classifySpxOperationalFailure(new Error("request timeout")), "UPSTREAM_TIMEOUT");
  assert.equal(classifySpxOperationalFailure(new Error("unexpected parser issue"), "TICK_FAILED"), "TICK_FAILED");
});

test("canonical GEX validation rejects incomplete snapshots before trading can dereference them", () => {
  assert.equal(isUsableCanonicalSpxGexHeatmap(null), false);
  assert.equal(isUsableCanonicalSpxGexHeatmap({ session: {}, quote: {}, zeroDte: {}, canonical: {}, cells: [], strikeProfiles: [] }), false);
});

test("supervised tick fails visibly when its D1 health ledger binding is absent", async () => {
  const result = await runSupervisedSpxMarketTick({} as any, new Date("2026-07-16T14:30:00.000Z"));
  assert.deepEqual(result, { status: "FAILED", failureCode: "D1_OPERATION_FAILED" });
});
