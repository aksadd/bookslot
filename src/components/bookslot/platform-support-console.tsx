import { useCallback, useEffect, useState } from "react";
import { Field, Tag } from "./ui";

type Ticket = {
  id: string;
  receipt_id: string;
  organization_id: string;
  requester_user_id: string;
  category: string;
  state: string;
  priority: string;
  description: string;
  assigned_user_id: string | null;
  escalated: boolean;
  created_at: string;
  updated_at: string;
  response_target_at: string;
  first_response_at: string | null;
  version: number;
};
type Detail = {
  ticket: {
    id: string;
    receiptId: string;
    organizationId: string;
    requesterUserId: string;
    category: string;
    description: string;
    state: string;
    priority: string;
    assignedUserId: string | null;
    escalated: boolean;
    createdAt: string;
    updatedAt: string;
    responseTargetAt: string;
    firstResponseAt: string | null;
    version: number;
  };
  messages: {
    id: string;
    authorUserId: string;
    authorRole: string;
    internal: boolean;
    body: string;
    createdAt: string;
  }[];
};
type Operator = { user_id: string; display_name: string };
type Cursor = { beforeAt: string; beforeId: string };
const templates = {
  received: "We’ve received your request and will review it in this support case.",
  details:
    "Please share the steps you took and the approximate time. Do not include passwords, one-time codes, tokens, or payment details.",
  resolved:
    "This support case has been marked resolved. Reply here to reopen it if the issue remains.",
};
const id = () => crypto.randomUUID();
async function parse(response: Response) {
  return (await response.json().catch(() => null)) as Record<string, unknown> | null;
}

