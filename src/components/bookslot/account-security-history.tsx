import { useCallback, useEffect, useState } from "react";

type Event = {
  id: string;
  action: string;
  summary: Record<string, unknown>;
  occurredAt: string;
};
type Page = { events: Event[]; nextCursor: string | null };

function label(event: Event) {
  switch (event.action) {
    case "account.created":
      return "Account created";
    case "account.credential.created":
      return "Password credential created";
    case "account.password.changed":
      return "Password changed";
    case "account.profile.name.changed":
      return "Account name changed";
    case "account.mfa.state.changed":
      return event.summary["enabled"] === true
        ? "Two factor authentication enabled"
        : "Two factor authentication disabled";
    case "account.mfa.factor.created":
      return "Two factor setup started";
    case "account.mfa.factor.verified":
      return "Two factor authentication verified";
    case "account.mfa.factor.removed":
      return "Two factor authentication removed";
    case "account.mfa.recovery_codes.rotated":
      return "Recovery codes regenerated";
    case "account.session.created":
      return "Session started";
    case "account.session.revoked":
      return "Session signed out or revoked";
    case "account.preferences.changed":
      return "Personal preferences changed";
    case "account.preferences.deleted":
      return "Personal preferences reset";
    case "account.deletion.requested":
      return "Account deletion requested";
    case "account.deletion.confirmed":
      return "Account deletion confirmed";
    case "account.deletion.cancelled":
      return "Account deletion cancelled";
    case "account.deletion.completed":
      return "Account deletion completed";
    case "account.deletion.owner-protected":
      return "Account deletion stopped because a workspace still needs an owner";
    default:
      return "Account security change";
  }
}

export function AccountSecurityHistory() {
  const [events, setEvents] = useState<Event[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "unavailable" | "signed-out">(
    "loading",
  );
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (next: string | null, replace: boolean, signal?: AbortSignal) => {
    setBusy(true);
    setStatus(replace ? "loading" : "ready");
    try {
      const query = new URLSearchParams({ limit: "50" });
      if (next) query.set("cursor", next);
      const response = await fetch(`/api/account/security/events?${query}`, {
        credentials: "same-origin",
        cache: "no-store",
        ...(signal ? { signal } : {}),
      });
      if (signal?.aborted) return;
      if (response.status === 401) {
        setEvents([]);
        setCursor(null);
        setStatus("signed-out");
        return;
      }
      const page = (await response.json().catch(() => null)) as Page | null;
      if (!response.ok || !page || !Array.isArray(page.events)) throw new Error();
      setEvents((previous) => (replace ? page.events : [...previous, ...page.events]));
      setCursor(typeof page.nextCursor === "string" ? page.nextCursor : null);
      setStatus("ready");
    } catch {
      if (!signal?.aborted) setStatus("unavailable");
    } finally {
      if (!signal?.aborted) setBusy(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(null, true, controller.signal);
    return () => controller.abort();
  }, [load]);

  return (
    <section className="settings-stack" aria-labelledby="account-security-history-heading">
      <h3 id="account-security-history-heading">Recent account security activity</h3>
      <p className="muted">
        This private history records account changes without storing passwords, recovery codes, or
        session tokens.
      </p>
      {status === "loading" && <p role="status">Loading account history…</p>}
      {status === "signed-out" && <p role="status">Sign in to view account history.</p>}
      {status === "unavailable" && (
        <div>
          <p className="error" role="alert">
            Account history could not be loaded.
          </p>
          <button className="button" disabled={busy} onClick={() => void load(null, true)}>
            Retry account history
          </button>
        </div>
      )}
      {status === "ready" && events.length === 0 && (
        <p className="muted">No account changes recorded yet.</p>
      )}
      {events.map((event) => (
        <article className="inset-panel" key={event.id}>
          <strong>{label(event)}</strong>
          <p className="muted">
            <time dateTime={event.occurredAt}>{new Date(event.occurredAt).toLocaleString()}</time>
          </p>
        </article>
      ))}
      {cursor && status === "ready" && (
        <button className="button" disabled={busy} onClick={() => void load(cursor, false)}>
          {busy ? "Loading…" : "Load older account events"}
        </button>
      )}
    </section>
  );
}
