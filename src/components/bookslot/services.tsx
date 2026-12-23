import { useState, type FormEvent } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowRight, Check, Clock3, Copy, Pencil, Plus, Trash2, Video } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import {
  duplicateService,
  isUpcoming,
  removeService,
  saveService,
  setServiceEnabled,
  type Service,
  type ServiceReconfirmationPolicy,
  isServiceReconfirmationPolicy,
} from "@/lib/bookslot";
import { useDemo } from "./provider";
import { Confirm, EmptyState, Field, NumberField, PageHeader, Tag, Toggle } from "./ui";
import { useResourceMutation } from "./use-resource-mutation";

export function Services() {
  const demo = useDemo();
  const { services, staff, appointments, prefs, run } = demo;
  const mutate = useResourceMutation();
  const canManage = !demo.persistentWorkspace || demo.persistentWorkspace.canManage === true;
  const saving = demo.persistentWorkspace?.saving === true;
  const [draft, setDraft] = useState<Service | null>(null);
  const [original, setOriginal] = useState<string | null>(null);
  const [error, setError] = useState("");
  const allStaff = staff.map((m) => m.name);
  const blank: Service = {
    name: "",
    description: "",
    duration: 30,
    price: 0,
    location: "In person",
    capacity: 1,
    buffer: 5,
    staff: allStaff,
    enabled: true,
  };
  const edit = (service: Service | null) => {
    setDraft(service ? { ...service, staff: service.staff ?? allStaff } : blank);
    setOriginal(service?.name ?? null);
    setError("");
  };
  const policyFromWorkspace = (): ServiceReconfirmationPolicy => {
    const reminder = prefs.reminder > 1 ? prefs.reminder : 24;
    return {
      enabled: true,
      reminder,
      deadline: Math.max(1, Math.min(prefs.deadline, reminder - 1)),
      grace: prefs.grace,
      autoRelease: prefs.autoRelease,
      manualReview: prefs.manualReview,
      channels: prefs.channels.length ? [...prefs.channels] : ["Email"],
    };
  };
  const setReconfirmation = (change: Partial<ServiceReconfirmationPolicy>) => {
    if (!draft) return;
    setDraft({
      ...draft,
      reconfirmation: { ...(draft.reconfirmation ?? policyFromWorkspace()), ...change },
    });
  };

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!draft) return;
    if (draft.reconfirmation && !isServiceReconfirmationPolicy(draft.reconfirmation)) {
      setError(
        "Check the service reminder window, deadline, grace period, channels and release policy.",
      );
      return;
    }
    if (demo.persistentWorkspace) {
      const { id: _id, version: _version, staff: assigned, ...fields } = draft;
      const staffIds = assigned
        ?.map((name) => staff.find((member) => member.name === name)?.id)
        .filter((id): id is string => !!id);
      const result = await mutate(
        {
          kind: "service.save",
          ...(draft.id && draft.version
            ? { serviceId: draft.id, expectedVersion: draft.version }
            : {}),
          draft: { ...fields, ...(staffIds ? { staffIds } : {}) },
        },
        (state, now) => saveService(state, draft, original, now),
        "Service saved.",
      );
      setError(result.error || "");
      if (!result.error) setDraft(null);
      return;
    }
    const result = run((s, t) => saveService(s, draft, original, t), {
      quiet: true,
      success: "Service saved. Your booking page is up to date.",
    });
    setError(result.error ?? "");
    if (!result.error) setDraft(null);
  }
  const changeService = (
    service: Service,
    kind: "service.duplicate" | "service.enabled" | "service.archive",
  ) => {
    const action = (state: Parameters<typeof saveService>[0], now: number) =>
      kind === "service.duplicate"
        ? duplicateService(state, service.name, now)
        : kind === "service.archive"
          ? removeService(state, service.name, now)
          : setServiceEnabled(state, service.name, service.enabled === false, now);
    const success =
      kind === "service.duplicate"
        ? "Copy created. It stays disabled until you enable it."
        : kind === "service.archive"
          ? "Service archived."
          : "Service availability saved.";
    if (!demo.persistentWorkspace) return run(action, { success });
    if (!service.id || !service.version) return;
    return mutate(
      kind === "service.enabled"
        ? {
            kind,
            serviceId: service.id,
            expectedVersion: service.version,
            enabled: service.enabled === false,
          }
        : { kind, serviceId: service.id, expectedVersion: service.version },
      action,
      success,
    );
  };

  return (
    <>
      <PageHeader
        title="Services"
        description="What customers can book, how long it takes and who delivers it. Changes apply to the booking page immediately."
      >
        <Link
          className="button"
          to="/book"
          search={demo.persistentWorkspace ? { business: demo.persistentWorkspace.id } : {}}
        >
          Booking page <ArrowRight size={15} />
        </Link>
        <button
          className="button primary"
          disabled={!canManage || saving}
          onClick={() => edit(null)}
        >
          <Plus size={16} />
          New service
        </button>
      </PageHeader>
      <div className="service-grid">
        {services.map((s) => {
          const upcoming = appointments.filter(
            (a) => a.service === s.name && isUpcoming(a.status),
          ).length;
          const team = (s.staff ?? allStaff).filter((n) => allStaff.includes(n));
          return (
            <section
              className={`panel service-config ${s.enabled === false ? "service-disabled" : ""}`}
              key={s.name}
            >
              <div className="service-config-top">
                <span className="service-icon">
                  {s.location === "Virtual" ? (
                    <Video size={20} aria-hidden="true" />
                  ) : (
                    <Clock3 size={20} aria-hidden="true" />
                  )}
                </span>
                {s.enabled === false ? (
                  <Tag tone="pending">Not bookable</Tag>
                ) : (
                  <Tag tone="good">Bookable</Tag>
                )}
              </div>
              <h2>{s.name}</h2>
              <p>{s.description || "No description yet."}</p>
              <dl className="service-facts">
                <div>
                  <dt>Duration</dt>
                  <dd>{s.duration} min</dd>
                </div>
                <div>
                  <dt>Buffer after</dt>
                  <dd>{s.buffer} min</dd>
                </div>
                <div>
                  <dt>Price shown</dt>
                  <dd>€{s.price}</dd>
                </div>
                <div>
                  <dt>Capacity</dt>
                  <dd>{s.capacity} per slot</dd>
                </div>
              </dl>
              <small>
                {s.location} · {team.length ? team.join(", ") : "No specialist assigned"} ·{" "}
                {upcoming} upcoming
              </small>
              <div className="service-config-actions">
                <button
                  className="button compact"
                  disabled={!canManage || saving}
                  onClick={() => edit(s)}
                >
                  <Pencil size={13} />
                  Edit
                </button>
                <button
                  className="button compact"
                  disabled={!canManage || saving}
                  onClick={() => changeService(s, "service.duplicate")}
                >
                  <Copy size={13} />
                  Duplicate
                </button>
                <button
                  className="button compact"
                  disabled={!canManage || saving}
                  onClick={() => changeService(s, "service.enabled")}
                >
                  {s.enabled === false ? "Enable" : "Disable"}
                </button>
                <Confirm
                  title={`Remove ${s.name}?`}
                  description={
                    upcoming
                      ? `${upcoming} upcoming appointment${upcoming === 1 ? " is" : "s are"} booked for this service. They stay on the calendar with their history, but the service can no longer be booked.`
                      : "Past appointments keep their history. The service can no longer be booked."
                  }
                  confirmLabel="Remove service"
                  onConfirm={() => changeService(s, "service.archive")}
                >
                  <button
                    className="icon-button"
                    disabled={!canManage || saving}
                    aria-label={`Remove ${s.name}`}
                  >
                    <Trash2 size={15} />
                  </button>
                </Confirm>
              </div>
            </section>
          );
        })}
      </div>
      {!services.length && (
        <section className="panel">
          <EmptyState title="No services yet">
            <p>Create a service so customers have something to book.</p>
            <button
              className="button primary"
              disabled={!canManage || saving}
              onClick={() => edit(null)}
            >
              <Plus size={16} />
              New service
            </button>
          </EmptyState>
        </section>
      )}

      <Dialog
        open={!!draft}
        onOpenChange={(o) => {
          if (!o) setDraft(null);
        }}
      >
        <DialogContent className="appointment-dialog">
          <DialogTitle>{original ? "Edit service" : "New service"}</DialogTitle>
          <DialogDescription>
            Appointments already booked keep the duration they were booked with.
          </DialogDescription>
          {draft && (
            <form onSubmit={submit} noValidate inert={saving || !canManage} aria-busy={saving}>
              <Field label="Service name">
                <input
                  value={draft.name}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                />
              </Field>
              <Field label="Description">
                <textarea
                  value={draft.description}
                  onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                />
              </Field>
              <div className="form-row">
                <NumberField
                  label="Duration"
                  suffix="min"
                  min={5}
                  max={480}
                  value={draft.duration}
                  onChange={(duration) => setDraft({ ...draft, duration })}
                />
                <NumberField
                  label="Buffer afterwards"
                  suffix="min"
                  max={120}
                  value={draft.buffer}
                  onChange={(buffer) => setDraft({ ...draft, buffer })}
                  hint="Kept free before the next booking."
                />
              </div>
              <div className="form-row">
                <NumberField
                  label="Price shown"
                  suffix="€"
                  max={100000}
                  value={draft.price}
                  onChange={(price) => setDraft({ ...draft, price })}
                  hint="Display only — no payment is taken."
                />
                <NumberField
                  label="Capacity per slot"
                  min={1}
                  max={demo.persistentWorkspace ? 1 : 50}
                  value={draft.capacity}
                  onChange={(capacity) => setDraft({ ...draft, capacity })}
                  hint={
                    demo.persistentWorkspace
                      ? "Single-capacity bookings. Group sessions are unavailable."
                      : "More than 1 for group sessions."
                  }
                />
              </div>
              <Field label="Location">
                <select
                  value={draft.location}
                  onChange={(e) => setDraft({ ...draft, location: e.target.value })}
                >
                  <option>In person</option>
                  <option disabled value="Virtual">
                    Virtual (unavailable)
                  </option>
                </select>
              </Field>
              <fieldset className="check-group">
                <legend>Who delivers it</legend>
                {allStaff.map((name) => (
                  <label className="check-label" key={name}>
                    <input
                      type="checkbox"
                      checked={(draft.staff ?? []).includes(name)}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          staff: e.target.checked
                            ? [...(draft.staff ?? []), name]
                            : (draft.staff ?? []).filter((n) => n !== name),
                        })
                      }
                    />
                    <span>{name}</span>
                  </label>
                ))}
              </fieldset>
              <Toggle
                label="Bookable online"
                checked={draft.enabled !== false}
                onChange={(enabled) => setDraft({ ...draft, enabled })}
              />
              <Toggle
                label="Use workspace reconfirmation policy"
                description="Turn this off to choose service-specific reminders and release rules for future bookings."
                checked={!draft.reconfirmation}
                onChange={(inherit) => {
                  if (inherit) {
                    const next = { ...draft };
                    delete next.reconfirmation;
                    setDraft(next);
                  } else setDraft({ ...draft, reconfirmation: policyFromWorkspace() });
                }}
              />
              {draft.reconfirmation && (
                <section className="inset-panel" aria-label="Service reconfirmation policy">
                  <Toggle
                    label="Send reconfirmation reminders for this service"
                    checked={draft.reconfirmation.enabled}
                    onChange={(enabled) => setReconfirmation({ enabled })}
                  />
                  {draft.reconfirmation.enabled && (
                    <>
                      <div className="form-row">
                        <NumberField
                          label="Reminder lead time"
                          suffix="hours before"
                          min={1}
                          max={720}
                          value={draft.reconfirmation.reminder}
                          onChange={(reminder) => setReconfirmation({ reminder })}
                        />
                        <NumberField
                          label="Answer deadline"
                          suffix="hours before"
                          min={1}
                          max={720}
                          value={draft.reconfirmation.deadline}
                          onChange={(deadline) => setReconfirmation({ deadline })}
                        />
                      </div>
                      <NumberField
                        label="Grace after deadline"
                        suffix="minutes"
                        max={1440}
                        value={draft.reconfirmation.grace}
                        onChange={(grace) => setReconfirmation({ grace })}
                      />
                      {draft.reconfirmation.channels.map((channel) => (
                        <Toggle
                          key={channel}
                          label={channel}
                          checked
                          onChange={(enabled) =>
                            setReconfirmation({
                              channels: enabled
                                ? [...draft.reconfirmation!.channels, channel]
                                : draft.reconfirmation!.channels.filter((item) => item !== channel),
                            })
                          }
                        />
                      ))}
                      {(["Email", "SMS", "WhatsApp"] as const)
                        .filter((channel) => !draft.reconfirmation!.channels.includes(channel))
                        .map((channel) => (
                          <Toggle
                            key={channel}
                            label={channel}
                            checked={false}
                            onChange={(enabled) =>
                              enabled &&
                              setReconfirmation({
                                channels: [...draft.reconfirmation!.channels, channel],
                              })
                            }
                          />
                        ))}
                      <Toggle
                        label="Staff review before release"
                        checked={draft.reconfirmation.manualReview}
                        onChange={(manualReview) => setReconfirmation({ manualReview })}
                      />
                      <Toggle
                        label="Release unconfirmed bookings automatically"
                        description="Requires a reminder channel and a grace period that ends before the appointment."
                        checked={draft.reconfirmation.autoRelease}
                        onChange={(autoRelease) => setReconfirmation({ autoRelease })}
                      />
                    </>
                  )}
                </section>
              )}
              {error && (
                <p className="error" role="alert">
                  {error}
                </p>
              )}
              <button className="button primary full" type="submit">
                Save service <Check size={15} />
              </button>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
