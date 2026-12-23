import { createFileRoute } from "@tanstack/react-router";
import { Studio } from "@/components/bookslot/studio";
import { pageHead } from "@/lib/bookslot";

export const Route = createFileRoute("/studio")({
  head: () =>
    pageHead("Booking Page Studio", "Customise your public booking page with a live preview."),
  component: Studio,
});
