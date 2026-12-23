import { createFileRoute } from "@tanstack/react-router";
import { Meeting } from "@/components/bookslot/meeting";
import { pageHead } from "@/lib/bookslot";

export const Route = createFileRoute("/meeting")({
  validateSearch: (s: Record<string, unknown>): { id?: number } => {
    const id = Number(s["id"]);
    return Number.isInteger(id) && id > 0 ? { id } : {};
  },
  head: () =>
    pageHead(
      "Meeting room",
      "A simulated virtual appointment: waiting room, controls and in-meeting view.",
    ),
  component: Page,
});

function Page() {
  const { id } = Route.useSearch();
  return <Meeting id={id} />;
}
