import { useEffect, useState } from "react";
import { publicRequest, RequestError } from "@/lib/bookslot/public-client";
import type { LensRead } from "@/lib/bookslot/lens-read";

export function useLensPage(
  id: string | undefined,
  revision: string | undefined,
  date: string,
  staffId?: string,
) {
  const key = JSON.stringify([id, revision, date, staffId]);
  const [value, setValue] = useState<{ key: string; lens: LensRead } | null>(null),
    [failure, setFailure] = useState<{ key: string; message: string } | null>(null),
    [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    setFailure(null);
    void publicRequest<LensRead>(
      `/api/workspace/${encodeURIComponent(id)}/appointments/lens`,
      { date, ...(staffId ? { staffId } : {}) },
      controller.signal,
    )
      .then((lens) => {
        if (!controller.signal.aborted) setValue({ key, lens });
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        setFailure({
          key,
          message: error instanceof Error ? error.message : "Time Lens unavailable.",
        });
        if (error instanceof RequestError && [401, 403].includes(error.status))
          window.dispatchEvent(new window.Event("bookslot:session-changed"));
      });
    return () => controller.abort();
  }, [id, date, staffId, key, retry]);
  const lens = value?.key === key ? value.lens : null,
    error = failure?.key === key ? failure.message : "";
  return {
    lens,
    error,
    loading: !!id && !lens && !error,
    retry: () => setRetry((value) => value + 1),
  };
}
