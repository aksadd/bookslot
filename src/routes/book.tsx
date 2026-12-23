import { createFileRoute } from "@tanstack/react-router";
import { Booking } from "@/components/bookslot/booking";
import { pageHead } from "@/lib/bookslot";

export const Route = createFileRoute("/book")({
  validateSearch: (search: Record<string, unknown>): { business?: string } =>
    typeof search["business"] === "string" ? { business: search["business"] } : {},
  head: () =>
    pageHead(
      "Book an appointment",
      "Choose a service, a specialist and a time. No account needed.",
    ),
  component: Booking,
});
