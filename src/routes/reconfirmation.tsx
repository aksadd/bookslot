import { createFileRoute } from "@tanstack/react-router";
import { Reconfirmation } from "@/components/bookslot/reconfirmation";
import { pageHead } from "@/lib/bookslot";

export const Route = createFileRoute("/reconfirmation")({
  head: () =>
    pageHead(
      "Reconfirmation",
      "Reminder timing, deadlines, release policy and waitlist recovery behaviour.",
    ),
  component: Reconfirmation,
});
