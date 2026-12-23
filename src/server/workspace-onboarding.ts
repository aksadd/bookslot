import { randomUUID } from "node:crypto";
import { defaultPreferences } from "../lib/bookslot/seed.ts";
import type { DayHours, Preferences } from "../lib/bookslot/types.ts";
import type { WorkspaceSetup } from "../lib/bookslot/workspace-setup.ts";
import { BookingFailure, rows } from "./booking-contract.ts";
import { CommandFailure } from "./command-errors.ts";
import { requireVerifiedIdentity } from "./identity-verification.ts";
import {
  inTenantTransaction,
  type TransactionConnection,
  type TransactionPool,
} from "./transaction.ts";
import { createWorkspace, workspaceCreationStatus } from "./workspace.ts";

export const WORKSPACE_ONBOARDING_STEPS = [
  "business",
  "location",
  "service",
  "hours",
  "policies",
  "branding",
] as const;
export type WorkspaceOnboardingStep = (typeof WORKSPACE_ONBOARDING_STEPS)[number];
type StepRecord = Record<string, unknown> &
  Partial<
    Record<
      | "name"
      | "industry"
      | "owner"
      | "slug"
      | "timezone"
      | "address"
      | "contact"
      | "phone"
      | "duration"
      | "buffer"
      | "price"
      | "location"
      | "description"
      | "weekly"
      | "enabled"
      | "start"
      | "end"
      | "cancellation"
      | "notice"
      | "reminder"
      | "deadline"
      | "accent"
      | "welcome",
      unknown
    >
  >;
export type OnboardingDraft = {
  id: string;
  data: Partial<Record<WorkspaceOnboardingStep, StepRecord>>;
  completedStep: number;
  version: number;
  state: "in_progress" | "completed";
  workspaceId: string | null;
};
type DraftRow = {
  id: string;
  data: OnboardingDraft["data"];
  completed_step: number;
  version: number;
  state: string;
  workspace_id: string | null;
};

const uuid = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const record = (value: unknown): value is StepRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const keys = (value: Record<string, unknown>, allowed: string[]) =>
  Object.keys(value).every((key) => allowed.includes(key));
const string = (value: unknown, min: number, max: number): value is string =>
  typeof value === "string" && value.trim().length >= min && value.length <= max;
const integer = (value: unknown, min: number, max: number) =>
  Number.isInteger(value) && Number(value) >= min && Number(value) <= max;
const invalid = (): never => {
  throw new BookingFailure("INVALID");
};
const conflict = (message = "This setup changed in another tab. Reload it and continue.") =>
  new CommandFailure("VERSION_CONFLICT", message);

function validateStep(step: number, input: unknown): StepRecord {
  if (
    !Number.isInteger(step) ||
    step < 0 ||
    step >= WORKSPACE_ONBOARDING_STEPS.length ||
    !record(input)
  )
    return invalid();
  const data = structuredClone(input) as StepRecord;
  if (step === 0) {
    if (
      !keys(data, ["name", "industry", "owner", "slug"]) ||
      !string(data.name, 1, 200) ||
      !string(data.industry, 1, 80) ||
      !string(data.owner, 1, 200) ||
      !string(data.slug, 3, 63) ||
      !/^[a-z0-9][a-z0-9-]{2,62}$/.test(data.slug)
    )
      return invalid();
  } else if (step === 1) {
    if (
      !keys(data, ["timezone", "address", "contact", "phone"]) ||
      !string(data.timezone, 1, 100) ||
      !string(data.address, 0, 500) ||
      !string(data.contact, 0, 320) ||
      !string(data.phone, 0, 50)
    )
      return invalid();
    try {
      new Intl.DateTimeFormat("en", { timeZone: data.timezone });
    } catch {
      return invalid();
    }
    if (data.contact.trim() && !/^\S+@\S+\.\S+$/.test(data.contact.trim())) return invalid();
  } else if (step === 2) {
    if (
      !keys(data, ["name", "duration", "buffer", "price", "location", "description"]) ||
      !string(data.name, 1, 200) ||
      !integer(data.duration, 5, 1440) ||
      !integer(data.buffer, 0, 1440) ||
      !Number.isFinite(data.price) ||
      Number(data.price) < 0 ||
      Number(data.price) > 1000000 ||
      !["In person", "Virtual"].includes(String(data.location)) ||
      !string(data.description, 0, 1000)
    )
      return invalid();
  } else if (step === 3) {
    if (!keys(data, ["weekly"]) || !record(data.weekly)) return invalid();
    const weekly = data.weekly;
    if (
      Object.keys(weekly).length !== 7 ||
      Array.from({ length: 7 }, (_, day) => String(day)).some((day) => !(day in weekly))
    )
      return invalid();
    const days = Object.values(weekly).filter(record);
    if (
      days.length !== 7 ||
      days.some(
        (hours) =>
          !keys(hours, ["enabled", "start", "end"]) ||
          typeof hours.enabled !== "boolean" ||
          typeof hours.start !== "string" ||
          !/^([01]\d|2[0-3]):[0-5]\d$/.test(hours.start) ||
          typeof hours.end !== "string" ||
          !/^([01]\d|2[0-3]):[0-5]\d$/.test(hours.end) ||
          (hours.enabled && hours.start >= hours.end),
      ) ||
      !days.some((hours) => hours.enabled)
    )
      return invalid();
  } else if (step === 4) {
    if (
      !keys(data, ["cancellation", "notice", "reminder", "deadline"]) ||
      !integer(data.cancellation, 0, 720) ||
      !integer(data.notice, 0, 720) ||
      !integer(data.reminder, 1, 720) ||
      !integer(data.deadline, 0, 720) ||
      Number(data.deadline) >= Number(data.reminder)
    )
      return invalid();
  } else if (
    !keys(data, ["accent", "welcome"]) ||
    typeof data.accent !== "string" ||
    !/^#[0-9a-f]{6}$/i.test(data.accent) ||
    !string(data.welcome, 0, 1000)
  )
    return invalid();
  return data;
}

