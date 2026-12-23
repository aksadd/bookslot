import { createFileRoute } from "@tanstack/react-router";
import { Customers, type CustomersSearch } from "@/components/bookslot/customers";
import { pageHead } from "@/lib/bookslot";

const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);

export const Route = createFileRoute("/customers")({
  validateSearch: (s: Record<string, unknown>): CustomersSearch => {
    const q = text(s["q"]);
    const filter = text(s["filter"]);
    const customer = text(s["customer"]);
    return {
      ...(q ? { q } : {}),
      ...(filter ? { filter } : {}),
      ...(customer ? { customer } : {}),
    };
  },
  head: () =>
    pageHead(
      "Customers",
      "Contact details, upcoming visits and attendance history for every customer.",
    ),
  component: Page,
});

function Page() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <Customers
      search={search}
      onChange={(change) =>
        navigate({ to: ".", replace: true, search: (prev) => ({ ...prev, ...change }) })
      }
    />
  );
}
