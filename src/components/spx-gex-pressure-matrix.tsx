import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Activity, AlertTriangle, TrendingUp } from "lucide-react";
import { formatSpxGexCompactExposure } from "@/lib/spx-gex-heatmap";
import { isFreshSpx0DteSample, shouldRefreshSpxCurrentSession } from "@/lib/spx-price-action-compass";
import { projectSpxDisplaySource } from "@/lib/spx-display-freshness";
import { useSpxDisplayClock } from "@/hooks/use-spx-display-clock";
import { useSpxSessionFinalization } from "@/hooks/use-spx-session-finalization";
import { buildSpxFailureDetails, formatSpxFailureDetails, parseSpxBoardResponse, spxFailureMessage, type SpxFailureDetails } from "@/lib/spx-board-response";
import { SafeJsonResponseError } from "@/lib/safe-json-response";
import type { PressureOverview } from "./spx-board-overview";
import { getSpxSpotLivePulseKey } from "@/lib/spx-spot-live-pulse";
import { isSpxRequestAbort, runSpxRequest, SpxRequestTimeoutError } from "@/lib/spx-request-lane";
import {
  buildSpxGexOneMinuteSpotSegments,
  buildSpxGexPressureAxisTicks,
  buildSpxGexPressureChartGeometry,
  extendSpxGexPressureForSession,
  focusSpxGexPressureOnPrice,
  getSpxGexPressureRecoveryDelay,
  getLatestSpxGexSpotPoint,
  resolveSpxGexZeroDteSpotContext,
  resolveSpxGexExpectedMoveOverlay,
  type SpxGexPressureCell,
  type SpxGexPressureMatrixModel,
  type SpxGexPressureMover,
  type SpxGexPressureState,
  type SpxGexZeroDteSpotContext,
} from "@/lib/spx-gex-pressure-matrix";
import { SpxGexInlineTooltip, SpxGexTooltip } from "./spx-gex-tooltip";

interface PressureResponse {
  status: "READY" | "DEGRADED" | "EMPTY" | "BINDING_MISSING" | "STORAGE_UNAVAILABLE" | "ERROR";
  errorCode: string | null;
  error?: string;
  selectedDate: string | null;
  pressure: SpxGexPressureMatrixModel | null;
  invalidSnapshots: Array<{
    snapshotMinuteEt: number;
    snapshotTimeEt: string;
    reasonCode: "SNAPSHOT_JSON_MALFORMED" | "SESSION_CONTRACT_INCOMPLETE" | "NO_AUDITED_BLENDED_IV_CELLS";
  }>;
  collectionAttempts: Array<{
    slotId: string;
    snapshotMinuteEt: number;
    attempt: number;
    status: "PENDING" | "FAILED" | "ACCEPTED";
    occurredAt: string;
    acceptedAt: string | null;
    failureReason: string | null;
    quality: Record<string, unknown> | null;
  }>;
  warnings: string[];
}

interface SpxGexPressureMatrixProps {
  selectedDate: string;
  selectedMinute: number | null;
  pressureRefreshKey: number;
  enabled?: boolean;
  controls: ReactNode;
  onSpotContextChange?: (spot: SpxGexZeroDteSpotContext | null) => void;
  onSummaryChange?: (summary: PressureOverview) => void;
}

interface ActiveCell {
  key: string;
  strike: number;
  cell: SpxGexPressureCell;
  anchor: { left: number; top: number; width: number; height: number };
  locked: boolean;
}

interface PriceOverlayState {
  selectedDate: string;
  data: {
    ticker: "SPX";
    timeframe: "1m";
    candles: Array<{ time: number; close: number }>;
    source: {
      provider: "0dtespx" | "yahoo" | "test";
      label: string;
      interval: string;
      fetchedAt: string;
      latestSampleAt?: string | null;
      priceAgeMs?: number | null;
      status?: "READY" | "STALE" | "UNAVAILABLE";
      sessionState?: "UPCOMING" | "LIVE" | "FINALIZING" | "CLOSED" | "UNAVAILABLE";
      sessionDate?: string | null;
      sessionEndAt?: string | null;
      routingReason?: string;
      expectedMove?: { status: "READY" | "STALE" | "UNAVAILABLE"; value: number | null; sampleAt: string | null; ageMs?: number | null; lagMs?: number | null; errorCode: string | null };
      sharedCache?: {
        status: "HIT" | "REFRESHED" | "STALE" | "BYPASSED";
        cachedAt: string;
        ageMs: number;
        refreshAfterMs: number;
        refreshing: boolean;
        refreshError?: string;
      };
    };
    warnings: string[];
  } | null;
  error: string | null;
  failure?: SpxFailureDetails | null;
  failureProvider?: string | null;
  failureSessionState?: "UPCOMING" | "LIVE" | "FINALIZING" | "CLOSED" | "UNAVAILABLE" | null;
}

const CELL_WIDTH = 35;
const ROW_HEIGHT = 25;
const STRIKE_WIDTH = 82;
const CURRENT_GEX_WIDTH = 120;
const TOOLTIP_ID = "spx-gex-pressure-cell-tooltip";
const TOOLTIP_WIDTH = 320;
const TOOLTIP_HEIGHT = 150;
const OVERLAY_REVALIDATION_DELAYS_MS = [2_000, 10_000, 20_000] as const;

const strikeFormatter = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const spotFormatter = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const compact = (value: number | null | undefined, signed = false) =>
  formatSpxGexCompactExposure(value, { signed, missingLabel: "n/a" });

type PriceOverlaySource = NonNullable<PriceOverlayState["data"]>["source"];
type PriceOverlayExpectedMove = NonNullable<PriceOverlaySource["expectedMove"]>;

const hasValidExpectedMove = (
  expectedMove: PriceOverlaySource["expectedMove"] | null | undefined,
): expectedMove is PriceOverlayExpectedMove => Boolean(
  expectedMove
  && typeof expectedMove.value === "number"
  && Number.isFinite(expectedMove.value)
  && expectedMove.value > 0
  && typeof expectedMove.sampleAt === "string"
  && Number.isFinite(Date.parse(expectedMove.sampleAt)),
);

const stateLabel: Record<SpxGexPressureState, string> = {
  POSITIVE_STRONGER: "POSITIVE STRONGER",
  POSITIVE_WEAKER: "POSITIVE WEAKER",
  NEGATIVE_DEEPER: "NEGATIVE DEEPER",
  NEGATIVE_WEAKER: "NEGATIVE WEAKER",
  FLIP_TO_POSITIVE: "FLIP TO POSITIVE",
  FLIP_TO_NEGATIVE: "FLIP TO NEGATIVE",
  UNCHANGED: "UNCHANGED",
  NO_BASELINE: "NO BASELINE",
  NO_DATA: "NO DATA",
  OUTSIDE_COVERAGE: "OUTSIDE GEX COVERAGE",
};

const stateGlyph = (state: SpxGexPressureState) => {
  if (state === "POSITIVE_STRONGER" || state === "NEGATIVE_DEEPER") return "+";
  if (state === "POSITIVE_WEAKER" || state === "NEGATIVE_WEAKER") return "−";
  if (state === "FLIP_TO_POSITIVE" || state === "FLIP_TO_NEGATIVE") return "↔";
  if (state === "UNCHANGED") return "·";
  return "";
};

const stateColor = (state: SpxGexPressureState, currentGex?: number | null) => {
  if (state === "FLIP_TO_POSITIVE" || state === "FLIP_TO_NEGATIVE") return "var(--ww-amber, #e7bb72)";
  if (state === "NO_DATA" || state === "NO_BASELINE" || state === "OUTSIDE_COVERAGE") return "var(--ww-muted, #93a7bd)";
  if ((currentGex || 0) > 0) return "var(--spx-positive-number, #4ed4a6)";
  if ((currentGex || 0) < 0) return "var(--spx-negative-number, #ff8190)";
  return "var(--ww-muted, #93a7bd)";
};

