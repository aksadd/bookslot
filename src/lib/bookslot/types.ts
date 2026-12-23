// Shared Bookslot domain types. Everything here is plain serialisable data so a
// real backend can later replace the local demonstration store.

export type Status =
  | "Confirmed"
  | "Awaiting reconfirmation"
  | "Pending verification"
  | "In progress"
  | "Completed"
  | "Cancelled"
  | "No-show";

export type Actor = "customer" | "business" | "system";
export type ActivityKind =
  | "created"
  | "status"
  | "reminder"
  | "reconfirmed"
  | "rescheduled"
  | "verification"
  | "recovery"
  | "correction"
  | "note";

export type Activity = { at: number; kind: ActivityKind; text: string; actor: Actor };

export type Tone = "lavender" | "peach" | "mint";

export type Appointment = {
  id: number;
  name: string;
  initials: string;
  service: string;
  staff: string;
  time: string;
  duration: number;
  /** Immutable booked buffer when supplied by the persistent backend. */
  buffer?: number;
  startsAt?: number;
  busyUntil?: number;
  timezone?: string;
  /** Canonical identity and optimistic version; demo IDs remain numeric. */
  serverId?: string;
  customerId?: string;
  version?: number;
  status: Status;
  color: string;
  email: string;
  notes: string;
  date: string;
  /** Set on an appointment created by Slot Rescue: the cancelled appointment it replaced. */
  originalId?: number | string;
  phone?: string;
  createdAt: number;
  source: "customer" | "business" | "waitlist" | "sample";
  history: Activity[];
  /** Cancelled appointments only: held for the waitlist, or handed back to ordinary availability. */
  recovery?: "open" | "returned" | "recovered";
  reminderSentAt?: number;
  reconfirmedAt?: number;
  /** Immutable policy captured when the persistent appointment was booked or rescheduled. */
  reconfirmationPolicy?: ServiceReconfirmationPolicy;
  /** Sanitized durable job state; never includes payloads, recipients or failure details. */
  reconfirmationDelivery?: ReconfirmationDeliveryStatus;
};

export type Service = {
  id?: string;
  version?: number;
  name: string;
  duration: number;
  price: number;
  description: string;
  location: string;
  capacity: number;
  buffer: number;
  enabled?: boolean;
  staff?: string[];
  /** Undefined inherits workspace settings; disabled opts this service out of reminders. */
  reconfirmation?: ServiceReconfirmationPolicy;
};

export type ServiceReconfirmationPolicy = {
  enabled: boolean;
  reminder: number;
  deadline: number;
  grace: number;
  autoRelease: boolean;
  manualReview: boolean;
  channels: string[];
};

export type DurableJobState =
  | "queued"
  | "leased"
  | "retry"
  | "unknown"
  | "completed"
  | "obsolete"
  | "expired"
  | "dead"
  | "quarantined"
  | "cancelled";
export type ReconfirmationJobStatus = {
  state: DurableJobState;
  nextAttemptAt?: number;
};
export type ReconfirmationDeliveryStatus = {
  reminder: ReconfirmationJobStatus | null;
  deadline: ReconfirmationJobStatus | null;
};

export type Staff = {
  id?: string;
  version?: number;
  name: string;
  role: string;
  color: Tone;
  active: boolean;
  /** Weekdays (0 = Sunday) this person never works. */
  daysOff: number[];
  /** Individual dates (YYYY-MM-DD) this person is away. */
  timeOff: string[];
};

export type DayHours = { enabled: boolean; start: string; end: string };

export type Preferences = {
  timezone: string;
  address: string;
  contact: string;
  phone: string;
  accent: string;
  welcome: string;
  appearance: string;
  presentation: "cards" | "list";
  showPrices: boolean;
  notice: number;
  advance: number;
  cancellation: number;
  slotStep: number;
  reminder: number;
  deadline: number;
  grace: number;
  autoRelease: boolean;
  manualReview: boolean;
  waitlistRecovery: boolean;
  recoveryMode: "manual" | "auto";
  offerMinutes: number;
  verification: boolean;
  duplicateDetection: boolean;
  maxBookings: number;
  channels: string[];
  weekly: Record<string, DayHours>;
  holidays: string[];
  restricted: string[];
  allowed: string[];
  serviceOrder: string[];
};

export type WaitlistEntry = {
  id: number;
  name: string;
  email: string;
  /** Empty string means any service / any specialist. */
  service: string;
  staff: string;
  joinedAt: number;
};

export type OfferStatus = "active" | "accepted" | "declined" | "expired" | "withdrawn";
export type RecoveryOffer = {
  id: number;
  slotId: number;
  entryId: number;
  customer: string;
  email: string;
  createdAt: number;
  expiresAt: number;
  status: OfferStatus;
  resolvedAt?: number;
  appointmentId?: number;
};

export type PulseKind = "booking" | "change" | "recovery" | "reminder" | "config" | "trust";
export type PulseEvent = { id: number; at: number; text: string; kind: PulseKind };

export type CustomerMeta = { notes: string; channel: string; verifiedAt?: number };

export type DemoState = {
  version: number;
  seq: number;
  business: string;
  industry: string;
  owner: string;
  onboarded: boolean;
  prefs: Preferences;
  services: Service[];
  staff: Staff[];
  appointments: Appointment[];
  waitlist: WaitlistEntry[];
  offers: RecoveryOffer[];
  events: PulseEvent[];
  customers: Record<string, CustomerMeta>;
  reviewedFlags: Record<string, "dismissed" | "restricted">;
  activeCustomerId: number | null;
};

/** The business's local wall-clock "now". */
export type Zoned = { date: string; minutes: number; abs: number; instant?: number };

export type Result = { state: DemoState; error?: string; id?: number };
