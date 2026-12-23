import { formatDuration, formatTime, timeLens } from "@/lib/bookslot";
import { AnimatedNumber } from "./motion";
import { useDemo } from "./provider";
import { useLensPage } from "./use-lens-page";
import type { LensRead } from "@/lib/bookslot/lens-read";

/** Time Lens: busy periods, gaps, staff utilisation and unused capacity for one day. */
export function TimeLens({ date, staffName = "" }: { date: string; staffName?: string }) {
  const demo = useDemo();
  const live = demo.persistentWorkspace;
  const staffId = staffName
    ? demo.staff.find((member) => member.name === staffName)?.id
    : undefined;
  const remote = useLensPage(live?.id, live?.eventCursor, date, staffId);
  if (live && remote.loading)
    return (
      <p className="muted lens-empty" role="status">
        Loading Time Lens…
      </p>
    );
  if (live && (remote.error || (staffName && !staffId)))
    return (
      <div className="muted lens-empty" role="alert">
        <p>{remote.error || "This specialist is unavailable."}</p>
        <button className="button compact" onClick={remote.retry}>
          Refresh Time Lens
        </button>
      </div>
    );
  const lens: LensRead = live ? remote.lens! : timeLens(demo, date, staffName);
  const tallest = Math.max(60, ...lens.hours.map((h) => h.busy));

  if (!lens.capacity && !lens.booked)
    return (
      <p className="muted lens-empty">
        The business is closed on this day, so there is no capacity to analyse.
      </p>
    );

  return (
    <div className="lens">
      <div className="lens-figures">
        <div>
          <strong>
            <AnimatedNumber value={lens.utilization} />%
          </strong>
          <span>of working time booked</span>
        </div>
        <div>
          <strong>{formatDuration(lens.unused)}</strong>
          <span>unused capacity</span>
        </div>
        <div>
          <strong>{lens.peak ? lens.peak.label : "—"}</strong>
          <span>busiest hour</span>
        </div>
      </div>
      <div
        className="lens-chart"
        role="img"
        aria-label={`Booked minutes per hour. ${lens.peak ? `Busiest at ${lens.peak.label}.` : "No bookings."}`}
      >
        {lens.hours.map((hour) => (
          <div
            key={hour.label}
            data-tip={hour.busy ? `${formatDuration(hour.busy)} booked` : "Nothing booked"}
          >
            <i
              style={{ height: `${Math.max(3, (hour.busy / tallest) * 100)}%` }}
              className={hour.busy ? "" : "idle"}
            />
            <span>{hour.label}</span>
          </div>
        ))}
      </div>
      <div className="lens-columns">
        <div>
          <h3>Staff utilisation</h3>
          {lens.staff.map((member) => (
            <div className="lens-staff" key={member.name}>
              <span>
                {member.name}
                <small>
                  {member.capacity
                    ? `${formatDuration(member.booked)} of ${formatDuration(member.capacity)}`
                    : "Not working"}
                </small>
              </span>
              <div
                className="utilization-bar"
                role="progressbar"
                aria-valuenow={member.percent}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label={`${member.name} utilisation`}
              >
                <i style={{ width: `${member.percent}%` }} />
              </div>
              <b>{member.percent}%</b>
            </div>
          ))}
        </div>
        <div>
          <h3>Largest gaps</h3>
          {lens.gaps.slice(0, 4).map((gap) => (
            <p className="lens-gap" key={`${gap.staff}-${gap.start}`}>
              <span>
                {gap.startLabel || formatTime(gap.start)} – {gap.endLabel || formatTime(gap.end)}
              </span>
              <small>
                {gap.staff} · {formatDuration(gap.minutes)} free
              </small>
            </p>
          ))}
          {!lens.gaps.length && <p className="muted">No free stretch of 30 minutes or more.</p>}
          {lens.recoverable > 0 && (
            <p className="lens-gap">
              <span>{formatDuration(lens.recoverable)} held for Slot Rescue</span>
              <small>Released time waiting for the waitlist</small>
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
