import { createFileRoute } from "@tanstack/react-router";
import { PolicySimulator } from "@/components/bookslot/simulator";
import { pageHead } from "@/lib/bookslot";

export const Route = createFileRoute("/simulator")({
  head: () =>
    pageHead(
      "Policy Simulator",
      "Explore what your reconfirmation and recovery policies would do, without touching real appointments.",
    ),
  component: PolicySimulator,
});
