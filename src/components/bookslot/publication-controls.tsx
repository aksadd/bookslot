import { useEffect, useMemo, useRef, useState } from "react";
import { WorkspaceCommandClient, type WorkspaceSaveState } from "@/lib/bookslot/workspace-client";
import { useDemo } from "./provider";

export function PublicationControls({
  id,
  actorId,
  version,
  eventCursor,
  published,
  canManage,
  onRefresh,
}: {
  id: string;
  actorId: string;
  version?: number;
  eventCursor?: string;
  published: boolean;
  canManage: boolean;
  onRefresh: () => void;
}) {
  const gateway = useDemo().persistentWorkspace,
    shared = gateway?.id === id ? gateway : undefined;
  const usesShared = !!shared;
  const refresh = useRef(onRefresh);
  refresh.current = onRefresh;
  const [save, setSave] = useState<WorkspaceSaveState>({
      saving: false,
      uncertain: false,
      error: "",
    }),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const [draft, setDraft] = useState<{
    expectedVersion: number;
    expectedEventCursor: string;
    published: boolean;
  } | null>(null);
  const guard = useRef(false),
    mounted = useRef(true);
  const client = useMemo(() => {
    if (usesShared) return null;
    let storage: Storage | undefined;
    try {
      if (typeof window !== "undefined") storage = window.sessionStorage;
    } catch {
      /* Storage is optional. */
    }
    return new WorkspaceCommandClient(
      id,
      actorId,
      setSave,
      () => refresh.current(),
      storage,
      () => window.dispatchEvent(new window.Event("bookslot:session-changed")),
    );
  }, [id, actorId, usesShared]);
  useEffect(() => {
    mounted.current = true;
    client?.activate();
    if (client) setSave({ saving: false, uncertain: client.hasUnresolvedOperation, error: "" });
    return () => {
      mounted.current = false;
      client?.dispose();
    };
  }, [client]);
  const saving = save.saving || shared?.saving === true;
  async function commit(retry = false) {
    if (guard.current || saving) return;
    if (!client && !shared?.command) {
      setError("Publication changes are unavailable. Refresh the workspace.");
      return;
    }
    guard.current = true;
    setError("");
    setNotice("");
    try {
      const result =
        retry && client
          ? await client.retry()
          : draft
            ? await (shared?.command
                ? shared.command({ kind: "business.publication", ...draft })
                : client!.submit({ kind: "business.publication", ...draft }))
            : null;
      if (!mounted.current) return;
      if (result?.error) setError(result.error);
      else if (result?.result) {
        setDraft(null);
        setNotice("Publication change confirmed. Refreshing workspace state.");
        if (shared) refresh.current();
      }
    } finally {
      guard.current = false;
    }
  }
  return (
    <section className="settings-stack" aria-label="Public booking availability">
      <p>
        Public booking: <strong>{published ? "Open" : "Paused"}</strong>
      </p>
      <p className="muted">
        This controls access to the current booking configuration. Existing appointments are
        preserved.
      </p>
      {notice && <p role="status">{notice}</p>}
      {(error || save.error) && (
        <p className="error" role="alert">
          {error || save.error}
        </p>
      )}
      {save.uncertain && (
        <button className="button" disabled={saving} onClick={() => void commit(true)}>
          Check or retry original publication change
        </button>
      )}
      {!draft ? (
        <button
          className="button"
          disabled={
            !canManage ||
            !version ||
            !eventCursor ||
            saving ||
            save.uncertain ||
            (!client && !shared?.command)
          }
          onClick={() => {
            if (version && eventCursor) {
              setDraft({
                expectedVersion: version,
                expectedEventCursor: eventCursor,
                published: !published,
              });
              setNotice("");
              setError("");
            }
          }}
        >
          {published ? "Pause public booking" : "Publish booking configuration"}
        </button>
      ) : (
        <div className="inset-panel">
          <p>
            {draft.published
              ? "Open this booking page to public bookings using the reviewed configuration?"
              : "Pause new public bookings? Existing appointment records will be kept."}
          </p>
          <button
            className="button primary"
            disabled={saving || save.uncertain}
            onClick={() => void commit()}
          >
            {saving ? "Saving publication…" : "Confirm publication change"}
          </button>
          <button className="button" disabled={saving} onClick={() => setDraft(null)}>
            Cancel publication change
          </button>
        </div>
      )}
      <button className="text-button" disabled={saving} onClick={onRefresh}>
        Refresh publication state
      </button>
    </section>
  );
}
