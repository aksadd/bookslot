import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { publicRequest, RequestError } from "@/lib/bookslot/public-client";
import { Field } from "./ui";

type Invitation = {
  id: string;
  email: string;
  role: "manager" | "staff" | "viewer";
  state: "pending" | "accepted" | "revoked" | "expired";
  expiresAt: string;
  replayed: boolean;
};
type Draft = { email: string; role: Invitation["role"]; operationId: string };

export function WorkspaceInvitations({
  workspaceId,
  canInviteManagers,
}: {
  workspaceId: string;
  canInviteManagers: boolean;
}) {
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [deliveryAvailable, setDeliveryAvailable] = useState(false);
  const [ownerMfaRequired, setOwnerMfaRequired] = useState(false);
  const [workspaceVersion, setWorkspaceVersion] = useState(1);
  const [policyDraft, setPolicyDraft] = useState(false);
  const [currentPassword, setCurrentPassword] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Invitation["role"]>("staff");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const pending = useRef<Draft | null>(null);
  const mounted = useRef(true);
  const controller = useRef<AbortController | null>(null);
  const endpoint = `/api/workspace/${encodeURIComponent(workspaceId)}/invitations`;

  const refresh = useCallback(
    async (signal: AbortSignal) => {
      const result = await publicRequest<{
        invitations: Invitation[];
        deliveryAvailable: boolean;
        ownerMfaRequired: boolean;
        version: number;
      }>(endpoint, undefined, signal);
      if (!signal.aborted) {
        setInvitations(result.invitations);
        setDeliveryAvailable(result.deliveryAvailable);
        setOwnerMfaRequired(result.ownerMfaRequired);
        setPolicyDraft(result.ownerMfaRequired);
        setWorkspaceVersion(result.version);
      }
    },
    [endpoint],
  );

  useEffect(() => {
    mounted.current = true;
    const current = new AbortController();
    controller.current = current;
    void refresh(current.signal).catch((failure: Error) => {
      if (!current.signal.aborted && mounted.current) setError(failure.message);
    });
    return () => {
      mounted.current = false;
      current.abort();
    };
  }, [refresh]);

  async function perform(action: (signal: AbortSignal) => Promise<void>) {
    if (busy) return;
    const current = new AbortController();
    controller.current?.abort();
    controller.current = current;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action(current.signal);
    } catch (failure) {
      if (current.signal.aborted || !mounted.current) return;
      const message =
        failure instanceof RequestError && failure.status === 503
          ? "Invitation email delivery is unavailable. No invitation was confirmed; retry after delivery is configured."
          : failure instanceof Error
            ? failure.message
            : "The invitation request could not be confirmed.";
      setError(message);
      if (failure instanceof RequestError && failure.status > 0 && failure.status < 500)
        pending.current = null;
    } finally {
      if (!current.signal.aborted && mounted.current) setBusy(false);
    }
  }

  async function create(event: FormEvent) {
    event.preventDefault();
    const canonicalEmail = email.trim().toLowerCase();
    if (
      pending.current &&
      (pending.current.email !== canonicalEmail || pending.current.role !== role)
    ) {
      setError("Resolve the previous invitation before changing its address or role.");
      return;
    }
    const draft =
      pending.current ||
      ({ email: canonicalEmail, role, operationId: crypto.randomUUID() } satisfies Draft);
    pending.current = draft;
    await perform(async (signal) => {
      const result = await publicRequest<{ invitation: Invitation; queued: boolean }>(
        endpoint,
        draft,
        signal,
      );
      pending.current = null;
      setEmail("");
      setNotice(
        result.queued ? "Invitation email queued." : "This email already has a pending invitation.",
      );
      await refresh(signal);
    });
  }

  async function action(invitation: Invitation, kind: "resend" | "revoke") {
    await perform(async (signal) => {
      await publicRequest(`${endpoint}/${encodeURIComponent(invitation.id)}/${kind}`, {}, signal);
      setNotice(
        kind === "resend" ? "A replacement invitation email was queued." : "Invitation revoked.",
      );
      await refresh(signal);
    });
  }

  async function saveOwnerMfaPolicy(event: FormEvent) {
    event.preventDefault();
    if (!canInviteManagers || policyDraft === ownerMfaRequired) return;
    await perform(async (signal) => {
      const result = await publicRequest<{
        ownerMfaRequired: boolean;
        version: number;
        sessionsRevoked: number;
      }>(
        `${endpoint.replace(/\/invitations$/, "")}/security/owner-mfa`,
        { required: policyDraft, expectedVersion: workspaceVersion, currentPassword },
        signal,
      );
      setCurrentPassword("");
      setOwnerMfaRequired(result.ownerMfaRequired);
      setWorkspaceVersion(result.version);
      setNotice(
        result.ownerMfaRequired
          ? "Owner two-factor policy enabled. All workspace owners must sign in again with two-factor."
          : "Owner two-factor policy disabled.",
      );
      if (result.ownerMfaRequired) {
        window.dispatchEvent(new window.Event("bookslot:session-changed"));
        try {
          localStorage.setItem("bookslot-session-event", String(Date.now()));
        } catch {
          /* Same-tab clearing still works when storage is unavailable. */
        }
      }
    });
  }

  return (
    <section className="settings-stack" aria-label="Workspace invitations">
      <h3>Workspace invitations</h3>
      <p className="muted">
        Invites are limited to this workspace and expire after seven days. Managers can invite staff
        and viewers; only owners can invite managers.
      </p>
      {!deliveryAvailable && (
        <p className="muted" role="status">
          Invitation delivery is not configured. Existing invitations remain visible, and sending or
          resending is disabled.
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <form onSubmit={(event) => void create(event)}>
        <Field label="Invite email address">
          <input
            type="email"
            autoComplete="email"
            required
            maxLength={320}
            value={email}
            disabled={busy || !!pending.current || !deliveryAvailable}
            onChange={(event) => setEmail(event.target.value)}
          />
        </Field>
        <Field label="Workspace role">
          <select
            value={role}
            disabled={busy || !!pending.current || !deliveryAvailable}
            onChange={(event) => setRole(event.target.value as Invitation["role"])}
          >
            {canInviteManagers && <option value="manager">Manager</option>}
            <option value="staff">Staff</option>
            <option value="viewer">Viewer</option>
          </select>
        </Field>
        <button className="button primary" disabled={busy || !deliveryAvailable}>
          {busy ? "Saving invitation…" : "Send workspace invitation"}
        </button>
      </form>
      <ul className="history" aria-label="Current and recent invitations">
        {invitations.map((invitation) => (
          <li key={invitation.id}>
            <span>
              {invitation.email} · {invitation.role} · {invitation.state}
              <small>Expires {new Date(invitation.expiresAt).toLocaleString()}</small>
            </span>
            {invitation.state === "pending" &&
              new Date(invitation.expiresAt).getTime() > Date.now() && (
                <span>
                  <button
                    className="button"
                    disabled={busy || !deliveryAvailable}
                    onClick={() => void action(invitation, "resend")}
                  >
                    Resend invitation
                  </button>
                  <button
                    className="button"
                    disabled={busy}
                    onClick={() => void action(invitation, "revoke")}
                  >
                    Revoke invitation
                  </button>
                </span>
              )}
          </li>
        ))}
      </ul>
      {canInviteManagers && (
        <section className="inset-panel" aria-label="Owner sign-in security">
          <h4>Owner sign-in security</h4>
          <p className="muted">
            Every active owner must finish two-factor setup before this policy can be enabled.
            Saving it signs out every owner so the next sign-in must complete a second-factor check.
          </p>
          <form onSubmit={(event) => void saveOwnerMfaPolicy(event)}>
            <label>
              <input
                type="checkbox"
                checked={policyDraft}
                disabled={busy}
                onChange={(event) => setPolicyDraft(event.target.checked)}
              />
              Require two-factor authentication for workspace owners
            </label>
            <Field label="Confirm with your current password">
              <input
                type="password"
                autoComplete="current-password"
                required
                minLength={12}
                maxLength={128}
                value={currentPassword}
                disabled={busy || policyDraft === ownerMfaRequired}
                onChange={(event) => setCurrentPassword(event.target.value)}
              />
            </Field>
            <button
              className="button"
              disabled={busy || policyDraft === ownerMfaRequired || !currentPassword.trim()}
            >
              Save owner security policy
            </button>
          </form>
        </section>
      )}
    </section>
  );
}
