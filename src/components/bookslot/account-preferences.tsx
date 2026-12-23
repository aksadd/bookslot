import { useCallback, useEffect, useState, type FormEvent } from "react";
import { themePreference, type ThemePreference } from "@/lib/theme";
import { useDemo } from "./provider";
import { Field, Toggle } from "./ui";

type PersonalPreferences = {
  locale: "en" | "fr" | "ar";
  theme: ThemePreference;
  notifications: {
    appointmentReminders: boolean;
    securityAlerts: boolean;
    marketingEmail: boolean;
  };
  version: number;
  updatedAt: string | null;
};
type ViewState = "loading" | "signed-out" | "ready" | "unavailable";

export function AccountPreferencesEditor() {
  const { setAppearance } = useDemo();
  const [state, setState] = useState<ViewState>("loading");
  const [draft, setDraft] = useState<PersonalPreferences | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  const load = useCallback(
    async (signal?: AbortSignal) => {
      setState("loading");
      try {
        const response = await fetch("/api/account/preferences", {
          credentials: "same-origin",
          cache: "no-store",
          signal: signal ?? null,
        });
        if (signal?.aborted) return;
        if (response.status === 401) {
          setDraft(null);
          setAppearance("system");
          setState("signed-out");
          return;
        }
        const value = (await response.json().catch(() => null)) as PersonalPreferences | null;
        if (!response.ok || !value || !value.notifications) throw new Error();
        setDraft(value);
        setAppearance(value.theme);
        setError("");
        setState("ready");
      } catch {
        if (signal?.aborted) return;
        setDraft(null);
        setState("unavailable");
      }
    },
    [setAppearance],
  );

  useEffect(() => {
    const controller = new AbortController();
    const onSessionChange = () => {
      const cookie = document.cookie.match(/(?:^|;\s*)bookslot-theme=(system|light|dark)(?:;|$)/);
      setAppearance(themePreference(cookie?.[1] ?? null));
      void load();
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === "bookslot-session-event") onSessionChange();
    };
    void load(controller.signal);
    window.addEventListener("bookslot:session-changed", onSessionChange);
    window.addEventListener("storage", onStorage);
    return () => {
      controller.abort();
      window.removeEventListener("bookslot:session-changed", onSessionChange);
      window.removeEventListener("storage", onStorage);
    };
  }, [load, setAppearance]);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!draft || busy) return;
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const response = await fetch("/api/account/preferences", {
        method: "PUT",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expectedVersion: draft.version,
          locale: draft.locale,
          theme: draft.theme,
          notifications: draft.notifications,
        }),
      });
      const value = (await response.json().catch(() => null)) as PersonalPreferences | null;
      if (response.status === 409)
        throw new Error("Preferences changed in another session. Reload them and try again.");
      if (!response.ok || !value) throw new Error("Account preferences could not be saved.");
      setDraft(value);
      setMessage("Your account preferences were saved.");
    } catch (saveError) {
      setError(
        saveError instanceof Error ? saveError.message : "Account preferences could not be saved.",
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="settings-panel" aria-live="polite">
      <h3>Your account preferences</h3>
      <p className="muted">
        These settings belong to your sign-in account. They are separate from business branding and
        booking rules.
      </p>
      {state === "loading" && <p className="muted">Loading your personal preferences…</p>}
      {state === "signed-out" && (
        <p className="muted">
          Sign in with a verified email to load preferences saved to your account.
        </p>
      )}
      {state === "unavailable" && (
        <p className="error" role="alert">
          Account preferences are unavailable.
        </p>
      )}
      {state === "ready" && draft && (
        <form onSubmit={(event) => void save(event)} noValidate>
          <Field label="Preferred language">
            <select
              value={draft.locale}
              disabled={busy}
              onChange={(event) =>
                setDraft({ ...draft, locale: event.target.value as PersonalPreferences["locale"] })
              }
            >
              <option value="en">English</option>
              <option value="fr">Français</option>
              <option value="ar">العربية</option>
            </select>
          </Field>
          <Field label="Personal theme">
            <select
              value={draft.theme}
              disabled={busy}
              onChange={(event) => {
                const theme = event.target.value as ThemePreference;
                setDraft({ ...draft, theme });
                setAppearance(theme);
              }}
            >
              <option value="system">Use device setting</option>
              <option value="light">Light</option>
              <option value="dark">Dark</option>
            </select>
          </Field>
          <Toggle
            label="Appointment reminder preferences"
            checked={draft.notifications.appointmentReminders}
            onChange={(appointmentReminders) =>
              setDraft({
                ...draft,
                notifications: { ...draft.notifications, appointmentReminders },
              })
            }
          />
          <Toggle
            label="Account security notifications"
            checked={draft.notifications.securityAlerts}
            onChange={(securityAlerts) =>
              setDraft({
                ...draft,
                notifications: { ...draft.notifications, securityAlerts },
              })
            }
          />
          <Toggle
            label="Product email updates"
            checked={draft.notifications.marketingEmail}
            onChange={(marketingEmail) =>
              setDraft({
                ...draft,
                notifications: { ...draft.notifications, marketingEmail },
              })
            }
          />
          <p className="muted">
            Notification choices are saved, but external delivery is disabled until a provider is
            approved. Language selection is stored; translations are not complete yet.
          </p>
          <p className="muted">Profile images use safe initials. Image uploads are disabled.</p>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          {message && <p role="status">{message}</p>}
          <button className="button primary" type="submit" disabled={busy}>
            {busy ? "Saving…" : "Save personal preferences"}
          </button>
        </form>
      )}
    </section>
  );
}
