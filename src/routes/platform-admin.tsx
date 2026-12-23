import { createFileRoute } from "@tanstack/react-router";
import { PlatformAdmin } from "@/components/bookslot/platform-admin";
import { pageHead } from "@/lib/bookslot";

export const Route = createFileRoute("/platform-admin")({
  head: () => {
    const base = pageHead(
      "Platform administration",
      "Restricted platform health and operator access.",
    );
    return {
      ...base,
      meta: [
        ...base.meta,
        { name: "robots", content: "noindex,nofollow" },
        { name: "referrer", content: "no-referrer" },
      ],
    };
  },
  component: PlatformAdmin,
});
