import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Link } from "@tanstack/react-router";
import { useDemo } from "./provider";
import { boundedFetch } from "@/lib/bookslot/public-client";
import { Field } from "./ui";
import { AccountLinkFlow } from "./account-link-flow";
import { SessionManagement } from "./session-management";
import { PublicationControls } from "./publication-controls";
import { workspaceReturnPath } from "@/lib/bookslot/session-return";
import { AccountSecurityEditor } from "./account-security-editor";
import { AccountTwoFactor } from "./account-two-factor";
import { WorkspaceInvitations } from "./workspace-invitations";
import { WorkspaceOwnerTransfer } from "./workspace-owner-transfer";
import { AccountDataControls } from "./account-data-controls";
import type { WorkspaceSetup, WorkspaceCreationResult } from "@/lib/bookslot/workspace-setup";
import { SignOutButton } from "./account-session";

type Workspace = {
  id: string;
  name: string;
  role: "owner" | "manager" | "staff" | "viewer";
  published: boolean;
  version?: number;
  eventCursor?: string;
};
type PersistentAppointment = {
  id: string;
  customer_name: string;
  customer_email: string;
  starts_at: string;
  status: string;
};
type Session = {
  user: {
    id: string;
    name: string;
    email: string;
    emailVerified?: boolean;
    twoFactorEnabled?: boolean;
  };
};
type PendingInvitation = { workspaceId: string; token: string };
const workspaceUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
class AccountRequestError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function accountRequest<T>(url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await boundedFetch(url, body, signal);
  if (signal?.aborted) throw new DOMException("Request cancelled", "AbortError");
  if (!response.headers.get("content-type")?.includes("application/json"))
    throw new Error("The account service is unavailable. Please try again later.");
  const data = await response.json();
  if (!response.ok) {
    if (
      response.status === 401 &&
      !url.endsWith("/sign-in/email") &&
      !url.includes("/two-factor/verify-")
    )
      window.dispatchEvent(new window.Event("bookslot:session-changed"));
    throw new AccountRequestError(
      response.status,
      typeof data.error === "string" ? data.error : "",
      typeof data.error === "string"
        ? data.error
        : data.message || "The server could not complete this request.",
    );
  }
  return data as T;
}

