import { useEffect, useRef, useState } from "react";
import { publicRequest, RequestError } from "@/lib/bookslot/public-client";
import { Field } from "./ui";

type SessionRow = {
  id: string;
  current: boolean;
  device: string;
  createdAt: string;
  lastActiveAt: string;
  expiresAt: string;
};
type SessionPage = { sessions: SessionRow[]; nextCursor: string | null };

/** Every password and private row stays in this actor-keyed panel's memory only. */
export function SessionManagement({ onCurrentRevoked }: { onCurrentRevoked: () => void }) {
  const [open, setOpen] = useState(false),
    [page, setPage] = useState<SessionPage | null>(null),
    [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const [password, setPassword] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [revision, setRevision] = useState(0);
  const running = useRef(false),
    active = useRef<AbortController | null>(null),
    mounted = useRef(true);
  const cursor = cursors.at(-1);
  const authFailure = (failure: unknown) => {
    if (failure instanceof RequestError && failure.status === 401)
      window.dispatchEvent(new window.Event("bookslot:session-changed"));
  };
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      active.current?.abort();
    };
  }, []);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    active.current?.abort();
    active.current = controller;
    running.current = true;
    setBusy(true);
    setError("");
    setPage(null);
    void publicRequest<SessionPage>(
      "/api/account/sessions/search",
      { limit: 20, ...(cursor ? { cursor } : {}) },
      controller.signal,
    )
      .then((result) => {
        if (!controller.signal.aborted) setPage(result);
      })
      .catch((failure) => {
        if (!controller.signal.aborted) {
          setError(failure instanceof Error ? failure.message : "Signed-in devices unavailable.");
          authFailure(failure);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          running.current = false;
          setBusy(false);
        }
      });
    return () => controller.abort();
  }, [open, cursor, revision]);
  async function revoke(mode: "one" | "others" | "all", sessionId?: string) {
    if (running.current || !password.trim()) return;
    running.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    const proof = password;
    setPassword("");
    const controller = new AbortController();
    active.current?.abort();
    active.current = controller;
    try {
      const result = await publicRequest<{ status: boolean; currentRevoked: boolean }>(
        "/api/account/sessions/revoke",
        { mode, password: proof, ...(sessionId ? { sessionId } : {}) },
        controller.signal,
      );
      if (!mounted.current || controller.signal.aborted) return;
      if (!result.status) throw new Error("Session change could not be confirmed.");
      if (result.currentRevoked) {
        onCurrentRevoked();
        return;
      }
      setNotice("Session revocation confirmed. Devices are refreshing.");
      setCursors([undefined]);
      setRevision((value) => value + 1);
    } catch (failure) {
      if (!controller.signal.aborted && mounted.current) {
        setError(
          "The session change was not confirmed. Refresh devices before retrying. " +
            (failure instanceof Error ? failure.message : ""),
        );
        authFailure(failure);
      }
    } finally {
      if (!controller.signal.aborted && mounted.current) {
        running.current = false;
        setBusy(false);
      }
    }
  }
  return (
    <section className="settings-stack" aria-label="Session management">
      <button
        type="button"
        className="button"
        disabled={busy}
        aria-expanded={open}
        onClick={() => {
          setOpen((value) => !value);
          setPassword("");
          setPage(null);
          setNotice("");
          setError("");
          setCursors([undefined]);
        }}
      >
        {open ? "Close signed-in devices" : "Manage signed-in devices"}
      </button>
      {open && (
        <>
          <h3>Signed-in devices</h3>
          <p className="muted">
            Device descriptions are approximate. Times are rounded to the hour.
          </p>
          {busy && <p role="status">Loading or updating sessions…</p>}
          {notice && <p role="status">{notice}</p>}
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          <button
            type="button"
            className="button compact"
            disabled={busy}
            onClick={() => {
              setCursors([undefined]);
              setRevision((value) => value + 1);
            }}
          >
            Refresh devices
          </button>
          {page?.sessions.map((session) => (
            <div className="inset-panel" key={session.id}>
              <strong>
                {session.device}
                {session.current ? " · This session" : ""}
              </strong>
              <p>
                Signed in{" "}
                <time dateTime={session.createdAt}>
                  {new Date(session.createdAt).toLocaleString()}
                </time>{" "}
                · Last active{" "}
                <time dateTime={session.lastActiveAt}>
                  {new Date(session.lastActiveAt).toLocaleString()}
                </time>
              </p>
              <button
                type="button"
                className="button compact"
                disabled={busy || !password.trim()}
                onClick={() => void revoke("one", session.id)}
              >
                Sign out {session.current ? "this session" : session.device}
              </button>
            </div>
          ))}
          {page && !page.sessions.length && (
            <p>No active sessions were returned. Refresh or sign in again.</p>
          )}
          <div className="pagination" aria-label="Signed-in device pages">
            <button
              type="button"
              className="button compact"
              disabled={busy || cursors.length <= 1}
              onClick={() => setCursors((values) => values.slice(0, -1))}
            >
              Previous devices
            </button>
            <button
              type="button"
              className="button compact"
              disabled={busy || !page?.nextCursor}
              onClick={() => {
                if (page?.nextCursor) setCursors((values) => [...values, page.nextCursor!]);
              }}
            >
              Next devices
            </button>
          </div>
          <Field label="Confirm current password">
            <input
              type="password"
              autoComplete="current-password"
              minLength={12}
              maxLength={128}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              disabled={busy}
            />
          </Field>
          <p className="muted">Your current password is required for each session change.</p>
          <button
            type="button"
            className="button"
            disabled={busy || !password.trim()}
            onClick={() => void revoke("others")}
          >
            Sign out other sessions
          </button>
          <button
            type="button"
            className="button"
            disabled={busy || !password.trim()}
            onClick={() => void revoke("all")}
          >
            Sign out every session
          </button>
        </>
      )}
    </section>
  );
}
