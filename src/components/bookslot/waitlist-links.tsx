import { useEffect, useRef, useState } from "react";
import { Check, Clock3 } from "lucide-react";
import { publicRequest, RequestError } from "@/lib/bookslot/public-client";

type Capability = { workspaceId: string; offerId?: string; entryId?: string; token: string };
type OfferView = {
  state: string;
  expiresAt: number;
  date: string;
  time: string;
  timezone: string;
  duration: number;
  service: string;
};

function takeCapability(kind: "verify" | "offer"): Capability | null {
  const values = new URLSearchParams(window.location.hash.slice(1));
  const workspaceId = values.get("workspace") || "";
  const token = values.get("token") || "";
  const resource = values.get(kind === "verify" ? "entry" : "offer") || "";
  window.history.replaceState(
    window.history.state,
    "",
    window.location.pathname + window.location.search,
  );
  if (
    !/^[0-9a-f-]{36}$/i.test(workspaceId) ||
    !/^[0-9a-f-]{36}$/i.test(resource) ||
    !/^[A-Za-z0-9_-]{43}$/.test(token)
  )
    return null;
  return {
    workspaceId,
    token,
    ...(kind === "verify" ? { entryId: resource } : { offerId: resource }),
  };
}

export function WaitlistVerificationPage() {
  const [message, setMessage] = useState("Checking this contact link…");
  const [success, setSuccess] = useState(false);
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const capability = takeCapability("verify");
    if (!capability?.entryId) {
      setMessage("This verification link is unavailable. Ask the business for a new link.");
      return;
    }
    const controller = new AbortController();
    void publicRequest<{ verified: boolean; expired?: boolean }>(
      "/api/public/waitlist/verify",
      capability,
      controller.signal,
    )
      .then((result) => {
        setSuccess(result.verified);
        setMessage(
          result.verified
            ? "Contact verified. You can close this page."
            : "This verification link has expired. Ask the business for a new one.",
        );
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        setMessage(
          error instanceof RequestError && error.status === 0
            ? "The verification result is unknown. Ask the business to check the waitlist before requesting another link."
            : "This verification link is unavailable or expired. Ask the business for a new link.",
        );
      });
    return () => controller.abort();
  }, []);
  return <LinkCard title="Verify waitlist contact" message={message} success={success} />;
}

export function WaitlistOfferPage() {
  const [capability, setCapability] = useState<Capability | null>(null);
  const [offer, setOffer] = useState<OfferView | null>(null);
  const [message, setMessage] = useState("Checking this offer…");
  const [busy, setBusy] = useState(false);
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const value = takeCapability("offer");
    if (!value?.offerId) {
      setMessage("This offer link is unavailable. Contact the business for help.");
      return;
    }
    setCapability(value);
    const controller = new AbortController();
    void publicRequest<OfferView>(
      "/api/public/waitlist/offer",
      { ...value, action: "read" },
      controller.signal,
    )
      .then((result) => {
        setOffer(result);
        setMessage("This released time is reserved for you until the offer expires.");
      })
      .catch(() => setMessage("This offer is no longer available or has expired."));
    return () => controller.abort();
  }, []);
  async function respond(action: "accept" | "decline") {
    if (!capability || busy) return;
    setBusy(true);
    try {
      const result = await publicRequest<{ state: string }>("/api/public/waitlist/offer", {
        ...capability,
        action,
      });
      setOffer(null);
      setMessage(
        result.state === "accepted"
          ? "Offer accepted. Your appointment is confirmed."
          : result.state === "declined"
            ? "Offer declined. The time is available again."
            : "This offer is no longer available.",
      );
    } catch (error) {
      setMessage(
        error instanceof RequestError && error.status === 0
          ? "The result is unknown. Reload this page to check the offer status."
          : "This offer could not be completed. It may have expired or been accepted already.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="panel" aria-labelledby="waitlist-offer-title">
      <h1 id="waitlist-offer-title">Slot Rescue offer</h1>
      <p role="status">{message}</p>
      {offer && (
        <div className="mt-4">
          <p>
            <strong>{offer.service}</strong> · {offer.duration} minutes
          </p>
          <p>
            {offer.date} at {offer.time} ({offer.timezone})
          </p>
          <p className="muted">
            <Clock3 size={14} aria-hidden="true" /> Offer expires{" "}
            {new Date(offer.expiresAt).toLocaleString()}.
          </p>
          <div className="flex gap-2 mt-4">
            <button
              className="button primary"
              disabled={busy}
              onClick={() => void respond("accept")}
            >
              <Check size={16} /> Accept offer
            </button>
            <button className="button" disabled={busy} onClick={() => void respond("decline")}>
              Decline
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

function LinkCard({
  title,
  message,
  success,
}: {
  title: string;
  message: string;
  success: boolean;
}) {
  return (
    <section className="panel" aria-labelledby="waitlist-link-title">
      <h1 id="waitlist-link-title">{title}</h1>
      <p role="status" className={success ? "text-foreground" : "muted"}>
        {message}
      </p>
    </section>
  );
}
