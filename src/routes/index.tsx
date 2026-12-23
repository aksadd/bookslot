import { createFileRoute } from "@tanstack/react-router";
import { Welcome } from "@/components/bookslot/welcome";
import { Overview } from "@/components/bookslot/overview";
import { pageHead } from "@/lib/bookslot";

export const Route = createFileRoute("/")({
  head: () =>
    pageHead(
      "Overview",
      "Your day in rhythm: the next appointment, what needs attention and how the calendar is filling.",
    ),
  component: function Home() {
    const search = Route.useSearch() as Record<string, unknown>;
    return typeof search["workspace"] === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        search["workspace"],
      ) ? (
      <Overview />
    ) : (
      <Welcome />
    );
  },
});
