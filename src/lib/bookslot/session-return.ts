const privatePaths = new Set([
  "/",
  "/calendar",
  "/appointments",
  "/customers",
  "/services",
  "/availability",
  "/waitlist",
  "/reconfirmation",
  "/trust",
  "/studio",
  "/simulator",
  "/settings",
]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** Keep only non-sensitive, typed workspace navigation. Never accept an origin, fragment or capability. */
export function workspaceReturnPath(input: unknown): string | null {
  if (
    typeof input !== "string" ||
    input.length > 1024 ||
    !input.startsWith("/") ||
    input.startsWith("//") ||
    [...input].some((character) => character === "\\" || character.charCodeAt(0) <= 32)
  )
    return null;
  const url = new URL(input, "https://bookslot.invalid");
  if (
    url.origin !== "https://bookslot.invalid" ||
    !privatePaths.has(url.pathname) ||
    url.hash ||
    url.username ||
    url.password
  )
    return null;
  if (
    [...url.searchParams.keys()].some(
      (key) => !["workspace", "date", "view", "staff", "section"].includes(key),
    ) ||
    [...url.searchParams.keys()].some((key) => url.searchParams.getAll(key).length !== 1)
  )
    return null;
  const id = url.searchParams.get("workspace");
  if (!id || !uuid.test(id)) return null;
  const result = new URLSearchParams({ workspace: id });
  const date = url.searchParams.get("date");
  if (date) {
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !Number.isFinite(Date.parse(date + "T00:00:00Z")) ||
      new Date(date + "T00:00:00Z").toISOString().slice(0, 10) !== date
    )
      return null;
    result.set("date", date);
  }
  const view = url.searchParams.get("view");
  if (view) {
    if (!["Day", "Week", "Month"].includes(view)) return null;
    result.set("view", view);
  }
  const staff = url.searchParams.get("staff");
  if (staff) {
    if (!uuid.test(staff)) return null;
    result.set("staff", staff);
  }
  const section = url.searchParams.get("section");
  if (section) {
    if (
      url.pathname !== "/settings" ||
      ![
        "business",
        "team",
        "booking",
        "notifications",
        "appearance",
        "policies",
        "integrations",
        "operations",
      ].includes(section)
    )
      return null;
    result.set("section", section);
  }
  return url.pathname + "?" + result.toString();
}
export function workspaceSignInHref(input: unknown) {
  const path = workspaceReturnPath(input);
  return "/settings?section=account" + (path ? "&returnTo=" + encodeURIComponent(path) : "");
}
