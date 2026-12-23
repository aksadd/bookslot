import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowLeft, Mic, MicOff, PhoneOff, Users, Video, VideoOff } from "lucide-react";
import {
  endTime,
  formatDate,
  formatTime,
  initialsOf,
  isUpcoming,
  serviceOf,
  startOf,
} from "@/lib/bookslot";
import { Glide } from "./motion";
import { useDemo } from "./provider";
import { Brand, DemoNote, LoadingScreen, StatusBadge } from "./ui";

function until(mins: number) {
  if (mins > 1440)
    return `Starts in ${Math.floor(mins / 1440)} day${Math.floor(mins / 1440) === 1 ? "" : "s"}`;
  if (mins > 60) return `Starts in ${Math.floor(mins / 60)} h ${mins % 60} min`;
  if (mins > 0) return `Starts in ${mins} minute${mins === 1 ? "" : "s"}`;
  return mins > -1 ? "Starting now" : `Started ${-mins} minute${mins === -1 ? "" : "s"} ago`;
}

function Tile({
  name,
  label,
  camera,
  mic,
  self = false,
}: {
  name: string;
  label: string;
  camera: boolean;
  mic: boolean;
  self?: boolean;
}) {
  return (
    <div className={`meeting-tile ${camera ? "camera-on" : ""} ${self ? "self" : ""}`}>
      <span className="meeting-avatar" aria-hidden="true">
        {initialsOf(name)}
      </span>
      <span className="meeting-name">
        {mic ? <Mic size={13} aria-hidden="true" /> : <MicOff size={13} aria-hidden="true" />}
        {name} · {label}
      </span>
      <span className="meeting-camera-note">
        {camera ? "Camera on (simulated picture)" : "Camera off"}
      </span>
    </div>
  );
}

