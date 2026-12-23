import { useEffect, useState } from "react";
import { publicRequest, RequestError } from "@/lib/bookslot/public-client";
import { initialsOf, type Appointment } from "@/lib/bookslot";
export function useAppointmentDirectory(
  id: string | undefined,
  eventCursor: string | undefined,
  q: string,
  status: string,
  when: string,
) {
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]),
    [records, setRecords] = useState<Appointment[]>([]),
    [next, setNext] = useState<string | null>(null),
    [loading, setLoading] = useState(false),
    [error, setError] = useState(""),
    [retry, setRetry] = useState(0);
  const [debounced, setDebounced] = useState(q);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(q), 250);
    return () => clearTimeout(timer);
  }, [q]);
  const filter = JSON.stringify([id, debounced, status, when, eventCursor]);
  const [activeFilter, setActiveFilter] = useState(filter);
  const cursor = activeFilter === filter ? cursors.at(-1) : undefined;
  useEffect(() => {
    setCursors([undefined]);
    setActiveFilter(filter);
  }, [filter]);
  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    setLoading(true);
    setError("");
    setRecords([]);
    setNext(null);
    void publicRequest<{
      appointments: (Omit<Appointment, "id"> & { id: string })[];
      nextCursor: string | null;
    }>(
      `/api/workspace/${encodeURIComponent(id)}/appointments/search`,
      {
        q: debounced,
        ...(status ? { status } : {}),
        when,
        limit: 50,
        ...(cursor ? { cursor } : {}),
      },
      controller.signal,
    )
      .then((value) => {
        if (!controller.signal.aborted) {
          setRecords(
            value.appointments.map((record, index) => ({
              ...record,
              serverId: record.id,
              id: index + 1,
              initials: initialsOf(record.name),
              color: "lavender",
              source: "customer",
              history: [],
            })),
          );
          setNext(value.nextCursor);
        }
      })
      .catch((failure) => {
        if (controller.signal.aborted) return;
        setRecords([]);
        setError(failure instanceof Error ? failure.message : "Appointments unavailable.");
        if (failure instanceof RequestError && [401, 403].includes(failure.status))
          window.dispatchEvent(new window.Event("bookslot:session-changed"));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [id, filter, cursor, retry, debounced, status, when]);
  return {
    records: activeFilter === filter ? records : [],
    loading,
    error,
    hasPrevious: cursors.length > 1,
    hasNext: !!next,
    previous: () => {
      if (!loading) setCursors((value) => value.slice(0, -1));
    },
    next: () => {
      if (!loading && next) setCursors((value) => [...value, next]);
    },
    retry: () => {
      setCursors([undefined]);
      setRetry((value) => value + 1);
    },
  };
}