export function PlatformSupportConsole({
  canRead,
  canOperate,
}: {
  canRead: boolean;
  canOperate: boolean;
}) {
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [next, setNext] = useState<Cursor | null>(null);
  const [operators, setOperators] = useState<Operator[]>([]);
  const [selected, setSelected] = useState<Detail | null>(null);
  const [stateFilter, setStateFilter] = useState("");
  const [reply, setReply] = useState("");
  const [internal, setInternal] = useState(false);
  const [assignee, setAssignee] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");

  const load = useCallback(
    async (cursor?: Cursor, append = false) => {
      if (!canRead) return;
      const query = new URLSearchParams({ limit: "50" });
      if (stateFilter) query.set("state", stateFilter);
      if (cursor) {
        query.set("beforeAt", cursor.beforeAt);
        query.set("beforeId", cursor.beforeId);
      }
      const response = await fetch(`/api/platform-admin/support?${query}`, {
        credentials: "same-origin",
        cache: "no-store",
      });
      const value = await parse(response);
      if (!response.ok || !Array.isArray(value?.["tickets"]))
        throw new Error("Support cases are unavailable.");
      setTickets((current) =>
        append ? [...current, ...(value["tickets"] as Ticket[])] : (value["tickets"] as Ticket[]),
      );
      setNext(value["next"] as Cursor | null);
    },
    [canRead, stateFilter],
  );
  const open = useCallback(async (ticketId: string) => {
    const response = await fetch(`/api/platform-admin/support/${ticketId}`, {
      credentials: "same-origin",
      cache: "no-store",
    });
    const value = await parse(response);
    if (!response.ok || !value?.["ticket"]) throw new Error("The case could not be opened.");
    setSelected(value as unknown as Detail);
    setAssignee((value["ticket"] as Detail["ticket"]).assignedUserId ?? "");
  }, []);
  useEffect(() => {
    void load().catch((reason: unknown) =>
      setError(reason instanceof Error ? reason.message : "Support cases are unavailable."),
    );
    if (canOperate)
      void fetch("/api/platform-admin/support/operators", {
        credentials: "same-origin",
        cache: "no-store",
      })
        .then(async (response) => {
          const value = (await response.json().catch(() => null)) as Operator[] | null;
          if (response.ok && Array.isArray(value)) setOperators(value);
        })
        .catch(() => setError("Support operator assignments are unavailable."));
  }, [canOperate, load]);

  async function act(action: string, value?: string, body?: string) {
    if (!selected || !canOperate) return;
    setBusy(true);
    setError("");
    setStatus("");
    try {
      const response = await fetch(`/api/platform-admin/support/${selected.ticket.id}/action`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          operationId: id(),
          expectedVersion: selected.ticket.version,
          action,
          ...(value !== undefined ? { value } : {}),
          ...(body !== undefined ? { body } : {}),
        }),
      });
      if (!response.ok)
        throw new Error("The case changed or the support action failed. Refresh and retry.");
      setStatus("Support case updated.");
      if (action === "reply" || action === "internal_note") setReply("");
      await Promise.all([load(), open(selected.ticket.id)]);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Support action failed.");
    } finally {
      setBusy(false);
    }
  }

  if (!canRead) return null;
  return (
    <section className="settings-panel platform-support-console" aria-live="polite">
      <h3>Support cases</h3>
      <p className="muted">
        Case access is limited to ticket details and replies. Customer rosters, credentials and
        identity recovery are not available here. Attachments and external notifications remain
        disabled. Response targets guide operations and are not guaranteed delivery times.
      </p>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {status && <p role="status">{status}</p>}
      <Field label="Filter cases">
        <select value={stateFilter} onChange={(event) => setStateFilter(event.target.value)}>
          <option value="">All states</option>
          <option value="open">Open</option>
          <option value="waiting_on_support">Waiting on support</option>
          <option value="waiting_on_user">Waiting on user</option>
          <option value="closed">Closed</option>
        </select>
      </Field>
      <button className="button" type="button" disabled={busy} onClick={() => void load()}>
        Refresh cases
      </button>
      {tickets.length === 0 ? (
        <p className="muted">No cases in this view.</p>
      ) : (
        tickets.map((ticket) => (
          <button
            className="setting-row support-ticket-button"
            type="button"
            key={ticket.id}
            onClick={() => void open(ticket.id)}
          >
            <span>
              <strong>
                {ticket.receipt_id} · {ticket.category.replaceAll("_", " ")}
              </strong>
              <small>
                Workspace {ticket.organization_id.slice(0, 8)} · requester{" "}
                {ticket.requester_user_id}
              </small>
              <small>
                {ticket.escalated ? "Escalated · " : ""}
                {ticket.priority} · target {new Date(ticket.response_target_at).toLocaleString()}
              </small>
            </span>
            <Tag tone={ticket.state === "closed" ? "good" : "pending"}>
              {ticket.state.replaceAll("_", " ")}
            </Tag>
          </button>
        ))
      )}
      {next && (
        <button
          className="button"
          type="button"
          disabled={busy}
          onClick={() => void load(next, true)}
        >
          Load more cases
        </button>
      )}
      {selected && (
        <article className="support-ticket-thread">
          <h4>{selected.ticket.receiptId}</h4>
          <p>
            {selected.ticket.category.replaceAll("_", " ")} · {selected.ticket.priority} priority ·{" "}
            {selected.ticket.state.replaceAll("_", " ")}
          </p>
          <p>
            <strong>Workspace:</strong> {selected.ticket.organizationId}
          </p>
          <p>
            <strong>Requester account:</strong> {selected.ticket.requesterUserId}
          </p>
          <p>{selected.ticket.description}</p>
          <p className="muted">
            Created {new Date(selected.ticket.createdAt).toLocaleString()} · first response target{" "}
            {new Date(selected.ticket.responseTargetAt).toLocaleString()} ·{" "}
            {selected.ticket.firstResponseAt
              ? "first response recorded"
              : Date.now() > new Date(selected.ticket.responseTargetAt).getTime()
                ? "response target overdue"
                : "no response yet"}
          </p>
          {selected.messages.map((item) => (
            <div
              className={
                item.internal ? "support-message support-internal-note" : "support-message"
              }
              key={item.id}
            >
              <strong>
                {item.internal
                  ? "Internal note"
                  : item.authorRole === "support"
                    ? "Support"
                    : "Requester"}
              </strong>
              <small>
                {item.authorUserId} · {new Date(item.createdAt).toLocaleString()}
              </small>
              <p>{item.body}</p>
            </div>
          ))}
          {canOperate && (
            <>
              <Field label="Approved response">
                <select
                  defaultValue=""
                  onChange={(event) => {
                    const text = templates[event.target.value as keyof typeof templates];
                    if (text) setReply(text);
                  }}
                >
                  <option value="">Choose a reviewed template</option>
                  <option value="received">Request received</option>
                  <option value="details">Ask for safe details</option>
                  <option value="resolved">Resolved</option>
                </select>
              </Field>
              <Field
                label={internal ? "Internal note (requester cannot see this)" : "Public reply"}
              >
                <textarea
                  rows={3}
                  maxLength={4000}
                  value={reply}
                  onChange={(event) => setReply(event.target.value)}
                />
              </Field>
              <label className="field">
                <span>
                  <input
                    type="checkbox"
                    checked={internal}
                    onChange={(event) => setInternal(event.target.checked)}
                  />{" "}
                  Save as internal note
                </span>
              </label>
              <button
                className="button primary"
                disabled={busy || !reply.trim()}
                onClick={() => void act(internal ? "internal_note" : "reply", undefined, reply)}
              >
                {internal ? "Add internal note" : "Send reply"}
              </button>
              <div className="form-row">
                <Field label="Priority">
                  <select
                    value={selected.ticket.priority}
                    onChange={(event) => void act("priority", event.target.value)}
                  >
                    <option value="normal">Normal</option>
                    <option value="high">High</option>
                    <option value="urgent">Urgent</option>
                  </select>
                </Field>
                <Field label="Case state">
                  <select
                    value={selected.ticket.state}
                    onChange={(event) => void act("state", event.target.value)}
                  >
                    <option value="open">Open</option>
                    <option value="waiting_on_support">Waiting on support</option>
                    <option value="waiting_on_user">Waiting on user</option>
                    <option value="closed">Closed</option>
                  </select>
                </Field>
              </div>
              <Field label="Assign to">
                <select
                  value={assignee}
                  onChange={(event) => {
                    setAssignee(event.target.value);
                    void act("assign", event.target.value);
                  }}
                >
                  <option value="">Unassigned</option>
                  {operators.map((operator) => (
                    <option value={operator.user_id} key={operator.user_id}>
                      {operator.display_name || operator.user_id}
                    </option>
                  ))}
                </select>
              </Field>
              {!selected.ticket.escalated && (
                <button
                  className="button"
                  type="button"
                  disabled={busy}
                  onClick={() => void act("escalate")}
                >
                  Escalate case
                </button>
              )}
            </>
          )}
        </article>
      )}
    </section>
  );
}
