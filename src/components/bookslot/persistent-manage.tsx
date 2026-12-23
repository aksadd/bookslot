import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import {
  defaultPreferences,
  formatDate,
  formatTime,
  type Preferences,
  type Service,
  type Slot,
} from "@/lib/bookslot";
import { publicRequest, RequestError } from "@/lib/bookslot/public-client";
import { brandStyle, themeClass } from "./booking";
import { ThemeBoundary, useDeviceDark } from "@/components/theme-boundary";
import { Brand, LoadingScreen, StatusBadge } from "./ui";
import { SlotPicker } from "./slot-picker";
import type { Status } from "@/lib/bookslot";

type RecordSummary = {
  id: string;
  version: number;
  date: string;
  time: string;
  timezone: string;
  startsAt: number;
  duration: number;
  service: string;
  staff: string;
  status: Status;
};
type Managed = {
  business: string;
  appointment: RecordSummary;
  preferences: Partial<Preferences>;
  actions: string[];
  changeTimezone: string;
  cancellationHours: number;
};
type Change = {
  action: "cancel" | "reschedule" | "reconfirm";
  operationId: string;
  expectedVersion: number;
  date?: string;
  time?: string;
};
const randomSession = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
};
const summary = (a: RecordSummary) =>
  `${formatDate(a.date, "long")} at ${formatTime(a.time)} (${a.timezone})`;
