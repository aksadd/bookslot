import { useEffect, useRef, useState, type FormEvent } from "react";
import { boundedFetch } from "@/lib/bookslot/public-client";
import { Field } from "./ui";
import { AccountSecurityHistory } from "./account-security-history";

export function AccountSecurityEditor({
  name,
  onNameSaved,
  onSessionChanged,
}: {
  name: string;
  onNameSaved: (name: string) => void;
  onSessionChanged: () => Promise<void> | void;
}) {
  const [mode, setMode] = useState<"name" | "password" | null>(null),
    [draft, setDraft] = useState(name),
    [expected, setExpected] = useState(name);
  const [current, setCurrent] = useState(""),
    [next, setNext] = useState(""),
    [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const running = useRef(false),
    mounted = useRef(true),
    active = useRef<AbortController | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      active.current?.abort();
    };
  }, []);
  function resetSecrets() {
    setCurrent("");
    setNext("");
    setConfirmation("");
  }
  function open(value: "name" | "password" | null) {
    if (running.current) return;
    resetSecrets();
    setMode(value);
    setDraft(name);
    setExpected(name);
    setError("");
    setNotice("");
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (running.current || !mode) return;
    if (
      current.length < 12 ||
      current.length > 128 ||
      !current.trim() ||
      (mode === "password" &&
        (next.length < 12 || next.length > 128 || !next.trim() || next !== confirmation))
    ) {
      setError("Check the password fields. Use 12–128 characters; the new passwords must match.");
      return;
    }
    if (mode === "name" && (!draft.trim() || draft.length > 200)) {
      setError("Enter a name using 1–200 characters.");
      return;
    }
    const changing = mode === "password",
      body = changing
        ? { currentPassword: current, newPassword: next }
        : { currentPassword: current, name: draft, expectedName: expected };
    const controller = new AbortController();
    active.current = controller;
    running.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    resetSecrets();
    try {
      const response = await boundedFetch(
        changing ? "/api/account/password/change" : "/api/account/profile/name",
        body,
        controller.signal,
      );
      if (controller.signal.aborted || !mounted.current) return;
      if (!response.ok) {
        if (response.status === 401) {
          window.dispatchEvent(new window.Event("bookslot:session-changed"));
          throw new Error("Your session expired. Sign in again.");
        }
        throw new Error(
          response.status === 403
            ? "The current password was not accepted. Check it before retrying."
            : response.status === 409
              ? "Your account changed in another session. Refresh and review it before retrying."
              : response.status === 429
                ? "Too many attempts. Please wait before trying again."
                : "The account change could not be confirmed. Refresh your account or try signing in with the new password before starting another change.",
        );
      }
      const result: unknown = await response.json();
      if (!result || typeof result !== "object" || !("status" in result) || result.status !== true)
        throw new Error(
          "The account change could not be confirmed. Refresh your account before retrying.",
        );
      if (changing) {
        if (!("sessionChanged" in result) || result.sessionChanged !== true)
          throw new Error(
            "The password change could not be confirmed. Try signing in before starting another change.",
          );
        setMode(null);
        await onSessionChanged();
      } else {
        if (!("name" in result) || typeof result.name !== "string")
          throw new Error("The profile change could not be confirmed. Refresh your account.");
        onNameSaved(result.name);
        setMode(null);
        setNotice("Account name saved.");
      }
    } catch (failure) {
      if (mounted.current && !controller.signal.aborted)
        setError(
          failure instanceof Error
            ? failure.message
            : "The account change could not be confirmed. Refresh before retrying.",
        );
    } finally {
      running.current = false;
      if (mounted.current && !controller.signal.aborted) setBusy(false);
    }
  }
  return (
    <section className="settings-stack" aria-label="Account security">
      {notice && <p role="status">{notice}</p>}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {!mode ? (
        <div>
          <button className="button" onClick={() => open("name")}>
            Edit account name
          </button>
          <button className="button" onClick={() => open("password")}>
            Change password
          </button>
        </div>
      ) : (
        <form onSubmit={submit}>
          <h3>{mode === "name" ? "Edit account name" : "Change password"}</h3>
          {mode === "name" && (
            <Field label="Account name">
              <input
                autoComplete="name"
                required
                maxLength={200}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                disabled={busy}
              />
            </Field>
          )}
          <Field label="Current account password">
            <input
              type="password"
              autoComplete="current-password"
              required
              minLength={12}
              maxLength={128}
              value={current}
              onChange={(event) => setCurrent(event.target.value)}
              disabled={busy}
            />
          </Field>
          {mode === "password" && (
            <>
              <Field label="New account password">
                <input
                  type="password"
                  autoComplete="new-password"
                  required
                  minLength={12}
                  maxLength={128}
                  value={next}
                  onChange={(event) => setNext(event.target.value)}
                  disabled={busy}
                />
              </Field>
              <Field label="Confirm new account password">
                <input
                  type="password"
                  autoComplete="new-password"
                  required
                  minLength={12}
                  maxLength={128}
                  value={confirmation}
                  onChange={(event) => setConfirmation(event.target.value)}
                  disabled={busy}
                />
              </Field>
              <p className="muted">
                Other sessions will be signed out. Your password spaces are preserved.
              </p>
            </>
          )}
          <button className="button primary" type="submit" disabled={busy}>
            {busy ? "Saving account…" : "Save account change"}
          </button>
          <button className="button" type="button" disabled={busy} onClick={() => open(null)}>
            Cancel account change
          </button>
        </form>
      )}
      <AccountSecurityHistory />
    </section>
  );
}
