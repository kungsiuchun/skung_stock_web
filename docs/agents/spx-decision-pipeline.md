# SPX Decision, GEX, Worker, and Telegram Contract

Read this file only for SPX decision runs, Council/CIO, Risk Gate, canonical GEX,
the scheduler Durable Object, D1 ledger, or Telegram delivery.

## Authority and persistence

- One immutable `run_id` flows through Market Snapshot -> Council analysis ->
  CIO decision -> Risk Gate -> D1 Decision Ledger -> Telegram Outbox.
- Only CIO may create `OPEN_CALL`, `OPEN_PUT`, `HOLD`, or `CLOSE`. Never add a
  post-CIO directional override. Deterministic/model/data fallback is explicit
  `DEGRADED HOLD`; it cannot manufacture direction.
- Persist lifecycle evidence in `spx_decision_runs`, append-only
  `spx_run_lifecycle_events`, and `spx_delivery_outbox` from migration `0007`.
- Keep the pre-risk CIO plan in `cio_decision_json`. New final HOLD/CLOSE
  records omit proposed entry levels. Record the final gate reason on a veto
  and derive the position directive from the final action and held side.
  A vetoed exit retains the original side. If a position-changing KV write is
  unconfirmed, publish only a reconciliation warning. A decision is not a fill.
- Diagnostics support `run_id`, `retry_run_id`, and `lifecycle_date`. Telegram
  succeeds only when a `message_id` is persisted; logs prove nothing.
- Manual/debug runs are preview-only unless `deliver` is explicit. Scheduled
  cron runs remain SEND. A message ID proves transport, not readability.

## Telegram output

- Degraded/HOLD text is human-readable Traditional Chinese, omits non-applicable
  entry/invalidation/target fields, and never leaks internal fallback codes.
- Escape HTML once at the send choke point; never trust model text or duplicate
  caller-level escaping.
- The compact card shows optional UAT label, SPX price/final Risk-Gated action,
  scheduled ET/underlying, canonical GEX, Council tally and QM/CM/NT/PA order,
  concise CIO plan, risk/data warning, run ID, and Board link.
- Count invalid agents as INVALID, never HOLD.
- GEX comes only from the canonical Board `SpxGexTelegramSummary` persisted in
  `MarketSnapshot`. Never re-fetch or recalculate it in the formatter. If absent,
  say the canonical snapshot is missing.
- Execution plans use structured SPX entry bounds, stop price/trigger/timeframe
  and numeric targets. CALL stops must be below the entry zone and targets above;
  PUT uses the inverse. A 5m/15m close stop requires a fresh completed bar after
  entry. Legacy/unverifiable exit rules require review, never invented prices.
- Delivery has a 20-second send deadline and 60-second lease. Unacknowledged sends
  become UNKNOWN and are never automatically resent. Manual retry requires POST
  plus explicit duplicate acknowledgement; decisions expire after 15 minutes or
  a newer decision. Migration `0017_spx_delivery_recovery.sql` preserves evidence.
- Manual Worker endpoints require an independent `WEBHOOK_SECRET` bearer header;
  query tokens and Telegram chat-ID authentication are rejected. Scheduled alarms
  do not use this manual endpoint. Missing secret fails closed before side effects.

## Council and CIO model contract

- Both use `openai/gpt-5-mini`, no temperature, and
  `reasoning.effort="minimal"`.
- Every structured request is Azure-only: `order` and `only` are `azure`,
  `allow_fallbacks=false`, `require_parameters=true`, with at most one retry
  against the same provider. No cross-model/provider fallback.
- Azure wire format is `response_format: { type: "json_object" }`; the Worker
  still strictly validates the full schema, evidence references, confidence,
  and no-extra-fields rules.
- Accept Azure endpoint variants only. Other resolved providers are fail-closed
  `UNAPPROVED_PROVIDER`; HTTP 404 is `PROVIDER_UNAVAILABLE`.
- Council: `max_completion_tokens=1024`, 45-second attempt timeout, shared
  100-second deadline, 8KB role projection. CIO: 1536 tokens and its established
  timeout profile.
- Confidence is 1-100; zero is reserved for pipeline invalid/degraded results.
  Every claim, including HOLD conflicts, cites exact snapshot fact keys.
