import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Link } from "@tanstack/react-router";
import { Activity, LockKeyhole, ShieldCheck } from "lucide-react";
import { PageHeader, Tag } from "./ui";
import { PlatformSupportConsole } from "./platform-support-console";

type AdminSession = {
  audience: "platform-admin";
  permissions: string[];
  expiresAt: string;
  reauthRequired: boolean;
};
type Health = {
  database: "available";
  checkedAt: string;
  databaseBytes?: number;
  connections?: number;
  maxConnections?: number;
  jobs?: {
    queued: number;
    retrying: number;
    dead: number;
    oldestPendingAt: string | null;
  };
  worker?: { seenAt: string | null; state: string | null };
  provider?: { state: string; errorCount: number | null };
  backups?: { state: string; lastSuccessAt: string | null };
  process?: {
    scope: string;
    measuredAt: string;
    uptimeSeconds: number;
    requestCount: number;
    latencySampleCount: number;
    latencyMs: { p50: number | null; p95: number | null; p99: number | null };
    responses: { success: number; redirect: number; clientError: number; serverError: number };
    booking: { success: number; conflicts: number; rejected: number; errors: number };
  };
  pool?: { total: number; idle: number; waiting: number; max?: number } | null;
  version?: string | null;
};
type Job = {
  organization_id: string;
  job_id: string;
  consumer: string;
  event_kind: string;
  aggregate_id: string;
  operation_id: string | null;
  state: string;
  due_at: string;
  expires_at: string;
  next_attempt_at: string;
  event_created_at: string;
  created_at: string;
  attempts: number;
  attempt_generation: number;
  last_error_code: string | null;
  updated_at: string;
  tenant_paused: boolean;
  worker_seen_at: string | null;
  worker_state: string | null;
};
type JobPage = {
  globallyPaused: boolean;
  updatedAt: string;
  jobs: Job[];
  next: { beforeAt: string; beforeId: string } | null;
};
type AuditEntry = {
  id: string;
  actor_user_id: string;
  permission: string;
  organization_id: string | null;
  job_id: string | null;
  request_id: string;
  action: string;
  reason: string;
  outcome: "applied" | "denied";
  before_state: Record<string, unknown> | null;
  after_state: Record<string, unknown> | null;
  created_at: string;
};
type AuditPage = {
  events: AuditEntry[];
  next: { beforeAt: string; beforeId: string } | null;
};

async function jsonResponse(response: Response) {
  return (await response.json().catch(() => null)) as Record<string, unknown> | null;
}

