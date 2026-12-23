import { ArrowRight, Search } from "lucide-react";
import { formatDate, formatTime, startOf, type Status } from "@/lib/bookslot";
import { NewAppointmentButton } from "./appointment-form";
import { AnimatedList, Glide } from "./motion";
import { useDemo } from "./provider";
import { Avatar, EmptyState, PageHeader, StatusBadge } from "./ui";
import { useEffect, useState } from "react";
import { useAppointmentDirectory } from "./use-appointment-directory";

export type AppointmentsSearch = { q?: string; status?: string; when?: string };
const statuses: Status[] = [
  "Confirmed",
  "Awaiting reconfirmation",
  "Pending verification",
  "In progress",
  "Completed",
  "Cancelled",
  "No-show",
];

export function AppointmentsView({
  search,
  onChange,
}: {
  search: AppointmentsSearch;
  onChange: (change: AppointmentsSearch) => void;
}) {
  const { appointments, today, select, persistentWorkspace: live } = useDemo();
  const [privateQuery, setPrivateQuery] = useState("");
  useEffect(() => {
    if (live && search.q) onChange({ q: "" });
  }, [live?.id, search.q, onChange]);
  const query = live ? privateQuery : (search.q ?? "");
  const q = query.toLowerCase();
  const status = statuses.find((s) => s === search.status) ?? "";
  const when = search.when === "past" || search.when === "all" ? search.when : "upcoming";
  const inRange = appointments.filter(
    (a) => when === "all" || (when === "upcoming" ? a.date >= today.date : a.date < today.date),
  );
  const directory = useAppointmentDirectory(live?.id, live?.eventCursor, query, status, when);
  const filtered = live
    ? directory.records
    : inRange
        .filter(
          (a) =>
            (!status || a.status === status) &&
            `${a.name} ${a.email} ${a.service} ${a.staff}`.toLowerCase().includes(q),
        )
        .sort((a, b) => (when === "upcoming" ? startOf(a) - startOf(b) : startOf(b) - startOf(a)));

  return (
    <>
      <PageHeader
        title="Appointments"
        description="Every booking and where it stands. Select one to see its history and take action."
      >
        <NewAppointmentButton />
      </PageHeader>
      <section className="panel">
        <div className="list-toolbar">
          <Glide className="segmented" role="group" aria-label="Time range">
            {(["upcoming", "past", "all"] as const).map((w) => (
              <button
                key={w}
                className={when === w ? "selected" : ""}
                aria-pressed={when === w}
                onClick={() => onChange({ when: w })}
              >
                {w[0]?.toUpperCase()}
                {w.slice(1)}
              </button>
            ))}
          </Glide>
          <label className="search-field">
            <Search size={17} aria-hidden="true" />
            <input
              aria-label="Search appointments"
              type="search"
              value={query}
              maxLength={200}
              onChange={(e) =>
                live ? setPrivateQuery(e.target.value) : onChange({ q: e.target.value })
              }
              placeholder="Customer, service or specialist"
            />
          </label>
        </div>
        <Glide className="filter-tabs" role="group" aria-label="Status">
          {(["", ...statuses] as const).map((s) => {
            const count = inRange.filter((a) => !s || a.status === s).length;
            if (!live && s && !count && s !== status) return null;
            return (
              <button
                key={s}
                className={status === s ? "selected" : ""}
                aria-pressed={status === s}
                onClick={() => onChange({ status: s })}
              >
                {s || "All"}
                {!live && <span>{count}</span>}
              </button>
            );
          })}
        </Glide>
        {filtered.length > 0 && (
          <div className="appointment-table">
            <div className="appointment-table-head" aria-hidden="true">
              <span>CUSTOMER</span>
              <span>SERVICE & SPECIALIST</span>
              <span>DATE & TIME</span>
              <span>STATUS</span>
              <span />
            </div>
            <AnimatedList className="appointment-rows">
              {filtered.map((a) => (
                <button
                  className="appointment-table-row"
                  key={a.serverId || a.id}
                  onClick={() =>
                    live && a.serverId ? live.openAppointment?.(a.serverId) : select(a.id)
                  }
                >
                  <div className="agenda-person">
                    <Avatar name={a.initials} color={a.color} />
                    <span>
                      <strong>{a.name}</strong>
                      <small>{a.email}</small>
                    </span>
                  </div>
                  <div>
                    <strong>{a.service}</strong>
                    <small>
                      {a.staff} · {a.duration} min
                    </small>
                  </div>
                  <div>
                    <strong>{formatDate(a.date, "medium")}</strong>
                    <small>
                      {formatTime(a.time)}
                      {a.date === today.date ? " · Today" : ""}
                    </small>
                  </div>
                  <div>
                    <StatusBadge status={a.status} />
                    {a.originalId !== undefined && <small>Recovered slot</small>}
                    {a.recovery === "open" && <small>Held for waitlist</small>}
                  </div>
                  <ArrowRight size={16} aria-hidden="true" />
                </button>
              ))}
            </AnimatedList>
          </div>
        )}
        {live && directory.loading && <p role="status">Loading appointments…</p>}
        {live && directory.error && (
          <div role="alert">
            <p>{directory.error}</p>
            <button className="button" onClick={directory.retry}>
              Refresh appointments
            </button>
          </div>
        )}
        {!filtered.length && (!live || (!directory.loading && !directory.error)) && (
          <EmptyState icon={<Search size={28} aria-hidden="true" />} title="No appointments match">
            <p>Try another name, status or time range.</p>
            <button
              className="button"
              onClick={() => {
                setPrivateQuery("");
                onChange({ q: "", status: "", when: "all" });
              }}
            >
              Clear filters
            </button>
          </EmptyState>
        )}
        <div className="table-footer">
          <span>
            {filtered.length} appointment{filtered.length === 1 ? "" : "s"}
          </span>
          {live && (
            <div>
              <button
                className="button compact"
                disabled={directory.loading || !directory.hasPrevious}
                onClick={directory.previous}
              >
                Previous appointments
              </button>
              <button
                className="button compact"
                disabled={directory.loading || !directory.hasNext}
                onClick={directory.next}
              >
                Next appointments
              </button>
            </div>
          )}
        </div>
      </section>
    </>
  );
}
