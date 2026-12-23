import { useEffect, useState } from "react";
import { ArrowRight, Search, UsersRound } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import {
  correctCustomer,
  customerDirectory,
  formatDate,
  formatTime,
  setRestriction,
  updateCustomer,
  type Customer,
} from "@/lib/bookslot";
import { Glide } from "./motion";
import { useDemo } from "./provider";
import { Avatar, EmptyState, Field, PageHeader, StatusBadge, Tag, Toggle } from "./ui";
import { PersistentCustomers } from "./persistent-customers";

export type CustomersSearch = { q?: string; filter?: string; customer?: string };
const filters = ["All", "Upcoming", "No-shows", "Restricted", "Waitlist"] as const;

export function Customers({
  search,
  onChange,
}: {
  search: CustomersSearch;
  onChange: (change: CustomersSearch) => void;
}) {
  const demo = useDemo();
  if (demo.persistentWorkspace) return <PersistentCustomers search={search} onChange={onChange} />;
  const directory = customerDirectory(demo);
  const q = (search.q ?? "").toLowerCase();
  const filter = filters.find((f) => f === search.filter) ?? "All";
  const shown = directory.filter(
    (c) =>
      `${c.name} ${c.email} ${c.phone}`.toLowerCase().includes(q) &&
      (filter === "All" ||
        (filter === "Upcoming" && c.upcoming.length > 0) ||
        (filter === "No-shows" && c.noShows > 0) ||
        (filter === "Restricted" && c.restricted) ||
        (filter === "Waitlist" && c.waiting)),
  );
  const open = directory.find((c) => c.email === search.customer);

  return (
    <>
      <PageHeader
        title="Customers"
        description="Contact details and appointment history for everyone who has booked. Facts only — no scores."
      />
      <section className="panel">
        <div className="list-toolbar">
          <Glide className="filter-tabs" role="group" aria-label="Filter customers">
            {filters.map((f) => (
              <button
                key={f}
                className={filter === f ? "selected" : ""}
                aria-pressed={filter === f}
                onClick={() => onChange({ filter: f })}
              >
                {f}
              </button>
            ))}
          </Glide>
          <label className="search-field">
            <Search size={17} aria-hidden="true" />
            <input
              aria-label="Search customers"
              type="search"
              value={search.q ?? ""}
              onChange={(e) => onChange({ q: e.target.value })}
              placeholder="Name, email or phone"
            />
          </label>
        </div>
        {shown.map((c) => {
          const next = c.upcoming[0];
          return (
            <button
              className="customer-row"
              key={c.email}
              onClick={() => onChange({ customer: c.email })}
            >
              <Avatar name={c.initials} color={c.color} />
              <div>
                <strong>{c.name}</strong>
                <small>{c.email}</small>
              </div>
              <div>
                <strong>
                  {next
                    ? `${formatDate(next.date, "medium")}, ${formatTime(next.time)}`
                    : "No upcoming visit"}
                </strong>
                <small>
                  {c.completed} attended · {c.noShows} no-show{c.noShows === 1 ? "" : "s"} ·{" "}
                  {c.cancelled} cancelled
                </small>
              </div>
              <div className="customer-tags">
                {c.restricted && <Tag tone="bad">Online booking paused</Tag>}
                {c.allowed && <Tag tone="good">Limit exception</Tag>}
                {c.waiting && <Tag tone="active">On waitlist</Tag>}
              </div>
              <ArrowRight size={16} aria-hidden="true" />
            </button>
          );
        })}
        {!shown.length && (
          <EmptyState
            icon={<UsersRound size={28} aria-hidden="true" />}
            title={directory.length ? "No customers match" : "No customers yet"}
          >
            <p>
              {directory.length
                ? "Try another search or filter."
                : "Customers appear here after their first booking."}
            </p>
            {directory.length > 0 && (
              <button className="button" onClick={() => onChange({ q: "", filter: "All" })}>
                Clear filters
              </button>
            )}
          </EmptyState>
        )}
      </section>
      <Dialog
        open={!!open}
        onOpenChange={(o) => {
          if (!o) onChange({ customer: "" });
        }}
      >
        <DialogContent className="appointment-dialog">
          {open && (
            <Profile
              key={open.email}
              customer={open}
              onMoved={(email) => onChange({ customer: email })}
              onOpenAppointment={(id) => {
                onChange({ customer: "" });
                demo.select(id);
              }}
            />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

function Profile({
  customer: c,
  onMoved,
  onOpenAppointment,
}: {
  customer: Customer;
  onMoved: (email: string) => void;
  onOpenAppointment: (id: number) => void;
}) {
  const { run } = useDemo();
  const [editing, setEditing] = useState(false);
  const [contact, setContact] = useState({ name: c.name, email: c.email, phone: c.phone });
  const [notes, setNotes] = useState(c.meta.notes);
  const [error, setError] = useState("");
  useEffect(() => setNotes(c.meta.notes), [c.meta.notes]);
  const checks = c.appointments
    .flatMap((a) =>
      a.history.filter((h) => h.kind === "verification").map((h) => ({ ...h, id: a.id })),
    )
    .sort((a, b) => b.at - a.at);
  const past = c.appointments.filter((a) => !c.upcoming.includes(a));

  function saveContact() {
    const result = run((s, t) => correctCustomer(s, c.email, contact, t), {
      quiet: true,
      success: "Contact record corrected.",
    });
    setError(result.error ?? "");
    if (!result.error) {
      setEditing(false);
      onMoved(contact.email.trim().toLowerCase());
    }
  }

  return (
    <>
      <span className="eyebrow">CUSTOMER PROFILE</span>
      <DialogTitle>{c.name}</DialogTitle>
      <DialogDescription>
        {c.email}
        {c.phone ? ` · ${c.phone}` : ""}
      </DialogDescription>
      <div className="profile-figures">
        <div>
          <strong>{c.upcoming.length}</strong>
          <span>upcoming</span>
        </div>
        <div>
          <strong>{c.completed}</strong>
          <span>attended</span>
        </div>
        <div>
          <strong>{c.noShows}</strong>
          <span>no-shows</span>
        </div>
        <div>
          <strong>{c.cancelled}</strong>
          <span>cancelled</span>
        </div>
      </div>

      {editing ? (
        <div className="inset-panel">
          <h3>Correct contact details</h3>
          <Field label="Name">
            <input
              value={contact.name}
              onChange={(e) => setContact({ ...contact, name: e.target.value })}
            />
          </Field>
          <div className="form-row">
            <Field label="Email">
              <input
                type="email"
                value={contact.email}
                onChange={(e) => setContact({ ...contact, email: e.target.value })}
              />
            </Field>
            <Field label="Phone">
              <input
                type="tel"
                value={contact.phone}
                onChange={(e) => setContact({ ...contact, phone: e.target.value })}
              />
            </Field>
          </div>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          <div className="manage-actions">
            <button className="button primary" onClick={saveContact}>
              Save correction
            </button>
            <button className="button" onClick={() => setEditing(false)}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <button className="button compact" onClick={() => setEditing(true)}>
          Correct contact details
        </button>
      )}

      <h3>Upcoming appointments</h3>
      <AppointmentList
        items={c.upcoming}
        onOpen={onOpenAppointment}
        empty="No upcoming appointments."
      />
      <h3>Appointment & attendance history</h3>
      <AppointmentList items={past} onOpen={onOpenAppointment} empty="No past appointments." />
      <p className="muted">
        Open a finished appointment to correct an attendance record that was entered wrongly.
      </p>

      <h3>Verification history</h3>
      {checks.length ? (
        <ul className="plain-list">
          {checks.map((h, i) => (
            <li key={i}>
              {h.text}
              <small>
                {new Date(h.at).toLocaleDateString("en-US", { dateStyle: "medium" })} · appointment
                #{h.id}
              </small>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">No verification has been recorded for this customer.</p>
      )}

      <h3>Notes & preferences</h3>
      <Field label="Internal notes">
        <textarea
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          placeholder="Visible to your team only"
        />
      </Field>
      <button
        className="button compact"
        disabled={notes === c.meta.notes}
        onClick={() =>
          run((s) => updateCustomer(s, c.email, { notes }), { success: "Notes saved." })
        }
      >
        Save notes
      </button>
      <Field
        label="Preferred contact channel"
        hint="Recorded for your team. No messages are sent in this demonstration."
      >
        <select
          value={c.meta.channel}
          onChange={(e) => run((s) => updateCustomer(s, c.email, { channel: e.target.value }))}
        >
          <option>Email</option>
          <option>SMS</option>
          <option>WhatsApp</option>
          <option>No reminders</option>
        </select>
      </Field>

      <h3>Manual booking controls</h3>
      <Toggle
        label="Pause online booking for this customer"
        description="They are asked to contact you instead. Staff can still book for them."
        checked={c.restricted}
        onChange={(on) => run((s, t) => setRestriction(s, c.email, "restricted", on, t))}
      />
      <Toggle
        label="Exempt from booking limits"
        description="Ignores the maximum number of upcoming bookings and any pause above."
        checked={c.allowed}
        onChange={(on) => run((s, t) => setRestriction(s, c.email, "allowed", on, t))}
      />
    </>
  );
}

function AppointmentList({
  items,
  onOpen,
  empty,
}: {
  items: Customer["appointments"];
  onOpen: (id: number) => void;
  empty: string;
}) {
  if (!items.length) return <p className="muted">{empty}</p>;
  return (
    <div className="customer-history">
      {items.map((a) => (
        <button key={a.id} onClick={() => onOpen(a.id)}>
          <span>
            <strong>
              {formatDate(a.date, "medium")} · {formatTime(a.time)}
            </strong>
            <small>
              {a.service} with {a.staff}
              {a.originalId !== undefined ? " · recovered slot" : ""}
            </small>
          </span>
          <StatusBadge status={a.status} />
        </button>
      ))}
    </div>
  );
}
