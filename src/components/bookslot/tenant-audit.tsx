import { useCallback, useEffect, useState } from "react";

type TenantAuditEvent = {
  id: string;
  actorUserId: string;
  permission: string;
  operationId: string;
  action: string;
  reason: string;
  outcome: "success" | "denied";
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  occurredAt: string;
};

export function TenantAuditPanel({
  organizationId,
  canRead,
}: {
  organizationId: string;
  canRead: boolean;
}) {
  const [events, setEvents] = useState<TenantAuditEvent[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "unavailable" | "denied">("loading");
  const [busy, setBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportMessage, setExportMessage] = useState("");

  const load = useCallback(
    async (nextCursor: string | null, replace: boolean, signal?: AbortSignal) => {
      if (!canRead) {
        setStatus("denied");
        return;
      }
      setBusy(true);
      setStatus(replace ? "loading" : "ready");
      try {
        const query = nextCursor
          ? `?limit=50&cursor=${encodeURIComponent(nextCursor)}`
          : "?limit=50";
        const response = await fetch(`/api/workspace/${organizationId}/audit${query}`, {
          credentials: "same-origin",
          cache: "no-store",
          ...(signal ? { signal } : {}),
        });
        if (signal?.aborted) return;
        if (response.status === 401 || response.status === 403) {
          setEvents([]);
          setCursor(null);
          setStatus("denied");
          return;
        }
        const page = (await response.json().catch(() => null)) as {
          events?: TenantAuditEvent[];
          nextCursor?: string | null;
        } | null;
        if (!response.ok || !page || !Array.isArray(page.events)) throw new Error();
        setEvents((previous) => (replace ? page.events! : [...previous, ...page.events!]));
        setCursor(typeof page.nextCursor === "string" ? page.nextCursor : null);
        setStatus("ready");
      } catch {
        if (signal?.aborted) return;
        setStatus("unavailable");
      } finally {
        if (!signal?.aborted) setBusy(false);
      }
    },
    [canRead, organizationId],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(null, true, controller.signal);
    return () => controller.abort();
  }, [load]);

  const download = async () => {
    if (!canRead || exporting) return;
    setExporting(true);
    setExportMessage("");
    try {
      const response = await fetch(`/api/workspace/${organizationId}/audit/export?limit=1000`, {
        credentials: "same-origin",
        cache: "no-store",
      });
      if (!response.ok) throw new Error();
      const payload = await response.json();
      const href = URL.createObjectURL(
        new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }),
      );
      const link = document.createElement("a");
      link.href = href;
      link.download = "bookslot-audit.json";
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(href), 1000);
      setExportMessage(
        payload.truncated
          ? `Downloaded ${payload.events.length} recent events. Use the page history to continue from the next cursor.`
          : `Downloaded ${payload.events.length} audit events.`,
      );
    } catch {
      setExportMessage("Audit export could not be created.");
    } finally {
      setExporting(false);
    }
  };

  return (
    <section className="settings-panel" aria-labelledby="tenant-audit-heading">
      <h3 id="tenant-audit-heading">Workspace audit history</h3>
      <p className="muted">
        Sensitive changes and denied writes are recorded with redacted state and a stable operation
        ID. Customer details and free-text notes are excluded.
      </p>
      {canRead && (
        <button className="button" disabled={exporting} onClick={() => void download()}>
          {exporting ? "Preparing export…" : "Download recent audit events"}
        </button>
      )}
      {exportMessage && <p role="status">{exportMessage}</p>}
      {status === "loading" && <p role="status">Loading audit history…</p>}
      {status === "denied" && (
        <p className="muted" role="status">
          Audit history is available to workspace owners.
        </p>
      )}
      {status === "unavailable" && (
        <p className="error" role="alert">
          Audit history could not be loaded. Try again.
        </p>
      )}
      {status === "ready" && events.length === 0 && <p className="muted">No audit events yet.</p>}
      {events.map((event) => (
        <article className="inset-panel" key={event.id}>
          <div className="form-row">
            <strong>{event.action}</strong>
            <span>{event.outcome === "denied" ? "Denied" : "Completed"}</span>
          </div>
          <p className="muted">
            <time dateTime={event.occurredAt}>{new Date(event.occurredAt).toLocaleString()}</time>
            {" · "}Actor {event.actorUserId}
          </p>
          <p>Operation {event.operationId}</p>
          <details>
            <summary>Redacted change details</summary>
            <pre>{JSON.stringify({ before: event.before, after: event.after }, null, 2)}</pre>
          </details>
        </article>
      ))}
      {status === "unavailable" && (
        <button className="button" disabled={busy} onClick={() => void load(null, true)}>
          Retry audit history
        </button>
      )}
      {cursor && status === "ready" && (
        <button className="button" disabled={busy} onClick={() => void load(cursor, false)}>
          {busy ? "Loading…" : "Load older events"}
        </button>
      )}
    </section>
  );
}