const asDraft = (row: DraftRow): OnboardingDraft => ({
  id: row.id,
  data: row.data,
  completedStep: row.completed_step,
  version: row.version,
  state: row.state as OnboardingDraft["state"],
  workspaceId: row.workspace_id,
});
const userTransaction = <T>(
  pool: TransactionPool,
  userId: string,
  work: (connection: TransactionConnection) => Promise<T>,
) => inTenantTransaction(pool, "user-list", work, userId);
async function lockVerifiedUser(connection: TransactionConnection, userId: string) {
  await connection.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [userId]);
  await requireVerifiedIdentity(connection, userId);
}

export async function getWorkspaceOnboarding(pool: TransactionPool, userId: string) {
  return userTransaction(pool, userId, async (connection) => {
    await lockVerifiedUser(connection, userId);
    const [row] = await rows<DraftRow>(
      connection,
      "SELECT id,data,completed_step,version,state,workspace_id FROM workspace_onboarding_drafts WHERE user_id=$1 AND state IN ('in_progress','completed') ORDER BY (state='in_progress') DESC,updated_at DESC,id DESC LIMIT 1",
      [userId],
    );
    return { draft: row ? asDraft(row) : null };
  });
}

export async function startWorkspaceOnboarding(
  pool: TransactionPool,
  userId: string,
  startFresh: boolean,
) {
  return userTransaction(pool, userId, async (connection) => {
    await lockVerifiedUser(connection, userId);
    const [current] = await rows<DraftRow>(
      connection,
      "SELECT id,data,completed_step,version,state,workspace_id FROM workspace_onboarding_drafts WHERE user_id=$1 AND state IN ('in_progress','completed') ORDER BY (state='in_progress') DESC,updated_at DESC,id DESC LIMIT 1 FOR UPDATE",
      [userId],
    );
    if (current && !startFresh) return { draft: asDraft(current) };
    if (current?.state === "in_progress")
      await connection.query(
        "UPDATE workspace_onboarding_drafts SET state='abandoned',updated_at=now() WHERE id=$1 AND user_id=$2",
        [current.id, userId],
      );
    const [created] = await rows<DraftRow>(
      connection,
      "INSERT INTO workspace_onboarding_drafts(id,user_id) VALUES($1,$2) RETURNING id,data,completed_step,version,state,workspace_id",
      [randomUUID(), userId],
    );
    if (!created) throw new Error("Workspace onboarding draft was not created");
    return { draft: asDraft(created) };
  });
}

export async function saveWorkspaceOnboardingStep(
  pool: TransactionPool,
  userId: string,
  draftId: unknown,
  step: unknown,
  expectedVersion: unknown,
  input: unknown,
) {
  if (!uuid(draftId) || !Number.isInteger(step) || !Number.isInteger(expectedVersion))
    throw new BookingFailure("INVALID");
  const index = Number(step);
  const version = Number(expectedVersion);
  const data = validateStep(index, input);
  return userTransaction(pool, userId, async (connection) => {
    await lockVerifiedUser(connection, userId);
    const [row] = await rows<DraftRow>(
      connection,
      "SELECT id,data,completed_step,version,state,workspace_id FROM workspace_onboarding_drafts WHERE id=$1 AND user_id=$2 FOR UPDATE",
      [draftId, userId],
    );
    if (!row || row.state !== "in_progress") throw new BookingFailure("NOT_FOUND");
    if (version !== row.version) throw conflict();
    if (index > row.completed_step) throw conflict("Finish the earlier setup steps first.");
    if (row.version >= 2147483647) throw new BookingFailure("CONFLICT");
    const key = WORKSPACE_ONBOARDING_STEPS[index]!;
    const nextData = { ...row.data };
    for (const later of WORKSPACE_ONBOARDING_STEPS.slice(index)) delete nextData[later];
    nextData[key] = data;
    const completedStep = index + 1;
    const [updated] = await rows<DraftRow>(
      connection,
      "UPDATE workspace_onboarding_drafts SET data=$3,completed_step=$4,version=version+1,updated_at=now() WHERE id=$1 AND user_id=$2 AND state='in_progress' RETURNING id,data,completed_step,version,state,workspace_id",
      [draftId, userId, JSON.stringify(nextData), completedStep],
    );
    if (!updated) throw new BookingFailure("NOT_FOUND");
    return { draft: asDraft(updated) };
  });
}