- Persist safe requested/resolved model/provider, usage, cost, latency, finish
  reason, response hash, routing/generation/error-shape metadata and canonical
  `contractError`; never persist raw prompt/output/error text.
- Keep `UPSTREAM_ERROR`, `MISSING_CHOICE`, `EMPTY_CONTENT`, `OUTPUT_NOT_JSON`,
  `SCHEMA_INVALID`, and 400 contract failures distinct. Humanize them for
  Telegram without leaking codes.

## Canonical GEX and scheduling

- GEX collection fetches the selected option source and its required chains only.
  Optional Yahoo macro, breadth, flow-universe and event-brief enrichment stays
  outside this invocation, including on CBOE failure; its fan-out can exhaust
  the Worker subrequest budget before the required GEX reads. Missing enrichment
  is explicit in snapshot warnings. `WORKER_SUBREQUEST_LIMIT` identifies runtime
  exhaustion separately from a data-contract rejection.
- A nonfatal source collection failure remains FAILED in the collection ledger,
  but the scheduled decision still reads the retained canonical D1 snapshot and
  executes the existing schema/35-minute Risk Gate. Record the collection failure
  in decision facts and warnings; never relabel a retained snapshot as newly
  collected. Storage/budget/runtime exhaustion still stops immediately.
- Measure the 35-minute cutoff from the delayed Board frame, including the lag
  between the snapshot and collection. Never promote stale Cboe cache entries
  to new intraday frames. Fetch Yahoo expiries serially, with one shared 429
  retry per collection. Respect Retry-After and stop if it exceeds eight seconds.
  Do not publish stale levels as current directional commentary.
- A decision completed after collection failure is a DEGRADED scheduler tick:
  advance to the next quarter-hour without replay, retaining failure evidence.
  Watchdog reconciliation distinguishes absent invocations from observed blocked
  ticks and leaves active ticks alone. Same-tick retries preserve alert receipts
  so the 30-minute alert deduplication window survives retries.

- `generatedAt` is ISO; display text belongs in `displayTimeLabel`.
- Option-chain adapters expose IV in percentage points; effective cell IV and
  Black-Scholes inputs use decimals. Engine v3 converts once without magnitude
  heuristics or a 1% floor. Pressure comparisons reset across engine versions;
  retained older snapshots keep their original evidence and are not rewritten.
  Normalized CBOE chain cache keys use `SPX:CBOE_DELAYED:IV3`; fresh and stale
  lookups cannot reuse chains normalized with the previous IV heuristic.
  Directional decisions require the current calculation-engine version in replay
  evidence; older or unversioned GEX vetoes new entries to HOLD without blocking
  HOLD/CLOSE. A retained snapshot is not upgraded by relabelling its version.
- Evidence uses immutable `snapshotId`, schema version, provider/fallback data,
  source timestamp, normalized payload hash, and
  `replayGrade=NORMALIZED_CANONICAL`. Raw Yahoo/CBOE payloads are not persisted.
- Migration `0008` owns collection lifecycle: SCHEDULED -> FETCHED -> NORMALIZED
  -> PERSISTED or explicit FAILED.
- Veto directional CIO output to `DEGRADED HOLD` when canonical GEX is missing,
  schema-mismatched, or older than 35 minutes.
- `SPX_SCHEDULER` Durable Object owns 15-minute market alarms. Cron only wakes
  and re-arms it. Record late/absent ticks as `cron_invocation_missed`; never
  backfill a decision with later data.
- GEX API status is READY, EMPTY, or ERROR. Missing D1/table is 503, read failure
  is 500, and only READY may be cached. Missing URL `snapshot` remains null.
- Opening baseline collection runs at 09:45 ET for the delayed 09:30 bucket, with
  fresh CBOE-first retries at 09:47 and 09:50, using the same Yahoo fallback as the
  first attempt when CBOE is unavailable. Retries bypass both fresh and stale
  CBOE caches and fetch Yahoo chains anew; fallback never bypasses opening coverage.
  Before any generated opening snapshot
  is persisted, at least 49 of 61 same-day audited strikes at 5-point increments
  within +/-150 points of rounded spot must be priced. Sparse coverage and source
  failures retry; D1/budget and malformed-contract failures stop. Retry alarms more
  than two minutes late are skipped. No decision replay or later historical repair.