const pressureColorRamps = {
  light: { positive: ["#d7efe7", "#a8dcc9", "#61bfa7", "#26a69a"], negative: ["#f9e0e3", "#f7b0ae", "#f07a76", "#ef5350"] },
  dark: { positive: ["#164e3f", "#16715a", "#198d70", "#26a69a"], negative: ["#6b2836", "#943647", "#bf4655", "#ef5350"] },
};

const pressureRampColor = (ramp: string[], intensity: number) => {
  const position = intensity * (ramp.length - 1);
  const index = Math.min(ramp.length - 2, Math.floor(position));
  const from = ramp[index].slice(1).match(/../g)!.map(value => parseInt(value, 16));
  const to = ramp[index + 1].slice(1).match(/../g)!.map(value => parseInt(value, 16));
  const rgb = from.map((value, channel) => Math.round(value + (to[channel] - value) * (position - index)));
  const linear = rgb.map(value => value / 255 <= 0.04045 ? value / 255 / 12.92 : ((value / 255 + 0.055) / 1.055) ** 2.4);
  const luminance = linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
  // The black/white crossover maximizes WCAG contrast across the approved ramp.
  return { background: `rgb(${rgb.join(" ")})`, color: luminance > Math.sqrt(0.0525) - 0.05 ? "#000" : "#fff" };
};

export const getSpxPressureCellStyle = (cell: Pick<SpxGexPressureCell, "state" | "currentGex" | "intensityPct">, missingSlot: boolean) => {
  if (missingSlot || ["NO_DATA", "OUTSIDE_COVERAGE", "NO_BASELINE"].includes(cell.state) || cell.currentGex === null) {
    return { background: "var(--ww-raised, #0c1b2b)", color: "var(--ww-muted, #93a7bd)" };
  }
  if (cell.state === "FLIP_TO_POSITIVE" || cell.state === "FLIP_TO_NEGATIVE") {
    return { background: "light-dark(#f5da93, #805b19)", color: "light-dark(#000, #fff)" };
  }
  if (cell.currentGex === 0) return { background: "light-dark(#edf1f6, #172234)", color: "var(--ww-text, #f3f8ff)" };
  if (!Number.isFinite(cell.intensityPct)) throw new Error("Invalid pressure color intensity");
  const intensity = Math.max(0, Math.min(100, cell.intensityPct)) / 100;
  const tone = cell.currentGex > 0 ? "positive" : "negative";
  const light = pressureRampColor(pressureColorRamps.light[tone], intensity);
  const dark = pressureRampColor(pressureColorRamps.dark[tone], intensity);
  return { background: `light-dark(${light.background}, ${dark.background})`, color: `light-dark(${light.color}, ${dark.color})` };
};

const etClock = (now = new Date()) => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(now).map((part) => [part.type, part.value]));
  return { tradingDate: `${parts.year}-${parts.month}-${parts.day}`, minuteEt: Number(parts.hour) * 60 + Number(parts.minute) };
};

const formatPercent = (value: number | null) => value === null ? "n/a" : `${value >= 0 ? "+" : ""}${value.toFixed(1)}%`;
const formatEtTime = (value: string) => new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
}).format(new Date(value));

const MoverTape = ({ movers, latestTime }: { movers: SpxGexPressureMover[]; latestTime: string }) => {
  const topMover = movers[0] || null;
  return (
    <aside
      className="border-t border-[#123142] bg-[#040a12] p-3"
      data-spx-gex-mover-tape="true"
      aria-labelledby="spx-gex-mover-tape-title"
    >
      <div className="flex items-center justify-between gap-3 border-b border-[#123142] pb-2">
        <div id="spx-gex-mover-tape-title" className="flex items-center gap-2 font-mono text-[11px] font-black uppercase tracking-[0.14em] text-cyan-300">
          <Activity aria-hidden="true" className="h-3.5 w-3.5" />Mover Tape
        </div>
        <span className="font-mono text-[10px] tabular-nums text-zinc-500">Latest {latestTime} ET</span>
      </div>
      <ol className="mt-3 grid gap-x-5 sm:grid-cols-2 xl:grid-cols-3" aria-label="Latest GEX movers ranked by absolute delta">
        {!topMover ? (
          <li className="py-10 text-center text-xs text-zinc-500">No comparable baseline movers.</li>
        ) : (
          <>
            <li><MoverHero mover={topMover} /></li>
            {movers.slice(1).map((mover) => <MoverRow key={mover.strike} mover={mover} />)}
          </>
        )}
      </ol>
    </aside>
  );
};

const MoverHero = ({ mover }: { mover: SpxGexPressureMover }) => {
  const color = stateColor(mover.state, mover.currentGex);
  return (
    <div className="border p-3" style={{ borderColor: `color-mix(in srgb, ${color} 45%, transparent)`, background: `color-mix(in srgb, ${color} 6%, var(--ww-surface, #08131f))` }} data-spx-gex-latest-mover="true">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="font-mono text-[10px] font-black uppercase tracking-[0.14em]" style={{ color }}>Latest mover</div>
          <div className="mt-1 text-3xl font-black tabular-nums text-white">{strikeFormatter.format(mover.strike)}</div>
          <div className="mt-1 font-mono text-xs font-black tabular-nums" style={{ color }}>Δ {compact(mover.deltaGex, true)} GEX</div>
        </div>
        <span className="shrink-0 border px-2 py-1 font-mono text-[10px] font-black uppercase" style={{ borderColor: color, color }}>
          {stateLabel[mover.state]}
        </span>
      </div>
      <div className="mt-3 grid grid-cols-2 gap-3 font-mono text-[10px] tabular-nums text-zinc-400">
        <span>Current <strong className="text-zinc-100">{compact(mover.currentGex, true)}</strong></span>
        <span className="text-right">Intensity <strong style={{ color }}>{mover.intensityPct}%</strong></span>
      </div>
      <div className="mt-2 h-[3px] bg-white/5" aria-hidden="true"><div className="h-full" style={{ width: `${mover.intensityPct}%`, backgroundColor: color }} /></div>
    </div>
  );
};

const MoverRow = ({ mover }: { mover: SpxGexPressureMover }) => {
  const color = stateColor(mover.state, mover.currentGex);
  return (
    <li className="border-b border-white/10 py-2.5">
      <div className="grid grid-cols-[30px_minmax(56px,1fr)_auto] items-center gap-2">
        <span className="font-mono text-[10px] font-black tabular-nums" style={{ color }}>#{mover.rank.toString().padStart(2, "0")}</span>
        <div className="min-w-0">
          <div className="text-base font-black tabular-nums text-white">{strikeFormatter.format(mover.strike)}</div>
          <div className="font-mono text-[10px] tabular-nums" style={{ color }}>Δ {compact(mover.deltaGex, true)}</div>
        </div>
        <div className="text-right">
          <span className="inline-block border px-1.5 py-0.5 font-mono text-[10px] font-black uppercase" style={{ borderColor: color, color }}>{stateLabel[mover.state]}</span>
          <div className="mt-1 font-mono text-[10px] tabular-nums text-zinc-400">Current {compact(mover.currentGex, true)}</div>
        </div>
      </div>
      <div className="mt-1.5 flex items-center gap-2">
        <div className="h-[2px] flex-1 bg-white/5" aria-hidden="true"><div className="h-full" style={{ width: `${mover.intensityPct}%`, backgroundColor: color }} /></div>
        <span className="w-8 text-right font-mono text-[10px] tabular-nums text-zinc-500">{mover.intensityPct}%</span>
      </div>
    </li>
  );
};

