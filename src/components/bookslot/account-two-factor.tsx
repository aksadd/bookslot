import { useEffect, useRef, useState, type FormEvent } from "react";
import { boundedFetch } from "@/lib/bookslot/public-client";
import { Field } from "./ui";

type FactorSetup = { totpURI: string; backupCodes: string[] };

async function post<T>(path: string, body: unknown, signal: AbortSignal): Promise<T> {
  const response = await boundedFetch(path, body, signal);
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok)
    throw new Error(
      response.status === 401
        ? "Your session expired. Sign in again."
        : response.status === 429
          ? "Too many attempts. Please wait before retrying."
          : "The two-factor change could not be confirmed. Check your password or code and retry.",
    );
  if (!payload || typeof payload !== "object")
    throw new Error("The two-factor change could not be confirmed. Refresh your account.");
  return payload as T;
}

export function AccountTwoFactor({
  enabled,
  onChanged,
}: {
  enabled: boolean;
  onChanged: () => Promise<void> | void;
}) {
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [setup, setSetup] = useState<FactorSetup | null>(null);
  const [newCodes, setNewCodes] = useState<string[] | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);
  const running = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      active.current?.abort();
    };
  }, []);

  async function perform(action: (signal: AbortSignal) => Promise<void>) {
    if (running.current) return;
    const controller = new AbortController();
    active.current = controller;
    running.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action(controller.signal);
    } catch (failure) {
      if (mounted.current && !controller.signal.aborted)
        setError(failure instanceof Error ? failure.message : "The two-factor request failed.");
    } finally {
      running.current = false;
      if (mounted.current && !controller.signal.aborted) setBusy(false);
    }
  }

  async function begin(event: FormEvent) {
    event.preventDefault();
    if (password.length < 12 || password.length > 128 || !password.trim()) {
      setError("Enter your current password to begin setup.");
      return;
    }
    const current = password;
    setPassword("");
    await perform(async (signal) => {
      const result = await post<{ method?: string; totpURI?: string; backupCodes?: string[] }>(
        "/api/auth/two-factor/enable",
        { password: current },
        signal,
      );
      if (
        result.method !== "totp" ||
        typeof result.totpURI !== "string" ||
        !Array.isArray(result.backupCodes) ||
        result.backupCodes.some((value) => typeof value !== "string")
      )
        throw new Error("Authenticator setup could not be confirmed. Retry from account security.");
      const uri = new URL(result.totpURI);
      const secret = uri.searchParams.get("secret");
      if (uri.protocol !== "otpauth:" || !secret || !/^[A-Z2-7]+=*$/i.test(secret))
        throw new Error("Authenticator setup returned an invalid key. Restart setup.");
      setSetup({ totpURI: result.totpURI, backupCodes: result.backupCodes });
      setCode("");
      setNotice("Add this key to your authenticator, then enter its current six-digit code.");
    });
  }

  async function verify(event: FormEvent) {
    event.preventDefault();
    if (!/^\d{6}$/.test(code)) {
      setError("Enter the current six-digit authenticator code.");
      return;
    }
    const value = code;
    setCode("");
    await perform(async (signal) => {
      await post("/api/auth/two-factor/verify-totp", { code: value }, signal);
      await onChanged();
      setSetup(null);
      setNewCodes(setup?.backupCodes ?? null);
      setNotice("Two-factor sign-in is enabled. Save these recovery codes somewhere private.");
    });
  }

  async function regenerate(event: FormEvent) {
    event.preventDefault();
    const current = password;
    setPassword("");
    await perform(async (signal) => {
      const result = await post<{ status?: boolean; backupCodes?: string[] }>(
        "/api/auth/two-factor/generate-backup-codes",
        { password: current },
        signal,
      );
      if (
        result.status !== true ||
        !Array.isArray(result.backupCodes) ||
        result.backupCodes.some((value) => typeof value !== "string")
      )
        throw new Error("Recovery codes could not be confirmed. Refresh your account.");
      setNewCodes(result.backupCodes);
      setNotice("Previous recovery codes are no longer valid. Save the replacement codes now.");
    });
  }

  async function disable(event: FormEvent) {
    event.preventDefault();
    const current = password;
    setPassword("");
    await perform(async (signal) => {
      await post("/api/auth/two-factor/disable", { password: current }, signal);
      await onChanged();
      setSetup(null);
      setNewCodes(null);
      setNotice("Two-factor sign-in was disabled.");
    });
  }

  return (
    <section className="settings-stack" aria-label="Two-factor authentication">
      <h3>Two-factor authentication</h3>
      <p className="muted">
        {enabled
          ? "Authenticator verification is required at sign-in. Recovery codes work once each."
          : "Add an authenticator app as a second sign-in check. Enrollment stays inactive until a code verifies."}
      </p>
      {notice && <p role="status">{notice}</p>}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {setup && !enabled && (
        <form onSubmit={verify}>
          <Field label="Authenticator setup key">
            <code className="inset-panel">{new URL(setup.totpURI).searchParams.get("secret")}</code>
          </Field>
          <p className="muted">Recovery codes are shown only during this setup.</p>
          <ul aria-label="One-time recovery codes">
            {setup.backupCodes.map((value) => (
              <li key={value}>
                <code>{value}</code>
              </li>
            ))}
          </ul>
          <Field label="Current authenticator code">
            <input
              autoComplete="one-time-code"
              inputMode="numeric"
              pattern="[0-9]{6}"
              required
              value={code}
              onChange={(event) => setCode(event.target.value)}
              disabled={busy}
            />
          </Field>
          <button className="button primary" disabled={busy}>
            {busy ? "Verifying…" : "Verify and enable"}
          </button>
          <button
            className="button"
            type="button"
            disabled={busy}
            onClick={() => {
              setSetup(null);
              setCode("");
              setError("");
              setNotice("");
            }}
          >
            Cancel setup
          </button>
        </form>
      )}
      {newCodes && (
        <div className="inset-panel">
          <strong>Save these recovery codes now</strong>
          <ul aria-label="New one-time recovery codes">
            {newCodes.map((value) => (
              <li key={value}>
                <code>{value}</code>
              </li>
            ))}
          </ul>
          <button className="button" type="button" onClick={() => setNewCodes(null)}>
            I saved these codes
          </button>
        </div>
      )}
      {!setup && (!enabled || !newCodes) && (
        <form onSubmit={enabled ? regenerate : begin}>
          <Field label="Current account password">
            <input
              type="password"
              autoComplete="current-password"
              required
              minLength={12}
              maxLength={128}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              disabled={busy}
            />
          </Field>
          <button className="button primary" disabled={busy}>
            {busy ? "Working…" : enabled ? "Replace recovery codes" : "Set up authenticator"}
          </button>
          {enabled && (
            <button
              className="button"
              type="button"
              disabled={busy}
              onClick={() => void perform((signal) => disableWithPassword(signal))}
            >
              Disable two-factor sign-in
            </button>
          )}
        </form>
      )}
    </section>
  );

  async function disableWithPassword(signal: AbortSignal) {
    const current = password;
    setPassword("");
    if (current.length < 12 || current.length > 128 || !current.trim())
      throw new Error("Enter your current password before disabling two-factor sign-in.");
    await post("/api/auth/two-factor/disable", { password: current }, signal);
    await onChanged();
    setSetup(null);
    setNewCodes(null);
    setNotice("Two-factor sign-in was disabled.");
  }
}
