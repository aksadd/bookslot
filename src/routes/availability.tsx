import { createFileRoute } from "@tanstack/react-router";
import { Availability } from "@/components/bookslot/availability";
import { pageHead } from "@/lib/bookslot";

export const Route = createFileRoute("/availability")({
  head: () =>
    pageHead("Availability", "Working hours, holidays, staff days off and booking windows."),
  component: Availability,
});
