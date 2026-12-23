import { createFileRoute } from "@tanstack/react-router";
import { Welcome } from "@/components/bookslot/welcome";
import { pageHead } from "@/lib/bookslot";

export const Route = createFileRoute("/welcome")({
  head: () =>
    pageHead(
      "Make every slot count",
      "Bookslot is scheduling, reconfirmation and cancelled-slot recovery for businesses whose time is the product.",
    ),
  component: Welcome,
});
