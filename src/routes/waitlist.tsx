import { createFileRoute } from "@tanstack/react-router";
import { WaitlistView } from "@/components/bookslot/waitlist";
import { pageHead } from "@/lib/bookslot";

export const Route = createFileRoute("/waitlist")({
  head: () =>
    pageHead(
      "Slot Recovery Center",
      "Offer cancelled appointment times to your waitlist and track every recovery.",
    ),
  component: WaitlistView,
});
