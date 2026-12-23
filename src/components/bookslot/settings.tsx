import { useState, type FormEvent } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowRight, Pencil, Plug, Plus, Trash2 } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import {
  isUpcoming,
  removeStaff,
  saveStaff,
  updateBusiness,
  updatePreferences,
  type Preferences,
  type Staff,
} from "@/lib/bookslot";
import { Glide } from "./motion";
import { useDemo } from "./provider";
import { Confirm, DemoNote, Field, NumberField, PageHeader, Tag, Toggle } from "./ui";
import { ServerAccount } from "./server-account";
import { AccountPreferencesEditor } from "./account-preferences";
import { TenantAuditPanel } from "./tenant-audit";
import { usePreferencesEditor, PreferencesSaveBar } from "./preferences-editor";
import { useResourceMutation } from "./use-resource-mutation";
import { SupportTickets } from "./support-tickets";

export const TIMEZONES = [
  "Africa/Algiers",
  "Europe/Paris",
  "Europe/London",
  "Europe/Berlin",
  "America/New_York",
  "America/Chicago",
  "America/Los_Angeles",
  "America/Sao_Paulo",
  "Asia/Dubai",
  "Asia/Kolkata",
  "Asia/Singapore",
  "Asia/Tokyo",
  "Australia/Sydney",
];
const sections = [
  ["account", "My account"],
  ["profile", "Business profile"],
  ["appearance", "Workspace appearance"],
  ["team", "Team & staff"],
  ["availability", "Availability"],
  ["policies", "Booking policies"],
  ["reconfirmation", "Reconfirmation"],
  ["notifications", "Notifications"],
  ["trust", "Trust & Safety"],
  ["integrations", "Integrations"],
  ["operations", "Operations readiness"],
  ["support", "Support"],
  ["data", "Demo data"],
] as const;
type Section = (typeof sections)[number][0];
const INTEGRATIONS = [
  ["Calendar sync", "Mirror appointments to Google or Outlook calendars."],
  ["Payments", "Deposits and prepayment at booking."],
  ["Video meetings", "Real meeting links for virtual services."],
  ["Email, SMS & WhatsApp", "Deliver confirmations, reminders and waitlist offers."],
];

