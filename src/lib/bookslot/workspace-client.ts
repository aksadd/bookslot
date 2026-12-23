import { publicRequest, RequestError } from "./public-client";
import type {
  WorkspaceCommand as AppointmentCommand,
  WorkspaceCommandInput as AppointmentCommandInput,
  WorkspaceCommandResult as AppointmentCommandResult,
} from "./workspace-commands";

export type WorkspaceCommandOutcome = { result?: AppointmentCommandResult; error?: string };
export type WorkspaceSaveState = { saving: boolean; uncertain: boolean; error: string };
type StoragePort = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type PendingReceipt = { operationId: string; createdAt: number };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const same = (a: AppointmentCommandInput, b: AppointmentCommandInput) =>
  JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

/** Holds drafts only in memory; storage contains a scoped operation ID and timestamp, never PII. */
export class WorkspaceCommandClient {
  private pending: AppointmentCommand | null = null;
  private receipt: PendingReceipt | null = null;
  private busy = false;
  private disposed = false;
  private controller: AbortController | null = null;
  private readonly key: string;
  constructor(
    private readonly workspaceId: string,
    actorId: string,
    private readonly changed: (state: WorkspaceSaveState) => void,
    private readonly committed: () => void,
    private readonly storage?: StoragePort,
    private readonly lostAccess: () => void = () => {},
  ) {
    this.key = `bookslot:workspace-operation:${workspaceId}:${actorId}`;
    try {
      const value = JSON.parse(storage?.getItem(this.key) || "null");
      if (
        value &&
        typeof value.operationId === "string" &&
        uuid.test(value.operationId) &&
        Number.isFinite(value.createdAt)
      )
        this.receipt = value;
    } catch {
      /* Optional storage cannot disable saving. */
    }
  }
  get hasUnresolvedOperation() {
    return this.receipt !== null;
  }
  activate() {
    this.disposed = false;
  }
  private notify(error = "", uncertain = this.receipt !== null) {
    if (!this.disposed) this.changed({ saving: this.busy, uncertain, error });
  }
  private clear() {
    this.pending = null;
    this.receipt = null;
    try {
      this.storage?.removeItem(this.key);
    } catch {
      /* Memory remains authoritative for this session. */
    }
  }
  private async lookup() {
    return publicRequest<{ found: boolean; result?: AppointmentCommandResult }>(
      `/api/workspace/${encodeURIComponent(this.workspaceId)}/operation-status`,
      { operationId: this.receipt!.operationId },
      this.controller?.signal,
    );
  }
  async reconcile(): Promise<WorkspaceCommandOutcome> {
    if (!this.receipt || this.busy || this.disposed) return {};
    this.busy = true;
    this.controller = new AbortController();
    this.notify();
    try {
      const receipt = await this.lookup();
      if (this.disposed) return {};
      if (receipt.found && receipt.result) {
        this.clear();
        this.committed();
        return { result: receipt.result };
      }
      return {
        error:
          "The previous save is not confirmed. Retry its original changes, or check its status again before starting another change.",
      };
    } catch (error) {
      if (error instanceof RequestError && (error.status === 401 || error.status === 403)) {
        this.clear();
        this.lostAccess();
      }
      return {
        error: error instanceof Error ? error.message : "Unable to check the previous save.",
      };
    } finally {
      this.busy = false;
      this.notify();
    }
  }
  async submit(input: AppointmentCommandInput): Promise<WorkspaceCommandOutcome> {
    if (this.disposed) return { error: "This workspace is no longer active." };
    if (this.busy) return { error: "A change is already being saved." };
    if (this.receipt && !this.pending)
      return { error: "Check the previous save before starting another change." };
    if (this.pending) {
      const { operationId: _operation, ...original } = this.pending;
      if (!same(original, input))
        return { error: "Resolve the previous save before submitting different changes." };
    }
    if (!this.pending) {
      this.pending = { ...input, operationId: crypto.randomUUID() } as AppointmentCommand;
      this.receipt = { operationId: this.pending.operationId, createdAt: Date.now() };
      try {
        this.storage?.setItem(this.key, JSON.stringify(this.receipt));
      } catch {
        /* Keep the original command in memory if storage is unavailable. */
      }
    }
    this.busy = true;
    this.controller = new AbortController();
    this.notify();
    let failure = "";
    try {
      // Always reconcile before retry; the same payload/key remains safe if the first request is in flight.
      const receipt = await this.lookup();
      const result =
        receipt.found && receipt.result
          ? receipt.result
          : await publicRequest<AppointmentCommandResult>(
              `/api/workspace/${encodeURIComponent(this.workspaceId)}/commands`,
              this.pending,
              this.controller.signal,
            );
      if (this.disposed) return {};
      this.clear();
      this.committed();
      return { result };
    } catch (error) {
      if (this.disposed) return {};
      failure = error instanceof Error ? error.message : "The change could not be saved.";
      if (error instanceof RequestError && error.status >= 400 && error.status < 500) this.clear();
      if (error instanceof RequestError && (error.status === 401 || error.status === 403))
        this.lostAccess();
      return { error: failure };
    } finally {
      this.busy = false;
      this.notify(failure);
    }
  }
  retry(): Promise<WorkspaceCommandOutcome> {
    if (!this.pending) return this.reconcile();
    const { operationId: _operation, ...input } = this.pending;
    return this.submit(input);
  }
  dispose() {
    this.disposed = true;
    this.controller?.abort();
    this.pending = null;
  }
}
