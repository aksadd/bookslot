import { createFileRoute } from "@tanstack/react-router";
import { CalendarView, type CalendarSearch } from "@/components/bookslot/calendar";
import { pageHead } from "@/lib/bookslot";

const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);

export const Route = createFileRoute("/calendar")({
  validateSearch: (s: Record<string, unknown>): CalendarSearch => {
    const view = text(s["view"]);
    const staff = text(s["staff"]);
    const date = text(s["date"]);
    return { ...(view ? { view } : {}), ...(staff ? { staff } : {}), ...(date ? { date } : {}) };
  },
  head: () =>
    pageHead("Calendar", "Day, week and month views of every appointment, by specialist."),
  component: Page,
});

function Page() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <CalendarView
      search={search}
      onChange={(change) => navigate({ to: ".", search: (prev) => ({ ...prev, ...change }) })}
    />
  );
}
