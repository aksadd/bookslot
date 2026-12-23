import { useEffect, useState, type FormEvent } from "react";
import { ArrowRight, Plus } from "lucide-react";
import { toast } from "sonner";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import {
  bookAppointment,
  customerDirectory,
  formatDate,
  formatTime,
  slotsFor,
  staffFor,
  pickStaff,
  type Slot,
} from "@/lib/bookslot";
import { useDemo } from "./provider";
import { SlotPicker } from "./slot-picker";
import { Field, Toggle } from "./ui";
import { publicRequest } from "@/lib/bookslot/public-client";
import type { CustomerRecord } from "@/lib/bookslot/customer-commands";

type Defaults = { date?: string; time?: string; staff?: string };

/** Staff-side booking. Uses exactly the same availability rules as the public page. */
export function NewAppointmentDialog({
  open,
  onOpenChange,
  defaults,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  defaults?: Defaults;
}) {
  const demo = useDemo();
  const { services, staff, prefs, run, today } = demo;
  const bookable = services.filter((s) => s.enabled !== false);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [customerId, setCustomerId] = useState("");
  const [storedCustomers, setStoredCustomers] = useState<CustomerRecord[]>([]);
  const [customerError, setCustomerError] = useState("");
  const [customerQuery, setCustomerQuery] = useState("");
  const [serviceName, setServiceName] = useState("");
  const [staffName, setStaffName] = useState("");
  const [pick, setPick] = useState<{ date: string; time: string; slot?: Slot }>({
    date: "",
    time: "",
  });
  const [askVerification, setAskVerification] = useState(false);
  const [error, setError] = useState("");
  const customers = customerDirectory(demo);
  const service = bookable.find((s) => s.name === serviceName) ?? bookable[0];
  useEffect(() => {
    if (!open || !demo.persistentWorkspace) return;
    const workspaceId = demo.persistentWorkspace.id;
    const controller = new AbortController();
    setCustomerError("");
    setStoredCustomers([]);
    const timer = setTimeout(() => {
      void publicRequest<{ customers: CustomerRecord[] }>(
        `/api/workspace/${encodeURIComponent(workspaceId)}/customers/search`,
        { limit: 50, q: customerQuery },
        controller.signal,
      )
        .then((value) => {
          if (!controller.signal.aborted) setStoredCustomers(value.customers);
        })
        .catch((error) => {
          if (!controller.signal.aborted)
            setCustomerError(
              error instanceof Error ? error.message : "Customer lookup unavailable.",
            );
        });
    }, 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [open, demo.persistentWorkspace?.id, customerQuery]);
  const team = staffFor(service, staff);
  // A time carried over from the calendar only counts if it is genuinely free for this service.
  const free =
    service && pick.date
      ? slotsFor({
          appointments: demo.appointments,
          services,
          staff,
          prefs: { ...prefs, notice: 0 },
          service,
          date: pick.date,
          staffName,
          now: today,
        })
      : [];
  const time = demo.persistentWorkspace
    ? pick.slot?.time === pick.time
      ? pick.time
      : ""
    : free.some((slot) => slot.time === pick.time)
      ? pick.time
      : "";

  useEffect(() => {
    if (!open) return;
    setName("");
    setEmail("");
    setCustomerId("");
    setCustomerQuery("");
    setError("");
    setAskVerification(false);
    setServiceName((current) => current || bookable[0]?.name || "");
    setStaffName(defaults?.staff ?? "");
    setPick({ date: defaults?.date ?? today.date, time: defaults?.time ?? "" });
    // Reset the form each time the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!service) return;
    if (demo.persistentWorkspace) {
      const gateway = demo.persistentWorkspace;
      const chosen =
        staffName || pickStaff(pick.slot?.staff || [], demo.appointments, pick.date) || "";
      const member = staff.find((person) => person.name === chosen);
      if (!gateway.command || !gateway.canWrite || !service.id || !member?.id || !time) {
        setError("Choose an available service, specialist and time.");
        return;
      }
      const result = await gateway.command({
        kind: "appointment.create",
        serviceId: service.id,
        staffId: member.id,
        date: pick.date,
        time,
        name,
        email,
        ...(customerId ? { customerId } : {}),
      });
      if (result.error) {
        setError(result.error);
        return;
      }
      if (!result.result) return;
      toast.success(`Booked for ${formatDate(pick.date, "medium")} at ${formatTime(time)}.`);
      onOpenChange(false);
      return;
    }
    const result = run(
      (s, now) =>
        bookAppointment(
          s,
          {
            name,
            email,
            service: service.name,
            staff: staffName,
            date: pick.date,
            time,
            source: "business",
            verified: !askVerification,
          },
          now,
        ),
      { quiet: true },
    );
    if (result.error) {
      setError(result.error);
      return;
    }
    toast.success(`Booked for ${formatDate(pick.date, "medium")} at ${formatTime(time)}.`);
    onOpenChange(false);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="appointment-dialog">
        <DialogTitle>New appointment</DialogTitle>
        <DialogDescription>
          Only times that are genuinely free for the chosen specialist are offered.
        </DialogDescription>
        {!service ? (
          <p className="inset-panel">Enable at least one service before booking appointments.</p>
        ) : (
          <form onSubmit={submit} noValidate>
            {demo.persistentWorkspace && (
              <>
                <Field label="Find an existing customer">
                  <input
                    type="search"
                    maxLength={200}
                    value={customerQuery}
                    onChange={(event) => {
                      setCustomerQuery(event.target.value);
                      if (customerId) {
                        setCustomerId("");
                        setName("");
                        setEmail("");
                      }
                    }}
                    placeholder="Name, email or phone"
                  />
                </Field>
                <Field
                  label="Existing customer (optional)"
                  hint="Select a known profile deliberately. Matching contacts never merge automatically."
                >
                  <select
                    value={customerId}
                    onChange={(event) => {
                      const customer = storedCustomers.find(
                        (record) => record.id === event.target.value,
                      );
                      setCustomerId(customer?.id || "");
                      if (customer) {
                        setName(customer.name);
                        setEmail(customer.email);
                      }
                    }}
                  >
                    <option value="">Create a separate customer profile</option>
                    {storedCustomers.map((customer) => (
                      <option key={customer.id} value={customer.id}>
                        {customer.name} · {customer.email} · profile {customer.id.slice(0, 8)}
                      </option>
                    ))}
                  </select>
                  {customerError && (
                    <small role="status">
                      {customerError} You can still enter a separate profile.
                    </small>
                  )}
                </Field>
              </>
            )}
            <div className="form-row">
              <Field label="Customer name">
                <input
                  maxLength={200}
                  dir="auto"
                  value={name}
                  required
                  autoComplete="off"
                  placeholder="Full name"
                  list="known-customers"
                  onChange={(e) => {
                    setName(e.target.value);
                    setCustomerId("");
                    const known = customers.find((c) => c.name === e.target.value);
                    if (known && !demo.persistentWorkspace) setEmail(known.email);
                  }}
                />
              </Field>
              <Field label="Email address">
                <input
                  type="email"
                  maxLength={320}
                  value={email}
                  required
                  autoComplete="off"
                  placeholder="name@example.com"
                  onChange={(e) => {
                    setEmail(e.target.value);
                    setCustomerId("");
                  }}
                />
              </Field>
            </div>
            <datalist id="known-customers">
              {customers.map((c) => (
                <option key={c.email} value={c.name} />
              ))}
            </datalist>
            <div className="form-row">
              <Field label="Service">
                <select
                  value={service.name}
                  onChange={(e) => {
                    setServiceName(e.target.value);
                    setStaffName("");
                    setPick((p) => ({ ...p, time: "" }));
                  }}
                >
                  {bookable.map((s) => (
                    <option key={s.name} value={s.name}>
                      {s.name} · {s.duration} min
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Specialist">
                <select
                  value={staffName}
                  onChange={(e) => {
                    setStaffName(e.target.value);
                    setPick((p) => ({ ...p, time: "" }));
                  }}
                >
                  <option value="">Any available</option>
                  {team.map((m) => (
                    <option key={m.name}>{m.name}</option>
                  ))}
                </select>
              </Field>
            </div>
            <SlotPicker
              service={service}
              staffName={staffName}
              date={pick.date}
              time={time}
              audience="business"
              onChange={setPick}
            />
            {prefs.verification && !demo.persistentWorkspace && (
              <Toggle
                label="Ask the customer to verify their email"
                description="The booking stays “Pending verification” until they do (simulated)."
                checked={askVerification}
                onChange={setAskVerification}
              />
            )}
            {error && (
              <p className="error" role="alert">
                {error}
              </p>
            )}
            <button
              className="button primary full"
              type="submit"
              disabled={
                !time ||
                !name.trim() ||
                !email.trim() ||
                demo.persistentWorkspace?.saving ||
                (!!demo.persistentWorkspace && !demo.persistentWorkspace.canWrite)
              }
            >
              {demo.persistentWorkspace?.saving ? "Saving…" : "Create appointment"}{" "}
              <ArrowRight size={16} />
            </button>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function NewAppointmentButton({
  label = "New appointment",
  defaults,
}: {
  label?: string;
  defaults?: Defaults;
}) {
  const [open, setOpen] = useState(false);
  const { persistentWorkspace } = useDemo();
  return (
    <>
      <button
        className="button primary"
        disabled={!!persistentWorkspace && !persistentWorkspace.canWrite}
        onClick={() => setOpen(true)}
      >
        <Plus size={17} />
        {label}
      </button>
      <NewAppointmentDialog
        open={open}
        onOpenChange={setOpen}
        {...(defaults ? { defaults } : {})}
      />
    </>
  );
}
