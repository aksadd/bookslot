import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import {
  defaultPreferences,
  STORAGE_VERSION,
  initialsOf,
  zoned,
  type DemoState,
  type Service,
  type Staff,
  type Preferences,
  type Appointment,
  type Slot,
  type Activity,
} from "@/lib/bookslot";
import { RequestError, publicRequest } from "@/lib/bookslot/public-client";
import { useDemo, WorkspaceDataProvider, type Demo } from "./provider";
import { LoadingScreen } from "./ui";
import { WorkspaceCommandClient, type WorkspaceSaveState } from "@/lib/bookslot/workspace-client";
import { workspaceSignInHref } from "@/lib/bookslot/session-return";

type Snapshot = {
  id: string;
  actorId?: string;
  industry?: string;
  version?: number;
  published?: boolean;
  eventCursor?: string;
  appointmentCoverage?: { loaded: number; total: number; complete: boolean };
  permissions?: {
    appointmentsWrite: boolean;
    businessWrite: boolean;
    role?: string;
    staffId?: string | null;
    canReadNotes?: boolean;
  };
  name: string;
  preferences: Preferences;
  from: string;
  to: string;
  services: Service[];
  staff: Staff[];
  appointments: (Omit<Appointment, "id" | "initials" | "source" | "color"> & { id: string })[];
};
export function PersistentWorkspaceProvider({
  id,
  month,
  children,
}: {
  id: string;
  month?: string;
  children: ReactNode;
}) {
  const base = useDemo();
  const [data, setData] = useState<Snapshot | null>(null),
    [error, setError] = useState(""),
    [revision, setRevision] = useState(0);
  const [sessionLost, setSessionLost] = useState(false);
  const [selectedId, select] = useState<number | null>(null);
  const ids = useRef(new Map<string, number>());
  const activeRequest = useRef<AbortController | null>(null);
  const [save, setSave] = useState<WorkspaceSaveState>({
    saving: false,
    uncertain: false,
    error: "",
  });
  const [lastSync, setLastSync] = useState(0);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  const authorizationKey = JSON.stringify([
    id,
    data?.actorId,
    data?.permissions?.role,
    data?.permissions?.staffId,
    data?.permissions?.appointmentsWrite,
    data?.permissions?.businessWrite,
  ]);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [historyCursors, setHistoryCursors] = useState<(string | undefined)[]>([undefined]);
  const [detail, setDetail] = useState<{
    key: string;
    appointment: Snapshot["appointments"][number];
    nextCursor: string | null;
  } | null>(null);
  const [detailLoading, setDetailLoading] = useState(false),
    [detailError, setDetailError] = useState("");
  const [detailRetry, setDetailRetry] = useState(0);
  const localIdFor = useCallback((serverId: string) => {
    let localId = ids.current.get(serverId);
    if (!localId) {
      localId = ids.current.size + 1;
      ids.current.set(serverId, localId);
    }
    return localId;
  }, []);
  const openAppointment = useCallback(
    (serverId: string) => {
      const localId = localIdFor(serverId);
      setDetail(null);
      setDetailId(serverId);
      setHistoryCursors([undefined]);
      select(localId);
    },
    [localIdFor],
  );
  const selectLive = useCallback(
    (localId: number | null) => {
      if (localId === null) {
        select(null);
        setDetailId(null);
        setDetail(null);
        return;
      }
      const serverId = Array.from(ids.current.entries()).find(
        ([, value]) => value === localId,
      )?.[0];
      if (serverId) openAppointment(serverId);
    },
    [openAppointment],
  );
  const historyCursor = historyCursors.at(-1);
  useEffect(() => {
    if (!detailId || !data?.actorId || sessionLost) return;
    const controller = new AbortController();
    setDetailLoading(true);
    setDetailError("");
    setDetail(null);
    void publicRequest<{
      appointment: Snapshot["appointments"][number];
      history: Activity[];
      nextCursor: string | null;
    }>(
      `/api/workspace/${encodeURIComponent(id)}/appointments/${encodeURIComponent(detailId)}/detail`,
      { limit: 50, ...(historyCursor ? { cursor: historyCursor } : {}) },
      controller.signal,
    )
      .then((value) => {
        if (!controller.signal.aborted)
          setDetail({
            key: authorizationKey,
            appointment: { ...value.appointment, history: [...value.history].reverse() },
            nextCursor: value.nextCursor,
          });
      })
      .catch((failure) => {
        if (controller.signal.aborted) return;
        setDetailError(failure instanceof Error ? failure.message : "Appointment unavailable.");
        if (failure instanceof RequestError && [401, 403].includes(failure.status))
          window.dispatchEvent(new window.Event("bookslot:session-changed"));
      })
      .finally(() => {
        if (!controller.signal.aborted) setDetailLoading(false);
      });
    return () => controller.abort();
  }, [
    id,
    detailId,
    historyCursor,
    data?.actorId,
    data?.eventCursor,
    authorizationKey,
    revision,
    detailRetry,
    sessionLost,
  ]);
  const client = useMemo(() => {
    let storage: Storage | undefined;
    try {
      storage = window.sessionStorage;
    } catch {
      /* Storage is optional. */
    }
    return new WorkspaceCommandClient(id, data?.actorId || "", setSave, refresh, storage, () =>
      window.dispatchEvent(new window.Event("bookslot:session-changed")),
    );
  }, [id, data?.actorId, refresh]);
  const availability = useCallback(
    async (
      serviceName: string,
      staffName: string,
      selectedMonth: string,
      signal?: AbortSignal,
      excludeId?: number,
    ) => {
      const service = data?.services.find((s) => s.name === serviceName),
        staff = data?.staff.find((s) => s.name === staffName);
      if (!service?.id) throw new Error("This service is unavailable.");
      const target = excludeId
        ? Array.from(ids.current.entries()).find(([, localId]) => localId === excludeId)?.[0]
        : undefined;
      const query = new URLSearchParams({
        serviceId: service.id,
        staffId: staff?.id || "",
        month: selectedMonth,
        ...(target ? { excludeId: target } : {}),
      });
      return (
        await publicRequest<{ days: Record<string, Slot[]> }>(
          `/api/workspace/${encodeURIComponent(id)}/availability?${query}`,
          undefined,
          signal,
        )
      ).days;
    },
    [id, data],
  );
  useEffect(() => {
    client.activate();
    return () => client.dispose();
  }, [client]);
  useEffect(() => {
    if (data?.actorId && client.hasUnresolvedOperation) void client.reconcile();
  }, [client, data?.actorId]);
  useEffect(() => {
    if (sessionLost) return;
    const controller = new AbortController();
    activeRequest.current = controller;
    setError("");
    publicRequest<Snapshot>(
      `/api/workspace/${encodeURIComponent(id)}/snapshot${month ? `?month=${encodeURIComponent(month)}` : ""}`,
      undefined,
      controller.signal,
    )
      .then((value) => {
        if (!controller.signal.aborted) {
          setData(value);
          setLastSync(Date.now());
        }
      })
      .catch((failure) => {
        if (!controller.signal.aborted) {
          setData(null);
          select(null);
          if (failure instanceof RequestError && (failure.status === 401 || failure.status === 403))
            setSessionLost(true);
          setError(failure instanceof Error ? failure.message : "Workspace unavailable.");
        }
      });
    return () => controller.abort();
  }, [id, month, revision, sessionLost]);
  useEffect(() => {
    const tick = () => {
      if (!sessionLost && document.visibilityState === "visible") refresh();
    };
    const timer = setInterval(tick, 30000);
    window.addEventListener("focus", tick);
    window.addEventListener("online", tick);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", tick);
      window.removeEventListener("online", tick);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [refresh, sessionLost]);
  useEffect(() => {
    const changed = () => {
      activeRequest.current?.abort();
      client.dispose();
      setData(null);
      ids.current.clear();
      select(null);
      setDetail(null);
      setDetailId(null);
      setSessionLost(true);
    };
    const storage = (event: StorageEvent) => {
      if (event.key === "bookslot-session-event") changed();
    };
    window.addEventListener("bookslot:session-changed", changed);
    window.addEventListener("storage", storage);
    return () => {
      window.removeEventListener("bookslot:session-changed", changed);
      window.removeEventListener("storage", storage);
    };
  }, [client]);
  if (sessionLost)
    return (
      <main className="page-content">
        <h1>Session changed</h1>
        <p role="alert">Your private workspace was cleared. Sign in again to continue.</p>
        <a
          className="button primary"
          href={workspaceSignInHref(
            typeof window !== "undefined"
              ? window.location.pathname + window.location.search
              : "/?workspace=" + encodeURIComponent(id),
          )}
        >
          Sign in
        </a>
      </main>
    );
  if (error)
    return (
      <main className="page-content">
        <h1>Workspace unavailable</h1>
        <p role="alert">{error}</p>
        <a className="button" href="/settings?section=account">
          Sign in or choose another workspace
        </a>
        <button className="button" onClick={refresh}>
          Retry
        </button>
      </main>
    );
  if (!data || data.id !== id) return <LoadingScreen label="Loading your database workspace…" />;
  const extra =
    detail?.key === authorizationKey && detail.appointment.id === detailId
      ? detail.appointment
      : null;
  const records = extra
    ? [...data.appointments.filter((appointment) => appointment.id !== extra.id), extra]
    : data.appointments;
  const appointments: Appointment[] = records.map((appointment) => {
    let localId = ids.current.get(appointment.id);
    if (!localId) {
      localId = ids.current.size + 1;
      ids.current.set(appointment.id, localId);
    }
    return {
      ...appointment,
      serverId: appointment.id,
      id: localId,
      initials: initialsOf(appointment.name),
      source: "customer",
      color: data.staff.find((staff) => staff.name === appointment.staff)?.color || "lavender",
    };
  });
  const state: DemoState = {
    version: STORAGE_VERSION,
    seq: ids.current.size,
    business: data.name,
    industry: data.industry || "",
    owner: "",
    onboarded: true,
    prefs: {
      ...defaultPreferences,
      ...data.preferences,
      address: data.preferences.address || "",
      contact: data.preferences.contact || "",
      phone: data.preferences.phone || "",
      welcome: data.preferences.welcome || "",
    },
    services: data.services,
    staff: data.staff,
    appointments,
    waitlist: [],
    offers: [],
    events: [],
    customers: {},
    reviewedFlags: {},
    activeCustomerId: null,
  };
  const unsupported = () => toast.error("This staff action is not connected to the server yet.");
  const value: Demo = {
    ...base,
    ...state,
    hydrated: true,
    savedAt: 0,
    selectedId,
    select: selectLive,
    today: zoned(base.now, state.prefs.timezone),
    persistentWorkspace: {
      id,
      from: data.from,
      to: data.to,
      refresh,
      canWrite: data.permissions?.appointmentsWrite === true,
      canManage: data.permissions?.businessWrite === true,
      ...(data.permissions?.role === "owner" ||
      data.permissions?.role === "manager" ||
      data.permissions?.role === "staff" ||
      data.permissions?.role === "viewer"
        ? { role: data.permissions.role }
        : {}),
      published: data.published === true,
      actorId: data.actorId || "",
      ...(data.version ? { version: data.version } : {}),
      ...(data.eventCursor ? { eventCursor: data.eventCursor } : {}),
      saving: save.saving,
      lastSync,
      command: (input) => client.submit(input),
      availability,
      openAppointment,
      localIdFor,
      ...(data.appointmentCoverage ? { appointmentCoverage: data.appointmentCoverage } : {}),
      historyPage: {
        loading: detailLoading,
        error: detailError,
        hasPrevious: historyCursors.length > 1,
        hasNext: !!extra && !!detail?.nextCursor,
        previous: () => {
          if (!detailLoading)
            setHistoryCursors((value) => (value.length > 1 ? value.slice(0, -1) : value));
        },
        next: () => {
          if (!detailLoading && extra && detail?.nextCursor)
            setHistoryCursors((value) => [...value, detail.nextCursor!]);
        },
        retry: () => {
          setHistoryCursors([undefined]);
          setDetailRetry((value) => value + 1);
        },
      },
    },
    resetDemo: unsupported,
    run: (_action, options) => {
      const error = "This staff action is not connected to the server yet.";
      if (!options?.quiet) toast.error(error);
      return { state, error };
    },
  };
  return (
    <WorkspaceDataProvider value={value}>
      {data.appointmentCoverage && !data.appointmentCoverage.complete && (
        <div className="inset-panel" role="status">
          The workspace preview contains {data.appointmentCoverage.loaded} of{" "}
          {data.appointmentCoverage.total} records in this period. Calendar, Appointments, Customers
          and dashboard totals load separately. Other summaries use this preview.
        </div>
      )}
      {detailId && !appointments.some((appointment) => appointment.id === selectedId) && (
        <div className="inset-panel" role={detailError ? "alert" : "status"}>
          {detailLoading ? "Loading appointment…" : detailError || "Appointment unavailable."}
          {detailError && (
            <button
              className="button compact"
              onClick={() => {
                setHistoryCursors([undefined]);
                setDetailRetry((value) => value + 1);
              }}
            >
              Retry appointment
            </button>
          )}
          <button className="button compact" onClick={() => selectLive(null)}>
            Dismiss
          </button>
        </div>
      )}
      {(save.saving || save.error || save.uncertain) && (
        <div className="inset-panel" role={save.error ? "alert" : "status"}>
          {save.saving
            ? "Saving to the database…"
            : save.error || "A previous save needs a status check."}
          {!save.saving && save.uncertain && (
            <button className="button compact" onClick={() => void client.retry()}>
              Check or retry original save
            </button>
          )}
          {!save.saving && save.error && (
            <button className="button compact" onClick={refresh}>
              Refresh appointment data
            </button>
          )}
        </div>
      )}
      <Fragment key={authorizationKey}>{children}</Fragment>
    </WorkspaceDataProvider>
  );
}
