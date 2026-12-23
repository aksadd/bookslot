import { useEffect, useRef, useState } from "react";
import type { Appointment } from "@/lib/bookslot";
import { publicRequest, RequestError } from "@/lib/bookslot/public-client";
import { useDemo } from "./provider";
export function ManagementLinkControls({ appointment }: { appointment: Appointment }) {
  const { persistentWorkspace: live } = useDemo();
  const [link, setLink] = useState<{ url: string; expiresAt: string } | null>(null),
    [pending, setPending] = useState(false),
    [error, setError] = useState(""),
    [revoked, setRevoked] = useState(false);
  const active = useRef<AbortController | null>(null),
    busy = useRef(false);
  useEffect(() => () => active.current?.abort(), []);
  async function submit(kind: "issue" | "revoke") {
    if (!live || !appointment.serverId || busy.current) return;
    busy.current = true;
    setPending(true);
    setError("");
    setRevoked(false);
    setLink(null);
    const controller = new AbortController();
    active.current = controller;
    try {
      const value = await publicRequest<{ url: string; expiresAt: string }>(
        `/api/workspace/${encodeURIComponent(live.id)}/management-links/${kind}`,
        {
          appointmentId: appointment.serverId,
          ...(kind === "issue" ? { expectedVersion: appointment.version } : {}),
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      if (kind === "issue") setLink(value);
      else setRevoked(true);
      live.refresh();
    } catch (failure) {
      if (controller.signal.aborted) return;
      setError(failure instanceof Error ? failure.message : "Link unavailable.");
      if (failure instanceof RequestError && [401, 403].includes(failure.status))
        window.dispatchEvent(new window.Event("bookslot:session-changed"));
    } finally {
      if (!controller.signal.aborted) {
        busy.current = false;
        setPending(false);
      }
    }
  }
  return (
    <section className="inset-panel">
      <h3>Private customer link</h3>
      <p>
        Anyone holding this link can cancel or reschedule this appointment within the current rules.
        Opening it creates one short session. Creating a new link revokes earlier links.
      </p>
      <div className="dialog-actions">
        <button className="button compact" disabled={pending} onClick={() => void submit("issue")}>
          Create private link
        </button>
        <button className="button compact" disabled={pending} onClick={() => void submit("revoke")}>
          Revoke customer links
        </button>
      </div>
      {pending && <p role="status">Updating private links…</p>}
      {error && <p role="alert">{error}</p>}
      {revoked && <p role="status">Customer links revoked.</p>}
      {link && (
        <label className="field">
          <span>Copy and share privately with the customer</span>
          <input
            aria-label="Private customer link"
            readOnly
            value={link.url}
            onFocus={(event) => event.target.select()}
          />
          <small>
            Expires {new Date(link.expiresAt).toLocaleString()}. This link is held only in this open
            dialog.
          </small>
        </label>
      )}
    </section>
  );
}
