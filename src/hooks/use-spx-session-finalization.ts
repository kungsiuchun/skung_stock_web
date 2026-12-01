import { useEffect, useRef, useState } from "react";
import { currentEtClock } from "./use-spx-gex-board";
import { getSpxSessionFinalizationDelay, type SpxPriceActionSource } from "@/lib/spx-price-action-compass";

/** Fetch the completed session even after the normal market-hours poller stops. */
export function useSpxSessionFinalization(selectedDate: string | null, source: Pick<SpxPriceActionSource, "sessionState" | "status"> | null | undefined, loading: boolean) {
  const [refreshKey, setRefreshKey] = useState(0);
  const budget = useRef({ date: selectedDate, attempts: 0 });
  useEffect(() => {
    if (budget.current.date !== selectedDate) budget.current = { date: selectedDate, attempts: 0 };
    if (loading || source?.sessionState === "CLOSED" && source.status === "READY") return;
    const clock = currentEtClock();
    const delay = getSpxSessionFinalizationDelay({ selectedDate, ...clock, attempts: budget.current.attempts });
    if (delay === null) return;
    const dueAt = Date.now() + delay;
    let triggered = false;
    const finalize = () => {
      if (triggered || document.visibilityState !== "visible" || Date.now() < dueAt) return;
      const currentDelay = getSpxSessionFinalizationDelay({ selectedDate, ...currentEtClock(), attempts: budget.current.attempts });
      if (currentDelay === null || currentDelay > 60_000) return;
      triggered = true;
      budget.current.attempts += 1;
      setRefreshKey(key => key + 1);
    };
    const timer = window.setTimeout(finalize, delay);
    document.addEventListener("visibilitychange", finalize);
    return () => { window.clearTimeout(timer); document.removeEventListener("visibilitychange", finalize); };
  }, [selectedDate, source, loading, refreshKey]);
  return refreshKey;
}
