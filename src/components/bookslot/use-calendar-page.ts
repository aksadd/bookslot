import { useEffect, useState } from "react";
import { publicRequest, RequestError } from "@/lib/bookslot/public-client";
import type { CalendarPage } from "@/lib/bookslot/calendar-read";

export function useCalendarPage(
  id: string | undefined,
  revision: string | undefined,
  view: string,
  date: string,
  staffId?: string,
) {
  const filter = JSON.stringify([id, revision, view, date, staffId]);
  const [active, setActive] = useState(filter),
    [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const [value, setValue] = useState<{ key: string; page: CalendarPage } | null>(null);
  const [loading, setLoading] = useState(false),
    [error, setError] = useState(""),
    [retry, setRetry] = useState(0);
  const cursor = active === filter ? cursors.at(-1) : undefined;
  const key = JSON.stringify([filter, cursor, retry]);
  useEffect(() => {
    setActive(filter);
    setCursors([undefined]);
  }, [filter]);
  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    setLoading(true);
    setError("");
    setValue(null);
    void publicRequest<CalendarPage>(
      `/api/workspace/${encodeURIComponent(id)}/appointments/calendar`,
      { view, date, ...(staffId ? { staffId } : {}), limit: 50, ...(cursor ? { cursor } : {}) },
      controller.signal,
    )
      .then((page) => {
        if (!controller.signal.aborted) setValue({ key, page });
      })
      .catch((failure) => {
        if (controller.signal.aborted) return;
        setError(failure instanceof Error ? failure.message : "Calendar unavailable.");
        if (failure instanceof RequestError && [401, 403].includes(failure.status))
          window.dispatchEvent(new window.Event("bookslot:session-changed"));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [id, view, date, staffId, cursor, key]);
  const page = value?.key === key ? value.page : null;
  return {
    page,
    loading: !!id && (loading || (!page && !error)),
    error,
    hasPrevious: active === filter && cursors.length > 1,
    previous: () => {
      if (!loading) setCursors((values) => (values.length > 1 ? values.slice(0, -1) : values));
    },
    next: () => {
      if (!loading && page?.nextCursor) setCursors((values) => [...values, page.nextCursor!]);
    },
    retry: () => {
      setCursors([undefined]);
      setRetry((value) => value + 1);
    },
  };
}