function setupFromData(data: OnboardingDraft["data"]): WorkspaceSetup {
  for (let step = 0; step < WORKSPACE_ONBOARDING_STEPS.length; step++) {
    const key = WORKSPACE_ONBOARDING_STEPS[step]!;
    if (!data[key]) throw new BookingFailure("CONFLICT");
    validateStep(step, data[key]);
  }
  const business = data.business!;
  const location = data.location!;
  const service = data.service!;
  const hours = data.hours!;
  const policies = data.policies!;
  const branding = data.branding!;
  const preferences: Preferences = {
    ...defaultPreferences,
    timezone: String(location.timezone),
    address: String(location.address),
    contact: String(location.contact),
    phone: String(location.phone),
    accent: String(branding.accent),
    welcome: String(branding.welcome).trim() || `Welcome to ${String(business.name).trim()}.`,
    cancellation: Number(policies.cancellation),
    notice: Number(policies.notice),
    reminder: Number(policies.reminder),
    deadline: Number(policies.deadline),
    verification: false,
    duplicateDetection: true,
    weekly: structuredClone(hours.weekly) as Record<string, DayHours>,
  };
  return {
    name: String(business.name),
    slug: String(business.slug),
    staffName: String(business.owner),
    timezone: String(location.timezone),
    preferences,
    service: {
      name: String(service.name),
      duration: Number(service.duration),
      buffer: Number(service.buffer),
      price: Number(service.price),
      location: String(service.location),
      description: String(service.description),
    },
  };
}

export async function completeWorkspaceOnboarding(
  pool: TransactionPool,
  userId: string,
  draftId: unknown,
  expectedVersion: unknown,
) {
  if (!uuid(draftId) || !Number.isInteger(expectedVersion)) throw new BookingFailure("INVALID");
  const version = Number(expectedVersion);
  const { draft } = await getWorkspaceOnboardingById(pool, userId, draftId);
  if (!draft) throw new BookingFailure("NOT_FOUND");
  if (draft.state === "completed") {
    const status = await workspaceCreationStatus(pool, userId, draft.id);
    if (!status.found || !status.result) throw new BookingFailure("NOT_FOUND");
    return status.result;
  }
  if (draft.completedStep !== WORKSPACE_ONBOARDING_STEPS.length)
    throw conflict("Complete every setup step before creating your workspace.");
  const setup = setupFromData(draft.data);
  const guard = {
    beforeCreate: async (connection: TransactionConnection) => {
      const [locked] = await rows<DraftRow>(
        connection,
        "SELECT id,data,completed_step,version,state,workspace_id FROM workspace_onboarding_drafts WHERE id=$1 AND user_id=$2 FOR UPDATE",
        [draft.id, userId],
      );
      if (
        !locked ||
        (locked.state !== "in_progress" && locked.state !== "completed") ||
        locked.completed_step !== WORKSPACE_ONBOARDING_STEPS.length ||
        locked.version !== version
      )
        throw conflict();
    },
    afterCreate: async (connection: TransactionConnection, result: { id: string }) => {
      const [updated] = await rows<{ id: string }>(
        connection,
        "UPDATE workspace_onboarding_drafts SET state='completed',workspace_id=$3,updated_at=now() WHERE id=$1 AND user_id=$2 AND state='in_progress' RETURNING id",
        [draft.id, userId, result.id],
      );
      if (updated) return;
      const [existing] = await rows<{ id: string }>(
        connection,
        "SELECT id FROM workspace_onboarding_drafts WHERE id=$1 AND user_id=$2 AND state='completed' AND workspace_id=$3",
        [draft.id, userId, result.id],
      );
      if (!existing) throw conflict();
    },
  };
  return createWorkspace(pool, userId, setup, draft.id, guard);
}

async function getWorkspaceOnboardingById(pool: TransactionPool, userId: string, draftId: string) {
  return userTransaction(pool, userId, async (connection) => {
    await lockVerifiedUser(connection, userId);
    const [row] = await rows<DraftRow>(
      connection,
      "SELECT id,data,completed_step,version,state,workspace_id FROM workspace_onboarding_drafts WHERE id=$1 AND user_id=$2",
      [draftId, userId],
    );
    return { draft: row && row.state !== "abandoned" ? asDraft(row) : null };
  });
}