/** Real session and database access. This panel never treats browser demo state as saved server data. */
export function ServerAccount({ initialRegister = false }: { initialRegister?: boolean } = {}) {
  const demo = useDemo();
  const [session, setSession] = useState<Session | null>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [appointments, setAppointments] = useState<PersistentAppointment[]>([]);
  const [selected, setSelected] = useState("");
  const creation = useRef<{ operationId: string; payload: WorkspaceSetup } | null>(null);
  const returnPath =
    typeof window !== "undefined"
      ? workspaceReturnPath(new URL(window.location.href).searchParams.get("returnTo"))
      : null;
  const returnWorkspace = returnPath
    ? new URL(returnPath, "https://bookslot.invalid").searchParams.get("workspace")
    : null;
  const performing = useRef(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [register, setRegister] = useState(initialRegister);
  const [recover, setRecover] = useState(false),
    [notice, setNotice] = useState(""),
    [linkActive, setLinkActive] = useState(false);
  const [canResendVerification, setCanResendVerification] = useState(false);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [twoFactorChallenge, setTwoFactorChallenge] = useState(false);
  const [twoFactorCode, setTwoFactorCode] = useState("");
  const [backupCodeMode, setBackupCodeMode] = useState(false);
  const [pendingInvitation, setPendingInvitation] = useState<PendingInvitation | null>(null);
  const [slug, setSlug] = useState("");
  const activeRequest = useRef<AbortController | null>(null),
    initialRequest = useRef<AbortController | null>(null),
    mounted = useRef(true),
    announcing = useRef(false);
  const request = useCallback(
    <T,>(url: string, body?: unknown, signal?: AbortSignal) =>
      accountRequest<T>(url, body, signal || activeRequest.current?.signal),
    [],
  );
  const clearAccount = useCallback(() => {
    initialRequest.current?.abort();
    activeRequest.current?.abort();
    performing.current = false;
    setSession(null);
    setWorkspaces([]);
    setAppointments([]);
    setSelected("");
    setBusy(false);
    setPassword("");
    setTwoFactorChallenge(false);
    setTwoFactorCode("");
    setBackupCodeMode(false);
    creation.current = null;
  }, []);
  const announce = useCallback(() => {
    announcing.current = true;
    try {
      window.dispatchEvent(new window.Event("bookslot:session-changed"));
      try {
        localStorage.setItem("bookslot-session-event", String(Date.now()));
      } catch {
        /* Storage is optional. */
      }
    } finally {
      announcing.current = false;
    }
  }, []);
  const resetAccount = useCallback(() => {
    clearAccount();
    announce();
  }, [clearAccount, announce]);
  async function refreshAfterPasswordChange() {
    clearAccount();
    announce();
    setNotice("Password changed. Other sessions were signed out.");
    const controller = new AbortController();
    activeRequest.current = controller;
    setBusy(true);
    try {
      const value = await accountRequest<Session | null>(
        "/api/auth/get-session",
        undefined,
        controller.signal,
      );
      if (!mounted.current || controller.signal.aborted) return;
      setSession(value);
      if (value) {
        const data = await accountRequest<{ workspaces: Workspace[] }>(
          "/api/workspaces",
          undefined,
          controller.signal,
        );
        if (!controller.signal.aborted) setWorkspaces(data.workspaces);
      }
    } catch {
      if (mounted.current && !controller.signal.aborted)
        setError(
          "Your password changed, but account refresh failed. Sign in again with the new password.",
        );
    } finally {
      if (mounted.current && !controller.signal.aborted) setBusy(false);
    }
  }
  async function refreshAfterSecurityChange() {
    const current = await request<Session | null>("/api/auth/get-session");
    if (!current)
      throw new Error(
        "The security change committed, but the session could not be confirmed. Sign in again.",
      );
    setSession(current);
    announce();
  }
  useEffect(() => {
    const fragment = new URLSearchParams(window.location.hash.slice(1));
    const token = fragment.get("invite");
    if (!token) return;
    const workspaceId = new URL(window.location.href).searchParams.get("workspace") || "";
    window.history.replaceState(
      window.history.state,
      "",
      window.location.pathname + window.location.search,
    );
    if (
      fragment.size !== 1 ||
      !/^[A-Za-z0-9_-]{43}$/.test(token) ||
      !workspaceUuid.test(workspaceId)
    ) {
      setError("This workspace invitation link is unavailable. Request a new invitation.");
      return;
    }
    setPendingInvitation({ workspaceId, token });
  }, []);
  useEffect(() => {
    mounted.current = true;
    const changed = () => {
      if (!announcing.current) {
        clearAccount();
        setNotice("Session changed. Sign in again to continue.");
      }
    };
    const storage = (event: StorageEvent) => {
      if (event.key === "bookslot-session-event") changed();
    };
    window.addEventListener("bookslot:session-changed", changed);
    window.addEventListener("storage", storage);
    return () => {
      mounted.current = false;
      initialRequest.current?.abort();
      activeRequest.current?.abort();
      window.removeEventListener("bookslot:session-changed", changed);
      window.removeEventListener("storage", storage);
    };
  }, [clearAccount]);
  useEffect(() => {
    const controller = new AbortController();
    initialRequest.current = controller;
    request<Session | null>("/api/auth/get-session", undefined, controller.signal)
      .then(async (value) => {
        if (controller.signal.aborted) return;
        setSession(value);
        if (value) {
          const result = await request<{ workspaces: Workspace[] }>(
            "/api/workspaces",
            undefined,
            controller.signal,
          );
          if (!controller.signal.aborted) setWorkspaces(result.workspaces);
        }
      })
      .catch((failure: Error) => {
        if (!controller.signal.aborted) setError(failure.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
    return () => controller.abort();
  }, [request]);
  async function perform(action: () => Promise<void>) {
    if (performing.current) return;
    const controller = new AbortController();
    activeRequest.current = controller;
    performing.current = true;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (failure) {
      if (mounted.current && !controller.signal.aborted)
        setError(failure instanceof Error ? failure.message : "Request failed");
    } finally {
      performing.current = false;
      if (mounted.current && !controller.signal.aborted) setBusy(false);
    }
  }
  async function authenticate(event: FormEvent) {
    event.preventDefault();
    await perform(async () => {
      if (recover) {
        await request("/api/auth/request-password-reset", { email });
        setNotice("If this address can receive an account email, check its inbox.");
        return;
      }
      await request(`/api/auth/${register ? "sign-up/email" : "sign-in/email"}`, {
        email: email.trim().toLowerCase(),
        password,
        ...(register ? { name: name.trim() } : {}),
      });
      setPassword("");
      if (register) {
        setNotice("Check your inbox for a verification link before signing in.");
        setCanResendVerification(true);
        setRegister(false);
        return;
      }
      const current = await request<Session | null>("/api/auth/get-session");
      if (!current) {
        setTwoFactorChallenge(true);
        setNotice("Complete the second-factor check to finish signing in.");
        return;
      }
      setSession(current);
      setWorkspaces((await request<{ workspaces: Workspace[] }>("/api/workspaces")).workspaces);
      setCanResendVerification(false);
      setTwoFactorChallenge(false);
      announce();
    });
  }
  async function verifyTwoFactor(event: FormEvent) {
    event.preventDefault();
    await perform(async () => {
      try {
        await request(
          `/api/auth/two-factor/${backupCodeMode ? "verify-backup-code" : "verify-totp"}`,
          {
            code: twoFactorCode,
          },
        );
      } catch (failure) {
        if (
          failure instanceof AccountRequestError &&
          failure.status === 401 &&
          /invalid two factor cookie/i.test(failure.message)
        ) {
          setTwoFactorChallenge(false);
          setTwoFactorCode("");
          setBackupCodeMode(false);
          setNotice("Your sign-in check expired. Sign in again to get a fresh verification code.");
          return;
        }
        throw failure;
      }
      setTwoFactorCode("");
      const current = await request<Session | null>("/api/auth/get-session");
      if (!current)
        throw new Error(
          "The second factor was accepted, but the session could not be confirmed. Sign in again.",
        );
      setSession(current);
      setTwoFactorChallenge(false);
      setWorkspaces((await request<{ workspaces: Workspace[] }>("/api/workspaces")).workspaces);
      announce();
    });
  }
  async function acceptInvitation() {
    if (!pendingInvitation) return;
    await perform(async () => {
      const accepted = await request<{ role: string; replayed: boolean }>(
        "/api/account/invitations/accept",
        {
          workspaceId: pendingInvitation.workspaceId,
          token: pendingInvitation.token,
        },
      );
      setPendingInvitation(null);
      setNotice(
        accepted.replayed
          ? "This workspace invitation was already accepted. Your access is current."
          : `Workspace invitation accepted as ${accepted.role}.`,
      );
      setWorkspaces((await request<{ workspaces: Workspace[] }>("/api/workspaces")).workspaces);
    });
  }
  async function loadAppointments(id: string) {
    const result = await request<{ appointments: PersistentAppointment[] }>(
      `/api/workspace/${encodeURIComponent(id)}/appointments`,
    );
    setSelected(id);
    setAppointments(result.appointments);
  }
  async function createPersistentWorkspace() {
    if (!creation.current) {
      const service = demo.services[0],
        staff = demo.staff[0];
      if (!service || !staff) throw new Error("Choose a service and specialist first.");
      const payload: WorkspaceSetup = {
        name: demo.business,
        slug,
        staffName: staff.name,
        timezone: demo.prefs.timezone,
        preferences: demo.prefs,
        service: {
          name: service.name,
          duration: service.duration,
          buffer: service.buffer,
          price: service.price,
        },
      };
      creation.current = {
        operationId: crypto.randomUUID(),
        payload: JSON.parse(JSON.stringify(payload)),
      };
    }
    const pending = creation.current;
    try {
      const status = await request<{
        found: boolean;
        unavailable?: boolean;
        result?: WorkspaceCreationResult;
      }>("/api/workspaces/creation-status", { operationId: pending.operationId });
      if (status.unavailable) {
        creation.current = null;
        throw new Error(
          "The original workspace is no longer available. Review your workspace list before starting a new setup.",
        );
      }
      const result =
        status.result ||
        (await request<WorkspaceCreationResult>("/api/workspaces", {
          ...pending.payload,
          operationId: pending.operationId,
        }));
      if (!result.id)
        throw new Error(
          "Workspace creation could not be confirmed. Check its status before retrying.",
        );
      creation.current = null;
      setSlug("");
      setNotice(
        "Workspace creation confirmed. The new booking page is paused until you review and publish it.",
      );
      setWorkspaces((await request<{ workspaces: Workspace[] }>("/api/workspaces")).workspaces);
    } catch (failure) {
      if (
        failure instanceof AccountRequestError &&
        ["INVALID", "CONFLICT"].includes(failure.code)
      ) {
        creation.current = null;
        throw new Error(
          failure.code === "CONFLICT"
            ? "This business slug is unavailable. Choose another slug."
            : "Check the workspace setup fields, including the business slug.",
        );
      }
      throw failure;
    }
  }
  return (
    <div className="settings-stack">
      <h2>Account and workspaces</h2>
      <p className="muted">
        {session
          ? "Open your workspace to manage appointments and share your booking page."
          : "Use your email to get started. Bookslot is free during beta."}
      </p>
      <AccountLinkFlow onActive={setLinkActive} onReset={resetAccount} />
      {notice && (
        <p className="inset-panel" role="status">
          {notice}
        </p>
      )}
      {canResendVerification && !session && email.trim() && !linkActive && (
        <button
          type="button"
          className="text-button account-resend-verification"
          disabled={busy}
          onClick={() =>
            void perform(async () => {
              await request("/api/auth/send-verification-email", { email });
              setCanResendVerification(false);
              setNotice("If this address can receive an account email, check its inbox.");
            })
          }
        >
          Resend verification email
        </button>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {pendingInvitation && !session && !linkActive && (
        <p className="inset-panel" role="status">
          Sign in with the verified email address this workspace invitation was sent to, then accept
          it.
        </p>
      )}
      {!linkActive &&
        (!session ? (
          twoFactorChallenge ? (
            <form className="account-auth-form" onSubmit={verifyTwoFactor}>
              <h3>Verify your sign-in</h3>
              <p className="muted">
                Enter a current authenticator code or use one saved recovery code.
              </p>
              <Field label={backupCodeMode ? "Recovery code" : "Authenticator code"}>
                <input
                  autoComplete={backupCodeMode ? "off" : "one-time-code"}
                  autoFocus
                  inputMode={backupCodeMode ? "text" : "numeric"}
                  required
                  value={twoFactorCode}
                  onChange={(event) => setTwoFactorCode(event.target.value)}
                />
              </Field>
              <button className="button primary" disabled={busy}>
                {busy ? "Verifying…" : "Continue"}
              </button>
              <div className="account-auth-actions">
                <button
                  type="button"
                  className="text-button"
                  disabled={busy}
                  onClick={() => {
                    setBackupCodeMode((value) => !value);
                    setTwoFactorCode("");
                    setError("");
                  }}
                >
                  {backupCodeMode ? "Use an authenticator code" : "Use a recovery code"}
                </button>
                <button
                  type="button"
                  className="text-button"
                  disabled={busy}
                  onClick={() => {
                    setTwoFactorChallenge(false);
                    setTwoFactorCode("");
                    setNotice("");
                  }}
                >
                  Return to sign in
                </button>
              </div>
            </form>
          ) : (
            <form className="account-auth-form" onSubmit={authenticate}>
              <h3>
                {recover ? "Recover your account" : register ? "Create your account" : "Sign in"}
              </h3>
              {register && !recover && (
                <Field label="Your name">
                  <input
                    autoComplete="name"
                    maxLength={200}
                    required
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                  />
                </Field>
              )}
              <Field label="Email">
                <input
                  type="email"
                  autoComplete="username"
                  maxLength={320}
                  required
                  value={email}
                  onChange={(event) => {
                    setEmail(event.target.value);
                    setCanResendVerification(false);
                  }}
                />
              </Field>
              {!recover && (
                <Field label="Password">
                  <input
                    type="password"
                    placeholder={register ? "At least 12 characters" : undefined}
                    autoComplete={register ? "new-password" : "current-password"}
                    minLength={12}
                    maxLength={128}
                    required
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                  />
                </Field>
              )}
              <button className="button primary" disabled={busy}>
                {busy
                  ? "Connecting…"
                  : recover
                    ? "Request recovery email"
                    : register
                      ? "Create account"
                      : "Sign in"}
              </button>
              <div className="account-auth-actions">
                <button
                  type="button"
                  className="text-button"
                  disabled={busy}
                  onClick={() => {
                    setRegister(!register);
                    setRecover(false);
                    setPassword("");
                    setNotice("");
                    setCanResendVerification(false);
                    setError("");
                  }}
                >
                  {register ? "Use an existing account" : "Register a new account"}
                </button>
                <button
                  type="button"
                  className="text-button"
                  disabled={busy}
                  onClick={() => {
                    setRecover((value) => !value);
                    setRegister(false);
                    setPassword("");
                    setNotice("");
                    setCanResendVerification(false);
                  }}
                >
                  {recover ? "Return to sign in" : "Forgot password?"}
                </button>
              </div>
            </form>
          )
        ) : (
          <>
            <p>
              Signed in as {session.user.name} ({session.user.email}).
            </p>
            <div className="welcome-cta">
              {workspaces[0] && (
                <a
                  className="button primary"
                  href={"/?workspace=" + encodeURIComponent(workspaces[0].id)}
                >
                  Open {workspaces[0].name}
                </a>
              )}
              <a className={workspaces.length ? "button" : "button primary"} href="/onboarding">
                {workspaces.length ? "Add a workspace" : "Set up your business"}
              </a>
            </div>
            {pendingInvitation && (
              <section className="inset-panel" aria-label="Workspace invitation">
                <h3>Workspace invitation</h3>
                <p>
                  This invitation is bound to the verified email address that received it. The
                  server checks that address before adding your workspace access.
                </p>
                <button className="button primary" disabled={busy} onClick={acceptInvitation}>
                  Accept workspace invitation
                </button>
              </section>
            )}
            <SignOutButton
              disabled={busy}
              onSignedOut={() => {
                setSession(null);
                setWorkspaces([]);
                setAppointments([]);
                setSelected("");
              }}
            />
            <SessionManagement key={session.user.id} onCurrentRevoked={resetAccount} />
            <AccountSecurityEditor
              key={"security-" + session.user.id}
              name={session.user.name}
              onNameSaved={(name) =>
                setSession((value) => (value ? { ...value, user: { ...value.user, name } } : null))
              }
              onSessionChanged={refreshAfterPasswordChange}
            />
            <AccountTwoFactor
              key={`two-factor-${session.user.id}`}
              enabled={session.user.twoFactorEnabled === true}
              onChanged={refreshAfterSecurityChange}
            />
            <AccountDataControls
              key={`account-data-${session.user.id}`}
              userId={session.user.id}
              name={session.user.name}
              email={session.user.email}
              onConfirmed={resetAccount}
            />
            {returnPath && workspaces.some((workspace) => workspace.id === returnWorkspace) && (
              <a className="button primary" href={returnPath}>
                Return to previous workspace
              </a>
            )}
            <h3>Your workspaces</h3>
            {!workspaces.length && (
              <p className="muted">Create a workspace to start taking bookings.</p>
            )}
            {workspaces.map((workspace) => (
              <div className="inset-panel" key={workspace.id}>
                <strong>{workspace.name}</strong>
                <p>
                  {workspace.role} · {workspace.published ? "Published" : "Unpublished"}
                </p>
                <button
                  className="button"
                  disabled={busy}
                  onClick={() => perform(() => loadAppointments(workspace.id))}
                >
                  Retrieve appointments
                </button>
                <a className="button" href={`/?workspace=${encodeURIComponent(workspace.id)}`}>
                  Open workspace
                </a>
                {workspace.published && (
                  <a
                    className="button"
                    href={`/book?business=${encodeURIComponent(workspace.id)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Open published booking page
                  </a>
                )}
                {["owner", "manager"].includes(workspace.role) && (
                  <WorkspaceInvitations
                    key={`workspace-invitations-${workspace.id}-${workspace.role}`}
                    workspaceId={workspace.id}
                    canInviteManagers={workspace.role === "owner"}
                  />
                )}
                <WorkspaceOwnerTransfer
                  key={`workspace-members-${workspace.id}-${workspace.role}`}
                  workspaceId={workspace.id}
                  actorId={session.user.id}
                  role={workspace.role}
                />
                {["owner", "manager"].includes(workspace.role) && (
                  <PublicationControls
                    id={workspace.id}
                    actorId={session.user.id}
                    published={workspace.published}
                    canManage={!busy}
                    {...(workspace.version ? { version: workspace.version } : {})}
                    {...(workspace.eventCursor ? { eventCursor: workspace.eventCursor } : {})}
                    onRefresh={() =>
                      void perform(async () =>
                        setWorkspaces(
                          (await request<{ workspaces: Workspace[] }>("/api/workspaces"))
                            .workspaces,
                        ),
                      )
                    }
                  />
                )}
              </div>
            ))}
            {selected && (
              <section aria-label="Persisted appointments">
                <h3>Latest 50 appointments</h3>
                {!appointments.length ? (
                  <p>No appointments in this workspace.</p>
                ) : (
                  <ul className="history">
                    {appointments.map((appointment) => (
                      <li key={appointment.id}>
                        <span>
                          {appointment.customer_name} ·{" "}
                          {new Date(appointment.starts_at).toLocaleString()} · {appointment.status}
                          <small>{appointment.customer_email}</small>
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            )}
            {demo.onboarded && demo.services[0] && demo.staff[0] ? (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void perform(createPersistentWorkspace);
                }}
              >
                <h3>Create a persistent workspace</h3>
                {creation.current && (
                  <p role="status">
                    A previous setup is unconfirmed. Its original settings will be checked or
                    retried before creating another workspace.
                  </p>
                )}
                <p>
                  Save {demo.business}, its configured policies, first service and first staff
                  member. Customers, appointments and demonstration activity are not imported.
                </p>
                <Field label="Unique business slug">
                  <input
                    required
                    pattern="[a-z0-9][a-z0-9-]{2,62}"
                    value={slug}
                    disabled={busy || !!creation.current}
                    onChange={(event) => setSlug(event.target.value)}
                  />
                </Field>
                <button className="button primary" disabled={busy}>
                  Save workspace configuration
                </button>
              </form>
            ) : (
              <p>
                <Link className="text-button" to="/onboarding" search={{ persistent: true }}>
                  Set up your business
                </Link>{" "}
                to save a resumable setup for this verified account.
              </p>
            )}
          </>
        ))}
    </div>
  );
}
