import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { useNavigate } from "@tanstack/react-router";
import { boundedFetch } from "@/lib/bookslot/public-client";

type AccountSession = { user: { id: string } };
type AccountSessionState = {
  session: AccountSession | null;
  hasWorkspace: boolean;
  workspaceHref: string;
  loading: boolean;
};

const AccountSessionContext = createContext<AccountSessionState>({
  session: null,
  hasWorkspace: false,
  workspaceHref: "/onboarding",
  loading: true,
});

export function AccountSessionProvider({ children }: { children: ReactNode }) {
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<AccountSessionState>({
    session: null,
    hasWorkspace: false,
    workspaceHref: "/onboarding",
    loading: true,
  });

  useEffect(() => {
    const refresh = () => setRevision((value) => value + 1);
    const storage = (event: StorageEvent) => {
      if (event.key === "bookslot-session-event") refresh();
    };
    window.addEventListener("bookslot:session-changed", refresh);
    window.addEventListener("storage", storage);
    return () => {
      window.removeEventListener("bookslot:session-changed", refresh);
      window.removeEventListener("storage", storage);
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setState((current) => ({ ...current, loading: true }));
    void (async () => {
      try {
        const response = await boundedFetch("/api/auth/get-session", undefined, controller.signal);
        const value: unknown = response.ok ? await response.json() : null;
        const user = value && typeof value === "object" && "user" in value ? value.user : null;
        const session =
          user && typeof user === "object" && "id" in user && typeof user.id === "string"
            ? ({ user: { id: user.id } } satisfies AccountSession)
            : null;
        if (controller.signal.aborted) return;
        if (!session) {
          setState({
            session: null,
            hasWorkspace: false,
            workspaceHref: "/onboarding",
            loading: false,
          });
          return;
        }
        const workspaceResponse = await boundedFetch(
          "/api/workspaces",
          undefined,
          controller.signal,
        );
        const workspaceValue: unknown = workspaceResponse.ok
          ? await workspaceResponse.json()
          : null;
        const workspaces =
          workspaceValue &&
          typeof workspaceValue === "object" &&
          "workspaces" in workspaceValue &&
          Array.isArray(workspaceValue.workspaces)
            ? workspaceValue.workspaces
            : [];
        const first = workspaces.find(
          (workspace): workspace is { id: string } =>
            !!workspace &&
            typeof workspace === "object" &&
            "id" in workspace &&
            typeof workspace.id === "string" &&
            /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
              workspace.id,
            ),
        );
        if (!controller.signal.aborted)
          setState({
            session,
            hasWorkspace: !!first,
            workspaceHref: first ? `/?workspace=${encodeURIComponent(first.id)}` : "/onboarding",
            loading: false,
          });
      } catch {
        if (!controller.signal.aborted)
          setState({
            session: null,
            hasWorkspace: false,
            workspaceHref: "/onboarding",
            loading: false,
          });
      }
    })();
    return () => controller.abort();
  }, [revision]);

  return <AccountSessionContext.Provider value={state}>{children}</AccountSessionContext.Provider>;
}

export function useAccountSession() {
  return useContext(AccountSessionContext);
}

export function SignOutButton({
  disabled = false,
  onSignedOut,
}: {
  disabled?: boolean;
  onSignedOut?: () => void;
}) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function signOut() {
    if (busy || disabled) return;
    setBusy(true);
    setError("");
    try {
      const response = await boundedFetch("/api/auth/sign-out", {});
      if (!response.ok) throw new Error("The session could not be ended. Please try again.");
      onSignedOut?.();
      window.dispatchEvent(new window.Event("bookslot:session-changed"));
      try {
        localStorage.setItem("bookslot-session-event", String(Date.now()));
      } catch {
        /* Same-tab session clearing still works when storage is unavailable. */
      }
      await navigate({ to: "/welcome" });
    } catch {
      setError("The session could not be ended. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="account-signout">
      <button
        className="button danger"
        type="button"
        disabled={busy || disabled}
        onClick={() => void signOut()}
      >
        {busy ? "Signing out…" : "Sign out"}
      </button>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