export function PlatformAdmin() {
  const [state, setState] = useState<
    "loading" | "unauthenticated" | "ungranted" | "mfa-required" | "ready" | "unavailable"
  >("loading");
  const [adminSession, setAdminSession] = useState<AdminSession | null>(null);
  const [health, setHealth] = useState<Health | null>(null);
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [jobPage, setJobPage] = useState<JobPage | null>(null);
  const [jobReason, setJobReason] = useState("");
  const [jobMessage, setJobMessage] = useState("");
  const [jobOrganizationFilter, setJobOrganizationFilter] = useState("");
  const [auditPage, setAuditPage] = useState<AuditPage | null>(null);
  const [auditMessage, setAuditMessage] = useState("");

  const checkHealth = useCallback(async (signal?: AbortSignal) => {
    const response = await fetch("/api/platform-admin/health", {
      credentials: "same-origin",
      cache: "no-store",
      signal: signal ?? null,
    });
    if (!response.ok) {
      setHealth(null);
      setMessage("The privileged session needs fresh authentication before this check can run.");
      const current = await fetch("/api/platform-admin/session/status", {
        credentials: "same-origin",
        cache: "no-store",
        signal: signal ?? null,
      });
      if (current.ok) {
        const value = (await jsonResponse(current)) as AdminSession | null;
        if (value?.audience === "platform-admin") setAdminSession(value);
      }
      return;
    }
    const value = await jsonResponse(response);
    if (value?.["database"] === "available" && typeof value["checkedAt"] === "string")
      setHealth({ database: "available", checkedAt: value["checkedAt"] });
    else throw new Error("The database health response was incomplete.");
  }, []);

  const checkJobs = useCallback(
    async (
      cursor?: JobPage["next"],
      append = false,
      organizationId = jobOrganizationFilter.trim(),
    ) => {
      const query = new URLSearchParams({ limit: "50" });
      if (organizationId) query.set("organizationId", organizationId);
      if (cursor) {
        query.set("beforeAt", cursor.beforeAt);
        query.set("beforeId", cursor.beforeId);
      }
      const response = await fetch(`/api/platform-admin/jobs?${query}`, {
        credentials: "same-origin",
        cache: "no-store",
      });
      const value = (await jsonResponse(response)) as JobPage | null;
      if (!response.ok || !value || !Array.isArray(value.jobs))
        throw new Error("Platform job status could not be loaded.");
      setJobPage((current) =>
        append && current ? { ...value, jobs: [...current.jobs, ...value.jobs] } : value,
      );
    },
    [jobOrganizationFilter],
  );

  const checkAudit = useCallback(async (cursor?: AuditPage["next"], append = false) => {
    const query = new URLSearchParams({ limit: "50" });
    if (cursor) {
      query.set("beforeAt", cursor.beforeAt);
      query.set("beforeId", cursor.beforeId);
    }
    const response = await fetch("/api/platform-admin/audit?" + query.toString(), {
      credentials: "same-origin",
      cache: "no-store",
    });
    const value = (await jsonResponse(response)) as AuditPage | null;
    if (!response.ok || !value || !Array.isArray(value.events)) {
      setAuditMessage("Platform audit events could not be loaded.");
      return;
    }
    setAuditMessage("");
    setAuditPage((current) =>
      append && current ? { ...value, events: [...current.events, ...value.events] } : value,
    );
  }, []);

  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      setState("loading");
      setMessage("");
      try {
        const access = await fetch("/api/platform-admin/access", {
          credentials: "same-origin",
          cache: "no-store",
          signal: signal ?? null,
        });
        if (access.status === 401) {
          setState("unauthenticated");
          setAdminSession(null);
          return;
        }
        if (access.status === 403) {
          setState("ungranted");
          setAdminSession(null);
          return;
        }
        if (access.status === 409) {
          setState("mfa-required");
          setAdminSession(null);
          return;
        }
        if (access.status === 404)
          throw new Error(
            "Platform administration is not enabled on this app server. Open the backend-enabled Bookslot instance.",
          );
        if (!access.ok)
          throw new Error(
            access.status >= 500
              ? "Platform access is unavailable. Check that the Bookslot server and database are running."
              : "Platform access could not be checked.",
          );
        const current = await fetch("/api/platform-admin/session/status", {
          credentials: "same-origin",
          cache: "no-store",
          signal: signal ?? null,
        });
        if (current.ok) {
          const value = (await jsonResponse(current)) as AdminSession | null;
          if (value?.audience === "platform-admin") {
            setAdminSession(value);
            setState("ready");
            if (!value.reauthRequired) {
              if (value.permissions.includes("platform.health.read")) await checkHealth(signal);
              if (
                value.permissions.includes("platform.jobs.read") ||
                value.permissions.includes("platform.jobs.operate")
              )
                await checkJobs();
              if (value.permissions.includes("platform.audit.read")) await checkAudit();
            } else setHealth(null);
            return;
          }
        }
        setAdminSession(null);
        setHealth(null);
        setState("ready");
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setState("unavailable");
        setMessage(error instanceof Error ? error.message : "Platform access is unavailable.");
      }
    },
    [checkAudit, checkHealth, checkJobs],
  );

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, [refresh]);

  const submit = async (event: FormEvent, action: "open" | "reauth") => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch(
        action === "open"
          ? "/api/platform-admin/session/open"
          : "/api/platform-admin/session/reauth",
        {
          method: "POST",
          credentials: "same-origin",
          cache: "no-store",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(
            action === "open" ? { currentPassword: password, code } : { currentPassword: password },
          ),
        },
      );
      const result = await jsonResponse(response);
      setPassword("");
      setCode("");
      if (!response.ok) {
        setMessage(
          typeof result?.["message"] === "string"
            ? result["message"]
            : "Privileged access could not be confirmed.",
        );
        return;
      }
      const status = await fetch("/api/platform-admin/session/status", {
        credentials: "same-origin",
        cache: "no-store",
      });
      if (!status.ok) throw new Error("The administrator session could not be confirmed.");
      const current = (await jsonResponse(status)) as AdminSession | null;
      if (!current || current.audience !== "platform-admin")
        throw new Error("The administrator session could not be confirmed.");
      setAdminSession(current);
      setState("ready");
      if (current.reauthRequired) setHealth(null);
      else {
        if (current.permissions.includes("platform.health.read")) await checkHealth();
        if (
          current.permissions.includes("platform.jobs.read") ||
          current.permissions.includes("platform.jobs.operate")
        )
          await checkJobs();
        if (current.permissions.includes("platform.audit.read")) await checkAudit();
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Privileged access is unavailable.");
    } finally {
      setBusy(false);
    }
  };

  const operate = async (action: string, organizationId?: string, jobId?: string) => {
    if (busy || jobReason.trim().length < 8) return;
    setBusy(true);
    setJobMessage("");
    try {
      const response = await fetch("/api/platform-admin/jobs/action", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action,
          reason: jobReason.trim(),
          requestId: crypto.randomUUID(),
          ...(organizationId ? { organizationId } : {}),
          ...(jobId ? { jobId } : {}),
        }),
      });
      const result = await jsonResponse(response);
      if (!response.ok) throw new Error("The platform job action was rejected.");
      setJobMessage("Action recorded in the platform audit log.");
      setJobReason("");
      await checkJobs();
      if (adminSession?.permissions.includes("platform.audit.read")) await checkAudit();
    } catch (error) {
      setJobMessage(error instanceof Error ? error.message : "Platform job action failed.");
    } finally {
      setBusy(false);
    }
  };

  const close = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const response = await fetch("/api/platform-admin/session/close", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      if (!response.ok) throw new Error("The privileged session could not be closed.");
      setAdminSession(null);
      setHealth(null);
      setAuditPage(null);
      setMessage("Privileged session closed.");
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "The privileged session could not be closed.",
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHeader
        title="Platform administration"
        description="A separate, time-limited operator context for platform health. Workspace roles do not grant platform access."
      />
      <section className="panel settings-panel platform-admin-panel" aria-live="polite">
        <h2>
          <ShieldCheck size={18} aria-hidden="true" /> Operator access
        </h2>
        {state === "loading" && (
          <p className="muted">Checking your account and privileged session…</p>
        )}
        {state === "unauthenticated" && (
          <p>
            Sign in with the operator account to continue.{" "}
            <Link to="/settings">Open account settings</Link>.
          </p>
        )}
        {state === "ungranted" && (
          <p className="muted">
            This account has no active platform administration grant. Workspace owner or manager
            access does not change this decision.
          </p>
        )}
        {state === "mfa-required" && (
          <p>
            A verified authenticator is required.{" "}
            <Link to="/settings" search={{ section: "account" }}>
              Set up two-factor authentication
            </Link>
            .
          </p>
        )}
        {state === "unavailable" && (
          <p className="error" role="alert">
            {message || "Platform access is unavailable."}
          </p>
        )}
        {state === "ready" && !adminSession && (
          <>
            <p className="muted">
              Open a 30-minute administrator context by confirming your account password and current
              authenticator code. The context must be reauthenticated every five minutes before
              privileged checks.
            </p>
            <form onSubmit={(event) => void submit(event, "open")} noValidate>
              <label className="field">
                <span>Current password</span>
                <input
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  required
                  minLength={12}
                  maxLength={128}
                />
              </label>
              <label className="field">
                <span>Authenticator code</span>
                <input
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  value={code}
                  onChange={(event) => setCode(event.target.value)}
                  required
                  minLength={6}
                  maxLength={64}
                />
              </label>
              {message && (
                <p className="error" role="alert">
                  {message}
                </p>
              )}
              <button
                className="button primary"
                type="submit"
                disabled={busy || password.length < 12 || code.length < 6}
              >
                <LockKeyhole size={16} aria-hidden="true" />{" "}
                {busy ? "Confirming…" : "Open administrator session"}
              </button>
            </form>
          </>
        )}
        {state === "ready" && adminSession && (
          <>
            <div className="setting-row">
              <span>Privileged session</span>
              <Tag tone={adminSession.reauthRequired ? "pending" : "good"}>
                {adminSession.reauthRequired ? "Reauthentication required" : "Active"}
              </Tag>
            </div>
            <p className="muted">
              Expires {new Date(adminSession.expiresAt).toLocaleString()}. Permissions:{" "}
              {adminSession.permissions.join(", ")}.
            </p>
            {adminSession.reauthRequired ? (
              <form onSubmit={(event) => void submit(event, "reauth")} noValidate>
                <label className="field">
                  <span>Current password</span>
                  <input
                    type="password"
                    autoComplete="current-password"
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    required
                    minLength={12}
                    maxLength={128}
                  />
                </label>
                {message && (
                  <p className="error" role="alert">
                    {message}
                  </p>
                )}
                <button
                  className="button primary"
                  type="submit"
                  disabled={busy || password.length < 12}
                >
                  {busy ? "Reauthenticating…" : "Reauthenticate"}
                </button>
              </form>
            ) : (
              <div className="platform-health">
                {adminSession.permissions.includes("platform.health.read") && (
                  <section className="settings-panel">
                    <h3>
                      <Activity size={16} aria-hidden="true" /> Database health
                    </h3>
                    {health ? (
                      <>
                        <p>
                          <Tag tone="good">Available</Tag> Database query passed · checked{" "}
                          {new Date(health.checkedAt).toLocaleString()}.
                        </p>
                        <div className="setting-row">
                          <span>Database and connection pool</span>
                          <small>
                            {health.databaseBytes === undefined
                              ? "Size unavailable"
                              : `${(health.databaseBytes / 1024 / 1024).toFixed(1)} MB`}
                            {health.connections !== undefined && health.maxConnections !== undefined
                              ? ` · ${health.connections}/${health.maxConnections} database connections`
                              : " · connection totals unavailable"}
                            {health.pool
                              ? ` · app pool ${health.pool.total}/${health.pool.max ?? "?"} total, ${health.pool.idle} idle, ${health.pool.waiting} waiting`
                              : " · app pool metrics unavailable"}
                          </small>
                        </div>
                        <div className="setting-row">
                          <span>Durable queue</span>
                          <small>
                            {health.jobs
                              ? `${health.jobs.queued} queued · ${health.jobs.retrying} retrying/leased · ${health.jobs.dead} dead${health.jobs.oldestPendingAt ? ` · oldest scheduled ${new Date(health.jobs.oldestPendingAt).toLocaleString()}` : ""}`
                              : "Queue metrics unavailable"}
                          </small>
                        </div>
                        <div className="setting-row">
                          <span>Worker heartbeat</span>
                          <small>
                            {health.worker?.seenAt
                              ? `${health.worker.state || "state unknown"} · last observed ${new Date(health.worker.seenAt).toLocaleString()}`
                              : "No worker heartbeat observed"}
                          </small>
                        </div>
                        <div className="setting-row">
                          <span>Request metrics since process start</span>
                          <small>
                            {health.process
                              ? `${health.process.requestCount} requests · latency p50/p95/p99 ${health.process.latencyMs.p50 ?? "—"}/${health.process.latencyMs.p95 ?? "—"}/${health.process.latencyMs.p99 ?? "—"} ms · booking success/conflict/reject/error ${health.process.booking.success}/${health.process.booking.conflicts}/${health.process.booking.rejected}/${health.process.booking.errors}`
                              : "Process metrics unavailable"}
                          </small>
                          {health.process && (
                            <small>
                              Uptime ${Math.floor(health.process.uptimeSeconds / 60)} min · HTTP
                              success/client/server ${health.process.responses.success}/$
                              {health.process.responses.clientError}/$
                              {health.process.responses.serverError} · sample window $
                              {health.process.latencySampleCount} requests
                            </small>
                          )}
                        </div>
                        <div className="setting-row">
                          <span>Provider delivery</span>
                          <small>
                            {health.provider?.state || "Status unavailable"}
                            {health.provider?.errorCount === null
                              ? " · error history unavailable"
                              : ""}
                          </small>
                        </div>
                        <div className="setting-row">
                          <span>Deployed version</span>
                          <small>{health.version || "Build version not provided"}</small>
                        </div>
                        <div className="setting-row">
                          <span>Backup monitoring</span>
                          <small>
                            {health.backups?.state || "Status unavailable"}
                            {health.backups?.lastSuccessAt
                              ? ` · last success ${new Date(health.backups.lastSuccessAt).toLocaleString()}`
                              : " · no successful snapshot is recorded"}
                          </small>
                        </div>
                      </>
                    ) : (
                      <p className="muted">No health result is available yet.</p>
                    )}
                    <button
                      className="button"
                      type="button"
                      disabled={busy}
                      onClick={() => void checkHealth()}
                    >
                      Refresh database check
                    </button>
                  </section>
                )}
                {(adminSession.permissions.includes("platform.jobs.read") ||
                  adminSession.permissions.includes("platform.jobs.operate")) && (
                  <section className="settings-panel" aria-live="polite">
                    <h3>Durable job operations</h3>
                    <p>
                      Global worker:{" "}
                      <Tag tone={jobPage?.globallyPaused ? "pending" : "good"}>
                        {jobPage ? (jobPage.globallyPaused ? "Paused" : "Running") : "Loading"}
                      </Tag>
                    </p>
                    <p className="muted">
                      Job payloads and customer details are hidden. Stale heartbeats are shown as
                      last observed; a provider acknowledgement does not prove inbox delivery.
                    </p>
                    <label className="field">
                      <span>Filter by tenant ID (optional)</span>
                      <input
                        value={jobOrganizationFilter}
                        onChange={(event) => setJobOrganizationFilter(event.target.value.trim())}
                        placeholder="Organization UUID"
                        maxLength={36}
                      />
                    </label>
                    <button
                      className="button"
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setJobPage(null);
                        void checkJobs(undefined, false, jobOrganizationFilter.trim());
                      }}
                    >
                      Apply tenant filter
                    </button>
                    {adminSession.permissions.includes("platform.jobs.operate") && (
                      <>
                        <label className="field">
                          <span>Reason for next operator action (8–200 characters)</span>
                          <input
                            value={jobReason}
                            maxLength={200}
                            onChange={(event) => setJobReason(event.target.value)}
                          />
                        </label>
                        {jobPage && (
                          <button
                            className="button"
                            type="button"
                            disabled={busy || jobReason.trim().length < 8}
                            onClick={() =>
                              void operate(
                                jobPage.globallyPaused ? "global.resume" : "global.pause",
                              )
                            }
                          >
                            {jobPage.globallyPaused ? "Resume all workers" : "Pause all workers"}
                          </button>
                        )}
                      </>
                    )}
                    <button
                      className="button"
                      type="button"
                      disabled={busy}
                      onClick={() => void checkJobs()}
                    >
                      Refresh job status
                    </button>
                    {jobMessage && <p role="status">{jobMessage}</p>}
                    {!jobPage?.jobs.length && <p className="muted">No durable jobs found.</p>}
                    {jobPage?.jobs.map((job) => (
                      <article className="setting-row" key={`${job.organization_id}:${job.job_id}`}>
                        <span>
                          <strong>{job.event_kind}</strong>
                          <small>
                            {job.consumer} · {job.state} · {job.attempts}/5 attempts · tenant{" "}
                            {job.organization_id.slice(0, 8)}
                          </small>
                          <small>
                            Operation {job.operation_id?.slice(0, 8) || "none"} · age{" "}
                            {Math.max(
                              0,
                              Math.floor(
                                (Date.now() - new Date(job.created_at).getTime()) / 60_000,
                              ),
                            )}
                            m · next retry {new Date(job.next_attempt_at).toLocaleString()}
                          </small>
                          <small>
                            Tenant worker {job.tenant_paused ? "paused" : "running"} · created{" "}
                            {new Date(job.event_created_at).toLocaleString()}
                          </small>
                          <small>
                            Worker {job.worker_state || "not observed"}
                            {job.worker_seen_at
                              ? ` · last seen ${new Date(job.worker_seen_at).toLocaleString()}`
                              : ""}
                            {job.last_error_code ? ` · ${job.last_error_code}` : ""}
                          </small>
                        </span>
                        {adminSession.permissions.includes("platform.jobs.operate") && (
                          <span className="platform-job-actions">
                            <button
                              className="text-button"
                              disabled={busy || jobReason.trim().length < 8}
                              onClick={() =>
                                void operate(
                                  job.tenant_paused ? "tenant.resume" : "tenant.pause",
                                  job.organization_id,
                                )
                              }
                            >
                              {job.tenant_paused ? "Resume tenant" : "Pause tenant"}
                            </button>
                            {job.state === "dead" && (
                              <button
                                className="text-button"
                                disabled={busy || jobReason.trim().length < 8}
                                onClick={() =>
                                  void operate("job.retry", job.organization_id, job.job_id)
                                }
                              >
                                Retry
                              </button>
                            )}
                            {(["queued", "retry"] as const).includes(
                              job.state as "queued" | "retry",
                            ) && (
                              <>
                                <button
                                  className="text-button"
                                  disabled={busy || jobReason.trim().length < 8}
                                  onClick={() =>
                                    void operate("job.cancel", job.organization_id, job.job_id)
                                  }
                                >
                                  Cancel
                                </button>
                                <button
                                  className="text-button"
                                  disabled={busy || jobReason.trim().length < 8}
                                  onClick={() =>
                                    void operate("job.quarantine", job.organization_id, job.job_id)
                                  }
                                >
                                  Quarantine
                                </button>
                              </>
                            )}
                          </span>
                        )}
                      </article>
                    ))}
                    {jobPage?.next && (
                      <button
                        className="button"
                        disabled={busy}
                        onClick={() => void checkJobs(jobPage.next, true)}
                      >
                        Load more jobs
                      </button>
                    )}
                  </section>
                )}
                {adminSession.permissions.includes("platform.audit.read") && (
                  <section className="settings-panel" aria-live="polite">
                    <h3>Operator audit log</h3>
                    <p className="muted">
                      Append-only operator actions with request IDs and limited before/after state.
                      Job payloads and customer details are not included.
                    </p>
                    <button
                      className="button"
                      type="button"
                      disabled={busy}
                      onClick={() => void checkAudit()}
                    >
                      Refresh audit log
                    </button>
                    {auditMessage && (
                      <p className="error" role="alert">
                        {auditMessage}
                      </p>
                    )}
                    {!auditPage?.events.length && !auditMessage && (
                      <p className="muted">No operator actions have been recorded.</p>
                    )}
                    {auditPage?.events.map((event) => (
                      <article className="setting-row" key={event.id}>
                        <span>
                          <strong>{event.action}</strong>
                          <small>
                            {event.outcome} · {event.permission} · actor {event.actor_user_id}
                          </small>
                          <small>
                            {event.organization_id
                              ? `tenant ${event.organization_id.slice(0, 8)}`
                              : "platform scope"}
                            {event.job_id ? ` · job ${event.job_id.slice(0, 8)}` : ""} ·{" "}
                            {new Date(event.created_at).toLocaleString(undefined, {
                              timeZone: "UTC",
                            })}{" "}
                            UTC
                          </small>
                          <small>
                            Request {event.request_id} · {event.reason}
                          </small>
                          {(event.before_state || event.after_state) && (
                            <small>
                              State {JSON.stringify(event.before_state)} →{" "}
                              {JSON.stringify(event.after_state)}
                            </small>
                          )}
                        </span>
                      </article>
                    ))}
                    {auditPage?.next && (
                      <button
                        className="button"
                        type="button"
                        disabled={busy}
                        onClick={() => void checkAudit(auditPage.next, true)}
                      >
                        Load more audit events
                      </button>
                    )}
                  </section>
                )}
              </div>
            )}
            {message && !adminSession.reauthRequired && (
              <p className="error" role="alert">
                {message}
              </p>
            )}
            <button
              className="text-button"
              type="button"
              disabled={busy}
              onClick={() => void close()}
            >
              Close privileged session
            </button>
          </>
        )}
      </section>
      {adminSession && !adminSession.reauthRequired && (
        <PlatformSupportConsole
          canRead={
            adminSession.permissions.includes("platform.support.read") ||
            adminSession.permissions.includes("platform.support.operate")
          }
          canOperate={adminSession.permissions.includes("platform.support.operate")}
        />
      )}
    </>
  );
}