/** A capability grants one appointment only. No contact lookup, browser persistence or demo fallback. */
export function PersistentManage({ id }: { id: string }) {
  const [data, setData] = useState<Managed | null>(null),
    [error, setError] = useState(""),
    [loading, setLoading] = useState(true),
    [retry, setRetry] = useState(0),
    [saving, setSaving] = useState(false),
    [uncertain, setUncertain] = useState(false),
    [success, setSuccess] = useState<{
      oldAppointment: RecordSummary;
      appointment: RecordSummary;
    } | null>(null);
  const [pick, setPick] = useState({ date: "", time: "" }),
    [changing, setChanging] = useState(false),
    [cancelling, setCancelling] = useState(false);
  const capability = useRef<string | null>(null),
    session = useRef(""),
    expires = useRef(0),
    pending = useRef<Change | null>(null),
    busy = useRef(false),
    active = useRef<AbortController | null>(null);
  const deviceDark = useDeviceDark();
  useEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    if (capability.current === null) {
      const fragment = new URLSearchParams(window.location.hash.slice(1));
      capability.current = fragment.get("cap") || "";
      window.history.replaceState(
        window.history.state,
        "",
        window.location.pathname + window.location.search,
      );
    }
    setData(null);
    setError("");
    setLoading(true);
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id) ||
      !/^[A-Za-z0-9_-]{43}$/.test(capability.current || "")
    ) {
      setError("This appointment link is unavailable. Please contact the business.");
      setLoading(false);
      return () => controller.abort();
    }
    if (!session.current) session.current = randomSession();
    const load = async () => {
      const exchanged = await publicRequest<{ session: string; expiresAt: string }>(
        `/api/public/${encodeURIComponent(id)}/manage/exchange`,
        { capability: capability.current, session: session.current },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      session.current = exchanged.session;
      expires.current = Date.parse(exchanged.expiresAt);
      const value = await publicRequest<Managed>(
        `/api/public/${encodeURIComponent(id)}/manage/read`,
        {},
        controller.signal,
        { authorization: `Bearer ${session.current}` },
      );
      if (!controller.signal.aborted) setData(value);
    };
    void load()
      .catch((failure) => {
        if (!controller.signal.aborted)
          setError(failure instanceof Error ? failure.message : "Appointment unavailable.");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [id, retry]);
  useEffect(() => {
    if (!data || !expires.current) return;
    const timer = setTimeout(
      () => {
        active.current?.abort();
        setData(null);
        setError("This appointment session expired. Please contact the business for a new link.");
        session.current = "";
        pending.current = null;
        setUncertain(false);
        setSaving(false);
        busy.current = false;
      },
      Math.max(0, expires.current - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [data]);
  useEffect(() => () => active.current?.abort(), []);
  const availability = useCallback(
    async (month: string, signal?: AbortSignal) => {
      return (
        await publicRequest<{ days: Record<string, Slot[]> }>(
          `/api/public/${encodeURIComponent(id)}/manage/availability`,
          { month },
          signal,
          { authorization: `Bearer ${session.current}` },
        )
      ).days;
    },
    [id],
  );
  const remote = useMemo(
    () => ({
      key: id,
      timezone: data?.changeTimezone || "UTC",
      advance: data?.preferences.advance ?? 0,
      load: availability,
    }),
    [id, data?.changeTimezone, data?.preferences.advance, availability],
  );
  async function submit(action: "cancel" | "reschedule" | "reconfirm") {
    if (busy.current || !data) return;
    const change = pending.current || {
      action,
      operationId: crypto.randomUUID(),
      expectedVersion: data.appointment.version,
      ...(action === "reschedule" ? pick : {}),
    };
    pending.current = change;
    busy.current = true;
    setSaving(true);
    setError("");
    setUncertain(false);
    const controller = new AbortController();
    active.current = controller;
    try {
      const result = await publicRequest<{
        oldAppointment: RecordSummary;
        appointment: RecordSummary;
      }>(`/api/public/${encodeURIComponent(id)}/manage/change`, change, controller.signal, {
        authorization: `Bearer ${session.current}`,
      });
      if (controller.signal.aborted) return;
      setSuccess(result);
      setData(null);
      pending.current = null;
      session.current = "";
      capability.current = "";
    } catch (failure) {
      if (controller.signal.aborted) return;
      const unknown =
        failure instanceof RequestError && (failure.status === 0 || failure.status >= 500);
      setUncertain(unknown);
      if (!unknown) pending.current = null;
      setError(
        unknown
          ? "The result is unknown. Check or retry this same change before doing anything else."
          : failure instanceof Error
            ? failure.message
            : "Change unavailable.",
      );
    } finally {
      if (!controller.signal.aborted) {
        busy.current = false;
        setSaving(false);
      }
    }
  }
  const prefs = { ...defaultPreferences, ...data?.preferences };
  const service: Service = {
    name: data?.appointment.service || "",
    duration: data?.appointment.duration || 30,
    price: 0,
    description: "",
    location: "",
    capacity: 1,
    buffer: 0,
    enabled: true,
  };
  return (
    <ThemeBoundary className={themeClass(prefs, deviceDark)} style={brandStyle(prefs)}>
      <div className="booking-root">
        <header className="public-header">
          <Link to="/welcome" aria-label="Bookslot home">
            <Brand />
          </Link>
          {data && <span className="public-header-business">{data.business}</span>}
        </header>
        <main className="manage-main">
          <h1>My appointment</h1>
          {loading && <LoadingScreen label="Opening your private appointment…" />}
          {error && (
            <div className="inset-panel" role="alert">
              <p>{error}</p>
              {!data && !success && (
                <button
                  className="button"
                  disabled={loading}
                  onClick={() => setRetry((value) => value + 1)}
                >
                  Retry link
                </button>
              )}
            </div>
          )}
          {success && (
            <section className="panel manage-card" role="status">
              <h2>
                {success.appointment.status === "Cancelled"
                  ? "Appointment cancelled"
                  : success.oldAppointment.status === "Awaiting reconfirmation" &&
                      success.appointment.status === "Confirmed"
                    ? "Appointment reconfirmed"
                    : "Appointment rescheduled"}
              </h2>
              <p>Previously: {summary(success.oldAppointment)}</p>
              <p>
                Confirmed: {summary(success.appointment)} · {success.appointment.status}
              </p>
              <p>Your change has been saved by the business.</p>
            </section>
          )}
          {data && (
            <section className="panel manage-card">
              <h2>{data.appointment.service}</h2>
              <p>{summary(data.appointment)}</p>
              <p>
                {data.appointment.duration} minutes with {data.appointment.staff}
              </p>
              <StatusBadge status={data.appointment.status} />
              <p className="muted">
                Online changes close {data.cancellationHours} hours before this appointment. This
                private session lasts up to 15 minutes.
              </p>
              {saving && <p role="status">Saving your change…</p>}
              {uncertain ? (
                <button
                  className="button primary"
                  disabled={saving}
                  onClick={() => void submit(pending.current?.action || "cancel")}
                >
                  Check or retry original change
                </button>
              ) : (
                <>
                  {data.actions.includes("reconfirm") && (
                    <button
                      className="button primary"
                      disabled={saving || data.appointment.status !== "Awaiting reconfirmation"}
                      onClick={() => void submit("reconfirm")}
                    >
                      Confirm I’m coming
                    </button>
                  )}
                  <div className="dialog-actions">
                    {data.actions.includes("reschedule") && (
                      <button
                        className="button"
                        disabled={saving}
                        onClick={() => {
                          setChanging((value) => !value);
                          setCancelling(false);
                        }}
                      >
                        Choose a new time
                      </button>
                    )}
                    {data.actions.includes("cancel") && (
                      <button
                        className="button danger"
                        disabled={saving}
                        onClick={() => {
                          setCancelling((value) => !value);
                          setChanging(false);
                        }}
                      >
                        Cancel appointment
                      </button>
                    )}
                  </div>
                  {changing && (
                    <div>
                      <p>Current: {summary(data.appointment)}</p>
                      <p>New times are shown in {data.changeTimezone}.</p>
                      <SlotPicker
                        service={service}
                        staffName={data.appointment.staff}
                        date={pick.date}
                        time={pick.time}
                        onChange={setPick}
                        audience="customer"
                        remote={remote}
                      />
                      {pick.date && pick.time && (
                        <p>
                          New: {formatDate(pick.date, "long")} at {formatTime(pick.time)} (
                          {data.changeTimezone})
                        </p>
                      )}
                      <button
                        className="button primary"
                        disabled={saving || !pick.date || !pick.time}
                        onClick={() => void submit("reschedule")}
                      >
                        Confirm new time
                      </button>
                    </div>
                  )}
                  {cancelling && (
                    <div>
                      <p>
                        Cancel {data.appointment.service} on {summary(data.appointment)}?
                      </p>
                      <button
                        className="button danger"
                        disabled={saving}
                        onClick={() => void submit("cancel")}
                      >
                        Confirm cancellation
                      </button>
                    </div>
                  )}
                </>
              )}
            </section>
          )}
        </main>
      </div>
    </ThemeBoundary>
  );
}