export function SpxGexPressureMatrix({ selectedDate, selectedMinute, pressureRefreshKey, controls, enabled = true, onSpotContextChange, onSummaryChange }: SpxGexPressureMatrixProps) {
  const [data, setData] = useState<PressureResponse | null>(null);
  const [refreshError, setRefreshError] = useState<SpxFailureDetails | null>(null);
  const [pressureFailure, setPressureFailure] = useState<SpxFailureDetails | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const [priceOverlay, setPriceOverlay] = useState<PriceOverlayState | null>(null);
  const [loading, setLoading] = useState(false);
  const [pressureRecoveryTick, setPressureRecoveryTick] = useState(0);
  const [activeCell, setActiveCell] = useState<ActiveCell | null>(null);
  const [strikePanSteps, setStrikePanSteps] = useState(0);
  const [matrixRailWidth, setMatrixRailWidth] = useState(0);
  const [overlayRefreshKey, setOverlayRefreshKey] = useState(0);
  const [overlayLoading, setOverlayLoading] = useState(false);
  const overlayFinalizationKey = useSpxSessionFinalization(enabled ? selectedDate : null, priceOverlay?.data?.source, overlayLoading);
  const matrixScrollRef = useRef<HTMLDivElement>(null);
  const dataRef = useRef(data);
  const activeCellRef = useRef(activeCell);
  const overlayRequestVersionRef = useRef(0);
  const overlayAutoRefreshRef = useRef({ date: "", attempts: 0 });
  const overlayLoadingRef = useRef(false);
  const pressureRecoveryRef = useRef({ date: "", attempts: 0 });
  const hoverSuppressedAfterScrollRef = useRef(false);
  activeCellRef.current = activeCell;
  dataRef.current = data;
  useEffect(() => {
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === "Escape") setActiveCell(null);
    };
    window.addEventListener("keydown", dismiss);
    return () => window.removeEventListener("keydown", dismiss);
  }, []);

  useEffect(() => {
    const dismissOnOuterScroll = (event: Event) => {
      if (!activeCellRef.current?.locked) return;
      if (!window.matchMedia("(min-width: 768px)").matches) return;
      const target = event.target;
      if (target instanceof Element && target.closest('[data-spx-gex-tooltip-surface]')) return;
      hoverSuppressedAfterScrollRef.current = true;
      setActiveCell(null);
    };
    window.addEventListener("scroll", dismissOnOuterScroll, true);
    document.addEventListener("scroll", dismissOnOuterScroll, true);
    return () => {
      window.removeEventListener("scroll", dismissOnOuterScroll, true);
      document.removeEventListener("scroll", dismissOnOuterScroll, true);
    };
  }, []);

  useEffect(() => setActiveCell(null), [pressureRefreshKey, selectedDate]);
  useEffect(() => setStrikePanSteps(0), [selectedDate]);

  useEffect(() => {
    if (!enabled || overlayLoading || !priceOverlay || priceOverlay.selectedDate !== selectedDate) return undefined;
    if (overlayAutoRefreshRef.current.date !== selectedDate) {
      overlayAutoRefreshRef.current = { date: selectedDate, attempts: 0 };
    }
    const source = priceOverlay?.data?.source;
    const initialClock = etClock();
    if (source?.sessionState === "CLOSED" || !shouldRefreshSpxCurrentSession({
      selectedDate, ...initialClock, minuteEt: Math.max(570, initialClock.minuteEt), visible: true,
    })) return undefined;
    const needsRecovery = Boolean(!priceOverlay.data?.candles.length || priceOverlay.error
      || source?.sharedCache?.refreshing || source?.status === "STALE" || source?.status === "UNAVAILABLE"
      || source?.expectedMove?.status === "UNAVAILABLE"
      || source?.provider === "0dtespx" && !isFreshSpx0DteSample(source.latestSampleAt));
    if (!needsRecovery) overlayAutoRefreshRef.current.attempts = 0;
    const attempts = overlayAutoRefreshRef.current.attempts;
    if (needsRecovery && attempts >= OVERLAY_REVALIDATION_DELAYS_MS.length) return undefined;
    const delayMs = Math.max(needsRecovery ? OVERLAY_REVALIDATION_DELAYS_MS[attempts] : 60_000,
      (570 - initialClock.minuteEt) * 60_000);
    const dueAt = Date.now() + delayMs;
    let triggered = false;
    const triggerRevalidation = (fromVisibility = false) => {
      if (triggered || overlayLoadingRef.current) return;
      const clock = etClock();
      if (!shouldRefreshSpxCurrentSession({ selectedDate, ...clock, visible: document.visibilityState === "visible" })) return;
      if (needsRecovery && fromVisibility && Date.now() < dueAt) return;
      triggered = true;
      if (needsRecovery) overlayAutoRefreshRef.current.attempts += 1;
      setOverlayRefreshKey((current) => current + 1);
    };
    const timer = window.setTimeout(() => triggerRevalidation(), delayMs);
    const revalidateOnVisible = () => triggerRevalidation(true);
    document.addEventListener("visibilitychange", revalidateOnVisible);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", revalidateOnVisible);
    };
  }, [enabled, overlayLoading, priceOverlay, selectedDate]);

  useEffect(() => {
    const rail = matrixScrollRef.current;
    if (!rail) return undefined;
    const syncWidth = () => setMatrixRailWidth(Math.max(0, rail.getBoundingClientRect().width));
    syncWidth();
    const observer = new ResizeObserver(syncWidth);
    observer.observe(rail);
    return () => observer.disconnect();
  }, [data?.pressure]);

  useEffect(() => {
    if (!selectedDate || !enabled) return undefined;
    const controller = new AbortController();
    const load = async () => {
      setLoading(true);
      const requestUrl = `/api/spx-gex-pressure?date=${encodeURIComponent(selectedDate)}`;
      try {
        const response = await runSpxRequest((attemptSignal) => fetch(requestUrl, { signal: attemptSignal }), {
          signal: controller.signal,
          onRetry: () => setReconnecting(true),
        });
        const payload = await parseSpxBoardResponse<PressureResponse>(response, requestUrl, "pressure");
        if (controller.signal.aborted) return;
        if (payload.selectedDate !== selectedDate && response.ok) {
          throw new SafeJsonResponseError("Pressure response does not match the requested session.", response.status, response.headers.get("content-type") || "", response.headers.get("cf-ray"), "SCHEMA_INVALID");
        }
        if (!response.ok || payload.status === "ERROR" || payload.status === "STORAGE_UNAVAILABLE" || payload.status === "BINDING_MISSING") {
          const failure = buildSpxFailureDetails({ response, requestUrl, responseCode: payload.errorCode, fallbackCode: "SPX_GEX_PRESSURE_REQUEST_FAILED" });
          if (dataRef.current?.pressure && dataRef.current.selectedDate === selectedDate) {
            setRefreshError(failure);
          } else {
            setPressureFailure(failure);
            setData({ status: "ERROR", errorCode: failure.code, error: spxFailureMessage(failure.httpStatus), selectedDate, pressure: null, invalidSnapshots: [], collectionAttempts: [], warnings: [] });
          }
          return;
        }
        setData(payload);
        setRefreshError(null);
        setPressureFailure(null);
      } catch (error) {
        if (controller.signal.aborted) return;
        if (isSpxRequestAbort(error)) return;
        const failure = buildSpxFailureDetails({
          error,
          requestUrl,
          fallbackCode: error instanceof SpxRequestTimeoutError ? "REQUEST_TIMEOUT" : "TRANSPORT_ERROR",
        });
        if (dataRef.current?.pressure && dataRef.current.selectedDate === selectedDate) {
          setRefreshError(failure);
        } else {
          setPressureFailure(failure);
          setData({ status: "ERROR", errorCode: failure.code, error: spxFailureMessage(failure.httpStatus), selectedDate, pressure: null, invalidSnapshots: [], collectionAttempts: [], warnings: [] });
        }
      } finally {
        if (!controller.signal.aborted) setReconnecting(false);
        if (!controller.signal.aborted) setLoading(false);
      }
    };
    void load();
    return () => controller.abort();
  }, [enabled, pressureRecoveryTick, pressureRefreshKey, selectedDate]);

  useEffect(() => {
    if (pressureRecoveryRef.current.date !== selectedDate) {
      pressureRecoveryRef.current = { date: selectedDate, attempts: 0 };
    }
    if (!enabled || loading || !data || data.selectedDate !== selectedDate) return undefined;
    if (data.pressure) {
      pressureRecoveryRef.current.attempts = 0;
      return undefined;
    }
    // Historical gaps are stable; only today's incomplete/failed read needs
    // independent recovery after the Board's post-close refresh stops.
    if (selectedDate !== etClock().tradingDate) return undefined;
    const delay = getSpxGexPressureRecoveryDelay(pressureRecoveryRef.current.attempts);
    if (delay === null) return undefined;
    const dueAt = Date.now() + delay;
    let triggered = false;
    const retry = () => {
      if (triggered || document.visibilityState !== "visible" || Date.now() < dueAt) return;
      triggered = true;
      pressureRecoveryRef.current.attempts += 1;
      setPressureRecoveryTick((current) => current + 1);
    };
    const timer = window.setTimeout(retry, delay);
    document.addEventListener("visibilitychange", retry);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", retry);
    };
  }, [data, enabled, loading, selectedDate]);

  useEffect(() => {
    if (!selectedDate || !enabled) return undefined;
    const controller = new AbortController();
    const requestVersion = ++overlayRequestVersionRef.current;
    const canCommit = () => !controller.signal.aborted && requestVersion === overlayRequestVersionRef.current;
    const load = async () => {
      overlayLoadingRef.current = true;
      setOverlayLoading(true);
      const requestUrl = `/api/spx-price-action-compass?timeframe=1m&view=price-overlay&date=${encodeURIComponent(selectedDate)}`;
      try {
        const response = await runSpxRequest((attemptSignal) => fetch(requestUrl, { signal: attemptSignal }), {
          signal: controller.signal,
          onRetry: () => setReconnecting(true),
        });
        const payload = await parseSpxBoardResponse<NonNullable<PriceOverlayState["data"]>>(response, requestUrl, "overlay");
        if (!canCommit()) return;
        if (!response.ok) {
          const failure = buildSpxFailureDetails({ response, requestUrl, responseCode: (payload as unknown as { errorCode?: unknown }).errorCode, fallbackCode: "SPX_PRICE_OVERLAY_REQUEST_FAILED" });
          setPriceOverlay((current) => current?.data && current.selectedDate === selectedDate
            ? { ...current, error: spxFailureMessage(failure.httpStatus), failure, failureProvider: payload.source?.provider, failureSessionState: payload.source?.sessionState }
            : { selectedDate, data: null, error: spxFailureMessage(failure.httpStatus), failure, failureProvider: payload.source?.provider, failureSessionState: payload.source?.sessionState });
          return;
        }
        setPriceOverlay((current) => {
          const priorExpectedMove = current?.selectedDate === selectedDate ? current.data?.source.expectedMove : null;
          const canRetainPriorExpectedMove = current?.data?.source.provider === "0dtespx"
            && payload.source.provider === "0dtespx"
            && payload.source.sessionDate === selectedDate
            && hasValidExpectedMove(priorExpectedMove)
            && !hasValidExpectedMove(payload.source.expectedMove);
          const data = canRetainPriorExpectedMove
            ? {
              ...payload,
              source: {
                ...payload.source,
                expectedMove: {
                  ...priorExpectedMove,
                  status: "STALE" as const,
                  errorCode: payload.source.expectedMove?.errorCode || "ZERO_DTE_SPX_EXPECTED_MOVE_UNAVAILABLE",
                },
              },
            }
            : payload;
          return { selectedDate, data, error: null, failure: null };
        });
      } catch (error) {
        if (!canCommit()) return;
        if (isSpxRequestAbort(error)) return;
        const failure = buildSpxFailureDetails({
          error,
          requestUrl,
          fallbackCode: error instanceof SpxRequestTimeoutError ? "REQUEST_TIMEOUT" : "TRANSPORT_ERROR",
        });
        setPriceOverlay((current) => current?.data && current.selectedDate === selectedDate
          ? { ...current, error: spxFailureMessage(failure.httpStatus), failure }
          : { selectedDate, data: null, error: spxFailureMessage(failure.httpStatus), failure });
      } finally {
        if (canCommit()) {
          overlayLoadingRef.current = false;
          setOverlayLoading(false);
          setReconnecting(false);
        }
      }
    };
    void load();
    return () => { controller.abort(); overlayLoadingRef.current = false; };
  }, [enabled, overlayFinalizationKey, overlayRefreshKey, selectedDate]);

  const pressure = data?.selectedDate === selectedDate ? data.pressure : null;
  useEffect(() => {
    onSummaryChange?.({ model: pressure, stale: Boolean(refreshError), loading, error: data?.status === "ERROR" || Boolean(!loading && data && !pressure) });
  }, [pressure, refreshError, loading, data?.status, onSummaryChange]);
  const openingAttempts = data?.selectedDate === selectedDate
    ? (data.collectionAttempts || []).filter((attempt) => attempt.snapshotMinuteEt === 9 * 60 + 30)
    : [];
  const acceptedOpeningRetry = openingAttempts.find((attempt) => attempt.attempt > 1 && attempt.status === "ACCEPTED");
  const latestSpotPoint = useMemo(() => pressure && priceOverlay?.data
    ? getLatestSpxGexSpotPoint(priceOverlay.data.candles, pressure.tradingDate)
    : null, [pressure, priceOverlay?.data]);
  const sessionPressure = useMemo(() => pressure ? extendSpxGexPressureForSession(pressure, etClock()) : null, [pressure, pressureRefreshKey]);
  const overlayNowMs = useSpxDisplayClock(priceOverlay?.data?.source);
  const overlayClock = useMemo(() => etClock(new Date(overlayNowMs)), [overlayNowMs]);
  const effectivePriceSource = useMemo(() => priceOverlay?.data?.source
    ? (() => {
      const source = priceOverlay.data.source;
      const effectiveSessionState = priceOverlay.failureSessionState || source.sessionState;
      return projectSpxDisplaySource({ ...source, sessionState: effectiveSessionState }, overlayNowMs, Boolean(priceOverlay.error));
    })()
    : undefined, [overlayNowMs, priceOverlay?.data?.source, priceOverlay?.error, priceOverlay?.failureSessionState]);
  const expectedMoveOverlay = useMemo(() => resolveSpxGexExpectedMoveOverlay({
    source: effectivePriceSource,
    selectedDate,
    currentTradingDate: overlayClock.tradingDate,
    nowMs: overlayNowMs,
  }), [effectivePriceSource, overlayClock.tradingDate, overlayNowMs, selectedDate]);
  const oneMinuteSpotSegments = useMemo(() => {
    if (!sessionPressure || priceOverlay?.selectedDate !== selectedDate || !priceOverlay.data || !latestSpotPoint) return [];
    const startMinute = sessionPressure.timeline[0]?.snapshotMinuteEt ?? sessionPressure.baseline.snapshotMinuteEt;
    return buildSpxGexOneMinuteSpotSegments(priceOverlay.data.candles, sessionPressure.tradingDate, startMinute, latestSpotPoint.minuteEt);
  }, [sessionPressure, latestSpotPoint, priceOverlay, selectedDate]);
  const displayPressure = useMemo(() => sessionPressure
    ? focusSpxGexPressureOnPrice(sessionPressure, oneMinuteSpotSegments, strikePanSteps)
    : null, [sessionPressure, oneMinuteSpotSegments, strikePanSteps]);
  const outsideGexCoverage = displayPressure?.rows.some((row) => row.cells[0]?.state === "OUTSIDE_COVERAGE") || false;
  const missingBaselineRows = displayPressure?.rows.filter(row => row.cells.some(cell => cell.state === "NO_BASELINE")).length || 0;
  const axisTicks = useMemo(() => displayPressure ? buildSpxGexPressureAxisTicks(displayPressure.timeline) : [], [displayPressure]);
  const timelineLength = displayPressure?.timeline.length || 0;
  const availableTimelineWidth = Math.max(0, matrixRailWidth - STRIKE_WIDTH - CURRENT_GEX_WIDTH);
  const effectiveCellWidth = timelineLength > 0 ? Math.max(CELL_WIDTH, availableTimelineWidth / timelineLength) : CELL_WIDTH;
  const chartGeometry = useMemo(
    () => displayPressure ? buildSpxGexPressureChartGeometry(
      displayPressure,
      oneMinuteSpotSegments,
      effectiveCellWidth,
      ROW_HEIGHT,
      expectedMoveOverlay.expectedMove,
    ) : null,
    [displayPressure, effectiveCellWidth, expectedMoveOverlay.expectedMove, oneMinuteSpotSegments],
  );
  const spotPulseKey = useMemo(() => chartGeometry?.latestPoint
    ? getSpxSpotLivePulseKey({
      price: chartGeometry.latestPoint.price,
      timeEt: chartGeometry.latestPoint.timeEt,
      resolution: chartGeometry.resolution,
    })
    : null, [chartGeometry]);
  const matrixWidth = timelineLength * effectiveCellWidth;
  const matrixHeight = (displayPressure?.rows.length || 0) * ROW_HEIGHT;
  const pricePathOutsideView = chartGeometry?.segments.some((segment) => segment.some((point) => point.y < 0 || point.y > matrixHeight)) || false;
  const spotOutsideView = chartGeometry?.spotGuide ? chartGeometry.spotGuide.y < 0 || chartGeometry.spotGuide.y > matrixHeight : false;
  const oneMinuteOverlayPending = priceOverlay?.selectedDate !== selectedDate;
  const usingOneMinuteSpot = chartGeometry?.resolution === "1m";
  const overlaySessionState = effectivePriceSource?.sessionState;
  const isLivePriceOverlay = priceOverlay?.data?.source.provider === "0dtespx"
    ? effectivePriceSource?.status === "READY" && overlaySessionState === "LIVE"
    : priceOverlay?.data?.source.provider === "test";
  const spotSourceLabel = usingOneMinuteSpot
    ? `SPX 1M / ${(priceOverlay?.data?.source.provider || "source").toUpperCase()}${priceOverlay?.data?.source.provider === "0dtespx" && effectivePriceSource?.status === "STALE" ? " STALE" : priceOverlay?.data?.source.provider === "0dtespx" && overlaySessionState ? ` ${overlaySessionState}` : ""}`
    : oneMinuteOverlayPending ? "SPX 1M LOADING…" : "SPX 15M SNAPSHOT FALLBACK";
  const spotLiveLabel = chartGeometry?.latestPoint
    ? `SPX ${spotFormatter.format(chartGeometry.latestPoint.price)} · ${chartGeometry.latestPoint.timeEt} ET`
    : null;
  const zeroDteSpotContext = resolveSpxGexZeroDteSpotContext(effectivePriceSource, selectedDate, latestSpotPoint);
  const priceOverlayWarning = priceOverlay?.error
    ? `Price refresh unavailable; showing the last verified ${usingOneMinuteSpot ? "1-minute SPX and stale Expected Move context" : "canonical 15-minute snapshot line"}. Current SPX is not live.`
    : effectivePriceSource?.status === "STALE"
      ? `0DTESPX refresh is stale; showing the last verified 1-minute SPX and Expected Move as context only. Current SPX is not live. ${(priceOverlay?.data?.warnings || []).join(" ")}`.trim()
    : !usingOneMinuteSpot && !oneMinuteOverlayPending
      ? `No SPX 1-minute candles are available for ${selectedDate}; showing the canonical 15-minute snapshot line.`
      : null;
  const expectedMoveWarning = expectedMoveOverlay.warning;
  const expectedMoveCode = effectivePriceSource?.expectedMove?.errorCode || null;
  const priceOverlayDiagnostic = priceOverlay?.failure || (expectedMoveCode
    ? {
      httpStatus: 200,
      code: expectedMoveCode,
      requestUrl: `/api/spx-price-action-compass?timeframe=1m&view=price-overlay&date=${encodeURIComponent(selectedDate)}`,
      rayId: null,
    }
    : null);
  const expectedMoveIsStale = effectivePriceSource?.expectedMove?.status === "STALE";
  const expectedMoveLabel = chartGeometry?.expectedMoveRange
    ? `${expectedMoveIsStale ? "STALE EM" : "EM"} ±${spotFormatter.format(chartGeometry.expectedMoveRange.value)} · ${effectivePriceSource?.expectedMove?.sampleAt ? formatEtTime(effectivePriceSource.expectedMove.sampleAt) : "current"} ET`
    : null;

  useEffect(() => {
    onSpotContextChange?.(zeroDteSpotContext);
  }, [zeroDteSpotContext?.price, zeroDteSpotContext?.timeEt, zeroDteSpotContext?.tradingDate, zeroDteSpotContext?.sessionState, onSpotContextChange]);
  useEffect(() => () => onSpotContextChange?.(null), [onSpotContextChange]);
  const activateCell = useCallback((element: HTMLElement, strike: number, cell: SpxGexPressureCell, locked: boolean) => {
    if (locked) hoverSuppressedAfterScrollRef.current = false;
    const key = `${strike}-${cell.snapshotMinuteEt}`;
    const rect = element.getBoundingClientRect();
    setActiveCell((current) => {
      if (locked && current?.key === key && current.locked) return null;
      if (!locked && current?.locked) return current;
      return { key, strike, cell, anchor: { left: rect.left, top: rect.top, width: rect.width, height: rect.height }, locked };
    });
  }, []);

  const clearTransientCell = useCallback(() => {
    setActiveCell((current) => current?.locked ? current : null);
  }, []);

  const activeSlot = displayPressure?.timeline.find((slot) => slot.snapshotMinuteEt === activeCell?.cell.snapshotMinuteEt) || null;
  const activeSpotPoint = activeCell
    ? oneMinuteSpotSegments.flat().find((point) => point.minuteEt === activeCell.cell.snapshotMinuteEt) || null
    : null;

  return (
    <section
      className="border border-[#123142] bg-[#030910]"
      data-spx-gex-pressure-matrix="true"
      aria-busy={loading || Boolean(enabled && selectedDate && (!data || data.selectedDate !== selectedDate))}
    >
      <div className="flex flex-col gap-3 border-b border-[#123142] bg-[#06111a] p-3 xl:flex-row xl:items-end xl:justify-between">
        <div>
          <h2 className="mt-1 text-xl font-black text-white">Strike Pressure Matrix</h2>
          <p className="mt-1 text-xs text-zinc-400">Session change vs {pressure?.baseline.snapshotTimeEt || "opening baseline"} ET · 0DTE</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="border border-cyan-300/60 bg-cyan-300/10 px-2 py-1 font-mono text-[10px] font-black text-cyan-100">0DTE</span>
          {pressure && <span className="border border-amber-300/30 bg-amber-300/10 px-2 py-1 font-mono text-[10px] font-black text-amber-100">{pressure.delayMinutes}M DELAYED</span>}
          {pressure && <span className="border border-cyan-300/30 bg-cyan-300/5 px-2 py-1 font-mono text-[10px] font-black text-cyan-100" data-spx-gex-pressure-spot-source="true">{spotSourceLabel}</span>}
          {spotLiveLabel && <span key={spotPulseKey || "spot-live"} className={`${isLivePriceOverlay ? "spx-spot-live-pulse " : ""}border border-cyan-300/70 bg-cyan-300/10 px-2 py-1 font-mono text-[10px] font-black text-cyan-50 shadow-[0_0_14px_rgba(34,211,238,.14)]`} data-spx-gex-pressure-live-spot={isLivePriceOverlay ? "true" : undefined} data-spx-gex-pressure-spot-status="true" data-spx-gex-pressure-session-state={overlaySessionState}>{spotLiveLabel}</span>}
          {priceOverlay?.data?.source.sharedCache && <span className="border border-cyan-300/30 bg-cyan-300/5 px-2 py-1 font-mono text-[10px] font-black text-cyan-100" data-spx-gex-pressure-shared-cache={priceOverlay.data.source.sharedCache.status}>{`CACHE ${priceOverlay.data.source.sharedCache.status}${priceOverlay.data.source.sharedCache.refreshing ? " · REFRESHING" : ""}`}</span>}
          {expectedMoveLabel && <span className={`${expectedMoveIsStale ? "border-amber-300/60 bg-amber-300/10 text-amber-100" : "border-violet-300/60 bg-violet-300/10 text-violet-100"} border px-2 py-1 font-mono text-[10px] font-black`} title="0DTESPX expected move risk corridor; it does not alter canonical GEX." data-spx-gex-pressure-expected-move="true" data-spx-gex-pressure-expected-move-status={expectedMoveIsStale ? "STALE" : "READY"}>{expectedMoveLabel}</span>}
          {controls}
          <button type="button" data-spx-overlay-retry="true" disabled={overlayLoading} className="min-h-10 px-3 text-xs text-cyan-200 underline disabled:opacity-40" onClick={() => {
            overlayAutoRefreshRef.current = { date: selectedDate, attempts: 0 };
            setOverlayRefreshKey(k => k + 1);
          }}>Retry price overlay</button>
        </div>
      </div>

      {(!enabled || loading || !data || data.selectedDate !== selectedDate) && !pressure ? (
        <div className="flex h-64 items-center justify-center font-mono text-xs uppercase tracking-[0.16em] text-zinc-500" role="status" aria-live="polite">{enabled ? "Loading pressure matrix…" : "Waiting for SPX snapshot…"}</div>
      ) : !pressure ? (
        <div className="flex h-64 flex-col items-center justify-center gap-3 px-4 text-center text-zinc-400" role="alert" aria-live="assertive">
          <AlertTriangle aria-hidden="true" className="h-6 w-6 text-amber-300/70" />
          <span className="text-sm">{data?.status === "ERROR" ? spxFailureMessage(null) : "No retained 0DTE pressure snapshots for this date."}</span>
          <button className="min-h-10 px-3 text-xs text-cyan-200 underline" onClick={() => setPressureRecoveryTick(k => k + 1)}>Retry matrix</button>
          {pressureFailure && <details className="max-w-full text-xs"><summary className="cursor-pointer">Matrix diagnostics</summary><p className="break-all p-2">{formatSpxFailureDetails(pressureFailure)}</p></details>}
          {selectedDate === etClock().tradingDate && <span className="font-mono text-[10px] uppercase tracking-[0.12em] text-amber-200">{getSpxGexPressureRecoveryDelay(pressureRecoveryRef.current.attempts) === null ? "Automatic rechecks stopped; retry manually" : "Rechecking automatically"}</span>}
        </div>
      ) : (
        <>
            <div className="flex flex-wrap items-center gap-2 border-b border-cyan-300/20 bg-cyan-300/5 px-3 py-2 font-mono text-[10px] font-black text-cyan-100" data-spx-gex-opening-bucket="true">
              <span>09:30 ET · OPENING BUCKET</span>
              {acceptedOpeningRetry?.acceptedAt && (
                <span className="border border-green-300/40 bg-green-300/10 px-1.5 py-0.5 text-green-200" data-spx-gex-opening-retry-accepted="true">
                  RETRY {acceptedOpeningRetry.attempt} · ACCEPTED {formatEtTime(acceptedOpeningRetry.acceptedAt)} ET
                </span>
              )}
            </div>
            {pressure.warnings.length > 0 && <div className="border-b border-amber-300/20 bg-amber-300/10 px-3 py-2 text-xs text-amber-100" role="status" data-spx-gex-pressure-warning="true">{pressure.warnings.join(" ")}</div>}
            {reconnecting && <div className="border-b border-amber-300/20 bg-amber-300/10 px-3 py-2 text-xs text-amber-100" role="status">Reconnecting SPX source…</div>}
            {refreshError && <div className="border-b border-amber-300/20 bg-amber-300/10 px-3 py-2 text-xs text-amber-100" role="status" data-spx-gex-pressure-refresh-stale="true">Refresh failed; showing the last verified GEX matrix from {pressure.tradingDate} {pressure.latest.snapshotTimeEt} ET.<details><summary className="cursor-pointer">Matrix diagnostics</summary><p className="break-all">{formatSpxFailureDetails(refreshError)}</p></details></div>}
            {(priceOverlay?.error || expectedMoveCode || priceOverlay?.data?.source.sharedCache?.refreshError) && <details data-spx-price-overlay-diagnostics="true" className="p-2 text-xs text-zinc-400"><summary className="cursor-pointer">Price overlay diagnostics</summary><p className="break-all">{formatSpxFailureDetails(priceOverlayDiagnostic)}</p>{priceOverlay?.data?.source.sharedCache?.refreshError && <p>Last shared-cache refresh error: {priceOverlay.data.source.sharedCache.refreshError}</p>}</details>}
           {priceOverlayWarning && <div className="border-b border-cyan-300/20 bg-cyan-300/5 px-3 py-2 text-xs text-cyan-100" role="status" data-spx-gex-pressure-spot-warning="true">{priceOverlayWarning}</div>}
            {outsideGexCoverage && <div className="border-b border-amber-300/20 bg-amber-300/10 px-3 py-2 text-xs text-amber-100" role="status" data-spx-gex-pressure-coverage-warning="true">Displayed strikes extend beyond available 0DTE GEX coverage. Empty rows show price context only, not GEX data.</div>}
            {missingBaselineRows > 0 && <div className="border-b border-amber-300/20 bg-amber-300/10 px-3 py-2 text-xs text-amber-100" role="status" data-spx-gex-pressure-baseline-warning="true">Opening baseline unavailable for {missingBaselineRows} of {displayPressure!.rows.length} displayed strikes. Change colors are unavailable for those strikes; blank cells do not mean zero change. Current GEX and the price line remain independent.</div>}
            {expectedMoveWarning && <div className={`${expectedMoveIsStale ? "border-amber-300/20 bg-amber-300/10 text-amber-100" : "border-violet-300/20 bg-violet-300/5 text-violet-100"} border-b px-3 py-2 text-xs`} role="status" data-spx-gex-pressure-expected-move-warning="true">{expectedMoveWarning}</div>}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#123142] bg-[#07141e] px-3 py-2 font-mono text-[10px] text-cyan-100">
              <span data-spx-gex-pressure-view-range="true">STRIKES {strikeFormatter.format(displayPressure!.strikeRange.lower)}–{strikeFormatter.format(displayPressure!.strikeRange.upper)} · 21 ROWS{strikePanSteps === 0 ? " · FOLLOWING SPOT" : " · MANUAL VIEW"}{spotOutsideView ? " · SPOT OUTSIDE VIEW" : pricePathOutsideView ? " · PRICE PATH CLIPPED TO VIEW" : ""}</span>
              <div className="flex flex-wrap items-center gap-1.5" aria-label="Pressure matrix strike range controls">
                <button type="button" className="border border-cyan-300/40 px-2 py-1 hover:bg-cyan-300/10 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-cyan-200" onClick={() => { setActiveCell(null); setStrikePanSteps((current) => current + 1); }}>HIGHER +50</button>
                <button type="button" className="border border-cyan-300/40 px-2 py-1 hover:bg-cyan-300/10 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-cyan-200 disabled:cursor-default disabled:opacity-40" onClick={() => { setActiveCell(null); setStrikePanSteps(0); }} disabled={strikePanSteps === 0}>CENTER SPOT</button>
                <button type="button" className="border border-cyan-300/40 px-2 py-1 hover:bg-cyan-300/10 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-cyan-200" onClick={() => { setActiveCell(null); setStrikePanSteps((current) => current - 1); }}>LOWER −50</button>
              </div>
            </div>

          <div className="min-w-0">
            <div
              ref={matrixScrollRef}
              className="min-w-0 self-start overflow-x-auto scrollbar-none focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-cyan-200 [&::-webkit-scrollbar]:hidden"
              data-spx-gex-pressure-scroll="true"
              onScroll={() => setActiveCell(null)}
              tabIndex={0}
              aria-label="SPX GEX pressure matrix. Use horizontal arrow keys or touch to inspect all 15-minute columns."
            >
              <div className="min-w-max font-mono text-[10px] tabular-nums" data-spx-gex-pressure-grid="true">
                <div className="flex border-b border-[#123142] bg-[#050c14]">
                  <div className="sticky left-0 z-40 flex h-11 shrink-0 items-center bg-[#050c14] px-2 font-black text-cyan-200" style={{ width: STRIKE_WIDTH }}>STRIKE</div>
                  <div className="flex" style={{ width: matrixWidth }}>
                    {axisTicks.map((slot) => (
                      <div
                        key={slot.snapshotMinuteEt}
                        className={`relative flex h-11 shrink-0 items-start justify-center border-l border-[#102433] pt-2 font-black ${slot.snapshotMinuteEt === selectedMinute ? "bg-cyan-300/15 text-cyan-100" : slot.status === "MISSING" ? "text-amber-200/80" : slot.status === "PENDING" ? "text-zinc-600" : "text-cyan-200/70"}`}
                        style={{ width: effectiveCellWidth }}
                        title={`${slot.snapshotTimeEt} ET${slot.collectedTimeEt ? ` / collected ${slot.collectedTimeEt} ET` : slot.status === "PENDING" ? " / pending collection" : " / missing"}`}
                        aria-current={slot.snapshotMinuteEt === selectedMinute ? "time" : undefined}
                        data-pressure-axis-major={slot.isMajor ? "true" : "false"}
                        data-pressure-column-status={slot.status}
                        data-pressure-opening-bucket={slot.snapshotMinuteEt === 9 * 60 + 30 ? "true" : undefined}
                        data-pressure-selected-slot={slot.snapshotMinuteEt === selectedMinute ? "true" : undefined}
                      >
                        {slot.snapshotMinuteEt === selectedMinute && <span className="absolute inset-x-0 top-0 h-0.5 bg-cyan-200 shadow-[0_0_8px_rgba(34,211,238,.9)]" aria-hidden="true" />}
                        {(slot.isMajor || slot.snapshotMinuteEt === selectedMinute) && <span className="whitespace-nowrap text-[9px]">{slot.snapshotTimeEt}</span>}
                        {!slot.isMajor && slot.snapshotMinuteEt !== selectedMinute && <span className="mt-1 h-1.5 w-px bg-cyan-200/25" aria-hidden="true" />}
                        {slot.snapshotMinuteEt === 9 * 60 + 30 && (
                          <span className={`absolute whitespace-nowrap text-[6px] tracking-tighter text-cyan-300 ${slot.status === "READY" ? "bottom-1" : "bottom-3.5"}`}>OPENING BUCKET</span>
                        )}
                        {slot.status === "MISSING" && <span className="absolute bottom-1 text-[8px] font-black tracking-[-0.08em]">MISSING</span>}
                        {slot.status === "PENDING" && <span className="absolute bottom-1 text-[8px] font-black tracking-[-0.08em]">PENDING</span>}
                      </div>
                    ))}
                  </div>
                  <div className="sticky right-0 z-40 flex h-11 shrink-0 items-center justify-end border-l border-[#123142] bg-[#050c14] px-2 text-right font-black text-cyan-200" style={{ width: CURRENT_GEX_WIDTH }} data-current-gex-column="header">CURRENT GEX</div>
                </div>

                <div className="flex">
                  <div className="sticky left-0 z-30 shrink-0 bg-[#050c14]" style={{ width: STRIKE_WIDTH }}>
                    <div className="relative" style={{ height: matrixHeight }}>
                      {displayPressure!.rows.map((row) => (
                        <div key={row.strike} className="flex items-center border-b border-[#102433] px-2 font-black tabular-nums text-cyan-300" style={{ height: ROW_HEIGHT }} data-spx-gex-pressure-strike={row.strike}>
                          {strikeFormatter.format(row.strike)}
                        </div>
                      ))}
                      {chartGeometry?.spotGuide && chartGeometry.spotGuide.y >= 0 && chartGeometry.spotGuide.y <= matrixHeight && (
                        <div
                          key={spotPulseKey || "spot-guide"}
                          className={`${isLivePriceOverlay ? "spx-spot-live-pulse " : ""}pointer-events-none absolute left-0 z-40 flex w-full -translate-y-1/2 items-center justify-between border-y border-cyan-300/70 bg-[#04222c] px-1.5 py-0.5 text-[9px] font-black text-cyan-100 shadow-[0_0_14px_rgba(34,211,238,.18)]`}
                          style={{ top: chartGeometry.spotGuide.y }}
                          data-spx-gex-pressure-spot-marker="true"
                        >
                          <span>SPOT</span><span>{spotFormatter.format(chartGeometry.spotGuide.price)}</span>
                        </div>
                      )}
                      {chartGeometry?.expectedMoveRange && (
                        <>
                          {chartGeometry.expectedMoveRange.upper.y >= 0 && chartGeometry.expectedMoveRange.upper.y <= matrixHeight && <div
                            className={`${expectedMoveIsStale ? "border-amber-300/70 bg-[#2a1b0a] text-amber-100" : "border-violet-300/70 bg-[#181235] text-violet-100"} pointer-events-none absolute left-0 z-40 flex w-full -translate-y-1/2 items-center justify-between border-y px-1.5 py-0.5 text-[9px] font-black shadow-[0_0_14px_rgba(196,181,253,.16)]`}
                            style={{ top: chartGeometry.expectedMoveRange.upper.y }}
                            data-spx-gex-pressure-expected-move-upper-marker="true"
                          >
                            <span>{expectedMoveIsStale ? "STALE EM +" : "EM +"}</span><span>{spotFormatter.format(chartGeometry.expectedMoveRange.upper.price)}</span>
                          </div>}
                          {chartGeometry.expectedMoveRange.lower.y >= 0 && chartGeometry.expectedMoveRange.lower.y <= matrixHeight && <div
                            className={`${expectedMoveIsStale ? "border-amber-300/70 bg-[#2a1b0a] text-amber-100" : "border-violet-300/70 bg-[#181235] text-violet-100"} pointer-events-none absolute left-0 z-40 flex w-full -translate-y-1/2 items-center justify-between border-y px-1.5 py-0.5 text-[9px] font-black shadow-[0_0_14px_rgba(196,181,253,.16)]`}
                            style={{ top: chartGeometry.expectedMoveRange.lower.y }}
                            data-spx-gex-pressure-expected-move-lower-marker="true"
                          >
                            <span>{expectedMoveIsStale ? "STALE EM −" : "EM −"}</span><span>{spotFormatter.format(chartGeometry.expectedMoveRange.lower.price)}</span>
                          </div>}
                        </>
                      )}
                    </div>
                  </div>

                  <div className="relative shrink-0" style={{ width: matrixWidth, height: matrixHeight }}>
                    {displayPressure!.rows.map((row) => (
                      <div key={row.strike} className="flex" style={{ height: ROW_HEIGHT }}>
                        {row.cells.map((cell, columnIndex) => {
                          const slot = displayPressure!.timeline[columnIndex];
                          const key = `${row.strike}-${cell.snapshotMinuteEt}`;
                          const isActive = activeCell?.key === key;
                          return (
                            <button
                              key={key}
                              type="button"
                              className="relative z-10 flex shrink-0 items-center justify-center border-b border-l border-[#102433] font-black hover:outline-solid hover:outline-1 hover:-outline-offset-1 hover:outline-cyan-200 focus-visible:z-30 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-cyan-200"
                              style={{ width: effectiveCellWidth, minWidth: effectiveCellWidth, height: ROW_HEIGHT, minHeight: ROW_HEIGHT, ...getSpxPressureCellStyle(cell, slot.status !== "READY") }}
                              onMouseEnter={(event) => {
                                if (!hoverSuppressedAfterScrollRef.current) activateCell(event.currentTarget, row.strike, cell, false);
                              }}
                              onMouseLeave={() => {
                                hoverSuppressedAfterScrollRef.current = false;
                                clearTransientCell();
                              }}
                              onPointerMove={(event) => {
                                if (!hoverSuppressedAfterScrollRef.current) return;
                                hoverSuppressedAfterScrollRef.current = false;
                                activateCell(event.currentTarget, row.strike, cell, false);
                              }}
                              onFocus={(event) => {
                                hoverSuppressedAfterScrollRef.current = false;
                                activateCell(event.currentTarget, row.strike, cell, false);
                              }}
                              onBlur={clearTransientCell}
                              onClick={(event) => activateCell(event.currentTarget, row.strike, cell, true)}
                              aria-label={`${slot.snapshotTimeEt} ET, strike ${strikeFormatter.format(row.strike)}, ${stateLabel[cell.state]}`}
                              aria-describedby={isActive ? TOOLTIP_ID : undefined}
                              data-pressure-cell="true"
                              data-pressure-column-status={slot.status}
                            >
                              {stateGlyph(cell.state)}
                            </button>
                          );
                        })}
                      </div>
                    ))}

                    <svg
                      className="pointer-events-none absolute inset-0 z-20 overflow-hidden"
                      width={matrixWidth}
                      height={matrixHeight}
                      aria-hidden="true"
                      data-spx-gex-pressure-spot-line="true"
                      data-spx-gex-pressure-spot-resolution={chartGeometry?.resolution || "15m-fallback"}
                      data-spx-gex-pressure-spot-point-count={chartGeometry?.pointCount || 0}
                    >
                       {chartGeometry?.spotGuide && <line key={`${spotPulseKey || "spot"}:guide`} className={isLivePriceOverlay ? "spx-spot-live-pulse" : undefined} x1="0" x2={matrixWidth} y1={chartGeometry.spotGuide.y} y2={chartGeometry.spotGuide.y} stroke="var(--ww-blue, #22d3ee)" strokeWidth="1" strokeDasharray="5 4" opacity="0.72" data-spx-gex-pressure-spot-guide="true" />}
                       {chartGeometry?.expectedMoveRange && <>
                         <line x1="0" x2={matrixWidth} y1={chartGeometry.expectedMoveRange.upper.y} y2={chartGeometry.expectedMoveRange.upper.y} stroke={expectedMoveIsStale ? "var(--ww-amber, #fcd34d)" : "var(--spx-em, #c4b5fd)"} strokeWidth="1" strokeDasharray={expectedMoveIsStale ? "2 6" : "3 4"} opacity="0.88" data-spx-gex-pressure-expected-move-upper="true" />
                         <line x1="0" x2={matrixWidth} y1={chartGeometry.expectedMoveRange.lower.y} y2={chartGeometry.expectedMoveRange.lower.y} stroke={expectedMoveIsStale ? "var(--ww-amber, #fcd34d)" : "var(--spx-em, #c4b5fd)"} strokeWidth="1" strokeDasharray={expectedMoveIsStale ? "2 6" : "3 4"} opacity="0.88" data-spx-gex-pressure-expected-move-lower="true" />
                       </>}
                      {chartGeometry?.segments.map((segment, index) => (
                        <polyline key={index} points={segment.map((point) => `${point.x},${point.y}`).join(" ")} fill="none" stroke="var(--ww-blue, #22d3ee)" strokeWidth="1.7" vectorEffect="non-scaling-stroke" />
                      ))}
                      {chartGeometry?.latestPoint && <circle key={`${spotPulseKey || "spot"}:endpoint`} className={isLivePriceOverlay ? "spx-spot-live-pulse" : undefined} cx={chartGeometry.latestPoint.x} cy={chartGeometry.latestPoint.y} r="4" fill="var(--ww-surface, #ecfeff)" stroke="var(--ww-blue, #22d3ee)" strokeWidth="2" data-spx-gex-pressure-spot-endpoint="true" />}
                    </svg>
                    <span className="sr-only">{usingOneMinuteSpot ? "SPX 1-minute price overlay" : "SPX 15-minute canonical snapshot fallback overlay"}{chartGeometry?.expectedMoveRange ? ` with 0DTESPX expected move plus or minus ${chartGeometry.expectedMoveRange.value}` : ""}</span>
                  </div>

                  <div className="sticky right-0 z-30 shrink-0 border-l border-[#123142] bg-[#050c14]" style={{ width: CURRENT_GEX_WIDTH }} data-current-gex-column="body">
                    {displayPressure!.rows.map((row) => (
                      <div key={row.strike} className="flex items-center justify-end border-b border-[#102433] px-2 text-right font-black tabular-nums" style={{ height: ROW_HEIGHT, color: stateColor("UNCHANGED", row.currentGex) }}>
                        {compact(row.currentGex, true)}
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>

            <details className="border-t border-[#123142] text-xs">
              <summary className="cursor-pointer px-3 py-3 text-cyan-200">Pressure movers · {pressure.movers.length} ranked strikes</summary>
              <MoverTape movers={pressure.movers} latestTime={pressure.latest.snapshotTimeEt} />
            </details>
          </div>

          {activeCell && (
            <SpxGexTooltip id={TOOLTIP_ID} anchor={activeCell.anchor} width={TOOLTIP_WIDTH} estimatedHeight={TOOLTIP_HEIGHT} surface="pressure" interactive={activeCell.locked}>
              <PressureCellDetail activeCell={activeCell} slot={activeSlot} spotPoint={activeSpotPoint} spotProvider={priceOverlay?.data?.source.provider || "source"} />
            </SpxGexTooltip>
          )}

          <SpxGexInlineTooltip surface="pressure">
            {activeCell ? <PressureCellDetail activeCell={activeCell} slot={activeSlot} spotPoint={activeSpotPoint} spotProvider={priceOverlay?.data?.source.provider || "source"} /> : (
              <div className="flex items-center gap-2 font-mono text-[10px] text-zinc-500"><TrendingUp aria-hidden="true" className="h-3.5 w-3.5" />Tap a pressure cell for exact delayed-time evidence.</div>
            )}
          </SpxGexInlineTooltip>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#123142] bg-[#030910] px-3 py-2 font-mono text-[10px] text-zinc-500">
            <div className="flex flex-wrap gap-3">
              <span style={{ color: stateColor("UNCHANGED", 1) }}>■ Positive GEX</span><span style={{ color: stateColor("UNCHANGED", -1) }}>■ Negative GEX</span><span className="text-white">+ Stronger</span><span>− Weaker</span><span className="text-amber-300">↔ Flip</span><span className="text-cyan-300">━ SPX</span><span className="text-violet-200">┄ Expected Move</span>
            </div>
            <span className="tabular-nums">{pressure.source.provider} / baseline {pressure.baseline.snapshotTimeEt} ET / collected {pressure.baseline.collectedTimeEt} ET</span>
          </div>
        </>
      )}
    </section>
  );
}

const PressureCellDetail = ({
  activeCell,
  slot,
  spotPoint,
  spotProvider,
}: {
  activeCell: ActiveCell;
  slot: SpxGexPressureMatrixModel["timeline"][number] | null;
  spotPoint: { price: number; timeEt: string } | null;
  spotProvider: string;
}) => (
  <div className="space-y-1.5 tabular-nums">
    <div className="font-black text-white">{slot?.snapshotTimeEt || "Unknown"} ET / {strikeFormatter.format(activeCell.strike)} / <span style={{ color: stateColor(activeCell.cell.state, activeCell.cell.currentGex) }}>{stateLabel[activeCell.cell.state]}</span></div>
    <div>Market {slot?.snapshotTimeEt || "missing"} ET / Collected {slot?.collectedTimeEt || "missing"} ET</div>
    <div>Baseline {compact(activeCell.cell.baselineGex, true)} → Current {compact(activeCell.cell.currentGex, true)}</div>
    <div>Δ {compact(activeCell.cell.deltaGex, true)} / Strength {formatPercent(activeCell.cell.strengthPct)} / Intensity {activeCell.cell.intensityPct}%</div>
    <div className="border-t border-white/10 pt-1.5 text-cyan-100">GEX snapshot SPX {activeCell.cell.spot === null ? "n/a" : spotFormatter.format(activeCell.cell.spot)}</div>
    <div className="text-cyan-300">{spotProvider.toUpperCase()} 1m context {spotPoint ? `${spotFormatter.format(spotPoint.price)} at ${spotPoint.timeEt} ET` : "unavailable at this minute"}</div>
    {activeCell.locked && <div className="text-zinc-500">Pinned / press Escape to dismiss</div>}
  </div>
);
