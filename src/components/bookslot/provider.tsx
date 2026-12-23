import { flushSync } from "react-dom";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { toast } from "sonner";
import { withCrossFade } from "./motion";
import { themePreference, resolveDark, type ThemePreference } from "@/lib/theme";
import {
  STORAGE_VERSION,
  expireOffers,
  defaultPreferences,
  startOf,
  zoned,
  type DemoState,
  type Result,
  type Zoned,
} from "@/lib/bookslot";
import type { BookingInput, Slot } from "@/lib/bookslot";
import type { WorkspaceCommandInput as AppointmentCommandInput } from "@/lib/bookslot/workspace-commands";
import type { WorkspaceCommandOutcome } from "@/lib/bookslot/workspace-client";

const STORAGE_KEY = "bookslot-demo-v3";
const THEME_KEY = "bookslot-theme";
// A fixed moment for the server render; the browser swaps in the real clock after hydration.
const PLACEHOLDER_NOW = Date.UTC(2026, 0, 5, 9, 0);

type Action = (state: DemoState, now: number) => Result;
type RunOptions = { success?: string; quiet?: boolean };

export type LiveBookingGateway = {
  organizationId: string;
  reference: string;
  revision: number;
  book: (input: BookingInput) => Promise<Result>;
  restart: () => void;
  availability: (
    service: string,
    staff: string,
    month: string,
    signal?: AbortSignal,
  ) => Promise<Record<string, Slot[]>>;
};
export type Demo = DemoState & {
  live?: LiveBookingGateway;
  persistentWorkspace?: {
    id: string;
    from: string;
    to: string;
    refresh: () => void;
    canWrite?: boolean;
    canManage?: boolean;
    role?: "owner" | "manager" | "staff" | "viewer";
    published?: boolean;
    actorId?: string;
    version?: number;
    eventCursor?: string;
    openAppointment?: (id: string) => void;
    localIdFor?: (id: string) => number;
    appointmentCoverage?: { loaded: number; total: number; complete: boolean };
    historyPage?: {
      loading: boolean;
      error: string;
      hasPrevious: boolean;
      hasNext: boolean;
      previous: () => void;
      next: () => void;
      retry: () => void;
    };
    saving?: boolean;
    lastSync?: number;
    command?: (input: AppointmentCommandInput) => Promise<WorkspaceCommandOutcome>;
    availability?: (
      service: string,
      staff: string,
      month: string,
      signal?: AbortSignal,
      excludeId?: number,
    ) => Promise<Record<string, Slot[]>>;
  };
  /** False until the saved demonstration data has been read in the browser. */
  hydrated: boolean;
  /** Real time in milliseconds, refreshed on a timer. */
  now: number;
  /** The business's local date and time. */
  today: Zoned;
  dark: boolean;
  appearance: ThemePreference;
  setAppearance: (preference: ThemePreference) => void;
  toggleTheme: () => void;
  /** When the workspace was last written to this browser (0 until something changes). */
  savedAt: number;
  selectedId: number | null;
  select: (id: number | null) => void;
  /** Apply one of the pure workspace actions. Shows the error, if any, and returns the result. */
  run: (action: Action, options?: RunOptions) => Result;
  resetDemo: () => void;
};

