import { useEffect, useRef, useState } from "react";
import { publicRequest, RequestError } from "@/lib/bookslot/public-client";
import { Field } from "./ui";
export function AccountLinkFlow({
  onActive,
  onReset,
}: {
  onActive: (active: boolean) => void;
  onReset: () => void;
}) {
  const [token, setToken] = useState(""),
    [verificationToken, setVerificationToken] = useState(""),
    [email, setEmail] = useState(""),
    [password, setPassword] = useState(""),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState(""),
    [error, setError] = useState("");
  const active = useRef<AbortController | null>(null),
    performing = useRef(false),
    initial = useRef<{ verify: string | null; reset: string | null } | null>(null);
  useEffect(() => {
    if (!initial.current) {
      const fragment = new URLSearchParams(window.location.hash.slice(1));
      initial.current = { verify: fragment.get("verify"), reset: fragment.get("reset") };
      if (initial.current.verify || initial.current.reset)
        window.history.replaceState(
          window.history.state,
          "",
          window.location.pathname + window.location.search,
        );
    }
    const { verify: verification, reset } = initial.current;
    if (!verification && !reset) return;
    const value = verification || reset || "";
    if (
      (verification && reset) ||
      value.length < 16 ||
      value.length > 4096 ||
      !/^[A-Za-z0-9_.-]+$/.test(value) ||
      (verification && !/^[A-Za-z0-9_-]{43}$/.test(verification))
    ) {
      setError("This account link is unavailable. Request a new one.");
      return;
    }
    if (reset) {
      setToken(reset);
      onActive(true);
      return;
    }
    setVerificationToken(verification!);
    onActive(true);
  }, [onActive]);
  useEffect(() => () => active.current?.abort(), []);
  async function verifyEmail() {
    if (performing.current) return;
    performing.current = true;
    setBusy(true);
    setError("");
    const controller = new AbortController();
    active.current = controller;
    try {
      await publicRequest(
        "/api/account/verify-email",
        { email, token: verificationToken },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setVerificationToken("");
      setEmail("");
      initial.current = { verify: null, reset: null };
      setNotice("Email verified. Sign in to continue.");
      onActive(false);
    } catch (failure) {
      if (!controller.signal.aborted)
        setError(
          failure instanceof RequestError && (failure.status === 0 || failure.status >= 500)
            ? "The verification result is unknown. Try signing in; if verification is still required, request a new email."
            : "This verification link or email is unavailable. Request a new verification email.",
        );
    } finally {
      if (!controller.signal.aborted) {
        performing.current = false;
        setBusy(false);
      }
    }
  }
  async function resetPassword() {
    if (performing.current) return;
    performing.current = true;
    setBusy(true);
    setError("");
    const controller = new AbortController();
    active.current = controller;
    try {
      await publicRequest(
        "/api/auth/reset-password",
        { token, newPassword: password },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setToken("");
      initial.current = { verify: null, reset: null };
      setPassword("");
      setNotice("Password updated. Sign in with your new password.");
      onReset();
      onActive(false);
    } catch (failure) {
      if (controller.signal.aborted) return;
      setError(
        failure instanceof RequestError && (failure.status === 0 || failure.status >= 500)
          ? "The reset result is unknown. Try signing in with your intended new password, or request a new recovery email."
          : "This recovery link or password is unavailable. Request a new recovery email.",
      );
    } finally {
      if (!controller.signal.aborted) {
        performing.current = false;
        setBusy(false);
      }
    }
  }
  return (
    <>
      {busy && <p role="status">Checking your account request…</p>}
      {notice && (
        <p className="inset-panel" role="status">
          {notice}
        </p>
      )}
      {error && (
        <p className="inset-panel" role="alert">
          {error}
        </p>
      )}
      {verificationToken && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void verifyEmail();
          }}
        >
          <h3>Verify your email</h3>
          <p>Confirm the registered email address that received this link.</p>
          <Field label="Registered email">
            <input
              type="email"
              autoComplete="username"
              required
              maxLength={320}
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </Field>
          <button className="button primary" disabled={busy}>
            Verify email
          </button>
          <button
            className="text-button"
            type="button"
            disabled={busy}
            onClick={() => {
              setVerificationToken("");
              setEmail("");
              initial.current = { verify: null, reset: null };
              onActive(false);
            }}
          >
            Return to sign in
          </button>
        </form>
      )}
      {token && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void resetPassword();
          }}
        >
          <h3>Choose a new password</h3>
          <Field label="New password">
            <input
              type="password"
              autoComplete="new-password"
              minLength={12}
              maxLength={128}
              required
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </Field>
          <button className="button primary" disabled={busy}>
            Update password
          </button>
          <button
            className="text-button"
            type="button"
            disabled={busy}
            onClick={() => {
              setToken("");
              setPassword("");
              initial.current = { verify: null, reset: null };
              onActive(false);
            }}
          >
            Return to sign in
          </button>
        </form>
      )}
    </>
  );
}
