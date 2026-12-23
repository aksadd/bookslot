import { createFileRoute } from "@tanstack/react-router";
import { Services } from "@/components/bookslot/services";
import { pageHead } from "@/lib/bookslot";

export const Route = createFileRoute("/services")({
  head: () =>
    pageHead(
      "Services",
      "Bookable services with durations, buffers, capacity and assigned specialists.",
    ),
  component: Services,
});