/** A simulated virtual appointment. No camera, microphone or network connection is ever used. */
export function Meeting({ id }: { id: number | undefined }) {
  const demo = useDemo();
  const { appointments, today, now, business, hydrated, prefs } = demo;
  const [stage, setStage] = useState<"lobby" | "meeting" | "ended">("lobby");
  const [role, setRole] = useState<"customer" | "specialist">("customer");
  const [mic, setMic] = useState(true);
  const [camera, setCamera] = useState(true);
  const [joinedAt, setJoinedAt] = useState(0);
  const [otherJoined, setOtherJoined] = useState(false);

  const virtual = appointments.filter((a) => serviceOf(demo, a).location === "Virtual");
  const a =
    appointments.find((x) => x.id === id) ??
    virtual
      .filter((x) => isUpcoming(x.status) && startOf(x) >= today.abs - 60)
      .sort((x, y) => startOf(x) - startOf(y))[0] ??
    virtual[0];

  // The other participant "arrives" a few seconds after you join.
  useEffect(() => {
    if (stage !== "meeting") return;
    setOtherJoined(false);
    const timer = setTimeout(() => setOtherJoined(true), 2500);
    return () => clearTimeout(timer);
  }, [stage]);

  // A one-second tick for the elapsed timer while in the meeting.
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (stage !== "meeting") return;
    const timer = setInterval(() => setTick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [stage]);

  if (!hydrated) return <LoadingScreen label="Opening the meeting room…" />;

  const me = a ? (role === "customer" ? a.name : a.staff) : "You";
  const other = a ? (role === "customer" ? a.staff : a.name) : "Other participant";
  const elapsed = Math.max(0, Math.floor(((tick || now) - joinedAt) / 1000));
  const joinable = a
    ? a.status !== "Cancelled" && a.status !== "No-show" && a.status !== "Completed"
    : false;

  return (
    <div className="meeting" data-testid="meeting-ready">
      <header className="meeting-header">
        <Link to="/welcome" aria-label="Bookslot home">
          <Brand />
        </Link>
        <span className="demo-pill">
          <span />
          Simulated meeting — no camera or microphone is used
        </span>
        <Link className="button compact" to={role === "customer" ? "/manage" : "/calendar"}>
          <ArrowLeft size={14} />
          {role === "customer" ? "My appointment" : "Calendar"}
        </Link>
      </header>

      {!a ? (
        <main className="meeting-lobby">
          <section className="panel meeting-card">
            <h1>No virtual appointment yet</h1>
            <p className="muted">
              Book a service that takes place online, then open its meeting room from the
              appointment.
            </p>
            <Link className="button primary" to="/book">
              Book an appointment
            </Link>
          </section>
        </main>
      ) : stage === "meeting" ? (
        <main className="meeting-room">
          <div className="meeting-stage">
            {otherJoined ? (
              <Tile
                name={other}
                label={role === "customer" ? "Specialist" : "Customer"}
                camera
                mic
              />
            ) : (
              <div className="meeting-tile waiting">
                <Users size={26} aria-hidden="true" />
                <span>Waiting for {other} to join…</span>
              </div>
            )}
            <Tile name={me} label="You" camera={camera} mic={mic} self />
          </div>
          <div className="meeting-bar">
            <div>
              <strong>{a.service}</strong>
              <small role="timer">
                {String(Math.floor(elapsed / 60)).padStart(2, "0")}:
                {String(elapsed % 60).padStart(2, "0")} · scheduled until{" "}
                {formatTime(endTime(a.time, a.duration))}
              </small>
              <span className={`connection-state ${otherJoined ? "" : "connecting"}`} role="status">
                <i aria-hidden="true" />
                {otherJoined ? "Connected (simulated)" : "Connecting (simulated)…"}
              </span>
            </div>
            <div className="meeting-controls">
              <button
                className={`meeting-control ${mic ? "" : "off"}`}
                aria-pressed={!mic}
                aria-label={mic ? "Mute microphone (simulated)" : "Unmute microphone (simulated)"}
                onClick={() => setMic((v) => !v)}
              >
                {mic ? <Mic size={19} /> : <MicOff size={19} />}
              </button>
              <button
                className={`meeting-control ${camera ? "" : "off"}`}
                aria-pressed={!camera}
                aria-label={camera ? "Turn camera off (simulated)" : "Turn camera on (simulated)"}
                onClick={() => setCamera((v) => !v)}
              >
                {camera ? <Video size={19} /> : <VideoOff size={19} />}
              </button>
              <button className="meeting-control leave" onClick={() => setStage("ended")}>
                <PhoneOff size={19} aria-hidden="true" />
                Leave
              </button>
            </div>
          </div>
        </main>
      ) : (
        <main className="meeting-lobby">
          <section className="meeting-preview">
            <Tile name={me} label="You" camera={camera} mic={mic} self />
            <div className="meeting-controls">
              <button
                className={`meeting-control ${mic ? "" : "off"}`}
                aria-pressed={!mic}
                aria-label={mic ? "Mute microphone (simulated)" : "Unmute microphone (simulated)"}
                onClick={() => setMic((v) => !v)}
              >
                {mic ? <Mic size={19} /> : <MicOff size={19} />}
              </button>
              <button
                className={`meeting-control ${camera ? "" : "off"}`}
                aria-pressed={!camera}
                aria-label={camera ? "Turn camera off (simulated)" : "Turn camera on (simulated)"}
                onClick={() => setCamera((v) => !v)}
              >
                {camera ? <Video size={19} /> : <VideoOff size={19} />}
              </button>
            </div>
            <DemoNote>
              These switches only change what you see here. Your browser is never asked for camera
              or microphone access.
            </DemoNote>
          </section>

          <section className="panel meeting-card">
            <span className="eyebrow">
              {stage === "ended" ? "YOU LEFT THE MEETING" : "WAITING ROOM"}
            </span>
            <h1>{a.service}</h1>
            <StatusBadge status={a.status} />
            <dl className="booking-summary">
              <div>
                <dt>When</dt>
                <dd>
                  {formatDate(a.date, "full")}
                  <br />
                  {formatTime(a.time)} – {formatTime(endTime(a.time, a.duration))} ·{" "}
                  {prefs.timezone.replace("_", " ")}
                </dd>
              </div>
              <div>
                <dt>Hosted by</dt>
                <dd>{business}</dd>
              </div>
              <div>
                <dt>Participants</dt>
                <dd>
                  {a.staff} · Specialist
                  <br />
                  {a.name} · Customer
                </dd>
              </div>
            </dl>
            {joinable && (
              <p className="meeting-countdown" role="timer">
                {until(startOf(a) - today.abs)}
              </p>
            )}
            <Glide className="segmented" role="group" aria-label="Join as">
              <button
                className={role === "customer" ? "selected" : ""}
                aria-pressed={role === "customer"}
                onClick={() => setRole("customer")}
              >
                Join as {a.name.split(" ")[0]}
              </button>
              <button
                className={role === "specialist" ? "selected" : ""}
                aria-pressed={role === "specialist"}
                onClick={() => setRole("specialist")}
              >
                Join as {a.staff.split(" ")[0]}
              </button>
            </Glide>
            {joinable ? (
              <button
                className="button primary full"
                onClick={() => {
                  setJoinedAt(Date.now());
                  setTick(Date.now());
                  setStage("meeting");
                }}
              >
                {stage === "ended" ? "Rejoin meeting" : "Join meeting"}
              </button>
            ) : (
              <p className="inset-panel">
                This appointment is {a.status.toLowerCase()}, so its meeting room is closed.
              </p>
            )}
          </section>
        </main>
      )}
    </div>
  );
}
