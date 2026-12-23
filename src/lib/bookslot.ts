// Bookslot's reusable business rules. Pure TypeScript: no React, no storage, no network.
export * from "./bookslot/types";
export * from "./bookslot/time";
export * from "./bookslot/scheduling";
export * from "./bookslot/lifecycle";
export * from "./bookslot/actions";
export * from "./bookslot/insights";
export * from "./bookslot/policy";
export * from "./bookslot/ics";
export * from "./bookslot/seed";

export const pageHead = (title: string, description: string) => ({
  meta: [
    { title: `${title} · Bookslot` },
    { name: "description", content: description },
    { property: "og:title", content: `${title} · Bookslot` },
    { property: "og:description", content: description },
    { property: "og:type", content: "website" },
    { name: "twitter:card", content: "summary_large_image" },
  ],
});
