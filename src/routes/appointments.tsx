import { createFileRoute } from "@tanstack/react-router";
import { AppointmentsView, type AppointmentsSearch } from "@/components/bookslot/appointments";
import { pageHead } from "@/lib/bookslot";

const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);

export const Route = createFileRoute("/appointments")({
  validateSearch: (s: Record<string, unknown>): AppointmentsSearch => {
    const q = text(s["q"]);
    const status = text(s["status"]);
    const when = text(s["when"]);
    return { ...(q ? { q } : {}), ...(status ? { status } : {}), ...(when ? { when } : {}) };
  },
  head: () => pageHead("Appointments", "Every booking, its status and its history."),
  component: Page,
});

function Page() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <AppointmentsView
      search={search}
      onChange={(change) =>
        navigate({ to: ".", replace: true, search: (prev) => ({ ...prev, ...change }) })
      }
    />
  );
}