export function Settings({
  section: raw,
  onSection,
}: {
  section: string | undefined;
  onSection: (section: string) => void;
}) {
  const demo = useDemo();
  const {
    business: savedBusiness,
    industry: savedIndustry,
    staff,
    appointments,
    appearance,
    setAppearance,
    run,
    resetDemo,
  } = demo;
  const visible = sections.filter(([k]) => !["data", "operations", "integrations"].includes(k));
  const section: Section = visible.find(([key]) => key === raw)?.[0] ?? "profile";
  const [member, setMember] = useState<Staff | null>(null);
  const [original, setOriginal] = useState<string | null>(null);
  const [error, setError] = useState("");
  const editor = usePreferencesEditor(),
    mutate = useResourceMutation();
  const { prefs, set } = editor;
  const [profileDraft, setProfileDraft] = useState<{
    name: string;
    industry: string;
    version: number;
  } | null>(null);
  const business = profileDraft?.name ?? savedBusiness,
    industry = profileDraft?.industry ?? savedIndustry;
  const saving = demo.persistentWorkspace?.saving === true;
  const canManage = !demo.persistentWorkspace || demo.persistentWorkspace.canManage === true;
  const editProfile = (change: { name?: string; industry?: string }) => {
    if (!demo.persistentWorkspace)
      return run((state) =>
        updateBusiness(state, {
          ...(change.name !== undefined ? { business: change.name } : {}),
          ...(change.industry !== undefined ? { industry: change.industry } : {}),
        }),
      );
    if (!canManage || !demo.persistentWorkspace.version) return;
    setProfileDraft({
      name: change.name ?? business,
      industry: change.industry ?? industry,
      version: profileDraft?.version ?? demo.persistentWorkspace.version,
    });
    return;
  };
  const saveProfile = async () => {
    if (!profileDraft) return;
    const result = await mutate(
      {
        kind: "business.save",
        expectedVersion: profileDraft.version,
        name: profileDraft.name,
        industry: profileDraft.industry,
      },
      (state) =>
        updateBusiness(state, { business: profileDraft.name, industry: profileDraft.industry }),
      "Business profile saved.",
    );
    setError(result.error || "");
    if (!result.error) setProfileDraft(null);
  };
  const editMember = (m: Staff | null) => {
    setMember(
      m
        ? { ...m }
        : { name: "", role: "Specialist", color: "mint", active: true, daysOff: [], timeOff: [] },
    );
    setOriginal(m?.name ?? null);
    setError("");
  };

  async function submitMember(event: FormEvent) {
    event.preventDefault();
    if (!member) return;
    if (demo.persistentWorkspace) {
      const { id: _id, version: _version, ...draft } = member;
      const result = await mutate(
        {
          kind: "staff.save",
          ...(member.id && member.version
            ? { staffId: member.id, expectedVersion: member.version }
            : {}),
          draft,
        },
        (state, now) => saveStaff(state, member, original, now),
        "Team member saved.",
      );
      setError(result.error || "");
      if (!result.error) setMember(null);
      return;
    }
    const result = run((s, t) => saveStaff(s, member, original, t), {
      quiet: true,
      success: "Team member saved.",
    });
    setError(result.error ?? "");
    if (!result.error) setMember(null);
  }

  return (
    <>
      <PageHeader
        title="Settings"
        description={
          demo.persistentWorkspace
            ? "Database settings use explicit saves. Existing bookings retain their history."
            : "One workspace, shared by your dashboard, your booking page and onboarding. Changes save as you make them."
        }
      />
      <PreferencesSaveBar editor={editor} />
      <div className="settings-layout">
        <label className="section-picker">
          Settings section
          <select value={section} onChange={(e) => onSection(e.target.value)}>
            {visible.map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <Glide as="nav" className="panel settings-nav" aria-label="Settings sections">
          {visible.map(([key, label]) => (
            <button
              className={key === section ? "selected" : ""}
              aria-current={key === section ? "page" : undefined}
              key={key}
              onClick={() => onSection(key)}
            >
              {label}
            </button>
          ))}
        </Glide>
        <section className="panel settings-panel section-view" key={section}>
          {section === "account" && <ServerAccount />}
          <h2>{sections.find(([key]) => key === section)?.[1]}</h2>
          {section === "account" && <AccountPreferencesEditor />}
          {section === "operations" && demo.persistentWorkspace && (
            <TenantAuditPanel
              organizationId={demo.persistentWorkspace.id}
              canRead={demo.persistentWorkspace.role === "owner"}
            />
          )}
          {section === "support" &&
            (demo.persistentWorkspace ? (
              <SupportTickets organizationId={demo.persistentWorkspace.id} />
            ) : (
              <p className="muted">
                Support requests are available from a signed-in workspace. The demo does not submit
                or save tickets.
              </p>
            ))}

          {section === "profile" && (
            <>
              <Field label="Business name">
                <input
                  dir="auto"
                  maxLength={200}
                  disabled={!canManage || saving}
                  value={business}
                  onChange={(e) => editProfile({ name: e.target.value })}
                />
              </Field>
              <Field label="Industry">
                <input
                  dir="auto"
                  maxLength={200}
                  disabled={!canManage || saving}
                  value={industry}
                  onChange={(e) => editProfile({ industry: e.target.value })}
                />
              </Field>
              {profileDraft && (
                <div className="inset-panel">
                  <p>Unsaved business profile changes.</p>
                  {error && <p role="alert">{error}</p>}
                  <button
                    className="button primary"
                    disabled={saving || !canManage}
                    onClick={() => void saveProfile()}
                  >
                    Save business profile
                  </button>
                  <button
                    className="button"
                    disabled={saving}
                    onClick={() => setProfileDraft(null)}
                  >
                    Discard draft
                  </button>
                </div>
              )}
              <Field label="Address">
                <input
                  dir="auto"
                  maxLength={500}
                  value={prefs.address}
                  onChange={(e) => set({ address: e.target.value })}
                />
              </Field>
              <div className="form-row">
                <Field label="Contact email">
                  <input
                    type="email"
                    maxLength={320}
                    value={prefs.contact}
                    onChange={(e) => set({ contact: e.target.value })}
                  />
                </Field>
                <Field label="Phone">
                  <input
                    type="tel"
                    maxLength={50}
                    value={prefs.phone}
                    onChange={(e) => set({ phone: e.target.value })}
                  />
                </Field>
              </div>
              <Field
                label="Business time zone"
                hint="Appointment times are local to the business. Changing the zone relabels them; it does not move existing appointments."
              >
                <select value={prefs.timezone} onChange={(e) => set({ timezone: e.target.value })}>
                  {TIMEZONES.map((t) => (
                    <option key={t} value={t}>
                      {t.replace("_", " ")}
                    </option>
                  ))}
                </select>
              </Field>
            </>
          )}

          {section === "appearance" && (
            <>
              <label className="field">
                Workspace appearance
                <select
                  value={appearance}
                  onChange={(event) =>
                    setAppearance(event.target.value as "light" | "dark" | "system")
                  }
                >
                  <option value="system">Use device setting</option>
                  <option value="light">Light</option>
                  <option value="dark">Dark</option>
                </select>
              </label>
              <p className="muted">Your public booking page has its own look.</p>
              <Link to="/studio" className="button">
                Open Booking Page Studio <ArrowRight size={15} />
              </Link>
            </>
          )}

          {section === "team" && (
            <>
              <p className="muted">
                Specialists appear on the calendar and can be chosen on the booking page for the
                services assigned to them.
              </p>
              {staff.map((m) => {
                const upcoming = appointments.filter(
                  (a) => a.staff === m.name && isUpcoming(a.status),
                ).length;
                return (
                  <div className="team-card" key={m.name}>
                    <span className={`avatar small ${m.color}`} aria-hidden="true">
                      {m.name
                        .split(" ")
                        .map((n) => n[0])
                        .join("")
                        .slice(0, 2)}
                    </span>
                    <div>
                      <strong>{m.name}</strong>
                      <small>
                        {m.role} · {upcoming} upcoming
                      </small>
                    </div>
                    {!m.active && <Tag tone="pending">Inactive</Tag>}
                    <button
                      className="icon-button"
                      aria-label={`Edit ${m.name}`}
                      disabled={!canManage || saving}
                      onClick={() => editMember(m)}
                    >
                      <Pencil size={15} />
                    </button>
                    <Confirm
                      title={`Remove ${m.name}?`}
                      description="They disappear from the calendar and the booking page. Past appointments keep their name."
                      confirmLabel="Remove"
                      onConfirm={() =>
                        demo.persistentWorkspace && m.id && m.version
                          ? mutate(
                              { kind: "staff.archive", staffId: m.id, expectedVersion: m.version },
                              (state, now) => removeStaff(state, m.name, now),
                              `${m.name} archived.`,
                            )
                          : run((s, t) => removeStaff(s, m.name, t), {
                              success: `${m.name} removed.`,
                            })
                      }
                    >
                      <button
                        className="icon-button"
                        disabled={!canManage || saving}
                        aria-label={`Remove ${m.name}`}
                      >
                        <Trash2 size={15} />
                      </button>
                    </Confirm>
                  </div>
                );
              })}
              <button
                className="button"
                disabled={!canManage || saving}
                onClick={() => editMember(null)}
              >
                <Plus size={15} />
                Add team member
              </button>
              {!demo.persistentWorkspace && (
                <DemoNote>
                  Team members are calendar resources in this demonstration. No accounts,
                  invitations or permissions exist.
                </DemoNote>
              )}
              {demo.persistentWorkspace && (
                <p className="muted">
                  Staff resources do not grant account access. Account invitations are not
                  configured.
                </p>
              )}
            </>
          )}

          {section === "availability" && (
            <>
              <p>
                Bookable {Object.values(prefs.weekly).filter((d) => d.enabled).length} days a week ·{" "}
                {prefs.holidays.length} closed date{prefs.holidays.length === 1 ? "" : "s"} · start
                times every {prefs.slotStep} minutes.
              </p>
              <Link className="button primary" to="/availability">
                Working hours, holidays and staff days <ArrowRight size={15} />
              </Link>
            </>
          )}

          {section === "policies" && (
            <>
              <NumberField
                label="Customers can cancel or reschedule until"
                suffix="hours before"
                max={168}
                value={prefs.cancellation}
                onChange={(cancellation) => set({ cancellation })}
              />
              <NumberField
                label="Minimum booking notice"
                suffix="hours"
                max={168}
                value={prefs.notice}
                onChange={(notice) => set({ notice })}
              />
              <NumberField
                label="Book up to"
                suffix="days ahead"
                min={1}
                max={365}
                value={prefs.advance}
                onChange={(advance) => set({ advance })}
              />
              <p className="muted">
                Customers see these terms on the booking page before they confirm.
              </p>
              <Link className="button" to="/simulator">
                See how policies play out <ArrowRight size={15} />
              </Link>
            </>
          )}

          {section === "reconfirmation" && (
            <>
              <p>
                Reminder {prefs.reminder} hours before · deadline {prefs.deadline} hours before ·{" "}
                {prefs.grace}-minute grace period ·{" "}
                {prefs.manualReview
                  ? "staff review before release"
                  : prefs.autoRelease
                    ? "automatic release"
                    : "no release"}
                .
              </p>
              <Link className="button primary" to="/reconfirmation">
                Configure reconfirmation <ArrowRight size={15} />
              </Link>
            </>
          )}

          {section === "notifications" && (
            <>
              {["Email", "SMS", "WhatsApp"].map((c) => (
                <Toggle
                  label={`${c} reminders`}
                  key={c}
                  checked={prefs.channels.includes(c)}
                  onChange={(on) =>
                    set({
                      channels: on ? [...prefs.channels, c] : prefs.channels.filter((v) => v !== c),
                    })
                  }
                />
              ))}
              <DemoNote>
                Notifications are simulated. They appear in Booking Pulse and each appointment’s
                activity; nothing is delivered.
              </DemoNote>
            </>
          )}

          {section === "trust" && (
            <>
              <p>
                Email verification {prefs.verification ? "on" : "off"} · duplicate prevention{" "}
                {prefs.duplicateDetection ? "on" : "off"} · up to {prefs.maxBookings} upcoming
                bookings per customer · {prefs.restricted.length} paused.
              </p>
              <Link className="button primary" to="/trust">
                Open Trust & Safety <ArrowRight size={15} />
              </Link>
            </>
          )}

          {section === "integrations" && (
            <>
              {INTEGRATIONS.map(([name, detail]) => (
                <div className="integration-row" key={name}>
                  <Plug size={20} aria-hidden="true" />
                  <div>
                    <strong>{name}</strong>
                    <small>{detail}</small>
                  </div>
                  <Tag tone="pending">Not connected · planned</Tag>
                </div>
              ))}
              <DemoNote>
                Placeholders only. This frontend demonstration connects to no external service.
              </DemoNote>
            </>
          )}

          {section === "operations" && (
            <>
              <p className="muted">
                Workspace operations and launch checks. This is not a platform administrator
                session.
              </p>
              <div className="inset-panel">
                <strong>
                  {demo.persistentWorkspace
                    ? "Database workspace preview"
                    : "Local sample workspace"}
                </strong>
                <p>
                  {demo.persistentWorkspace
                    ? "The current view shows server-owned records and is read-only."
                    : "Sample records are browser-only; do not enter real customer details."}
                </p>
                <span className="muted">
                  {demo.appointments.length} appointments · {demo.services.length} services ·{" "}
                  {demo.staff.length} staff resources in this view
                </span>
              </div>
              {[
                ["Account verification and recovery", "Required before public production sign-up"],
                [
                  "Real staff mutations and customer self-service",
                  "Not connected to the live database",
                ],
                [
                  "Shared request limits and tenant DB policies",
                  "Verify under a non-owner database role",
                ],
                [
                  "Backup and disaster recovery",
                  "Restore drill and recovery targets must be validated",
                ],
                [
                  "Notifications, billing and external services",
                  "Disabled until integrations are configured and tested",
                ],
                [
                  "Device accessibility and browser compatibility",
                  "Physical-device acceptance required",
                ],
              ].map(([title, detail]) => (
                <div key={title} className="integration-row">
                  <div>
                    <strong>{title}</strong>
                    <small>{detail}</small>
                  </div>
                  <Tag tone="pending">Release gate</Tag>
                </div>
              ))}
              <p className="muted">
                Platform-wide support, customer access, disabling organizations and restoring
                backups require independent administrator grants and a server audit trail. None of
                these operations can be performed here.
              </p>
              <Link className="button" to="/settings" search={{ section: "account" }}>
                Database account status <ArrowRight size={15} />
              </Link>
            </>
          )}

          {section === "data" &&
            (demo.persistentWorkspace ? (
              <section className="inset-panel">
                <h3>Demo data is not active in this workspace</h3>
                <p className="muted">
                  This workspace uses saved database records. The sample reset is available in the
                  browser demo and cannot change this workspace.
                </p>
              </section>
            ) : (
              <>
                <p>
                  Everything you see is stored in this browser only. Clearing it brings back the
                  Studio Bloom sample workspace.
                </p>
                <Confirm
                  title="Restore the sample workspace?"
                  description="All appointments, services, settings and waitlist entries in this browser are replaced by the sample data."
                  confirmLabel="Restore sample data"
                  onConfirm={resetDemo}
                >
                  <button className="button danger">Restore sample workspace</button>
                </Confirm>
                <Link className="button" to="/onboarding">
                  Set up your own business <ArrowRight size={15} />
                </Link>
              </>
            ))}
        </section>
      </div>

      <Dialog
        open={!!member}
        onOpenChange={(o) => {
          if (!o) setMember(null);
        }}
      >
        <DialogContent>
          <DialogTitle>{original ? "Edit team member" : "Add team member"}</DialogTitle>
          <DialogDescription>
            Renaming updates their appointments and service assignments.
          </DialogDescription>
          {member && (
            <form
              onSubmit={submitMember}
              noValidate
              inert={!canManage || saving}
              aria-busy={saving}
            >
              <Field label="Name">
                <input
                  value={member.name}
                  onChange={(e) => setMember({ ...member, name: e.target.value })}
                />
              </Field>
              <Field label="Role">
                <input
                  value={member.role}
                  onChange={(e) => setMember({ ...member, role: e.target.value })}
                />
              </Field>
              <Field label="Calendar colour">
                <select
                  value={member.color}
                  onChange={(e) =>
                    setMember({
                      ...member,
                      color:
                        e.target.value === "peach"
                          ? "peach"
                          : e.target.value === "mint"
                            ? "mint"
                            : "lavender",
                    })
                  }
                >
                  <option value="lavender">Lavender</option>
                  <option value="peach">Peach</option>
                  <option value="mint">Mint</option>
                </select>
              </Field>
              <Toggle
                label="Active"
                description="Inactive team members cannot be booked but keep their appointments."
                checked={member.active}
                onChange={(active) => setMember({ ...member, active })}
              />
              {error && (
                <p className="error" role="alert">
                  {error}
                </p>
              )}
              <button className="button primary full" type="submit">
                Save
              </button>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
