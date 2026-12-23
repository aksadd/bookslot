import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
} from "react";
import { Link } from "@tanstack/react-router";
import { ArrowRight, CalendarDays, Check, Clock3, Plus, RefreshCw, Undo2, X } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import {
  eligibleEntries,
  expireOffers,
  formatDate,
  formatDuration,
  formatTime,
  joinWaitlist,
  leaveWaitlist,
  offerSlot,
  recoveryStats,
  relativeTime,
  respondToOffer,
  returnSlot,
  startOf,
  type Appointment,
  type RecoveryOffer,
} from "@/lib/bookslot";
import { AnimatedList, AnimatedNumber } from "./motion";
import { useDemo, type Demo } from "./provider";
import {
  Avatar,
  Confirm,
  DemoNote,
  EmptyState,
  Field,
  PageHeader,
  RescueMark,
  Tag,
  Toggle,
} from "./ui";
import { publicRequest, RequestError } from "@/lib/bookslot/public-client";
import { requireUnambiguousInstant } from "@/lib/bookslot/instants";
import { toast } from "sonner";
import { PreferencesSaveBar, usePreferencesEditor } from "./preferences-editor";

type PersistentWaitlistEntry = {
  id: string;
  name: string;
  service: string;
  staff: string;
  state: "active" | "offered" | "fulfilled" | "cancelled" | "expired";
  version: number;
  earliestAt: number;
  latestAt: number;
  joinedAt: number;
  contactConsent: boolean;
  contactVerified: boolean;
};
type PersistentWaitlist = {
  entries: PersistentWaitlistEntry[];
  offers: {
    id: string;
    entryId: string;
    customer: string;
    state: string;
    expiresAt: number;
    originalId: string;
    appointmentId: string | null;
    date: string;
    time: string;
    service: string;
    staff: string;
  }[];
  releasedSlots: {
    id: string;
    version: number;
    date: string;
    time: string;
    startsAt: number;
    duration: number;
    service: string;
    staff: string;
    skippedEntryIds: string[];
  }[];
  version: number;
};

const offerTone = {
  active: "pending",
  accepted: "good",
  declined: "bad",
  expired: "bad",
  withdrawn: "pending",
} as const;

export function WaitlistView() {
  const demo = useDemo();
  return demo.persistentWorkspace ? <PersistentWaitlistView /> : <DemoWaitlistView />;
}

