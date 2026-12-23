import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import {
  defaultPreferences,
  STORAGE_VERSION,
  zoned,
  initialsOf,
  type BookingInput,
  type DemoState,
  type Preferences,
  type Service,
  type Slot,
} from "@/lib/bookslot";
import { publicRequest, RequestError } from "@/lib/bookslot/public-client";
import { useDemo, WorkspaceDataProvider, type Demo } from "./provider";
import { LoadingScreen } from "./ui";

type Configuration = {
  id: string;
  name: string;
  preferences: Partial<Preferences>;
  services: (Partial<Service> & { id: string; name: string; duration: number; capacity: number })[];
  staff: { id: string; name: string }[];
};
type ServerSlot = Slot & { staffIds: string[] };
type Month = { days: Record<string, ServerSlot[]> };
type Receipt = { found: boolean; id?: string; status?: string };
const receiptKey = (id: string) => "bookslot:pending-receipt:" + id;
function saveReceipt(id: string, key: string) {
  try {
    window.sessionStorage.setItem(
      receiptKey(id),
      JSON.stringify({ key, expiresAt: Date.now() + 86400000 }),
    );
  } catch {
    /* browser persistence is optional */
  }
}
function clearReceipt(id: string) {
  try {
    window.sessionStorage.removeItem(receiptKey(id));
  } catch {
    /* Storage may be unavailable; server state remains authoritative. */
  }
}
function readReceipt(id: string): string | null {
  try {
    const data = JSON.parse(window.sessionStorage.getItem(receiptKey(id)) || "null");
    if (
      data &&
      typeof data.key === "string" &&
      /^[a-f0-9-]{36}$/i.test(data.key) &&
      data.expiresAt > Date.now()
    )
      return data.key;
    clearReceipt(id);
  } catch {
    /* Invalid or inaccessible receipts are treated as absent. */
  }
  return null;
}
type Command = {
  serviceId: string;
  staffId: string;
  date: string;
  time: string;
  name: string;
  email: string;
  phone: string;
  notes: string;
  idempotencyKey: string;
};
function snapshot(config: Configuration): DemoState {
  return {
    version: STORAGE_VERSION,
    seq: 0,
    business: config.name,
    industry: "",
    owner: "",
    onboarded: true,
    prefs: {
      ...defaultPreferences,
      ...config.preferences,
      address: config.preferences.address || "",
      contact: config.preferences.contact || "",
      phone: "",
      welcome: config.preferences.welcome || "",
      allowed: [],
      restricted: [],
      weekly: {},
      holidays: [],
      serviceOrder: config.services.map((service) => service.name),
    },
    services: config.services.map((service) => ({
      name: service.name,
      duration: service.duration,
      buffer: service.buffer || 0,
      price: service.price || 0,
      capacity: service.capacity,
      description: service.description || "",
      location: service.location || "In person",
      ...(service.reconfirmation ? { reconfirmation: service.reconfirmation } : {}),
      enabled: true,
      ...(service.staff ? { staff: service.staff } : {}),
    })),
    staff: config.staff.map((member) => ({
      name: member.name,
      role: "",
      color: "lavender",
      active: true,
      daysOff: [],
      timeOff: [],
    })),
    appointments: [],
    waitlist: [],
    offers: [],
    events: [],
    customers: {},
    reviewedFlags: {},
    activeCustomerId: null,
  };
}

