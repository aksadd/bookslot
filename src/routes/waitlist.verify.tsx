import { createFileRoute } from "@tanstack/react-router";
import { WaitlistVerificationPage } from "@/components/bookslot/waitlist-links";
import { pageHead } from "@/lib/bookslot";

export const Route = createFileRoute("/waitlist/verify")({
  head: () => ({
    meta: [
      ...pageHead(
        "Verify waitlist contact",
        "Confirm the contact address for a Bookslot waitlist request.",
      ).meta,
      { name: "referrer", content: "no-referrer" },
    ],
  }),
  component: WaitlistVerificationPage,
});