function DemoWaitlistView() {
  const demo = useDemo();
  const { appointments, waitlist, offers, events, prefs, now, select, run } = demo;
  const [adding, setAdding] = useState(false);
  const stats = recoveryStats(demo);
  const open = appointments
    .filter((a) => a.recovery === "open")
    .sort((a, b) => startOf(a) - startOf(b));
  const recovered = appointments
    .filter((a) => a.originalId !== undefined)
    .sort((a, b) => b.createdAt - a.createdAt);
  const closed = offers
    .filter((o) => o.status !== "active")
    .sort((a, b) => (b.resolvedAt ?? 0) - (a.resolvedAt ?? 0));
  const activity = events.filter((e) => e.kind === "recovery").slice(0, 8);

  return (
    <>
      <PageHeader
        title="Slot Recovery Center"
        description="When an appointment is cancelled, the time is held here and offered to people who are waiting."
      >
        <button className="button primary" onClick={() => setAdding(true)}>
          <Plus size={16} />
          Add to waitlist
        </button>
      </PageHeader>

      <div className="recovery-banner">
        <div>
          <span className="eyebrow">
            <RescueMark waiting={open.length > 0 && !stats.recovered} pulseKey={stats.recovered} />
            SLOT RESCUE
          </span>
          <h2>
            {open.length
              ? `${open.length} released slot${open.length === 1 ? "" : "s"} to recover`
              : "No released slots right now"}
          </h2>
          <p>
            {prefs.recoveryMode === "auto"
              ? "Offers go out automatically to the longest-waiting eligible customer."
              : "You choose who receives each offer."}{" "}
            Offers last {prefs.offerMinutes} minutes.{" "}
            <Link className="text-button" to="/reconfirmation">
              Change recovery settings
            </Link>
          </p>
        </div>
        <div className="recovery-banner-stat">
          <strong>
            <AnimatedNumber value={stats.recovered} />
          </strong>
          <span>
            slot{stats.recovered === 1 ? "" : "s"} recovered
            <br />
            {formatDuration(stats.recoveredMinutes)} refilled
          </span>
        </div>
      </div>

      <ol className="recovery-flow" aria-label="How recovery works">
        <li className={open.length ? "reached" : ""}>
          <span>1</span>Slot released
        </li>
        <li className={stats.active || closed.length ? "reached" : ""}>
          <span>2</span>Offered to the waitlist
        </li>
        <li className={closed.length ? "reached" : ""}>
          <span>3</span>Accepted, declined or expired
        </li>
        <li className={stats.recovered || stats.returned ? "reached" : ""}>
          <span>4</span>Recovered — or back to availability
        </li>
      </ol>

      <div className="recovery-layout">
        <div className="recovery-main">
          <AnimatedList className="recovery-released">
            {open.map((slot) => (
              <div key={slot.id}>
                <ReleasedSlot slot={slot} />
              </div>
            ))}
          </AnimatedList>
          {!open.length && (
            <section className="panel">
              <EmptyState
                icon={<CalendarDays size={30} aria-hidden="true" />}
                title="Nothing to recover"
              >
                <p>
                  Cancel an upcoming appointment — as the business or from the customer’s “My
                  appointment” page — and its time will be held here for your waitlist.
                </p>
                <Link className="button" to="/appointments">
                  Go to appointments <ArrowRight size={15} />
                </Link>
              </EmptyState>
            </section>
          )}

          <section className="panel">
            <div className="section-heading">
              <div>
                <h2>
                  Recovered slots <span className="subtle-count">{recovered.length}</span>
                </h2>
                <p>
                  Each one is a new appointment linked to the cancelled original, which keeps its
                  own history.
                </p>
              </div>
            </div>
            <AnimatedList>
              {recovered.map((a) => {
                const original = appointments.find((x) => x.id === a.originalId);
                return (
                  <button
                    className="waiting-person recovered-row"
                    key={a.id}
                    onClick={() => select(a.id)}
                  >
                    <Avatar name={a.initials} color="mint" />
                    <div>
                      <strong>
                        {a.name} · {a.service}
                      </strong>
                      <small>
                        {formatDate(a.date, "medium")} at {formatTime(a.time)} · released by{" "}
                        {original?.name ?? "a previous booking"} (#{a.originalId})
                      </small>
                    </div>
                    <ArrowRight size={16} aria-hidden="true" />
                  </button>
                );
              })}
            </AnimatedList>
            {!recovered.length && <p className="panel-empty">No slot has been recovered yet.</p>}
          </section>
        </div>

        <div className="recovery-side">
          <section className="panel">
            <div className="section-heading">
              <div>
                <h2>
                  Waiting customers <span className="subtle-count">{waitlist.length}</span>
                </h2>
                <p>Longest wait first.</p>
              </div>
            </div>
            <AnimatedList>
              {waitlist
                .slice()
                .sort((a, b) => a.joinedAt - b.joinedAt)
                .map((person, i) => {
                  const offered = offers.find(
                    (o) => o.entryId === person.id && o.status === "active",
                  );
                  return (
                    <div className="waiting-person" key={person.id}>
                      <Avatar
                        name={person.name
                          .split(" ")
                          .map((n) => n[0])
                          .join("")
                          .slice(0, 2)}
                        small
                      />
                      <div>
                        <strong>{person.name}</strong>
                        <small>
                          {person.service || "Any service"} · {person.staff || "any specialist"} ·
                          waiting {relativeTime(person.joinedAt, now).replace(" ago", "")}
                        </small>
                      </div>
                      {offered ? (
                        <Tag tone="pending">Offer open</Tag>
                      ) : (
                        <span className="waiting-position">#{i + 1}</span>
                      )}
                      <button
                        className="icon-button"
                        aria-label={`Remove ${person.name} from the waitlist`}
                        disabled={!!offered}
                        onClick={() => run((s, t) => leaveWaitlist(s, person.id, t))}
                      >
                        <X size={15} />
                      </button>
                    </div>
                  );
                })}
            </AnimatedList>
            {!waitlist.length && (
              <p className="panel-empty">
                Nobody is waiting. Customers can join from their appointment page, or add someone
                yourself.
              </p>
            )}
          </section>

          <section className="panel recovery-history">
            <div className="section-heading">
              <div>
                <h2>Offer history</h2>
                <p>Declined, expired and accepted offers.</p>
              </div>
            </div>
            <AnimatedList>
              {closed.slice(0, 8).map((offer) => (
                <div key={offer.id}>
                  <OfferLine offer={offer} slot={appointments.find((a) => a.id === offer.slotId)} />
                </div>
              ))}
            </AnimatedList>
            {!closed.length && <p className="panel-empty">No offers have been resolved yet.</p>}
          </section>

          <section className="panel recovery-history">
            <div className="section-heading">
              <div>
                <h2>Recovery activity</h2>
              </div>
            </div>
            <AnimatedList>
              {activity.map((event) => (
                <p className="event-line" key={event.id}>
                  {event.text}
                  <small>{relativeTime(event.at, now)}</small>
                </p>
              ))}
            </AnimatedList>
            {!activity.length && <p className="panel-empty">Nothing yet.</p>}
          </section>
        </div>
      </div>
      <DemoNote>
        Offers, replies and countdowns are simulated in this browser. No message is sent to anyone.
      </DemoNote>
      <AddToWaitlist open={adding} onOpenChange={setAdding} />
    </>
  );
}

function PersistentWaitlistView() {
  const demo = useDemo();
  const workspace = demo.persistentWorkspace!;
  const policy = usePreferencesEditor();
  const [queue, setQueue] = useState<PersistentWaitlist | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [adding, setAdding] = useState(false);
  const [privateLink, setPrivateLink] = useState("");
  const [linkNotice, setLinkNotice] = useState("");
  const [revision, setRevision] = useState(0);
  const pendingCancel = useRef(
    new Map<
      string,
      { operationId: string; expectedWorkspaceVersion: number; expectedVersion: number }
    >(),
  );
  const pendingOffer = useRef(new Map<string, string>());
  const pendingSlotAction = useRef(new Map<string, string>());
  const [actingOnSlot, setActingOnSlot] = useState("");
  const refresh = useCallback(() => setRevision((value) => value + 1), []);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    void publicRequest<PersistentWaitlist>(
      `/api/workspace/${encodeURIComponent(workspace.id)}/waitlist`,
      undefined,
      controller.signal,
    )
      .then((value) => {
        if (!controller.signal.aborted) setQueue(value);
      })
      .catch((failure) => {
        if (controller.signal.aborted) return;
        if (failure instanceof RequestError && [401, 403].includes(failure.status))
          window.dispatchEvent(new window.Event("bookslot:session-changed"));
        setError(failure instanceof Error ? failure.message : "The waitlist could not be loaded.");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [workspace.id, revision]);

  async function cancel(entry: PersistentWaitlistEntry) {
    if (!queue) return;
    const operation = pendingCancel.current.get(entry.id) ?? {
      operationId: crypto.randomUUID(),
      expectedWorkspaceVersion: queue.version,
      expectedVersion: entry.version,
    };
    pendingCancel.current.set(entry.id, operation);
    setError("");
    try {
      await publicRequest(
        `/api/workspace/${encodeURIComponent(workspace.id)}/waitlist/${encodeURIComponent(entry.id)}`,
        operation,
      );
      pendingCancel.current.delete(entry.id);
      refresh();
    } catch (failure) {
      if (!(failure instanceof RequestError) || failure.status !== 0)
        pendingCancel.current.delete(entry.id);
      if (failure instanceof RequestError && [401, 403].includes(failure.status))
        window.dispatchEvent(new window.Event("bookslot:session-changed"));
      setError(
        failure instanceof Error ? failure.message : "The waitlist entry could not be removed.",
      );
    }
  }

  async function createVerificationLink(entry: PersistentWaitlistEntry) {
    setPrivateLink("");
    setLinkNotice("");
    try {
      const result = await publicRequest<{ verified?: boolean; verificationUrl?: string }>(
        `/api/workspace/${encodeURIComponent(workspace.id)}/waitlist/${encodeURIComponent(entry.id)}/verification`,
        {},
      );
      if (result.verificationUrl) setPrivateLink(result.verificationUrl);
      else setLinkNotice("This contact is already verified.");
      refresh();
    } catch (failure) {
      setLinkNotice(
        failure instanceof Error ? failure.message : "The verification link could not be created.",
      );
    }
  }

  async function createOffer(
    entry: PersistentWaitlistEntry,
    slot: PersistentWaitlist["releasedSlots"][number],
  ) {
    setPrivateLink("");
    setLinkNotice("");
    const key = `${entry.id}:${slot.id}`;
    const operationId = pendingOffer.current.get(key) ?? crypto.randomUUID();
    pendingOffer.current.set(key, operationId);
    try {
      const result = await publicRequest<{ url: string }>(
        `/api/workspace/${encodeURIComponent(workspace.id)}/waitlist/offers`,
        { entryId: entry.id, originalAppointmentId: slot.id, operationId },
      );
      pendingOffer.current.delete(key);
      setPrivateLink(result.url);
      setLinkNotice(
        "Offer created and the time is held. Copy this private link to the verified customer; Bookslot has not sent a message.",
      );
      refresh();
    } catch (failure) {
      if (!(failure instanceof RequestError) || failure.status !== 0)
        pendingOffer.current.delete(key);
      setLinkNotice(failure instanceof Error ? failure.message : "The offer could not be created.");
    }
  }

  async function skipCandidate(
    entry: PersistentWaitlistEntry,
    slot: PersistentWaitlist["releasedSlots"][number],
  ) {
    if (!queue) return;
    const key = `skip:${slot.id}:${entry.id}`;
    const operationId = pendingSlotAction.current.get(key) ?? crypto.randomUUID();
    pendingSlotAction.current.set(key, operationId);
    setActingOnSlot(key);
    setPrivateLink("");
    setLinkNotice("");
    try {
      await publicRequest(
        `/api/workspace/${encodeURIComponent(workspace.id)}/waitlist/slots/${encodeURIComponent(slot.id)}/skip`,
        {
          operationId,
          expectedWorkspaceVersion: queue.version,
          expectedSlotVersion: slot.version,
          entryId: entry.id,
        },
      );
      pendingSlotAction.current.delete(key);
      setLinkNotice(
        `${entry.name} was skipped for this released time and remains on the waitlist for other times.`,
      );
      refresh();
    } catch (failure) {
      if (!(failure instanceof RequestError) || failure.status !== 0)
        pendingSlotAction.current.delete(key);
      if (failure instanceof RequestError && [401, 403].includes(failure.status))
        window.dispatchEvent(new window.Event("bookslot:session-changed"));
      setLinkNotice(
        failure instanceof Error
          ? failure.message
          : "The customer could not be skipped for this time.",
      );
    } finally {
      setActingOnSlot((current) => (current === key ? "" : current));
    }
  }

  async function returnToPublic(slot: PersistentWaitlist["releasedSlots"][number]) {
    if (!queue) return;
    const key = `return:${slot.id}`;
    const operationId = pendingSlotAction.current.get(key) ?? crypto.randomUUID();
    pendingSlotAction.current.set(key, operationId);
    setActingOnSlot(key);
    setPrivateLink("");
    setLinkNotice("");
    try {
      await publicRequest(
        `/api/workspace/${encodeURIComponent(workspace.id)}/waitlist/slots/${encodeURIComponent(slot.id)}/return-public`,
        {
          operationId,
          expectedWorkspaceVersion: queue.version,
          expectedSlotVersion: slot.version,
        },
      );
      pendingSlotAction.current.delete(key);
      setLinkNotice(
        "Returned to public availability. This time will not be offered through Slot Rescue.",
      );
      refresh();
    } catch (failure) {
      if (!(failure instanceof RequestError) || failure.status !== 0)
        pendingSlotAction.current.delete(key);
      if (failure instanceof RequestError && [401, 403].includes(failure.status))
        window.dispatchEvent(new window.Event("bookslot:session-changed"));
      setLinkNotice(
        failure instanceof Error
          ? failure.message
          : "The time could not be returned to public availability.",
      );
    } finally {
      setActingOnSlot((current) => (current === key ? "" : current));
    }
  }

  const active = queue?.entries.filter((entry) => entry.state === "active") ?? [];
  return (
    <>
      <PageHeader
        title="Slot Recovery Center"
        description="Manage customers who asked to hear about a matching appointment time."
      >
        <a className="button" href="/settings?section=reconfirmation">
          Recovery settings
        </a>
        {workspace.canWrite && (
          <button className="button primary" onClick={() => setAdding(true)}>
            <Plus size={16} />
            Add to waitlist
          </button>
        )}
      </PageHeader>

      <section className="panel" aria-label="Slot Rescue policy">
        <div className="section-heading">
          <div>
            <h2>Offer policy</h2>
            <p>Pause offers while keeping the consented waitlist and release history.</p>
          </div>
        </div>
        <Toggle
          label="Pause Slot Rescue offers"
          checked={!policy.prefs.waitlistRecovery}
          onChange={(paused) => policy.set({ waitlistRecovery: !paused })}
          disabled={!policy.canEdit || policy.saving}
          description="Pausing blocks new offers and makes existing offer links unavailable. Existing holds expire at their recorded time."
        />
        <label className="field">
          <span>Offer mode</span>
          <select
            aria-label="Offer mode"
            value={policy.prefs.recoveryMode}
            disabled={!policy.canEdit || policy.saving}
            onChange={(event) =>
              policy.set({ recoveryMode: event.currentTarget.value as "manual" | "auto" })
            }
          >
            <option value="manual">Manual: staff choose an eligible customer</option>
            <option value="auto">Automatic: worker offers in queue order</option>
          </select>
        </label>
        <p className="muted">
          {policy.prefs.waitlistRecovery
            ? policy.prefs.recoveryMode === "auto"
              ? "Automatic offer processing follows FIFO eligibility. Customer messages remain disabled until a supported provider is configured."
              : "Staff select an eligible customer and share the reserved private link directly."
            : "Slot Rescue is paused; no new offers can be created or accepted."}
        </p>
        <PreferencesSaveBar editor={policy} />
      </section>

      <div className="recovery-banner">
        <div>
          <span className="eyebrow">
            <RescueMark waiting={active.length > 0} pulseKey={active.length} />
            SLOT RESCUE
          </span>
          <h2>
            {active.length
              ? `${active.length} waiting customer${active.length === 1 ? "" : "s"}`
              : "No active waitlist entries"}
          </h2>
          <p>
            Consent and requested windows are stored with the workspace. Released slots are matched
            against service, staff, requested time, consent and verified contact. Customer messages
            remain disabled until a supported provider is configured.
          </p>
        </div>
        <div className="recovery-banner-stat">
          <strong>
            <AnimatedNumber value={active.length} />
          </strong>
          <span>
            active waitlist
            <br />
            entries
          </span>
        </div>
      </div>

      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <section className="panel">
        <div className="section-heading">
          <div>
            <h2>
              Waiting customers <span className="subtle-count">{active.length}</span>
            </h2>
            <p>Oldest requests appear first. Contact details stay private.</p>
          </div>
          {workspace.canWrite && (
            <button className="button compact" onClick={refresh} disabled={loading}>
              <RefreshCw size={14} /> Refresh
            </button>
          )}
        </div>
        {loading && !queue ? (
          <p className="panel-empty" role="status">
            Loading the waitlist…
          </p>
        ) : active.length ? (
          <AnimatedList>
            {active.map((entry) => (
              <div className="waiting-person" key={entry.id}>
                <Avatar
                  name={entry.name
                    .split(" ")
                    .map((part) => part[0])
                    .join("")
                    .slice(0, 2)}
                  small
                />
                <div>
                  <strong>{entry.name}</strong>
                  <small>
                    {entry.service || "Any service"} · {entry.staff || "any specialist"}
                    <br />
                    {formatWindow(entry.earliestAt, entry.latestAt, demo.prefs.timezone)}
                  </small>
                </div>
                <Tag tone={entry.contactConsent ? "good" : "bad"}>
                  {entry.contactConsent ? "Consent recorded" : "Consent needed"}
                </Tag>
                <Tag tone={entry.contactVerified ? "good" : "pending"}>
                  {entry.contactVerified ? "Contact verified" : "Contact unverified"}
                </Tag>
                {workspace.canWrite && entry.contactConsent && !entry.contactVerified && (
                  <button
                    className="button compact"
                    onClick={() => void createVerificationLink(entry)}
                  >
                    Create verification link
                  </button>
                )}
                {workspace.canWrite && (
                  <Confirm
                    title="Remove this waitlist entry?"
                    description="The customer will no longer be considered for a matching released time."
                    confirmLabel="Remove entry"
                    onConfirm={() => void cancel(entry)}
                  >
                    <button
                      className="icon-button"
                      aria-label={`Remove ${entry.name} from the waitlist`}
                    >
                      <X size={15} />
                    </button>
                  </Confirm>
                )}
              </div>
            ))}
          </AnimatedList>
        ) : (
          <EmptyState
            icon={<CalendarDays size={30} aria-hidden="true" />}
            title={loading ? "Refreshing the waitlist" : "Nobody is waiting"}
          >
            <p>
              {workspace.canWrite
                ? "Add a customer who has agreed to join. The requested time window is saved for future matching."
                : "There are no active entries in the waitlist."}
            </p>
          </EmptyState>
        )}
      </section>
      <section className="panel recovery-history">
        <div className="section-heading">
          <div>
            <h2>Offers and released slots</h2>
            <p>
              Released times can be offered to a matching, consented and verified waitlist entry.
              Links are shared manually.
            </p>
          </div>
        </div>
        {workspace.canWrite && queue?.releasedSlots.length ? (
          <div className="recovery-released">
            {queue.releasedSlots.map((slot) => {
              const matching = active.filter(
                (entry) =>
                  entry.contactConsent &&
                  entry.contactVerified &&
                  (!entry.service || entry.service === slot.service) &&
                  (!entry.staff || entry.staff === slot.staff) &&
                  slot.startsAt >= entry.earliestAt &&
                  slot.startsAt <= entry.latestAt,
              );
              const skipped = matching.filter((entry) => slot.skippedEntryIds.includes(entry.id));
              const eligible = matching.filter((entry) => !slot.skippedEntryIds.includes(entry.id));
              const returnKey = `return:${slot.id}`;
              return (
                <article className="released-card" key={slot.id}>
                  <strong>
                    {formatDate(slot.date, "medium")} at {formatTime(slot.time)} · {slot.service}
                  </strong>
                  <p className="muted">
                    {slot.duration} min with {slot.staff}
                  </p>
                  {eligible.length ? (
                    eligible.map((entry) => (
                      <div className="eligible-candidate" key={entry.id}>
                        <button
                          className="button compact"
                          onClick={() => void createOffer(entry, slot)}
                          disabled={
                            actingOnSlot === `skip:${slot.id}:${entry.id}` ||
                            actingOnSlot === returnKey
                          }
                        >
                          Offer to {entry.name}
                        </button>
                        <button
                          className="text-button"
                          onClick={() => void skipCandidate(entry, slot)}
                          disabled={!!actingOnSlot}
                        >
                          {actingOnSlot === `skip:${slot.id}:${entry.id}`
                            ? "Skipping…"
                            : `Skip ${entry.name} for this slot`}
                        </button>
                        <small>
                          Matches {entry.service || "any service"},{" "}
                          {entry.staff || "any specialist"}, and requested window; consent recorded
                          and contact verified.
                        </small>
                      </div>
                    ))
                  ) : (
                    <p className="panel-empty">
                      {skipped.length
                        ? `${skipped.map((entry) => entry.name).join(", ")} skipped for this slot; ${skipped.length === 1 ? "they remain" : "they remain"} on the waitlist for other times.`
                        : "No matching entry has verified contact and consent."}
                    </p>
                  )}
                  {eligible.length > 0 && skipped.length > 0 && (
                    <p className="muted">
                      {skipped.length} matching candidate{skipped.length === 1 ? " is" : "s are"}{" "}
                      skipped for this slot and remain on the waitlist for other times.
                    </p>
                  )}
                  <Confirm
                    title="Return this time to public availability?"
                    description="The cancelled appointment keeps its history. This time will stay bookable publicly and Slot Rescue will stop offering it to the waitlist."
                    confirmLabel="Return to public availability"
                    onConfirm={() => void returnToPublic(slot)}
                  >
                    <button className="button compact" disabled={!!actingOnSlot}>
                      {actingOnSlot === returnKey ? "Returning…" : "Return to public availability"}
                    </button>
                  </Confirm>
                </article>
              );
            })}
          </div>
        ) : (
          <p className="panel-empty">No upcoming released times are available to offer.</p>
        )}
        {queue?.offers.length ? (
          <div className="offer-past">
            {queue.offers.map((offer) => (
              <p key={offer.id}>
                <strong>{offer.customer}</strong> · {offer.service} ·{" "}
                {formatDate(offer.date, "medium")} at {formatTime(offer.time)} · {offer.state}
                {offer.state === "issued" && (
                  <>
                    {" "}
                    · expires{" "}
                    {new Date(offer.expiresAt).toLocaleString() +
                      ` (in ${Math.max(0, Math.ceil((offer.expiresAt - demo.now) / 60000))} min)`}
                  </>
                )}
              </p>
            ))}
          </div>
        ) : null}
        {linkNotice && (
          <p role="status" className="muted">
            {linkNotice}
          </p>
        )}
        {privateLink && (
          <div className="form-row">
            <label className="field">
              <span>Private link</span>
              <input
                readOnly
                value={privateLink}
                aria-label="Private link"
                onFocus={(event) => event.currentTarget.select()}
              />
            </label>
            <button
              className="button compact"
              onClick={() =>
                void navigator.clipboard?.writeText(privateLink).then(
                  () => setLinkNotice("Private link copied. Share it directly with the customer."),
                  () => setLinkNotice("Select and copy the private link manually."),
                )
              }
            >
              Copy link
            </button>
          </div>
        )}
      </section>
      {workspace.canWrite && (
        <PersistentAddToWaitlist
          open={adding}
          onOpenChange={setAdding}
          workspaceId={workspace.id}
          expectedVersion={queue?.version ?? 0}
          timezone={demo.prefs.timezone}
          services={demo.services}
          staff={demo.staff}
          onSaved={refresh}
        />
      )}
    </>
  );
}

function formatWindow(start: number, end: number, timezone: string) {
  const formatter = new Intl.DateTimeFormat(undefined, {
    timeZone: timezone,
    dateStyle: "medium",
    timeStyle: "short",
  });
  return `Available ${formatter.format(start)} to ${formatter.format(end)}`;
}

function OfferLine({ offer, slot }: { offer: RecoveryOffer; slot: Appointment | undefined }) {
  return (
    <p className="event-line">
      <span>
        <strong>{offer.customer}</strong> ·{" "}
        {slot
          ? `${formatDate(slot.date, "short")}, ${formatTime(slot.time)}`
          : `slot #${offer.slotId}`}
      </span>
      <Tag tone={offerTone[offer.status]}>{offer.status}</Tag>
    </p>
  );
}

/** One released slot: its active offer with a countdown, or the people who could take it. */
function ReleasedSlot({ slot }: { slot: Appointment }) {
  const demo = useDemo();
  const { offers, now, run } = demo;
  const active = offers.find((o) => o.slotId === slot.id && o.status === "active");
  const past = offers.filter((o) => o.slotId === slot.id && o.status !== "active");
  const eligible = eligibleEntries(demo, slot.id);
  const seconds = active ? Math.max(0, Math.ceil((active.expiresAt - now) / 1000)) : 0;
  const total = active ? Math.max(1, (active.expiresAt - active.createdAt) / 1000) : 1;

  return (
    <section
      className="panel released-card"
      aria-label={`Released slot ${formatDate(slot.date, "long")} at ${formatTime(slot.time)}`}
    >
      <div className="released-slot">
        <span className="slot-calendar">
          <small>{formatDate(slot.date, "short").split(" ")[0]?.toUpperCase()}</small>
          <strong>{Number(slot.date.slice(-2))}</strong>
        </span>
        <div>
          <strong>
            {formatTime(slot.time)} · {slot.service}
          </strong>
          <p>
            {slot.duration} min with {slot.staff} · {formatDate(slot.date, "weekday")}
          </p>
          <small>Released by {slot.name} · held out of ordinary availability</small>
        </div>
        <Confirm
          title="Return this slot to availability?"
          description="The time becomes bookable by anyone again and any open offer is withdrawn."
          confirmLabel="Return slot"
          onConfirm={() =>
            run((s, t) => returnSlot(s, slot.id, t), {
              success: "Slot returned to ordinary availability.",
            })
          }
        >
          <button className="button compact">
            <Undo2 size={14} />
            Return to availability
          </button>
        </Confirm>
      </div>

      <RescueTrack awaiting={!!active} />
      {active ? (
        <div className="offer-active">
          <div
            className="offer-ring"
            style={{ "--progress": `${(seconds / total) * 360}deg` } as React.CSSProperties}
            role="timer"
            aria-label={`${Math.floor(seconds / 60)} minutes ${seconds % 60} seconds left`}
          >
            <span>
              <Clock3 size={18} aria-hidden="true" />
              <b>
                {String(Math.floor(seconds / 60)).padStart(2, "0")}:
                {String(seconds % 60).padStart(2, "0")}
              </b>
            </span>
          </div>
          <div>
            <h3>Offered to {active.customer}</h3>
            <p className="muted">
              This offer stays with {active.customer.split(" ")[0]} until it is answered or runs
              out. Use the buttons to play the customer’s part.
            </p>
            <div className="offer-actions">
              <button
                className="button primary"
                onClick={() =>
                  run((s, t) => respondToOffer(s, active.id, "accepted", t), {
                    success: `${active.customer} accepted. The slot is recovered.`,
                  })
                }
              >
                <Check size={16} />
                Simulate acceptance
              </button>
              <button
                className="button"
                onClick={() => run((s, t) => respondToOffer(s, active.id, "declined", t))}
              >
                Simulate decline
              </button>
              <button
                className="button"
                onClick={() =>
                  run((s, t) =>
                    expireOffers(
                      {
                        ...s,
                        offers: s.offers.map((o) =>
                          o.id === active.id ? { ...o, expiresAt: t } : o,
                        ),
                      },
                      t,
                    ),
                  )
                }
              >
                Let it expire now
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="offer-candidates">
          <h3>{eligible.length ? "Eligible waiting customers" : "Nobody eligible"}</h3>
          <AnimatedList>
            {eligible.map((person, i) => (
              <div className="waiting-person" key={person.id}>
                <Avatar
                  name={person.name
                    .split(" ")
                    .map((n) => n[0])
                    .join("")
                    .slice(0, 2)}
                  small
                />
                <div>
                  <strong>{person.name}</strong>
                  <small>
                    {person.service || "Any service"} · {person.staff || "any specialist"}
                    {i === 0 ? " · longest wait" : ""}
                  </small>
                </div>
                <button
                  className={`button compact ${i === 0 ? "primary" : ""}`}
                  onClick={() =>
                    run((s, t) => offerSlot(s, slot.id, person.id, t), {
                      success: `Offer created for ${person.name}.`,
                    })
                  }
                >
                  Offer slot <ArrowRight size={14} />
                </button>
              </div>
            ))}
          </AnimatedList>
        </div>
      )}
      {past.length > 0 && (
        <div className="offer-past">
          {past.map((o) => (
            <span key={o.id}>
              <RefreshCw size={12} aria-hidden="true" />
              {o.customer} {o.status}
            </span>
          ))}
        </div>
      )}
    </section>
  );
}

/** Where one released slot stands, using the real stages of a recovery. */
function RescueTrack({ awaiting }: { awaiting: boolean }) {
  const at = awaiting ? 3 : 1;
  return (
    <ol
      className="rescue-track"
      aria-label="Recovery progress"
      style={{ "--reach": at / 4 } as CSSProperties}
    >
      {["Released", "Held for waitlist", "Offered", "Awaiting reply", "Recovered or returned"].map(
        (label, i) => (
          <li
            key={label}
            data-state={i < at ? "done" : i === at ? "current" : "todo"}
            aria-current={i === at ? "step" : undefined}
          >
            <span>{i < at && <Check size={12} aria-hidden="true" />}</span>
            {label}
          </li>
        ),
      )}
    </ol>
  );
}

function AddToWaitlist({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { services, staff, run } = useDemo();
  const [form, setForm] = useState({ name: "", email: "", service: "", staff: "" });
  const [error, setError] = useState("");
  function submit(event: FormEvent) {
    event.preventDefault();
    const result = run((s, t) => joinWaitlist(s, form, t), {
      quiet: true,
      success: `${form.name.trim()} added to the waitlist.`,
    });
    setError(result.error ?? "");
    if (!result.error) {
      setForm({ name: "", email: "", service: "", staff: "" });
      onOpenChange(false);
    }
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogTitle>Add to waitlist</DialogTitle>
        <DialogDescription>
          They become eligible for released slots that match what they are waiting for.
        </DialogDescription>
        <form onSubmit={submit} noValidate>
          <Field label="Customer name">
            <input
              required
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              placeholder="Full name"
            />
          </Field>
          <Field label="Email address">
            <input
              type="email"
              required
              value={form.email}
              onChange={(e) => setForm({ ...form, email: e.target.value })}
              placeholder="name@example.com"
            />
          </Field>
          <div className="form-row">
            <Field label="Waiting for">
              <select
                value={form.service}
                onChange={(e) => setForm({ ...form, service: e.target.value })}
              >
                <option value="">Any service</option>
                {services.map((s) => (
                  <option key={s.name}>{s.name}</option>
                ))}
              </select>
            </Field>
            <Field label="Specialist">
              <select
                value={form.staff}
                onChange={(e) => setForm({ ...form, staff: e.target.value })}
              >
                <option value="">Anyone</option>
                {staff.map((m) => (
                  <option key={m.name}>{m.name}</option>
                ))}
              </select>
            </Field>
          </div>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          <button className="button primary full" type="submit">
            Add to waitlist
          </button>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function localInput(instant: number, timezone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(instant)
      .map((part) => [part.type, part.value]),
  );
  return `${parts["year"]}-${parts["month"]}-${parts["day"]}T${parts["hour"]}:${parts["minute"]}`;
}

function waitlistFormDefaults(timezone: string) {
  const now = Date.now();
  return {
    name: "",
    email: "",
    serviceId: "",
    staffId: "",
    earliestAt: localInput(now + 60 * 60_000, timezone),
    latestAt: localInput(now + 30 * 86_400_000, timezone),
    contactConsent: false,
  };
}

function instantFromLocalInput(value: string, timezone: string) {
  const [date, time] = value.split("T");
  if (!date || !time) throw new Error("Choose a complete local date and time.");
  try {
    return requireUnambiguousInstant(date, time, timezone);
  } catch {
    throw new Error("Choose a valid time that occurs only once in the business time zone.");
  }
}

function PersistentAddToWaitlist({
  open,
  onOpenChange,
  workspaceId,
  expectedVersion,
  timezone,
  services,
  staff,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaceId: string;
  expectedVersion: number;
  timezone: string;
  services: Demo["services"];
  staff: Demo["staff"];
  onSaved: () => void;
}) {
  const [form, setForm] = useState(() => waitlistFormDefaults(timezone));
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const pending = useRef<{ operationId: string; payload: Record<string, unknown> } | null>(null);
  const locked = pending.current !== null;

  useEffect(() => {
    if (!open && !pending.current) {
      setForm(waitlistFormDefaults(timezone));
      setError("");
    }
  }, [open, timezone]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    setError("");
    try {
      if (!pending.current) {
        if (expectedVersion < 1) throw new Error("Refresh the waitlist before adding a customer.");
        if (!form.contactConsent)
          throw new Error("Confirm that the customer agreed to join and be contacted.");
        pending.current = {
          operationId: crypto.randomUUID(),
          payload: {
            expectedVersion,
            name: form.name,
            email: form.email,
            serviceId: form.serviceId || null,
            staffId: form.staffId || null,
            earliestAt: instantFromLocalInput(form.earliestAt, timezone),
            latestAt: instantFromLocalInput(form.latestAt, timezone),
            contactConsent: true,
          },
        };
      }
      setSaving(true);
      await publicRequest(`/api/workspace/${encodeURIComponent(workspaceId)}/waitlist`, {
        ...pending.current.payload,
        operationId: pending.current.operationId,
      });
      pending.current = null;
      setForm(waitlistFormDefaults(timezone));
      onOpenChange(false);
      onSaved();
      toast.success("Customer added to the waitlist.");
    } catch (failure) {
      if (!(failure instanceof RequestError) || failure.status !== 0) pending.current = null;
      if (failure instanceof RequestError && [401, 403].includes(failure.status))
        window.dispatchEvent(new window.Event("bookslot:session-changed"));
      setError(
        failure instanceof Error ? failure.message : "The waitlist entry could not be saved.",
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogTitle>Add to waitlist</DialogTitle>
        <DialogDescription>
          Save the customer’s requested window and consent. The contact will not receive a message
          from this form.
        </DialogDescription>
        <form onSubmit={(event) => void submit(event)} noValidate>
          <Field label="Customer name">
            <input
              required
              disabled={locked || saving}
              value={form.name}
              onChange={(event) => setForm({ ...form, name: event.target.value })}
              placeholder="Full name"
            />
          </Field>
          <Field label="Email address">
            <input
              type="email"
              required
              disabled={locked || saving}
              value={form.email}
              onChange={(event) => setForm({ ...form, email: event.target.value })}
              placeholder="name@example.com"
            />
          </Field>
          <div className="form-row">
            <Field label="Waiting for">
              <select
                disabled={locked || saving}
                value={form.serviceId}
                onChange={(event) => setForm({ ...form, serviceId: event.target.value })}
              >
                <option value="">Any service</option>
                {services.map((service) => (
                  <option key={service.id || service.name} value={service.id || ""}>
                    {service.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Specialist">
              <select
                disabled={locked || saving}
                value={form.staffId}
                onChange={(event) => setForm({ ...form, staffId: event.target.value })}
              >
                <option value="">Anyone</option>
                {staff.map((person) => (
                  <option key={person.id || person.name} value={person.id || ""}>
                    {person.name}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <div className="form-row">
            <Field label="Available from">
              <input
                type="datetime-local"
                required
                disabled={locked || saving}
                value={form.earliestAt}
                onChange={(event) => setForm({ ...form, earliestAt: event.target.value })}
              />
            </Field>
            <Field label="Available until">
              <input
                type="datetime-local"
                required
                disabled={locked || saving}
                value={form.latestAt}
                onChange={(event) => setForm({ ...form, latestAt: event.target.value })}
              />
            </Field>
          </div>
          <Field label="Contact permission">
            <span className="field-hint">
              The customer agreed to join this waitlist and be contacted about matching appointment
              times.
            </span>
            <input
              type="checkbox"
              required
              disabled={locked || saving}
              checked={form.contactConsent}
              onChange={(event) => setForm({ ...form, contactConsent: event.target.checked })}
            />
          </Field>
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          <button
            className="button primary full"
            type="submit"
            disabled={saving || expectedVersion < 1}
          >
            {saving ? "Saving…" : locked ? "Retry same add" : "Add to waitlist"}
          </button>
        </form>
      </DialogContent>
    </Dialog>
  );
}
