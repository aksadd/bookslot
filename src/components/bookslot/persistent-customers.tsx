import { useEffect, useState, type FormEvent } from "react";
import { ArrowRight, Search, UsersRound, Plus } from "lucide-react";
import { toast } from "sonner";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { formatDate, formatTime, initialsOf, type Status } from "@/lib/bookslot";
import type { CustomerDraft, CustomerRecord } from "@/lib/bookslot/customer-commands";
import { publicRequest, RequestError } from "@/lib/bookslot/public-client";
import { useDemo } from "./provider";
import { Avatar, Confirm, EmptyState, Field, PageHeader, StatusBadge } from "./ui";
import type { CustomersSearch } from "./customers";
import { Glide } from "./motion";

type Directory = {
  customers: CustomerRecord[];
  nextCursor: string | null;
  permissions: { canManage: boolean };
};
type Profile = Pick<
  CustomerRecord,
  "id" | "version" | "name" | "email" | "phone" | "notes" | "archivedAt"
>;
type History = {
  customer: Profile;
  appointments: {
    id: string;
    date: string;
    time: string;
    status: Status;
    service: string;
    staff: string;
    timezone: string;
  }[];
  nextCursor: string | null;
  permissions: { canManage: boolean; canReadNotes: boolean };
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const blank: CustomerDraft = { name: "", email: "", phone: "", notes: "" };

/** Real directory has stable identities and scoped server aggregates, never email-based demo grouping. */
export function PersistentCustomers({
  search,
  onChange,
}: {
  search: CustomersSearch;
  onChange: (change: CustomersSearch) => void;
}) {
  const { persistentWorkspace: gateway } = useDemo();
  const [query, setQuery] = useState<{
    q: string;
    filter: "all" | "upcoming" | "no-show";
    cursor: string | null;
  }>({ q: search.q || "", filter: "all", cursor: null });
  const [previous, setPrevious] = useState<(string | null)[]>([]);
  const [loaded, setLoaded] = useState<{ key: string; data: Directory } | null>(null),
    [error, setError] = useState("");
  const [retry, setRetry] = useState(0),
    [adding, setAdding] = useState(false),
    [draft, setDraft] = useState<CustomerDraft>(blank);
  const key = JSON.stringify([gateway?.id, query]);
  useEffect(() => {
    if (search.q || (search.customer && !uuid.test(search.customer)))
      void onChange({
        q: "",
        ...(search.customer && !uuid.test(search.customer) ? { customer: "" } : {}),
      });
  }, [search.q, search.customer, onChange]);
  useEffect(() => {
    if (!gateway) return;
    const controller = new AbortController();
    setError("");
    const timer = setTimeout(() => {
      void publicRequest<Directory>(
        `/api/workspace/${encodeURIComponent(gateway.id)}/customers/search`,
        {
          q: query.q,
          filter: query.filter,
          ...(query.cursor ? { cursor: query.cursor } : {}),
          limit: 50,
        },
        controller.signal,
      )
        .then((data) => {
          if (!controller.signal.aborted) setLoaded({ key, data });
        })
        .catch((failure) => {
          if (!controller.signal.aborted) {
            setLoaded(null);
            setError(failure instanceof Error ? failure.message : "Customers are unavailable.");
            if (
              failure instanceof RequestError &&
              (failure.status === 401 || failure.status === 403)
            )
              window.dispatchEvent(new window.Event("bookslot:session-changed"));
          }
        });
    }, 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [gateway?.id, gateway?.lastSync, key, query, retry]);
  if (!gateway) return null;
  const data = loaded?.key === key ? loaded.data : null;
  const changeQuery = (change: Partial<typeof query>) => {
    setPrevious([]);
    setQuery({ ...query, ...change, cursor: null });
  };
  const create = async (event: FormEvent) => {
    event.preventDefault();
    if (!gateway.command || !gateway.canManage) return;
    const outcome = await gateway.command({ kind: "customer.create", draft });
    if (outcome.error) {
      setError(outcome.error);
      return;
    }
    if (outcome.result) {
      setAdding(false);
      setDraft(blank);
      toast.success("Customer profile created.");
      void onChange({ customer: outcome.result.id });
    }
  };
  return (
    <>
      <PageHeader
        title="Customers"
        description="Separate customer profiles and complete, scoped appointment history. Contacts are never merged automatically."
      >
        {gateway.canManage && (
          <button
            className="button primary"
            disabled={gateway.saving}
            onClick={() => {
              setDraft(blank);
              setAdding(true);
            }}
          >
            <Plus size={16} />
            New customer
          </button>
        )}
      </PageHeader>
      <section className="panel">
        <div className="list-toolbar">
          <Glide className="filter-tabs" role="group" aria-label="Filter customers">
            {(["all", "upcoming", "no-show"] as const).map((filter) => (
              <button
                key={filter}
                className={query.filter === filter ? "selected" : ""}
                aria-pressed={query.filter === filter}
                onClick={() => changeQuery({ filter })}
              >
                {filter === "all" ? "All" : filter === "upcoming" ? "Upcoming" : "No-shows"}
              </button>
            ))}
          </Glide>
          <label className="search-field">
            <Search size={17} aria-hidden="true" />
            <input
              type="search"
              maxLength={200}
              aria-label="Search customers"
              value={query.q}
              onChange={(event) => changeQuery({ q: event.target.value })}
              placeholder="Name, email or phone"
            />
          </label>
        </div>
        {error && (
          <div className="inset-panel">
            <p role="alert">{error}</p>
            <button
              className="button"
              onClick={() => {
                setPrevious([]);
                setQuery({ ...query, cursor: null });
                setRetry((value) => value + 1);
              }}
            >
              Retry
            </button>
          </div>
        )}
        {!data && !error && <p role="status">Loading customers…</p>}
        {data?.customers.map((customer) => (
          <button
            className="customer-row"
            key={customer.id}
            onClick={() => void onChange({ customer: customer.id })}
          >
            <Avatar name={initialsOf(customer.name)} />
            <div>
              <strong>{customer.name}</strong>
              <small>{customer.email}</small>
            </div>
            <div>
              <strong>
                {customer.nextDate && customer.nextTime
                  ? `${formatDate(customer.nextDate, "medium")}, ${formatTime(customer.nextTime)}`
                  : "No upcoming visit"}
              </strong>
              <small>
                {customer.completed} attended · {customer.noShows} no-shows · {customer.cancelled}{" "}
                cancelled
              </small>
            </div>
            <ArrowRight size={16} aria-hidden="true" />
          </button>
        ))}
        {data && !data.customers.length && !error && (
          <EmptyState
            icon={<UsersRound size={28} aria-hidden="true" />}
            title={query.q ? "No customers match" : "No customers yet"}
          >
            <p>
              {query.q
                ? "Try another search or filter."
                : "Customer profiles appear after booking, or you can deliberately add one."}
            </p>
          </EmptyState>
        )}
        {data && (
          <div className="list-toolbar">
            <button
              className="button"
              disabled={!previous.length}
              onClick={() => {
                const stack = [...previous],
                  cursor = stack.pop() ?? null;
                setPrevious(stack);
                setQuery({ ...query, cursor });
              }}
            >
              Previous customers
            </button>
            <button
              className="button"
              disabled={!data.nextCursor}
              onClick={() => {
                setPrevious([...previous, query.cursor]);
                setQuery({ ...query, cursor: data.nextCursor });
              }}
            >
              Next customers
            </button>
          </div>
        )}
      </section>
      <Dialog open={adding} onOpenChange={setAdding}>
        <DialogContent className="appointment-dialog">
          <DialogTitle>New customer</DialogTitle>
          <DialogDescription>
            Create a separate profile. Matching contact details never merge people automatically.
          </DialogDescription>
          <CustomerFields
            draft={draft}
            onChange={setDraft}
            onSubmit={create}
            saving={gateway.saving === true}
          />
        </DialogContent>
      </Dialog>
      <Dialog
        open={!!search.customer && uuid.test(search.customer)}
        onOpenChange={(open) => {
          if (!open) void onChange({ customer: "" });
        }}
      >
        <DialogContent className="appointment-dialog">
          {search.customer && uuid.test(search.customer) && (
            <PersistentProfile
              key={`${gateway.id}:${search.customer}`}
              customerId={search.customer}
              onClose={() => void onChange({ customer: "" })}
            />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

function CustomerFields({
  draft,
  onChange,
  onSubmit,
  saving,
}: {
  draft: CustomerDraft;
  onChange: (draft: CustomerDraft) => void;
  onSubmit: (event: FormEvent) => void;
  saving: boolean;
}) {
  return (
    <form onSubmit={onSubmit} inert={saving} aria-busy={saving} noValidate>
      <Field label="Customer name">
        <input
          dir="auto"
          required
          maxLength={200}
          autoComplete="name"
          value={draft.name}
          onChange={(event) => onChange({ ...draft, name: event.target.value })}
        />
      </Field>
      <Field label="Email">
        <input
          type="email"
          required
          maxLength={320}
          autoComplete="email"
          value={draft.email}
          onChange={(event) => onChange({ ...draft, email: event.target.value })}
        />
      </Field>
      <Field label="Phone">
        <input
          type="tel"
          maxLength={50}
          autoComplete="tel"
          value={draft.phone}
          onChange={(event) => onChange({ ...draft, phone: event.target.value })}
        />
      </Field>
      <Field label="Internal notes">
        <textarea
          maxLength={4000}
          value={draft.notes}
          onChange={(event) => onChange({ ...draft, notes: event.target.value })}
        />
      </Field>
      <button
        type="submit"
        className="button primary"
        disabled={saving || !draft.name.trim() || !draft.email.trim()}
      >
        {saving ? "Saving…" : "Save customer"}
      </button>
    </form>
  );
}
function PersistentProfile({ customerId, onClose }: { customerId: string; onClose: () => void }) {
  const { persistentWorkspace: gateway } = useDemo();
  const [data, setData] = useState<History | null>(null),
    [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [cursor, setCursor] = useState<string | null>(null),
    [previous, setPrevious] = useState<(string | null)[]>([]),
    [retry, setRetry] = useState(0);
  const [draft, setDraft] = useState<{ fields: CustomerDraft; version: number } | null>(null);
  useEffect(() => {
    if (!gateway) return;
    const controller = new AbortController();
    setError("");
    setLoading(true);
    void publicRequest<History>(
      `/api/workspace/${encodeURIComponent(gateway.id)}/customers/${encodeURIComponent(customerId)}/history`,
      { ...(cursor ? { cursor } : {}), limit: 50 },
      controller.signal,
    )
      .then((value) => {
        if (!controller.signal.aborted) {
          setData(value);
          setLoading(false);
        }
      })
      .catch((failure) => {
        if (!controller.signal.aborted) {
          setData(null);
          setLoading(false);
          setError(failure instanceof Error ? failure.message : "Customer unavailable.");
          if (failure instanceof RequestError && [401, 403, 404].includes(failure.status))
            setDraft(null);
          if (failure instanceof RequestError && (failure.status === 401 || failure.status === 403))
            window.dispatchEvent(new window.Event("bookslot:session-changed"));
        }
      });
    return () => controller.abort();
  }, [gateway?.id, gateway?.lastSync, customerId, cursor, retry]);
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!draft || !gateway?.command) return;
    const result = await gateway.command({
      kind: "customer.update",
      customerId,
      expectedVersion: draft.version,
      draft: draft.fields,
    });
    if (result.error) {
      setError(result.error);
      return;
    }
    if (result.result) {
      setDraft(null);
      toast.success("Customer profile saved.");
    }
  };
  const archive = async () => {
    if (!data || !gateway?.command) return;
    const result = await gateway.command({
      kind: "customer.archive",
      customerId,
      expectedVersion: data.customer.version,
    });
    if (result.error) {
      setError(result.error);
      return;
    }
    if (result.result) {
      toast.success("Customer profile archived.");
      onClose();
    }
  };
  return (
    <>
      <span className="eyebrow">CUSTOMER PROFILE</span>
      <DialogTitle>{data?.customer.name || "Customer profile"}</DialogTitle>
      <DialogDescription>
        {data
          ? `${data.customer.email}${data.customer.phone ? ` · ${data.customer.phone}` : ""}`
          : "Loading the authorized customer profile."}
      </DialogDescription>
      {error && (
        <div className="inset-panel">
          <p role="alert">{error}</p>
          <button
            className="button"
            onClick={() => {
              setPrevious([]);
              setCursor(null);
              setRetry((value) => value + 1);
            }}
          >
            Refresh customer
          </button>
        </div>
      )}
      {!data && !error && <p role="status">Loading customer history…</p>}
      {data && (
        <>
          {data.permissions.canManage && !data.customer.archivedAt && !draft && (
            <button
              className="button"
              onClick={() =>
                setDraft({
                  version: data.customer.version,
                  fields: {
                    name: data.customer.name,
                    email: data.customer.email,
                    phone: data.customer.phone,
                    notes: data.customer.notes || "",
                  },
                })
              }
            >
              Edit profile
            </button>
          )}
          {draft && (
            <>
              <CustomerFields
                draft={draft.fields}
                onChange={(fields) => setDraft({ ...draft, fields })}
                onSubmit={save}
                saving={gateway?.saving === true}
              />
              <button className="button" disabled={gateway?.saving} onClick={() => setDraft(null)}>
                Discard draft
              </button>
            </>
          )}
          {!draft && data.permissions.canReadNotes && data.customer.notes && (
            <div className="inset-panel">
              <h3>Internal notes</h3>
              <p>{data.customer.notes}</p>
            </div>
          )}
          <h3>Appointment history</h3>
          {data.appointments.map((appointment) => (
            <div className="setting-row" key={appointment.id}>
              <div>
                <strong>{appointment.service}</strong>
                <p>
                  {formatDate(appointment.date, "medium")} · {formatTime(appointment.time)} ·{" "}
                  {appointment.timezone} · {appointment.staff}
                </p>
              </div>
              <StatusBadge status={appointment.status} />
            </div>
          ))}
          {!data.appointments.length && <p className="muted">No appointments in this history.</p>}
          <div className="list-toolbar">
            <button
              className="button"
              disabled={!previous.length || loading}
              onClick={() => {
                const stack = [...previous],
                  value = stack.pop() ?? null;
                setPrevious(stack);
                setCursor(value);
              }}
            >
              Previous history
            </button>
            <button
              className="button"
              disabled={!data.nextCursor || loading}
              onClick={() => {
                setPrevious([...previous, cursor]);
                setCursor(data.nextCursor);
              }}
            >
              Next history
            </button>
          </div>
          {data.permissions.canManage && !data.customer.archivedAt && (
            <Confirm
              title="Archive this customer profile?"
              description="This hides the profile from new bookings. Existing appointments, contact snapshots and history remain. This is not a data-erasure request."
              confirmLabel="Archive profile"
              onConfirm={() => void archive()}
            >
              <button className="button danger" disabled={gateway?.saving}>
                Archive profile
              </button>
            </Confirm>
          )}
        </>
      )}
    </>
  );
}