- Missing baseline cells stay uncolored and are explicitly identified in the
  visible strike view. Current GEX and price overlays cannot supply a missing delta.
- Pressure API reads compact guarded D1 projections, never whole-day snapshot
  JSON. Browser reads share one serial lane with 8-second attempts and one 300ms
  retry only for timeout/transport or 502/503/504; every terminal path releases
  the lane.

## Local verification

- Recap metrics summarize retained structured callouts. SPX direction points
  are not broker fills, option returns or returns after costs. Callout win rate
  excludes flat closes; keep that distinction separate from the 15-minute proxy.
  Missing/blank prices and points remain unavailable, never zero or flat closes.

- Board request/navigation/playback state is owned by
  `src/hooks/use-spx-gex-board.ts`; Board response validation lives in
  `src/lib/spx-board-response.ts`. Presentation must not cast arbitrary JSON
  directly into market models. EMPTY, transport, HTTP, non-JSON, malformed JSON,
  and invalid response contracts remain distinct.
- The overview compares canonical snapshot price with canonical levels. Its
  session-pressure summary explicitly names both comparison times, independently
  of the pinned GEX frame. Price charts disclose their own last-candle time and
  remain independent of the replay minute. Only verified LIVE price context may
  animate as live; a delayed canonical quote must not pulse.
- Dated Yahoo chart reads exclude ET sessions after the requested date; dated
  price-overlay reads include only that session. A rolling provider range that
  does not cover the date produces an explicit empty result, never newer prices.
- Technical response details and linked decision-run evidence are expandable;
  unavailable/stale data and snapshot quality remain visible. Per-cell evidence
  remains available through the exposure table.
- The pressure component owns price-overlay refresh independently of Compass:
  healthy current-session reads refresh every 60 seconds during NYSE hours,
  including the early-close calendar. Recovery is limited to three reads per
  failed sequence, even when an HTML/invalid response has no provider identity;
  the overlay has its own explicit retry. Initial requests settle before timers
  may refresh them. At the regular or early close, both price consumers independently
  verify completion with at most three reads within 15 minutes; a verified CLOSED
  source stops these reads. Historical sessions and exhausted closing recovery
  require manual price retry. D1 session transitions refresh synchronously rather
  than returning a pre-open/pre-close TTL hit or scheduling only background work.
- A display-only expiry clock keeps Compass and pressure spot/EM source states,
  overview context and live pulse in agreement after network polling stops.
  It preserves the 10-minute stale ceiling and 5-second future-skew tolerance.
- Yahoo intraday bars retain timestamps. Four-hour candles aggregate within each
  ET NYSE session from 09:30, never across trading dates; session extension and
  aggregation share the NYSE regular/early-close calendar.
- Daily chart labels use the candle's trading `date_iso` directly. Only intraday
  labels convert the timestamp to ET; UTC-midnight daily bars must not shift to
  the previous ET date. Timeframe selection waits for the Board session to settle.
- Latest-GEX automatic failures/EMPTY reads stop after three attempts per ET
  date; manual snapshot retry resets that budget. Full holidays do not poll;
  canonical GEX retains its 15-minute collection window after regular or early
  close. An automatic refresh never interrupts a pending snapshot request.
- Snapshot transport/5xx errors have three bounded recovery reads at 1/3/10
  seconds, independently of market hours, including an initial pinned or legacy
  selection. Recovery preserves that selection and does not replay playback.
  Schema, quota and missing-binding/table failures stay explicit without recovery
  loops. A successful current-date latest read after the collection window completes
  closing revalidation; a failed attempt cannot consume that success marker.

- `npm run dev:spx-uat` uses the isolated `.wrangler/spx-uat` fixture.
- `npm run test:spx-board:uat` verifies the compact overview, date/timeframe
  cancellation, fault classification, bounded retry, and explicit recovery.
- `npm run test:spx-initial-recovery:uat` verifies automatic D1 read recovery
  after close and on weekends, exact pinned/legacy selections, cancellation and
  the persistent-failure ceiling without manual refresh.
- `npm run dev:spx-live` proxies only the production GEX GET route read-only.
- Vite is strict port 5173; Pages is 8788.
