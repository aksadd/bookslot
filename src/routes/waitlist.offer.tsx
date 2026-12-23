import { createFileRoute } from "@tanstack/react-router";
import { WaitlistOfferPage } from "@/components/bookslot/waitlist-links";
import { pageHead } from "@/lib/bookslot";

export const Route = createFileRoute("/waitlist/offer")({
  head: () => ({
    meta: [
      ...pageHead(
        "Slot Rescue offer",
        "Review and respond to a reserved Bookslot appointment time.",
      ).meta,
      { name: "referrer", content: "no-referrer" },
    ],
  }),
  component: WaitlistOfferPage,
});