/** The real Booking renderer gets a server-owned data boundary, never a demo fallback. */
export function PublicBookingProvider({ id, children }: { id: string; children: ReactNode }) {
  const base = useDemo();
  const [config, setConfig] = useState<Configuration | null>(null);
  const [state, setState] = useState<DemoState | null>(null);
  const [error, setError] = useState("");
  const [reference, setReference] = useState("");
  const [revision, setRevision] = useState(0);
  const [recovered, setRecovered] = useState<Receipt | null>(null);
  const [receiptError, setReceiptError] = useState(false);
  const [receiptChecking, setReceiptChecking] = useState(false);
  const inFlight = useRef(false);
  const latest = useRef(state);
  latest.current = state;
  const pending = useRef<{ fingerprint: string; command: Command } | null>(null);
  const months = useRef(new Map<string, Month>());
  useEffect(() => {
    const controller = new AbortController();
    setConfig(null);
    setState(null);
    setError("");
    setReference("");
    setRecovered(null);
    setReceiptError(false);
    setReceiptChecking(false);
    pending.current = null;
    months.current.clear();
    if (!/^[a-f0-9-]{36}$/i.test(id)) {
      setError("This booking link is invalid.");
      return () => controller.abort();
    }
    publicRequest<Configuration>(`/api/public/${id}/config`, undefined, controller.signal)
      .then(async (value) => {
        if (controller.signal.aborted) return;
        if (value.preferences.verification)
          throw new Error("Verified booking is unavailable until email verification is connected.");
        const key = readReceipt(id);
        if (key) {
          setReceiptChecking(true);
          try {
            const receipt = await publicRequest<Receipt>(
              `/api/public/${id}/booking-status`,
              { idempotencyKey: key },
              controller.signal,
            );
            if (!controller.signal.aborted) {
              if (receipt.found) setRecovered(receipt);
              else setReceiptError(true);
            }
          } catch {
            if (!controller.signal.aborted) setReceiptError(true);
          } finally {
            if (!controller.signal.aborted) setReceiptChecking(false);
          }
        }
        if (!controller.signal.aborted) {
          setConfig(value);
          setState(snapshot(value));
        }
      })
      .catch((failure) => {
        if (!controller.signal.aborted)
          setError(failure instanceof Error ? failure.message : "Booking page unavailable.");
      });
    return () => controller.abort();
  }, [id]);
  const availability = useCallback(
    async (serviceName: string, staffName: string, month: string, signal?: AbortSignal) => {
      if (!config) throw new Error("The business configuration is not loaded.");
      const service = config.services.find((item) => item.name === serviceName),
        staff = config.staff.find((item) => item.name === staffName);
      if (!service || (staffName && !staff))
        throw new Error("Choose an available service and specialist.");
      const query = new URLSearchParams({
        serviceId: service.id,
        month: month.slice(0, 7),
        ...(staff ? { staffId: staff.id } : {}),
      });
      const data = await publicRequest<Month>(
        `/api/public/${id}/availability?${query}`,
        undefined,
        signal,
      );
      months.current.set(`${serviceName}|${staffName}|${month.slice(0, 7)}`, data);
      return data.days;
    },
    [config, id],
  );
  const book = useCallback(
    async (input: BookingInput) => {
      const current = latest.current;
      if (!current || !config) throw new Error("Booking page unavailable.");
      if (inFlight.current)
        return { state: current, error: "This booking is already being submitted." };
      inFlight.current = true;
      try {
        const fingerprint = JSON.stringify([
          input.service,
          input.staff,
          input.date,
          input.time,
          input.name,
          input.email,
          input.phone || "",
          input.notes || "",
        ]);
        if (!pending.current || pending.current.fingerprint !== fingerprint) {
          const key = `${input.service}|${input.staff}|${input.date.slice(0, 7)}`;
          let data = months.current.get(key);
          if (!data) {
            await availability(input.service, input.staff, input.date.slice(0, 7));
            data = months.current.get(key);
          }
          const slot = data?.days[input.date]?.find((item) => item.time === input.time);
          const service = config.services.find((item) => item.name === input.service);
          if (!slot?.staffIds[0] || !service)
            throw new Error("That time is no longer available. Choose another time.");
          pending.current = {
            fingerprint,
            command: {
              serviceId: service.id,
              staffId: slot.staffIds[0],
              date: input.date,
              time: input.time,
              name: input.name,
              email: input.email.trim().toLowerCase(),
              phone: input.phone || "",
              notes: input.notes || "",
              idempotencyKey: crypto.randomUUID(),
            },
          };
        }
        const command = pending.current.command;
        saveReceipt(id, command.idempotencyKey);
        const result = await publicRequest<{ id: string; replayed: boolean }>(
          `/api/public/${id}/appointments`,
          command,
        );
        if (!/^[a-f0-9-]{36}$/i.test(result.id))
          throw new Error("The server returned an invalid booking response.");
        const staff = config.staff.find((member) => member.id === command.staffId)!;
        const appointment = {
          id: current.seq + 1,
          name: input.name.trim(),
          email: input.email.trim().toLowerCase(),
          initials: initialsOf(input.name),
          service: input.service,
          staff: staff.name,
          date: input.date,
          time: input.time,
          duration: current.services.find((service) => service.name === input.service)!.duration,
          status: "Confirmed" as const,
          color: "lavender",
          notes: input.notes || "",
          phone: input.phone || "",
          createdAt: Date.now(),
          source: "customer" as const,
          history: [
            {
              at: Date.now(),
              kind: "created" as const,
              text: "Appointment saved in PostgreSQL",
              actor: "customer" as const,
            },
          ],
        };
        const next = { ...current, seq: appointment.id, appointments: [appointment] };
        setState(next);
        setReference(result.id);
        months.current.clear();
        setRevision((value) => value + 1);
        return { state: next, id: appointment.id };
      } catch (failure) {
        // Only a definitive server rejection can discard the pending recovery key.
        if (
          failure instanceof RequestError &&
          failure.status === 409 &&
          failure.code === "CONFLICT" &&
          pending.current &&
          readReceipt(id) === pending.current.command.idempotencyKey
        ) {
          clearReceipt(id);
          pending.current = null;
        }
        months.current.clear();
        setRevision((value) => value + 1);
        return {
          state: current,
          error: failure instanceof Error ? failure.message : "Booking failed. Try again.",
        };
      } finally {
        inFlight.current = false;
      }
    },
    [config, id, availability],
  );
  if (error)
    return (
      <main className="booking-root theme-light">
        <section className="booking-card">
          <h1>Booking unavailable</h1>
          <p role="alert">{error}</p>
        </section>
      </main>
    );
  if (receiptChecking) return <LoadingScreen label="Checking your previous booking…" />;
  if (receiptError)
    return (
      <main className="booking-root theme-light">
        <section className="booking-card">
          <h1>Checking your booking</h1>
          <p role="alert">
            We couldn't verify your previous submission yet. Retry the check before making another
            booking. Only start over if you have confirmed that the previous submission did not
            succeed.
          </p>
          <button className="button primary" onClick={() => window.location.reload()}>
            Retry check
          </button>
          <button
            className="button"
            onClick={() => {
              if (
                window.confirm(
                  "Discard the previous booking check? A previous submission may still succeed.",
                )
              ) {
                clearReceipt(id);
                setReceiptError(false);
              }
            }}
          >
            Start over
          </button>
        </section>
      </main>
    );
  if (recovered?.found)
    return (
      <main className="booking-root theme-light">
        <section className="booking-card">
          <h1>Previous booking found</h1>
          <p>Your previous appointment was saved on the server.</p>
          <p>Status: {recovered.status}</p>
          <p>
            Reference: <strong>{recovered.id}</strong>
          </p>
          <button
            className="button primary"
            onClick={() => {
              clearReceipt(id);
              setRecovered(null);
            }}
          >
            Start a new booking
          </button>
        </section>
      </main>
    );
  if (!config || config.id !== id || !state)
    return <LoadingScreen label="Loading the published booking page…" />;
  const value: Demo = {
    ...base,
    ...state,
    hydrated: true,
    today: zoned(base.now, state.prefs.timezone),
    selectedId: null,
    run: (_action, options) => {
      const error = "This action is not connected to the server yet.";
      if (!options?.quiet) toast.error(error);
      return { state, error };
    },
    live: {
      organizationId: id,
      reference,
      revision,
      availability,
      book,
      restart: () => {
        pending.current = null;
        clearReceipt(id);
        setReference("");
      },
    },
  };
  return <WorkspaceDataProvider value={value}>{children}</WorkspaceDataProvider>;
}
