import { createFileRoute } from "@tanstack/react-router";
import { Trust } from "@/components/bookslot/trust";
import { pageHead } from "@/lib/bookslot";

export const Route = createFileRoute("/trust")({
  head: () =>
    pageHead("Trust & Safety", "Booking rules, activity to review and manual restrictions."),
  component: Trust,
});
