import { useEffect, useState } from "react";
import { publicRequest, RequestError } from "@/lib/bookslot/public-client";
import type { OverviewPage } from "@/lib/bookslot/overview-read";

export function useOverviewPage(
  id: string | undefined,
  revision: string | undefined,
  date: string,
  clockMinute: number,
) {
  const key = JSON.stringify([id, revision, date, clockMinute]);
  const scope = JSON.stringify([id, date]);
  const [value, setValue] = useState<{ key: string; page: OverviewPage } | null>(null),
    [failure, setFailure] = useState<{ key: string; message: string } | null>(null),
    [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    setFailure(null);
    void publicRequest<OverviewPage>(
      `/api/workspace/${encodeURIComponent(id)}/appointments/overview`,
      { date },
      controller.signal,
    )
      .then((page) => {
        if (!controller.signal.aborted) setValue({ key: scope, page });
      })
      .catch((failure) => {
        if (controller.signal.aborted) return;
        setFailure({
          key: scope,
          message: failure instanceof Error ? failure.message : "Overview unavailable.",
        });
        if (failure instanceof RequestError && [401, 403].includes(failure.status))
          window.dispatchEvent(new window.Event("bookslot:session-changed"));
      });
    return () => controller.abort();
  }, [id, date, key, scope, retry]);
  const page = value?.key === scope ? value.page : null;
  const error = failure?.key === scope ? failure.message : "";
  return {
    page,
    loading: !!id && !page && !error,
    error,
    retry: () => setRetry((value) => value + 1),
  };
}
