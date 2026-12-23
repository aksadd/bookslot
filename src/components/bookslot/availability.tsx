import { useState, type FormEvent } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowRight, X } from "lucide-react";
import {
  formatDate,
  isUpcoming,
  saveStaff,
  updatePreferences,
  type DayHours,
  type Preferences,
} from "@/lib/bookslot";
import { useDemo } from "./provider";
import { NumberField, PageHeader } from "./ui";
import { usePreferencesEditor, PreferencesSaveBar } from "./preferences-editor";
import { useResourceMutation } from "./use-resource-mutation";

export const WEEK = [
  ["1", "Monday"],
  ["2", "Tuesday"],
  ["3", "Wednesday"],
  ["4", "Thursday"],
  ["5", "Friday"],
  ["6", "Saturday"],
  ["0", "Sunday"],
] as const;

/** Weekly opening hours editor, shared with onboarding. */
export function WeeklyHours({
  weekly,
  onChange,
  disabled = false,
}: {
  weekly: Preferences["weekly"];
  onChange: (key: string, hours: DayHours) => void;
  disabled?: boolean;
}) {
  return (
    <div className="hours-list">
      {WEEK.map(([key, name]) => {
        const hours = weekly[key] ?? { enabled: false, start: "09:00", end: "18:00" };
        return (
          <div className="working-hours" key={key}>
            <label className="check-label">
              <input
                type="checkbox"
                disabled={disabled}
                checked={hours.enabled}
                onChange={(e) => onChange(key, { ...hours, enabled: e.target.checked })}
              />
              <span>{name}</span>
            </label>
            {hours.enabled ? (
              <>
                <input
                  aria-label={`${name} opening time`}
                  disabled={disabled}
                  type="time"
                  step={900}
                  value={hours.start}
                  onChange={(e) => onChange(key, { ...hours, start: e.target.value })}
                />
                <span aria-hidden="true">to</span>
                <input
                  aria-label={`${name} closing time`}
                  disabled={disabled}
                  type="time"
                  step={900}
                  value={hours.end}
                  onChange={(e) => onChange(key, { ...hours, end: e.target.value })}
                />
              </>
            ) : (
              <span className="muted closed-label">Closed</span>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function Availability() {
  const demo = useDemo();
  const { staff, appointments, today, run } = demo;
  const editor = usePreferencesEditor(),
    mutate = useResourceMutation();
  const { prefs, set } = editor;
  const [holiday, setHoliday] = useState("");
  const bookedOn = (date: string) =>
    appointments.filter((a) => a.date === date && isUpcoming(a.status)).length;

  function addHoliday(event: FormEvent) {
    event.preventDefault();
    if (!holiday || prefs.holidays.includes(holiday)) return;
    set(
      { holidays: [...prefs.holidays, holiday].sort() },
      `${formatDate(holiday, "medium")} closed for bookings`,
    );
    setHoliday("");
  }

  return (
    <>
      <PageHeader
        title="Availability"
        description="When customers can book. The booking page, the calendar and staff bookings all use these rules."
      >
        <Link
          to="/book"
          search={demo.persistentWorkspace ? { business: demo.persistentWorkspace.id } : {}}
          className="button"
        >
          See it on the booking page <ArrowRight size={15} />
        </Link>
      </PageHeader>
      <PreferencesSaveBar editor={editor} />
      <div className="settings-grid">
        <section className="panel settings-panel">
          <h2>Weekly working hours</h2>
          <p className="muted">
            Business hours in {prefs.timezone.replace("_", " ")}.{" "}
            {demo.persistentWorkspace
              ? "Review your draft, then save settings."
              : "Saved as you change them."}
          </p>
          <WeeklyHours
            disabled={!editor.canEdit || editor.saving}
            weekly={prefs.weekly}
            onChange={(key, hours) => set({ weekly: { ...prefs.weekly, [key]: hours } })}
          />
        </section>

        <div className="settings-stack">
          <section className="panel settings-panel">
            <h2>Holidays & closed dates</h2>
            <p className="muted">Nobody can book on these dates.</p>
            <form className="inline-form" onSubmit={addHoliday}>
              <input
                aria-label="Date to close"
                type="date"
                min={today.date}
                required
                value={holiday}
                onChange={(e) => setHoliday(e.target.value)}
              />
              <button className="button compact" type="submit">
                Close this date
              </button>
            </form>
            {holiday && bookedOn(holiday) > 0 && (
              <p className="inset-panel">
                {bookedOn(holiday)} appointment{bookedOn(holiday) === 1 ? " is" : "s are"} already
                booked that day. They stay on the calendar until you reschedule or cancel them.
              </p>
            )}
            {prefs.holidays.map((d) => (
              <div className="setting-row" key={d}>
                <span>
                  {formatDate(d, "full")}
                  {bookedOn(d) > 0 && (
                    <small>
                      {bookedOn(d)} existing appointment{bookedOn(d) === 1 ? "" : "s"} still booked
                    </small>
                  )}
                </span>
                <button
                  className="icon-button"
                  aria-label={`Reopen ${formatDate(d, "long")}`}
                  onClick={() =>
                    set(
                      { holidays: prefs.holidays.filter((h) => h !== d) },
                      `${formatDate(d, "medium")} reopened for bookings`,
                    )
                  }
                >
                  <X size={15} />
                </button>
              </div>
            ))}
            {!prefs.holidays.length && <p className="muted">No closed dates.</p>}
          </section>

          <section className="panel settings-panel">
            <h2>Booking window</h2>
            <NumberField
              label="Minimum notice"
              suffix="hours"
              max={168}
              value={prefs.notice}
              onChange={(notice) => set({ notice })}
              hint="How far ahead a customer must book."
            />
            <NumberField
              label="Book up to"
              suffix="days ahead"
              min={1}
              max={365}
              value={prefs.advance}
              onChange={(advance) => set({ advance })}
            />
            <label className="field">
              <span>Offer start times every</span>
              <select
                value={prefs.slotStep}
                onChange={(e) => set({ slotStep: Number(e.target.value) })}
              >
                {[15, 30, 60].map((n) => (
                  <option key={n} value={n}>
                    {n} minutes
                  </option>
                ))}
              </select>
            </label>
          </section>
        </div>

        <section className="panel settings-panel wide">
          <h2>Staff days off</h2>
          <p className="muted">
            Mark the weekdays each specialist does not work. Add or remove team members in{" "}
            <Link className="text-button" to="/settings" search={{ section: "team" }}>
              Settings
            </Link>
            .
          </p>
          <div className="staff-days">
            {staff.map((member) => (
              <div key={member.name} role="group" aria-label={`${member.name} working days`}>
                <strong>
                  {member.name}
                  {!member.active && <small> · inactive</small>}
                </strong>
                <div className="day-chips">
                  {WEEK.map(([key, name]) => {
                    const off = member.daysOff.includes(Number(key));
                    const closed = !prefs.weekly[key]?.enabled;
                    return (
                      <button
                        key={key}
                        aria-pressed={!off && !closed}
                        disabled={closed || !editor.canEdit || editor.saving}
                        className={off || closed ? "" : "chosen"}
                        title={
                          closed ? "Business closed" : off ? `${name}: day off` : `${name}: working`
                        }
                        onClick={() => {
                          const draft = {
                            ...member,
                            daysOff: off
                              ? member.daysOff.filter((d) => d !== Number(key))
                              : [...member.daysOff, Number(key)],
                          };
                          if (demo.persistentWorkspace && member.id && member.version) {
                            const { id: _id, version: _version, ...fields } = draft;
                            void mutate(
                              {
                                kind: "staff.save",
                                staffId: member.id,
                                expectedVersion: member.version,
                                draft: fields,
                              },
                              (state, now) => saveStaff(state, draft, member.name, now),
                              "Working days saved.",
                            );
                            return;
                          }
                          run((s, t) =>
                            saveStaff(
                              s,
                              {
                                ...member,
                                daysOff: off
                                  ? member.daysOff.filter((d) => d !== Number(key))
                                  : [...member.daysOff, Number(key)],
                              },
                              member.name,
                              t,
                            ),
                          );
                        }}
                      >
                        {name.slice(0, 3)}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </section>
      </div>
    </>
  );
}
