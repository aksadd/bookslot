import { useCallback, useEffect, useState } from "react";
import { Field, Tag } from "./ui";

type Ticket = {
  id: string;
  receipt_id: string;
  category: string;
  state: string;
  priority: string;
  description: string;
  created_at: string;
  updated_at: string;
  version: number;
};
type Thread = {
  ticket: {
    id: string;
    receiptId: string;
    category: string;
    description: string;
    state: string;
    priority: string;
    createdAt: string;
    updatedAt: string;
    version: number;
  };
  messages: { id: string; role: string; body: string; createdAt: string }[];
  events: { event: string; details: Record<string, unknown>; createdAt: string }[];
};
const categoryNames: Record<string, string> = {
  booking: "Booking",
  account: "Account",
  accessibility: "Accessibility",
  integration: "Integration",
  general: "General",
  urgent_security: "Urgent security report",
};
async function responseJson(response: Response) {
  return (await response.json().catch(() => null)) as Record<string, unknown> | null;
}
function operationId() {
  return crypto.randomUUID();
}

export function SupportTickets({ organizationId }: { organizationId: string }) {
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [thread, setThread] = useState<Thread | null>(null);
  const [category, setCategory] = useState("general");
  const [description, setDescription] = useState("");
  const [consent, setConsent] = useState(false);
  const [reply, setReply] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  const load = useCallback(async () => {
    const response = await fetch(
      `/api/support/tickets?organizationId=${encodeURIComponent(organizationId)}`,
      {
        credentials: "same-origin",
        cache: "no-store",
      },
    );
    if (!response.ok) throw new Error("Support cases could not be loaded.");
    setTickets((await response.json()) as Ticket[]);
  }, [organizationId]);
  const open = useCallback(
    async (id: string) => {
      const response = await fetch(
        `/api/support/tickets/${id}?organizationId=${encodeURIComponent(organizationId)}`,
        {
          credentials: "same-origin",
          cache: "no-store",
        },
      );
      const value = (await responseJson(response)) as unknown as Thread | null;
      if (!response.ok || !value?.ticket) throw new Error("This support case is unavailable.");
      setThread(value);
    },
    [organizationId],
  );

  useEffect(() => {
    let active = true;
    void load().catch((reason: unknown) => {
      if (active)
        setError(reason instanceof Error ? reason.message : "Support cases could not be loaded.");
    });
    return () => {
      active = false;
    };
  }, [load]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const response = await fetch("/api/support/tickets", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          organizationId,
          operationId: operationId(),
          category,
          description,
          consent,
        }),
      });
      const value = await responseJson(response);
      if (!response.ok || typeof value?.["id"] !== "string")
        throw new Error(
          "Your support case could not be submitted. Check the description and consent.",
        );
      setDescription("");
      setConsent(false);
      setMessage(`Case ${String(value["receipt_id"])} was saved.`);
      await load();
      await open(String(value["id"]));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Support case failed.");
    } finally {
      setBusy(false);
    }
  }

  async function act(action: "reply" | "close" | "reopen") {
    if (!thread) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const response = await fetch(`/api/support/tickets/${thread.ticket.id}/action`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          organizationId,
          operationId: operationId(),
          expectedVersion: thread.ticket.version,
          action,
          ...(action === "reply" ? { body: reply } : {}),
        }),
      });
      const value = await responseJson(response);
      if (!response.ok)
        throw new Error("The case changed or the reply could not be saved. Refresh and retry.");
      if (action === "reply") setReply("");
      setMessage(
        action === "reply"
          ? "Reply saved to this case."
          : action === "close"
            ? "Case closed."
            : "Case reopened.",
      );
      await Promise.all([load(), open(thread.ticket.id)]);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Support action failed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="inset-panel support-panel" aria-label="Support cases">
      <h3>Support cases</h3>
      <p>
        Share only what support needs for this case. Do not include passwords, one-time codes,
        tokens or payment details. Attachments are currently unavailable.
      </p>
      <p>
        Bookslot support can read this case only. It does not grant access to your workspace
        customer list. Replies appear here; external notifications are disabled.
      </p>
      {message && <p role="status">{message}</p>}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <form onSubmit={(event) => void submit(event)}>
        <Field label="Category">
          <select value={category} onChange={(event) => setCategory(event.target.value)}>
            {Object.entries(categoryNames).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </Field>
        <Field
          label="What do you need help with?"
          hint="10–4,000 characters. Avoid customer details and secrets."
        >
          <textarea
            maxLength={4000}
            rows={5}
            value={description}
            onChange={(event) => setDescription(event.target.value)}
          />
        </Field>
        <label className="field">
          <span>
            <input
              type="checkbox"
              checked={consent}
              onChange={(event) => setConsent(event.target.checked)}
            />
            I consent to support staff reading and replying to this ticket only.
          </span>
        </label>
        <button
          className="button primary"
          disabled={busy || !consent || description.trim().length < 10}
        >
          Send support request
        </button>
      </form>
      <div className="support-ticket-list">
        <h4>Your cases</h4>
        {tickets.length === 0 ? (
          <p className="muted">No support cases yet.</p>
        ) : (
          tickets.map((ticket) => (
            <button
              className="setting-row support-ticket-button"
              key={ticket.id}
              type="button"
              onClick={() => void open(ticket.id)}
            >
              <span>
                <strong>{ticket.receipt_id}</strong>
                <small>
                  {categoryNames[ticket.category] ?? "General"} ·{" "}
                  {new Date(ticket.updated_at).toLocaleString()}
                </small>
              </span>
              <Tag tone={ticket.state === "closed" ? "good" : "pending"}>
                {ticket.state.replaceAll("_", " ")}
              </Tag>
            </button>
          ))
        )}
      </div>
      {thread && (
        <article className="support-ticket-thread" aria-live="polite">
          <h4>{thread.ticket.receiptId}</h4>
          <p>
            <Tag tone={thread.ticket.state === "closed" ? "good" : "pending"}>
              {thread.ticket.state.replaceAll("_", " ")}
            </Tag>{" "}
            {categoryNames[thread.ticket.category] ?? "General"}
          </p>
          <p>{thread.ticket.description}</p>
          {thread.events.map((event, index) => (
            <p className="muted" key={`${event.event}-${index}`}>
              {event.event.replaceAll("-", " ")} · {new Date(event.createdAt).toLocaleString()}
            </p>
          ))}
          {thread.messages.map((item) => (
            <div className="support-message" key={item.id}>
              <strong>{item.role === "support" ? "Bookslot support" : "You"}</strong>
              <small>{new Date(item.createdAt).toLocaleString()}</small>
              <p>{item.body}</p>
            </div>
          ))}
          {thread.ticket.state !== "closed" && (
            <>
              <Field label="Reply">
                <textarea
                  rows={3}
                  maxLength={4000}
                  value={reply}
                  onChange={(event) => setReply(event.target.value)}
                />
              </Field>
              <button
                className="button"
                type="button"
                disabled={busy || !reply.trim()}
                onClick={() => void act("reply")}
              >
                Add reply
              </button>
              <button
                className="text-button"
                type="button"
                disabled={busy}
                onClick={() => void act("close")}
              >
                Close case
              </button>
            </>
          )}
          {thread.ticket.state === "closed" && (
            <button
              className="button"
              type="button"
              disabled={busy}
              onClick={() => void act("reopen")}
            >
              Reopen case
            </button>
          )}
        </article>
      )}
    </section>
  );
}
