import { useEffect, useRef, useState } from "react";
import { boundedFetch } from "@/lib/bookslot/public-client";
import { Field } from "./ui";

type Workspace = { id: string; name: string; role: string };
type DeletionStatus = {
  requestId: string;
  state: "requested" | "queued" | "completed" | "cancelled" | "blocked";
  executeAt: number | null;
};
type AccountExportGrant = { token: string; expiresAt: number; workspaces: Workspace[] };
type ExportPage = {
  appointments?: unknown[];
  customers?: unknown[];
  nextCursor: string | null;
};

async function accountDataRequest<T>(path: string, body: unknown) {
  const response = await boundedFetch(path, body);
  const data: unknown = await response.json().catch(() => null);
  if (!response.ok || !data || typeof data !== "object") {
    const message =
      data && typeof data === "object" && "error" in data && typeof data.error === "string"
        ? data.error
        : "The account data service is unavailable. Please try again.";
    throw new Error(message);
  }
  return data as T;
}

function makeReceipt() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

/** Account exports follow existing directory permissions and remain in this tab until downloaded. */
export function AccountDataControls({
  userId,
  name,
  email,
  onConfirmed,
}: {
  userId: string;
  name: string;
  email: string;
  onConfirmed: () => void;
}) {
  const [exportPassword, setExportPassword] = useState("");
  const [deletePassword, setDeletePassword] = useState("");
  const [receiptInput, setReceiptInput] = useState("");
  const [deletion, setDeletion] = useState<DeletionStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const busyLock = useRef(false);
  const pendingRequest = useRef<{ operationId: string; receipt: string; password: string } | null>(
    null,
  );
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );

  async function downloadExport() {
    if (busyLock.current) return;
    busyLock.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const grant = await accountDataRequest<AccountExportGrant>("/api/account/export/start", {
        password: exportPassword,
      });
      const createdAt = Date.now();
      const parts: BlobPart[] = [
        JSON.stringify({
          type: "bookslot-export",
          version: 1,
          createdAt,
          account: { userId, name, email },
        }) + "\n",
      ];
      for (const workspace of grant.workspaces) {
        parts.push(JSON.stringify({ type: "workspace", workspace }) + "\n");
        for (const kind of ["appointments", "customers"] as const) {
          let cursor: string | undefined;
          let pages = 0;
          do {
            if (Date.now() >= grant.expiresAt)
              throw new Error("The export window expired. Start a new export to continue.");
            if (++pages > 10_000)
              throw new Error("The export contains too many pages for this browser session.");
            const page = await accountDataRequest<ExportPage>("/api/account/export/page", {
              token: grant.token,
              workspaceId: workspace.id,
              kind,
              ...(cursor ? { cursor } : {}),
            });
            for (const record of kind === "appointments"
              ? page.appointments || []
              : page.customers || [])
              parts.push(
                JSON.stringify({ type: kind.slice(0, -1), workspaceId: workspace.id, record }) +
                  "\n",
              );
            cursor = page.nextCursor || undefined;
          } while (cursor);
        }
      }
      const blob = new Blob(parts, { type: "application/x-ndjson;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `bookslot-account-export-${new Date(createdAt).toISOString().slice(0, 10)}.jsonl`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
      if (mounted.current)
        setNotice(
          "Your readable account and workspace data was downloaded. The export link expires after 15 minutes.",
        );
    } catch (caught) {
      if (mounted.current)
        setError(caught instanceof Error ? caught.message : "The export could not be completed.");
    } finally {
      if (mounted.current) {
        busyLock.current = false;
        setBusy(false);
        setExportPassword("");
      }
    }
  }

  async function requestDeletion() {
    if (busyLock.current) return;
    busyLock.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    if (!pendingRequest.current) {
      pendingRequest.current = {
        operationId: crypto.randomUUID(),
        receipt: makeReceipt(),
        password: deletePassword,
      };
    }
    const command = pendingRequest.current;
    try {
      const result = await accountDataRequest<DeletionStatus>("/api/account/deletion/request", {
        ...command,
        acknowledgeSharedData: true,
      });
      setDeletion(result);
      setReceiptInput(command.receipt);
      setNotice(
        "Deletion was requested. Review the status, then confirm if you want to schedule it.",
      );
      pendingRequest.current = null;
    } catch (caught) {
      if (mounted.current)
        setError(
          caught instanceof Error ? caught.message : "The deletion request could not be confirmed.",
        );
    } finally {
      if (mounted.current) {
        busyLock.current = false;
        setBusy(false);
        setDeletePassword("");
      }
    }
  }

  async function checkDeletion() {
    if (busyLock.current) return;
    busyLock.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const status = await accountDataRequest<
        DeletionStatus & { events: { type: string; at: number }[] }
      >("/api/account/deletion/status", { receipt: receiptInput });
      setDeletion(status);
      setNotice(`Deletion status: ${status.state}.`);
    } catch (caught) {
      if (mounted.current)
        setError(caught instanceof Error ? caught.message : "The deletion status is unavailable.");
    } finally {
      if (mounted.current) {
        busyLock.current = false;
        setBusy(false);
      }
    }
  }

  async function cancelDeletion() {
    if (busyLock.current) return;
    busyLock.current = true;
    setBusy(true);
    setError("");
    try {
      await accountDataRequest("/api/account/deletion/cancel", { receipt: receiptInput });
      setDeletion(null);
      setReceiptInput("");
      setNotice(
        "The deletion request was cancelled. Your workspace records and account remain available.",
      );
    } catch (caught) {
      if (mounted.current)
        setError(
          caught instanceof Error ? caught.message : "The deletion request could not be cancelled.",
        );
    } finally {
      if (mounted.current) {
        busyLock.current = false;
        setBusy(false);
      }
    }
  }

  async function confirmDeletion() {
    if (!deletion || busyLock.current) return;
    busyLock.current = true;
    setBusy(true);
    setError("");
    try {
      const status = await accountDataRequest<DeletionStatus>("/api/account/deletion/confirm", {
        requestId: deletion.requestId,
        receipt: receiptInput,
        password: deletePassword,
        acknowledgeConsequences: true,
      });
      setDeletion(status);
      setDeletePassword("");
      setNotice(
        "Deletion is scheduled. Keep the receipt code to check status or cancel during the 24 hour grace period.",
      );
      onConfirmed();
    } catch (caught) {
      if (mounted.current)
        setError(caught instanceof Error ? caught.message : "The deletion could not be confirmed.");
    } finally {
      if (mounted.current) {
        busyLock.current = false;
        setBusy(false);
      }
    }
  }

  return (
    <section className="inset-panel account-data-controls" aria-labelledby="account-data-title">
      <h3 id="account-data-title">Your account data</h3>
      <p className="muted">
        Export pages use your current workspace role and staff scope. Passwords, sessions, recovery
        codes and provider tokens are not included.
      </p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void downloadExport();
        }}
      >
        <Field label="Current password for export">
          <input
            type="password"
            autoComplete="current-password"
            minLength={12}
            maxLength={128}
            required
            value={exportPassword}
            onChange={(event) => setExportPassword(event.target.value)}
          />
        </Field>
        <button className="button" disabled={busy}>
          {busy ? "Preparing…" : "Download readable account data"}
        </button>
      </form>

      <hr />
      <h4>Delete account</h4>
      <p>
        This removes your sign-in identity and access. It does not delete shared workspaces,
        appointments, customer records, or audit history. Transfer every workspace you own first.
        Immutable backup copies follow a reviewed retention and restore process; they are not
        removed immediately.
      </p>
      {!deletion || deletion.state === "cancelled" || deletion.state === "completed" ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void requestDeletion();
          }}
        >
          <Field label="Current password to request deletion">
            <input
              type="password"
              autoComplete="current-password"
              minLength={12}
              maxLength={128}
              required
              value={deletePassword}
              onChange={(event) => setDeletePassword(event.target.value)}
            />
          </Field>
          <label className="check-label">
            <input type="checkbox" required />
            <span>
              I understand workspace records are retained for other authorized workspace members.
            </span>
          </label>
          <button className="button danger" disabled={busy}>
            Request account deletion
          </button>
        </form>
      ) : (
        <div className="account-data-stack">
          <p role="status">Request state: {deletion.state}.</p>
          {deletion.executeAt && (
            <p>Scheduled after {new Date(deletion.executeAt).toLocaleString()}.</p>
          )}
          <Field label="Private cancellation and status receipt">
            <input
              autoComplete="off"
              spellCheck={false}
              value={receiptInput}
              onChange={(event) => setReceiptInput(event.target.value)}
              onFocus={(event) => event.currentTarget.select()}
              aria-describedby="account-deletion-receipt-help"
            />
          </Field>
          <p id="account-deletion-receipt-help" className="muted">
            Keep this code private. It lets you check status or cancel while the 24 hour grace
            period is open.
          </p>
          {deletion.state === "requested" && (
            <>
              <Field label="Current password to confirm deletion">
                <input
                  type="password"
                  autoComplete="current-password"
                  minLength={12}
                  maxLength={128}
                  required
                  value={deletePassword}
                  onChange={(event) => setDeletePassword(event.target.value)}
                />
              </Field>
              <button
                className="button danger"
                disabled={busy}
                onClick={() => void confirmDeletion()}
              >
                Confirm and schedule deletion
              </button>
            </>
          )}
          <div className="account-data-actions">
            <button
              className="button"
              disabled={busy || !receiptInput}
              onClick={() => void checkDeletion()}
            >
              Check deletion status
            </button>
            {(deletion.state === "requested" || deletion.state === "queued") && (
              <button
                className="button"
                disabled={busy || !receiptInput}
                onClick={() => void cancelDeletion()}
              >
                Cancel deletion request
              </button>
            )}
          </div>
        </div>
      )}
      {notice && (
        <p className="inset-panel" role="status">
          {notice}
        </p>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
