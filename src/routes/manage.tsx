import { createFileRoute } from "@tanstack/react-router";
import { Manage } from "@/components/bookslot/manage";
import { pageHead } from "@/lib/bookslot";

export const Route = createFileRoute("/manage")({
  validateSearch: (search: Record<string, unknown>): { business?: string } =>
    typeof search["business"] === "string" ? { business: search["business"] } : {},
  head: () => ({
    ...pageHead("My appointment", "Reconfirm, reschedule or cancel your appointment."),
    meta: [
      ...pageHead("My appointment", "Reconfirm, reschedule or cancel your appointment.").meta,
      { name: "referrer", content: "no-referrer" },
      { name: "robots", content: "noindex,nofollow" },
    ],
  }),
  component: Manage,
});