const Context = createContext<Demo | null>(null);
export function WorkspaceDataProvider({ value, children }: { value: Demo; children: ReactNode }) {
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

export function useDemo() {
  const value = useContext(Context);
  if (!value) throw new Error("Demo provider required");
  return value;
}

function blank(now: number): DemoState {
  return {
    seq: 0,
    version: STORAGE_VERSION,
    customers: {},
    reviewedFlags: {},
    prefs: {
      ...defaultPreferences,
      timezone: "UTC",
      address: "",
      contact: "",
      phone: "",
      welcome: "",
    },
    business: "",
    industry: "",
    owner: "",
    staff: [],
    services: [],
    appointments: [],
    offers: [],
    events: [],
    waitlist: [],
    activeCustomerId: null,
    onboarded: false,
  };
}
export function DemoProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<DemoState>(() => blank(PLACEHOLDER_NOW));
  const [now, setNow] = useState(PLACEHOLDER_NOW);
  const [hydrated, setHydrated] = useState(false);
  const [dark, setDark] = useState(false);
  const [appearance, updateAppearance] = useState<ThemePreference>("system");
  const [selectedId, select] = useState<number | null>(null);
  const latest = useRef(state);
  const [savedAt, setSavedAt] = useState(0);
  const writes = useRef(0);

  const commit = useCallback((next: DemoState) => {
    latest.current = next;
    setState(next);
  }, []);

  useEffect(() => {
    const current = Date.now();
    commit(blank(current));
    setNow(current);
    try {
      updateAppearance(themePreference(localStorage.getItem(THEME_KEY)));
    } catch {
      updateAppearance("system");
    }
    setHydrated(true);
  }, [commit]);

  useEffect(() => {
    if (!hydrated) return;
    const media = matchMedia("(prefers-color-scheme: dark)");
    const sync = () => {
      const next = resolveDark(appearance, media.matches);
      document.documentElement.classList.toggle("dark", next);
      setDark(next);
    };
    sync();
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, [appearance, hydrated]);

  // Tick every second while an offer is counting down, otherwise every 20 seconds.
  const counting = state.offers.some((offer) => offer.status === "active");
  useEffect(() => {
    if (!hydrated) return;
    const timer = setInterval(() => setNow(Date.now()), counting ? 1000 : 20000);
    return () => clearInterval(timer);
  }, [hydrated, counting]);

  const today = useMemo(() => zoned(now, state.prefs.timezone), [now, state.prefs.timezone]);

  // Offers expire and held slots lapse on their own as the clock moves.
  useEffect(() => {
    if (!hydrated) return;
    const current = latest.current;
    const lapsed =
      current.offers.some((o) => o.status === "active" && o.expiresAt <= now) ||
      current.appointments.some((a) => a.recovery === "open" && startOf(a) <= today.abs);
    if (lapsed) commit(expireOffers(current, now).state);
  }, [now, today.abs, hydrated, commit]);

  const run = useCallback(
    (action: Action, options: RunOptions = {}) => {
      const result = action(latest.current, Date.now());
      if (result.error) {
        if (!options.quiet) toast.error(result.error);
        return result;
      }
      commit(result.state);
      if (options.success) toast.success(options.success);
      return result;
    },
    [commit],
  );

  const resetDemo = useCallback(() => {
    const current = Date.now();
    commit(blank(current));
    select(null);
  }, [commit]);

  const setAppearance = useCallback((preference: ThemePreference) => {
    const next = resolveDark(preference, matchMedia("(prefers-color-scheme: dark)").matches);
    try {
      localStorage.setItem(THEME_KEY, preference);
    } catch {
      /* Preference remains usable for this session. */
    }
    try {
      document.cookie =
        "bookslot-theme=" +
        preference +
        "; Path=/; Max-Age=31536000; SameSite=Lax" +
        (location.protocol === "https:" ? "; Secure" : "");
    } catch {
      /* A blocked preference cookie cannot prevent the current theme from applying. */
    }
    // Cross-fade the whole page between themes instead of snapping.
    withCrossFade(() => {
      document.documentElement.classList.toggle("dark", next);
      updateAppearance(preference);
      flushSync(() => setDark(next));
    });
  }, []);
  const toggleTheme = useCallback(
    () => setAppearance(document.documentElement.classList.contains("dark") ? "light" : "dark"),
    [setAppearance],
  );

  const value = useMemo<Demo>(
    () => ({
      ...state,
      hydrated,
      now,
      today,
      dark,
      appearance,
      setAppearance,
      toggleTheme,
      savedAt,
      selectedId,
      select,
      run,
      resetDemo,
    }),
    [
      state,
      hydrated,
      now,
      today,
      dark,
      appearance,
      setAppearance,
      toggleTheme,
      savedAt,
      selectedId,
      run,
      resetDemo,
    ],
  );

  return <Context.Provider value={value}>{children}</Context.Provider>;
}
