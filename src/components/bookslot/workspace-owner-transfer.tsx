import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { publicRequest, RequestError } from "@/lib/bookslot/public-client";
import { Field } from "./ui";

type WorkspaceRole = "owner" | "manager" | "staff" | "viewer";
type Member = {
  userId: string;
  name: string;
  email: string;
  role: WorkspaceRole;
  active: boolean;
  staffId: string | null;
};
type PendingTransfer = {
  id: string;
  fromUserId: string;
  toUserId: string;
  expiresAt: string;
  isRecipient: boolean;
};

export function WorkspaceOwnerTransfer({
  workspaceId,
  actorId,
  role,
}: {
  workspaceId: string;
  actorId: string;
  role: WorkspaceRole;
}) {
  const canManage = role === "owner" || role === "manager";
  const isOwner = role === "owner";
  const [members, setMembers] = useState<Member[]>([]);
  const [staffResources, setStaffResources] = useState<Array<{ id: string; name: string }>>([]);
  const [version, setVersion] = useState(1);
  const [transfer, setTransfer] = useState<PendingTransfer | null>(null);
  const [roleDrafts, setRoleDrafts] = useState<Record<string, WorkspaceRole>>({});
  const [staffDrafts, setStaffDrafts] = useState<Record<string, string>>({});
  const [targetUserId, setTargetUserId] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const mounted = useRef(true);
  const controller = useRef<AbortController | null>(null);
  const membersEndpoint = `/api/workspace/${encodeURIComponent(workspaceId)}/members`;
  const transferEndpoint = `/api/workspace/${encodeURIComponent(workspaceId)}/owner-transfer`;

  const refresh = useCallback(
    async (signal: AbortSignal) => {
      const pendingResult = await publicRequest<{ transfer: PendingTransfer | null }>(
        transferEndpoint,
        undefined,
        signal,
      );
      if (!signal.aborted) setTransfer(pendingResult.transfer);
      if (canManage) {
        const result = await publicRequest<{
          members: Member[];
          staffResources: Array<{ id: string; name: string }>;
          version: number;
        }>(membersEndpoint, undefined, signal);
        if (!signal.aborted) {
          setMembers(result.members);
          setStaffResources(result.staffResources);
          setVersion(result.version);
          setRoleDrafts(
            Object.fromEntries(result.members.map((member) => [member.userId, member.role])),
          );
          setStaffDrafts(
            Object.fromEntries(
              result.members.flatMap((member) =>
                member.staffId ? [[member.userId, member.staffId]] : [],
              ),
            ),
          );
        }
      }
    },
    [canManage, membersEndpoint, transferEndpoint],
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
      controller.current = null;
    };
  }, [refresh]);

  async function perform(action: (signal: AbortSignal) => Promise<void>) {
    if (busy) return;
    const current = new AbortController();
    controller.current?.abort();
    controller.current = current;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await action(current.signal);
    } catch (failure) {
      if (current.signal.aborted || !mounted.current) return;
      setError(
        failure instanceof Error ? failure.message : "The workspace change could not be confirmed.",
      );
      if (failure instanceof RequestError && failure.status > 0 && failure.status < 500)
        setPassword("");
    } finally {
      if (!current.signal.aborted && mounted.current) setBusy(false);
    }
  }

  async function saveMember(member: Member, active: boolean) {
    await perform(async (signal) => {
      const memberRole = roleDrafts[member.userId] ?? member.role;
      const memberStaffId = staffDrafts[member.userId] || null;
      const result = await publicRequest<{ changed: boolean; version: number }>(
        `${membersEndpoint}/${encodeURIComponent(member.userId)}`,
        {
          role: memberRole,
          active,
          staffId: memberRole === "staff" ? memberStaffId : null,
          expectedVersion: version,
          currentPassword: password,
        },
        signal,
      );
      setPassword("");
      setMessage(active ? "Workspace member role saved." : "Workspace member deactivated.");
      setVersion(result.version);
      await refresh(signal);
    });
  }

  async function requestTransfer(event: FormEvent) {
    event.preventDefault();
    if (!targetUserId) return;
    await perform(async (signal) => {
      await publicRequest(
        transferEndpoint,
        {
          targetUserId,
          operationId: crypto.randomUUID(),
          expectedVersion: version,
          currentPassword: password,
        },
        signal,
      );
      setPassword("");
      setTargetUserId("");
      setMessage(
        "Ownership transfer requested. It takes effect only after the recipient signs in and accepts.",
      );
      await refresh(signal);
    });
  }

  async function decideTransfer(kind: "accept" | "cancel") {
    if (!transfer) return;
    await perform(async (signal) => {
      await publicRequest(
        `${transferEndpoint}/${encodeURIComponent(transfer.id)}/${kind}`,
        { ...(kind === "accept" ? { consent: true } : {}), currentPassword: password },
        signal,
      );
      setPassword("");
      setMessage(
        kind === "accept"
          ? "Ownership transferred. Sign in again to refresh your workspace access."
          : "Ownership transfer cancelled.",
      );
      if (kind === "accept") window.dispatchEvent(new window.Event("bookslot:session-changed"));
      await refresh(signal);
    });
  }

  const incoming = transfer?.isRecipient === true;
  const outgoing = transfer?.fromUserId === actorId;
  return (
    <section className="settings-stack" aria-label="Workspace membership and ownership">
      <h3>Workspace membership</h3>
      {message && <p role="status">{message}</p>}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {(canManage || transfer) && (
        <Field label="Confirm workspace changes with your current password">
          <input
            type="password"
            autoComplete="current-password"
            minLength={12}
            maxLength={128}
            value={password}
            disabled={busy}
            onChange={(event) => setPassword(event.target.value)}
          />
        </Field>
      )}
      {transfer && (
        <div className="inset-panel" aria-label="Pending ownership transfer">
          <p>
            {incoming
              ? "The current owner invited you to accept workspace ownership."
              : outgoing
                ? "Ownership transfer is waiting for the invited member to accept."
                : "A workspace ownership transfer is pending."}
          </p>
          {incoming && (
            <button
              className="button primary"
              disabled={busy || !password.trim()}
              onClick={() => void decideTransfer("accept")}
            >
              Accept ownership transfer
            </button>
          )}
          {outgoing && (
            <button
              className="button"
              disabled={busy || !password.trim()}
              onClick={() => void decideTransfer("cancel")}
            >
              Cancel ownership transfer
            </button>
          )}
          <small>Request expires {new Date(transfer.expiresAt).toLocaleString()}.</small>
        </div>
      )}
      {canManage && (
        <>
          <p className="muted">
            Role changes take effect after the member signs in again. Managers can manage staff and
            viewers; only owners can assign managers.
          </p>
          <ul className="history" aria-label="Workspace members">
            {members.map((member) => {
              const role = roleDrafts[member.userId] ?? member.role;
              const canEdit =
                member.userId !== actorId &&
                member.role !== "owner" &&
                (isOwner || member.role !== "manager");
              return (
                <li key={member.userId}>
                  <span>
                    {member.name} · {member.email}
                    <small>{member.active ? member.role : `${member.role} · inactive`}</small>
                  </span>
                  {canEdit && (
                    <span className="settings-stack">
                      <label>
                        Role
                        <select
                          aria-label={`Role for ${member.name}`}
                          value={role}
                          disabled={busy || !member.active}
                          onChange={(event) =>
                            setRoleDrafts((current) => ({
                              ...current,
                              [member.userId]: event.target.value as WorkspaceRole,
                            }))
                          }
                        >
                          {isOwner && <option value="manager">Manager</option>}
                          <option value="staff">Staff</option>
                          <option value="viewer">Viewer</option>
                        </select>
                      </label>
                      {role === "staff" && (
                        <label>
                          Staff resource
                          <select
                            aria-label={`Staff resource for ${member.name}`}
                            value={staffDrafts[member.userId] ?? ""}
                            disabled={busy}
                            onChange={(event) =>
                              setStaffDrafts((current) => ({
                                ...current,
                                [member.userId]: event.target.value,
                              }))
                            }
                          >
                            <option value="">Choose a resource</option>
                            {staffResources.map((resource) => (
                              <option key={resource.id} value={resource.id}>
                                {resource.name}
                              </option>
                            ))}
                          </select>
                        </label>
                      )}
                      <button
                        className="button"
                        disabled={
                          busy ||
                          !password.trim() ||
                          (role === "staff" && !staffDrafts[member.userId])
                        }
                        onClick={() => void saveMember(member, true)}
                      >
                        {member.active ? "Save member role" : "Reactivate member"}
                      </button>
                      {member.active && (
                        <button
                          className="button"
                          disabled={busy || !password.trim()}
                          onClick={() => void saveMember(member, false)}
                        >
                          Deactivate member
                        </button>
                      )}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
      {isOwner && !transfer && (
        <form className="inset-panel" onSubmit={(event) => void requestTransfer(event)}>
          <h4>Transfer workspace ownership</h4>
          <p className="muted">
            The selected active member must explicitly accept with their own verified account and
            current password. Your account becomes a manager after acceptance.
          </p>
          <Field label="Transfer ownership to">
            <select
              value={targetUserId}
              required
              disabled={busy}
              onChange={(event) => setTargetUserId(event.target.value)}
            >
              <option value="">Choose a workspace member</option>
              {members
                .filter(
                  (member) => member.active && member.role !== "owner" && member.userId !== actorId,
                )
                .map((member) => (
                  <option key={member.userId} value={member.userId}>
                    {member.name} · {member.role}
                  </option>
                ))}
            </select>
          </Field>
          <button className="button" disabled={busy || !targetUserId || !password.trim()}>
            Request ownership transfer
          </button>
        </form>
      )}
      {!canManage && !transfer && (
        <p className="muted">No ownership transfer is waiting for this account.</p>
      )}
    </section>
  );
}
