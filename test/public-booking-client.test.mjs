import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React, { act } from "react";

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "http://localhost:3100",
  pretendToBeVisual: true,
});
for (const key of [
  "window",
  "document",
  "HTMLElement",
  "HTMLInputElement",
  "HTMLTextAreaElement",
  "HTMLSelectElement",
  "HTMLButtonElement",
  "HTMLAnchorElement",
  "HTMLAreaElement",
  "HTMLIFrameElement",
  "HTMLObjectElement",
  "HTMLImageElement",
  "HTMLVideoElement",
  "HTMLAudioElement",
  "HTMLSummaryElement",
  "Element",
  "SVGElement",
  "Document",
  "DocumentFragment",
  "Text",
  "Comment",
  "Range",
  "TreeWalker",
  "Node",
  "NodeFilter",
  "Event",
  "CustomEvent",
  "MutationObserver",
  "localStorage",
])
  globalThis[key] = dom.window[key];
globalThis.EventTarget = dom.window.EventTarget;
globalThis.self = window;
globalThis.location = window.location;
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window);
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window);
window.scrollTo = () => {};
HTMLElement.prototype.scrollIntoView = () => {};
globalThis.scrollTo = window.scrollTo;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
globalThis.matchMedia = window.matchMedia;
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
const { createRoot } = await import("react-dom/client");
const { DemoProvider: BaseProvider, useDemo } =
  await import("../src/components/bookslot/provider.tsx");
const { seedState: fixtureState, zoned: fixtureZone } = await import("../src/lib/bookslot.ts");
function Fixture({ children }) {
  const base = useDemo();
  const [state, setState] = React.useState(
    () =>
      JSON.parse(localStorage.getItem("bookslot-demo-v3") || "null") ||
      fixtureState(fixtureZone(Date.now(), "Europe/Paris"), Date.now()),
  );
  return React.createElement(
    WorkspaceDataProvider,
    {
      value: {
        ...base,
        ...state,
        run: (action) => {
          const result = action(state, Date.now());
          if (!result.error) setState(result.state);
          return result;
        },
      },
    },
    children,
  );
}
function DemoProvider({ children }) {
  return React.createElement(BaseProvider, null, React.createElement(Fixture, null, children));
}
const { PublicBookingProvider } =
  await import("../src/components/bookslot/public-booking-provider.tsx");
const { Booking } = await import("../src/components/bookslot/booking.tsx");
const { Studio } = await import("../src/components/bookslot/studio.tsx");
const { Services } = await import("../src/components/bookslot/services.tsx");
const { Customers } = await import("../src/components/bookslot/customers.tsx");
const { AppointmentsView } = await import("../src/components/bookslot/appointments.tsx");
const { PersistentManage } = await import("../src/components/bookslot/persistent-manage.tsx");
const { ServerAccount } = await import("../src/components/bookslot/server-account.tsx");
const { Welcome } = await import("../src/components/bookslot/welcome.tsx");
const { AccountSessionProvider, SignOutButton } =
  await import("../src/components/bookslot/account-session.tsx");
const { Shell } = await import("../src/components/bookslot/shell.tsx");
const { AccountLinkFlow } = await import("../src/components/bookslot/account-link-flow.tsx");
const { CalendarView } = await import("../src/components/bookslot/calendar.tsx");
const { Overview } = await import("../src/components/bookslot/overview.tsx");
const { SessionManagement } = await import("../src/components/bookslot/session-management.tsx");
const { Trust } = await import("../src/components/bookslot/trust.tsx");
const { Settings } = await import("../src/components/bookslot/settings.tsx");
const { WorkspaceDataProvider } = await import("../src/components/bookslot/provider.tsx");
const { PersistentWorkspaceProvider } =
  await import("../src/components/bookslot/persistent-workspace-provider.tsx");
const { createRouter, createRootRoute, createRoute, createMemoryHistory, RouterProvider, Outlet } =
  await import("@tanstack/react-router");
const { fireEvent, within } = await import("@testing-library/dom");
const id = "11111111-1111-4111-8111-111111111111",
  serviceId = "22222222-2222-4222-8222-222222222222",
  staffId = "33333333-3333-4333-8333-333333333333";
beforeEach(() => window.sessionStorage.clear());

test("workspace setup reconciles a committed lost response with its original key and never stores its private payload", async () => {
  const original = globalThis.fetch,
    posts = [],
    lookups = [];
  let committed = false,
    creationKey;
  globalThis.fetch = async (url, options) => {
    if (url === "/api/auth/get-session")
      return Response.json({
        user: {
          id: "creation-actor",
          name: "Setup operator",
          email: "setup@example.test",
          emailVerified: true,
        },
      });
    if (url === "/api/workspaces/creation-status") {
      const body = JSON.parse(options.body);
      lookups.push(body.operationId);
      return Response.json(
        committed
          ? { found: true, result: { id, staffId, serviceId, published: false, replayed: true } }
          : { found: false },
      );
    }
    if (url === "/api/workspaces" && options?.method === "POST") {
      const body = JSON.parse(options.body);
      posts.push(body);
      creationKey = body.operationId;
      committed = true;
      throw new TypeError("Committed creation response lost");
    }
    if (url === "/api/workspaces")
      return Response.json({
        workspaces: committed
          ? [{ id, name: "Canonical created business", role: "owner", published: false }]
          : [],
      });
    throw Error("Unexpected creation request");
  };
  function Ready() {
    const base = useDemo();
    return React.createElement(
      WorkspaceDataProvider,
      {
        value: {
          ...base,
          onboarded: true,
          business: "Private setup marker",
          services: [
            {
              name: "Consultation",
              duration: 30,
              buffer: 5,
              price: 20,
              capacity: 1,
              description: "",
              location: "In person",
            },
          ],
        },
      },
      React.createElement(ServerAccount),
    );
  }
  let mounted;
  try {
    mounted = await mountReadModel(React.createElement(Ready));
    const ui = within(mounted.host);
    await act(async () =>
      fireEvent.change(ui.getByLabelText("Unique business slug"), {
        target: { value: "synthetic-creation" },
      }),
    );
    const form = ui.getByRole("button", { name: "Save workspace configuration" }).closest("form");
    await act(async () => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    assert.equal(posts.length, 1);
    assert.ok(creationKey);
    assert.ok(ui.getByText(/Connection interrupted or timed out/));
    assert.ok(!mounted.host.textContent.includes("Workspace creation confirmed"));
    assert.equal(ui.getByLabelText("Unique business slug").disabled, true);
    await act(async () => fireEvent.submit(form));
    assert.equal(posts.length, 1);
    assert.deepEqual(lookups, [creationKey, creationKey]);
    assert.match(mounted.host.textContent, /Workspace creation confirmed/);
    assert.match(mounted.host.textContent, /Canonical created business/);
    assert.ok(
      ![...Object.values(localStorage), ...Object.values(window.sessionStorage)]
        .join("")
        .includes("Private setup marker"),
    );
  } finally {
    if (mounted) await mounted.dispose();
    globalThis.fetch = original;
  }
});

test("known rejected setup allows correction while a session denial clears private account state", async () => {
  const original = globalThis.fetch;
  let reject = true;
  globalThis.fetch = async (url, options) => {
    if (url === "/api/auth/get-session")
      return Response.json({
        user: {
          id: "creation-actor",
          name: "Private setup operator",
          email: "setup@example.test",
          emailVerified: true,
        },
      });
    if (url === "/api/workspaces/creation-status")
      return reject
        ? Response.json({ found: false })
        : Response.json({ error: "Authentication required" }, { status: 401 });
    if (url === "/api/workspaces" && options?.method === "POST")
      return Response.json({ error: "INVALID" }, { status: 400 });
    if (url === "/api/workspaces") return Response.json({ workspaces: [] });
    throw Error("Unexpected creation request");
  };
  function Ready() {
    const base = useDemo();
    return React.createElement(
      WorkspaceDataProvider,
      { value: { ...base, onboarded: true } },
      React.createElement(ServerAccount),
    );
  }
  let mounted;
  try {
    mounted = await mountReadModel(React.createElement(Ready));
    const ui = within(mounted.host);
    await act(async () =>
      fireEvent.change(ui.getByLabelText("Unique business slug"), {
        target: { value: "synthetic-rejection" },
      }),
    );
    await act(async () =>
      fireEvent.submit(
        ui.getByRole("button", { name: "Save workspace configuration" }).closest("form"),
      ),
    );
    assert.equal(ui.getByLabelText("Unique business slug").disabled, false);
    assert.ok(ui.getByText(/Check the workspace setup/));
    reject = false;
    await act(async () =>
      fireEvent.submit(
        ui.getByRole("button", { name: "Save workspace configuration" }).closest("form"),
      ),
    );
    assert.ok(!mounted.host.textContent.includes("Private setup operator"));
    assert.match(mounted.host.textContent, /Session changed/);
  } finally {
    if (mounted) await mounted.dispose();
    globalThis.fetch = original;
  }
});

async function mountReadModel(component, gateway = {}) {
  let selected;
  const ids = new Map();
  function Workspace() {
    const base = useDemo();
    const value = {
      ...base,
      now: Date.parse("2026-12-21T09:00:00Z"),
      today: { ...base.today, date: "2026-12-21", minutes: 540 },
      appointments: [],
      events: [],
      waitlist: [],
      offers: [],
      customers: {},
      reviewedFlags: {},
      prefs: { ...base.prefs, timezone: "UTC" },
      staff: [
        {
          id: staffId,
          name: "Actual specialist",
          role: "Staff",
          active: true,
          color: "mint",
          daysOff: [],
          timeOff: [],
        },
      ],
      persistentWorkspace: {
        id,
        from: "2026-12-01",
        to: "2027-02-01",
        refresh() {},
        eventCursor: "revision-1",
        canWrite: true,
        appointmentCoverage: { loaded: 200, total: 10200, complete: false },
        localIdFor: (uuid) => {
          if (!ids.has(uuid)) ids.set(uuid, 700 + ids.size);
          return ids.get(uuid);
        },
        openAppointment: (uuid) => {
          selected = uuid;
        },
        ...gateway,
      },
    };
    return React.createElement(WorkspaceDataProvider, { value }, component);
  }
  const rootRoute = createRootRoute({
    component: () => React.createElement(DemoProvider, null, React.createElement(Outlet)),
  });
  const route = createRoute({ getParentRoute: () => rootRoute, path: "/", component: Workspace });
  const others = ["/book", "/appointments", "/calendar", "/waitlist"].map((path) =>
    createRoute({ getParentRoute: () => rootRoute, path, component: () => null }),
  );
  const router = createRouter({
    routeTree: rootRoute.addChildren([route, ...others]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await router.load();
  await act(async () => root.render(React.createElement(RouterProvider, { router })));
  return {
    host,
    selected: () => selected,
    async dispose() {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}
const calendarFixture = () => ({
  id: "44444444-4444-4444-8444-444444444444",
  version: 1,
  name: "Canonical calendar customer",
  date: "2026-12-21",
  time: "10:00",
  duration: 30,
  status: "Confirmed",
  service: "Consultation",
  staff: "Actual specialist",
  startsAt: Date.parse("2026-12-21T10:00:00Z"),
  busyUntil: Date.parse("2026-12-21T10:30:00Z"),
  buffer: 0,
  timezone: "UTC",
});

test("live calendar preserves month counts, pages the actual viewport, sends staff UUID and opens canonical detail", async () => {
  const original = globalThis.fetch,
    requests = [];
  let fail = false;
  globalThis.fetch = async (url, options) => {
    assert.ok(url.endsWith("/appointments/calendar"));
    assert.equal(options.method, "POST");
    assert.equal(options.credentials, "same-origin");
    const input = JSON.parse(options.body);
    requests.push(input);
    if (fail) return Response.json({ error: "Unavailable" }, { status: 503 });
    const record = {
      ...calendarFixture(),
      date: input.date,
      startsAt: Date.parse(input.date + "T10:00:00Z"),
      busyUntil: Date.parse(input.date + "T10:30:00Z"),
    };
    return Response.json({
      from: "2026-12-21",
      until: "2026-12-22",
      revision: "revision-1",
      timezone: "UTC",
      total: 129,
      days: [
        { date: "2026-12-21", count: 129, bookedMinutes: 3870, firstMinute: 600, lastMinute: 630 },
      ],
      appointments:
        input.view === "Month"
          ? [
              calendarFixture(),
              {
                ...calendarFixture(),
                id: "44444444-4444-4444-8444-444444444445",
                name: "Second preview",
              },
              {
                ...calendarFixture(),
                id: "44444444-4444-4444-8444-444444444446",
                name: "Third preview",
              },
            ]
          : [{ ...record, ...(input.cursor ? { name: "Second calendar page" } : {}) }],
      nextCursor: input.view === "Month" || input.cursor ? null : "next-page",
    });
  };
  function Calendar() {
    const [search, setSearch] = React.useState({ date: "2026-12-21", view: "Month" });
    return React.createElement(CalendarView, {
      search,
      onChange: (change) => setSearch((value) => ({ ...value, ...change })),
    });
  }
  let mounted;
  try {
    mounted = await mountReadModel(React.createElement(Calendar));
    const ui = within(mounted.host);
    assert.ok(ui.getByRole("button", { name: /Open Monday, December 21.*129 appointments/ }));
    assert.match(mounted.host.textContent, /\+126 more/);
    await act(async () =>
      fireEvent.click(ui.getByRole("button", { name: /Canonical calendar customer/ })),
    );
    assert.equal(mounted.selected(), calendarFixture().id);
    await act(async () => fireEvent.click(ui.getByRole("button", { name: "Day", exact: true })));
    assert.match(mounted.host.textContent, /1 on this page · 129 appointments/);
    await act(async () =>
      fireEvent.click(ui.getByRole("button", { name: "Next appointments", exact: true })),
    );
    assert.equal(requests.at(-1).cursor, "next-page");
    assert.ok(ui.getByRole("button", { name: /Second calendar page/ }));
    assert.equal(ui.getByRole("button", { name: "Next appointments", exact: true }).disabled, true);
    await act(async () =>
      fireEvent.change(ui.getByRole("combobox", { name: "Filter by specialist" }), {
        target: { value: staffId },
      }),
    );
    assert.equal(requests.at(-1).staffId, staffId);
    assert.ok(!("cursor" in requests.at(-1)));
    fail = true;
    await act(async () =>
      fireEvent.click(ui.getByRole("button", { name: "Next day", exact: true })),
    );
    assert.ok(ui.getByRole("alert"));
    assert.ok(ui.getByRole("button", { name: "Refresh calendar" }));
    assert.ok(!mounted.host.textContent.includes("Second calendar page"));
    fail = false;
    await act(async () => fireEvent.click(ui.getByRole("button", { name: "Refresh calendar" })));
    assert.ok(ui.getByRole("button", { name: /Canonical calendar customer/ }));
  } finally {
    if (mounted) await mounted.dispose();
    globalThis.fetch = original;
  }
});

test("live overview and Time Lens use exact server totals beyond snapshot coverage, with visible failure and retry", async () => {
  const original = globalThis.fetch;
  let fail = true,
    lensFailure = true;
  globalThis.fetch = async (url, options) => {
    if (url.endsWith("/appointments/lens")) {
      assert.deepEqual(JSON.parse(options.body), { date: "2026-12-21" });
      if (lensFailure) return Response.json({ error: "Unavailable" }, { status: 503 });
      return Response.json({
        hours: [
          { label: "2 AM GMT+2", busy: 30 },
          { label: "2 AM GMT+1", busy: 60 },
        ],
        peak: { label: "2 AM GMT+1", busy: 60 },
        booked: 90,
        capacity: 180,
        unused: 90,
        utilization: 50,
        recoverable: 0,
        staff: [
          { name: "Actual specialist", color: "mint", booked: 90, capacity: 180, percent: 50 },
        ],
        gaps: [
          {
            staff: "Actual specialist",
            start: "13:00",
            end: "14:00",
            minutes: 60,
            startLabel: "1:00 PM GMT+1",
            endLabel: "2:00 PM GMT+1",
          },
        ],
      });
    }
    assert.ok(url.endsWith("/appointments/overview"));
    assert.deepEqual(JSON.parse(options.body), { date: "2026-12-21" });
    if (fail) return Response.json({ error: "Unavailable" }, { status: 503 });
    return Response.json({
      date: "2026-12-21",
      revision: "revision-1",
      attendance: { attended: 2, missed: 1, rate: 67 },
      day: { count: 129, bookedMinutes: 3870, firstMinute: 600, lastMinute: 630 },
      week: [{ date: "2026-12-21", count: 129 }],
      appointments: [calendarFixture()],
      rest: [],
      current: null,
      upcoming: calendarFixture(),
    });
  };
  let mounted;
  try {
    mounted = await mountReadModel(React.createElement(Overview));
    const ui = within(mounted.host);
    assert.ok(ui.getByRole("alert"));
    assert.ok(!mounted.host.textContent.includes("Nothing is booked"));
    fail = false;
    await act(async () => fireEvent.click(ui.getByRole("button", { name: "Refresh overview" })));
    assert.match(mounted.host.textContent, /129 appointments on today/);
    assert.match(mounted.host.textContent, /2 attended · 1 no-show/);
    assert.match(mounted.host.textContent, /Showing the first 1 appointments/);
    assert.match(
      mounted.host.textContent,
      /Live recovery totals are available in Slot Recovery Center/,
    );
    assert.match(mounted.host.textContent, /Review live recovery status/);
    assert.match(
      mounted.host.textContent,
      /Live appointment activity is available in each record's history/,
    );
    assert.ok(!mounted.host.textContent.includes("No slots waiting."));
    assert.ok(!mounted.host.textContent.includes("Nothing is waiting on you."));
    assert.equal(ui.queryByRole("button", { name: /reminder.*ready to send/i }), null);
    assert.ok(ui.getByRole("button", { name: "Refresh Time Lens" }));
    lensFailure = false;
    await act(async () => fireEvent.click(ui.getByRole("button", { name: "Refresh Time Lens" })));
    assert.match(mounted.host.textContent, /1:00 PM GMT\+1.*2:00 PM GMT\+1/);
    assert.match(mounted.host.textContent, /2 AM GMT\+1/);
    assert.match(mounted.host.textContent, /50%of working time booked/);
    assert.ok(!mounted.host.textContent.includes("Time Lens needs the complete day"));
    assert.ok(!mounted.host.textContent.includes("Simulated reminders sent"));
  } finally {
    if (mounted) await mounted.dispose();
    globalThis.fetch = original;
  }
});
test("session panel keeps password proof in memory, guards duplicate revocations and clears private UI after all-session logout", async () => {
  const original = globalThis.fetch,
    commands = [];
  const secret = "  Memory-only current password 123  ";
  const rows = [
    {
      id: "current-session",
      current: true,
      device: "Windows · Chrome",
      createdAt: "2026-12-21T09:00:00Z",
      lastActiveAt: "2026-12-21T10:00:00Z",
      expiresAt: "2026-12-22T09:00:00Z",
    },
    {
      id: "other-session",
      current: false,
      device: "Android · Chrome",
      createdAt: "2026-12-21T09:00:00Z",
      lastActiveAt: "2026-12-21T10:00:00Z",
      expiresAt: "2026-12-22T09:00:00Z",
    },
  ];
  let complete,
    removed = false;
  globalThis.fetch = async (url, options) => {
    assert.equal(options.method, "POST");
    assert.equal(options.credentials, "same-origin");
    if (url.endsWith("/sessions/search"))
      return Response.json({ sessions: removed ? rows.slice(0, 1) : rows, nextCursor: null });
    assert.ok(url.endsWith("/sessions/revoke"));
    const body = JSON.parse(options.body);
    commands.push(body);
    if (body.mode === "all") return Response.json({ status: true, currentRevoked: true });
    return new Promise((resolve) => {
      complete = () => {
        removed = true;
        resolve(Response.json({ status: true, currentRevoked: false }));
      };
    });
  };
  function Account() {
    const [signed, setSigned] = React.useState(true);
    return signed
      ? React.createElement(SessionManagement, { onCurrentRevoked: () => setSigned(false) })
      : React.createElement("p", null, "Signed out");
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(React.createElement(React.StrictMode, null, React.createElement(Account))),
    );
    const ui = within(host);
    await act(async () =>
      fireEvent.click(ui.getByRole("button", { name: "Manage signed-in devices" })),
    );
    assert.match(host.textContent, /Android · Chrome/);
    assert.equal(ui.getByRole("button", { name: "Next devices" }).disabled, true);
    await act(async () =>
      fireEvent.change(ui.getByLabelText("Confirm current password"), {
        target: { value: secret },
      }),
    );
    await act(async () => {
      const button = ui.getByRole("button", { name: "Sign out Android · Chrome" });
      fireEvent.click(button);
      fireEvent.click(button);
    });
    assert.equal(commands.length, 1);
    assert.deepEqual(commands[0], { mode: "one", password: secret, sessionId: "other-session" });
    assert.equal(ui.getByLabelText("Confirm current password").value, "");
    assert.ok(!host.textContent.includes("Session revocation confirmed"));
    assert.ok(
      ![...Object.values(localStorage), ...Object.values(window.sessionStorage)]
        .join("")
        .includes(secret),
    );
    await act(async () => complete());
    assert.match(host.textContent, /Session revocation confirmed/);
    assert.ok(!host.textContent.includes("Android · Chrome"));
    await act(async () =>
      fireEvent.change(ui.getByLabelText("Confirm current password"), {
        target: { value: secret },
      }),
    );
    await act(async () =>
      fireEvent.click(ui.getByRole("button", { name: "Sign out every session" })),
    );
    assert.equal(commands.length, 2);
    assert.equal(commands[1].mode, "all");
    assert.equal(host.textContent, "Signed out");
    assert.ok(!host.innerHTML.includes("current-session") && !host.innerHTML.includes(secret));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.fetch = original;
  }
});

test("uncertain session revocation never claims success and an unmounted session panel ignores late private reads", async () => {
  const original = globalThis.fetch;
  let searches = 0,
    resolveLate,
    signal;
  globalThis.fetch = async (url, options) => {
    if (url.endsWith("/sessions/search")) {
      searches++;
      if (searches > 1) {
        signal = options.signal;
        return new Promise((resolve) => {
          resolveLate = resolve;
        });
      }
      return Response.json({ sessions: [], nextCursor: null });
    }
    throw new TypeError("Connection lost after possible revocation");
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        React.createElement(SessionManagement, {
          onCurrentRevoked: () => assert.fail("Unconfirmed revocation cleared the current session"),
        }),
      ),
    );
    const ui = within(host);
    await act(async () =>
      fireEvent.click(ui.getByRole("button", { name: "Manage signed-in devices" })),
    );
    await act(async () =>
      fireEvent.change(ui.getByLabelText("Confirm current password"), {
        target: { value: "Synthetic current password 123" },
      }),
    );
    await act(async () =>
      fireEvent.click(ui.getByRole("button", { name: "Sign out other sessions" })),
    );
    assert.match(ui.getByRole("alert").textContent, /not confirmed/);
    assert.ok(!host.textContent.includes("Session revocation confirmed"));
    assert.equal(ui.getByLabelText("Confirm current password").value, "");
    await act(async () => fireEvent.click(ui.getByRole("button", { name: "Refresh devices" })));
    await act(async () => root.unmount());
    assert.equal(signal.aborted, true);
    await act(async () =>
      resolveLate(
        Response.json({
          sessions: [{ id: "late-private-session", device: "Late private device" }],
          nextCursor: null,
        }),
      ),
    );
    assert.equal(host.innerHTML, "");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.fetch = original;
  }
});

const config = {
  id,
  name: "Actual business",
  preferences: { timezone: "UTC", verification: false, address: "", contact: "", showPrices: true },
  services: [{ id: serviceId, name: "Consultation", duration: 30, capacity: 1, price: 20 }],
  staff: [{ id: staffId, name: "Actual specialist" }],
};

test("live booking provider isolates data and retries an uncertain POST with the same idempotency key", async () => {
  const originalFetch = globalThis.fetch;
  const commands = [];
  let availabilityRequests = 0;
  let value;
  globalThis.fetch = async (url, options) => {
    if (url.endsWith("/config")) return Response.json(config);
    if (url.includes("/availability?")) {
      availabilityRequests++;
      return Response.json({
        days: {
          "2026-12-25": [{ time: "12:00", staff: ["Actual specialist"], staffIds: [staffId] }],
        },
      });
    }
    if (url.endsWith("/appointments")) {
      commands.push(JSON.parse(options.body));
      if (commands.length === 1) return Response.json({ error: "CONFLICT" }, { status: 409 });
      if (commands.length === 2) throw new TypeError("Connection interrupted");
      return Response.json({ id: "44444444-4444-4444-8444-444444444444", replayed: true });
    }
    throw new Error("Unexpected request");
  };
  function Observe() {
    value = useDemo();
    return React.createElement("p", null, value.business);
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(
        React.createElement(
          DemoProvider,
          null,
          React.createElement(PublicBookingProvider, { id }, React.createElement(Observe)),
        ),
      );
    });
    assert.equal(value.business, "Actual business");
    assert.equal(value.appointments.length, 0);
    assert.equal(value.offers.length, 0);
    const input = {
      name: "Live customer",
      email: "live@example.test",
      phone: "",
      notes: "",
      service: "Consultation",
      staff: "",
      date: "2026-12-25",
      time: "12:00",
      source: "customer",
      verified: false,
    };
    let result;
    await act(async () => {
      result = await value.live.book(input);
    });
    assert.match(result.error, /no longer available/);
    const key = "bookslot:pending-receipt:" + id;
    assert.equal(window.sessionStorage.getItem(key), null);
    await act(async () => {
      result = await value.live.book(input);
    });
    assert.ok(result.error);
    assert.equal(JSON.parse(window.sessionStorage.getItem(key)).key, commands[1].idempotencyKey);
    assert.equal(value.appointments.length, 0);
    await act(async () => {
      result = await value.live.book(input);
    });
    assert.equal(result.error, undefined);
    assert.equal(commands.length, 3);
    assert.notEqual(commands[0].idempotencyKey, commands[1].idempotencyKey);
    assert.equal(commands[1].idempotencyKey, commands[2].idempotencyKey);
    assert.equal(availabilityRequests, 2);
    assert.equal(value.live.reference, "44444444-4444-4444-8444-444444444444");
    assert.equal(value.appointments[0].email, "live@example.test");
    assert.ok(
      !localStorage.getItem("bookslot-demo-v3")?.includes("live@example.test"),
      "Real customer records must not enter demo persistence",
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.fetch = originalFetch;
  }
});
test("unavailable real business never falls back to sample workspace data", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ error: "NOT_FOUND" }, { status: 404 });
  let rendered = false;
  function Observe() {
    rendered = true;
    return null;
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        React.createElement(
          DemoProvider,
          null,
          React.createElement(PublicBookingProvider, { id }, React.createElement(Observe)),
        ),
      ),
    );
    assert.equal(rendered, false);
    assert.match(host.textContent, /Booking unavailable/);
    assert.ok(!host.textContent.includes("Studio Bloom"));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.fetch = originalFetch;
  }
});
test("existing public booking wizard submits UUID-backed server data and shows confirmation only after success", async () => {
  const originalFetch = globalThis.fetch;
  const savedDemo = localStorage.getItem("bookslot-demo-v3");
  localStorage.removeItem("bookslot-demo-v3");
  const posts = [];
  const date = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
  globalThis.fetch = async (url, options) => {
    if (url.endsWith("/config")) return Response.json(config);
    if (url.includes("/availability?"))
      return Response.json({
        days: { [date]: [{ time: "12:00", staff: ["Actual specialist"], staffIds: [staffId] }] },
      });
    if (url.endsWith("/appointments")) {
      posts.push(JSON.parse(options.body));
      return Response.json(
        { id: "44444444-4444-4444-8444-444444444444", replayed: false },
        { status: 201 },
      );
    }
    throw new Error("Unexpected request");
  };
  const rootRoute = createRootRoute({
    component: () => React.createElement(DemoProvider, null, React.createElement(Outlet)),
  });
  const book = createRoute({
    getParentRoute: () => rootRoute,
    path: "/book",
    validateSearch: (search) => search,
    component: Booking,
  });
  const placeholders = ["/", "/welcome", "/manage", "/meeting", "/calendar"].map((path) =>
    createRoute({ getParentRoute: () => rootRoute, path, component: () => null }),
  );
  const router = createRouter({
    routeTree: rootRoute.addChildren([book, ...placeholders]),
    history: createMemoryHistory({ initialEntries: [`/book?business=${id}`] }),
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await router.load();
    await act(async () => root.render(React.createElement(RouterProvider, { router })));
    const ui = within(host);
    await act(async () => fireEvent.click(ui.getByRole("radio", { name: /Consultation/ })));
    await act(async () => fireEvent.click(ui.getByRole("button", { name: /continue/i })));
    if (date.slice(0, 7) !== new Date().toISOString().slice(0, 7))
      await act(async () => fireEvent.click(ui.getByRole("button", { name: "Next month" })));
    await act(async () => fireEvent.click(host.querySelector(".mini-day:not(:disabled)")));
    await act(async () => fireEvent.click(ui.getByRole("button", { name: "12:00 PM" })));
    await act(async () => fireEvent.click(ui.getByRole("button", { name: /continue/i })));
    await act(async () => {
      fireEvent.change(ui.getByLabelText("Full name"), { target: { value: "UI customer" } });
      fireEvent.change(ui.getByLabelText(/Email address/), {
        target: { value: "ui@example.test" },
      });
    });
    await act(async () => fireEvent.click(ui.getByRole("button", { name: /continue/i })));
    await act(async () => fireEvent.click(ui.getByRole("checkbox")));
    await act(async () => fireEvent.click(ui.getByRole("button", { name: "Confirm booking" })));
    assert.equal(posts.length, 1);
    assert.equal(posts[0].serviceId, serviceId);
    assert.equal(posts[0].staffId, staffId);
    assert.equal(posts[0].email, "ui@example.test");
    assert.match(host.textContent, /You’re booked/);
    assert.match(host.textContent, /44444444-4444-4444-8444-444444444444/);
    assert.equal(ui.queryByRole("link", { name: "Manage my appointment" }), null);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.fetch = originalFetch;
    if (savedDemo === null) localStorage.removeItem("bookslot-demo-v3");
    else localStorage.setItem("bookslot-demo-v3", savedDemo);
  }
});
test("database workspace loads real records and prevents local-only mutations or persistence", async () => {
  const originalFetch = globalThis.fetch;
  let value;
  const persistent = {
    ...config,
    from: "2026-12-01",
    to: "2027-02-01",
    services: [],
    staff: [],
    appointments: [
      {
        id: "44444444-4444-4444-8444-444444444444",
        name: "Stored customer",
        email: "stored@example.test",
        date: "2026-12-25",
        time: "12:00",
        duration: 30,
        service: "Consultation",
        staff: "Owner",
        status: "Confirmed",
        notes: "",
        phone: "",
        createdAt: Date.now(),
        history: [],
      },
    ],
  };
  globalThis.fetch = async () => Response.json(persistent);
  function Observe() {
    value = useDemo();
    return React.createElement("p", null, value.appointments[0]?.name);
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        React.createElement(
          DemoProvider,
          null,
          React.createElement(PersistentWorkspaceProvider, { id }, React.createElement(Observe)),
        ),
      ),
    );
    assert.equal(value.persistentWorkspace.id, id);
    assert.match(host.textContent, /Stored customer/);
    const result = value.run((state) => ({ state: { ...state, business: "Unsaved change" } }), {
      quiet: true,
    });
    assert.ok(result.error);
    assert.equal(value.business, "Actual business");
    assert.ok(!localStorage.getItem("bookslot-demo-v3")?.includes("stored@example.test"));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.fetch = originalFetch;
  }
});

test("Studio preserves selections and details across devices and every booking step, without creating appointments", async () => {
  const saved = localStorage.getItem("bookslot-demo-v3");
  const { seedState, zoned } = await import("../src/lib/bookslot.ts");
  const now = Date.now();
  const state = seedState(zoned(now, "Europe/Paris"), now);
  state.prefs.verification = true;
  state.prefs.notice = 0;
  state.appointments = [];
  localStorage.setItem("bookslot-demo-v3", JSON.stringify(state));
  const oldScroll = HTMLElement.prototype.scrollTo;
  const scrolls = [];
  HTMLElement.prototype.scrollTo = function (options) {
    scrolls.push({ element: this, options });
  };
  const rootRoute = createRootRoute({
    component: () => React.createElement(DemoProvider, null, React.createElement(Outlet)),
  });
  const studio = createRoute({
    getParentRoute: () => rootRoute,
    path: "/studio",
    component: Studio,
  });
  const placeholders = ["/book", "/services", "/welcome", "/", "/manage"].map((path) =>
    createRoute({ getParentRoute: () => rootRoute, path, component: () => null }),
  );
  const router = createRouter({
    routeTree: rootRoute.addChildren([studio, ...placeholders]),
    history: createMemoryHistory({ initialEntries: ["/studio"] }),
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await router.load();
    await act(async () => root.render(React.createElement(RouterProvider, { router })));
    const ui = within(host),
      frame = host.querySelector(".studio-viewport"),
      canvas = host.querySelector(".studio-device");
    const preview = within(canvas);
    assert.equal(scrolls.length, 0, "Initial preview must retain its natural starting position");
    await act(async () => fireEvent.click(preview.getAllByRole("radio")[0]));
    await act(async () => fireEvent.click(preview.getByRole("button", { name: /continue/i })));
    assert.equal(
      document.activeElement,
      preview.getByRole("heading", { name: "Pick a specialist and a time" }),
    );
    const day = canvas.querySelector(".mini-day:not(:disabled)");
    assert.ok(day, "Fixture needs a bookable day");
    await act(async () => fireEvent.click(day));
    await act(async () => fireEvent.click(canvas.querySelector(".time-options button")));
    await act(async () => fireEvent.click(preview.getByRole("button", { name: /continue/i })));
    await act(async () => {
      fireEvent.change(preview.getByLabelText("Full name"), {
        target: { value: "Preview visitor" },
      });
      fireEvent.change(preview.getByLabelText(/Email address/), {
        target: { value: "preview@example.test" },
      });
      fireEvent.click(ui.getByRole("button", { name: "Mobile" }));
    });
    assert.equal(
      host.querySelector(".studio-device"),
      canvas,
      "Device changes must not remount the booking flow",
    );
    assert.equal(preview.getByLabelText("Full name").value, "Preview visitor");
    await act(async () =>
      fireEvent.change(ui.getByLabelText("Appearance"), { target: { value: "Dark" } }),
    );
    assert.ok(canvas.querySelector(".booking-root.dark"));
    await act(async () => fireEvent.click(preview.getByRole("button", { name: /continue/i })));
    assert.ok(preview.getByLabelText("Verification code"));
    await act(async () =>
      fireEvent.change(preview.getByLabelText("Verification code"), {
        target: { value: "123456" },
      }),
    );
    await act(async () => fireEvent.click(preview.getByRole("button", { name: /continue/i })));
    assert.ok(preview.getByRole("button", { name: /Preview only/ }).disabled);
    assert.match(canvas.textContent, /Preview visitor/);
    await act(async () => fireEvent.click(preview.getByRole("button", { name: "Back" })));
    await act(async () => fireEvent.click(preview.getByRole("button", { name: "Back" })));
    assert.equal(preview.getByLabelText("Full name").value, "Preview visitor");
    assert.ok(scrolls.length > 0);
    assert.ok(
      scrolls.every((entry) => entry.element === frame),
      "Step navigation may scroll only its own preview",
    );
    assert.equal(JSON.parse(localStorage.getItem("bookslot-demo-v3")).appointments.length, 0);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    HTMLElement.prototype.scrollTo = oldScroll;
    if (saved === null) localStorage.removeItem("bookslot-demo-v3");
    else localStorage.setItem("bookslot-demo-v3", saved);
  }
});

test("persistent Studio saves profile and page preferences through workspace commands", async () => {
  const commands = [];
  let demoMutations = 0;
  let setCanManage;
  function PersistentStudio() {
    const demo = useDemo();
    const [profile, setProfile] = React.useState({
      name: "Database business",
      industry: "Therapy",
    });
    const [preferences, setPreferences] = React.useState(demo.prefs);
    const [version, setVersion] = React.useState(1);
    const [canManage, updateCanManage] = React.useState(true);
    setCanManage = updateCanManage;
    const value = {
      ...demo,
      business: profile.name,
      industry: profile.industry,
      prefs: preferences,
      run: (action, options) => {
        demoMutations++;
        return demo.run(action, options);
      },
      persistentWorkspace: {
        id,
        actorId: "55555555-5555-4555-8555-555555555555",
        from: "2026-12-01",
        to: "2027-02-01",
        refresh: () => {},
        canWrite: true,
        canManage,
        role: "owner",
        published: false,
        version,
        eventCursor: "revision-one",
        saving: false,
        command: async (input) => {
          commands.push(input);
          if (input.kind === "business.save")
            setProfile({ name: input.name, industry: input.industry });
          if (input.kind === "preferences.save") setPreferences(input.preferences);
          setVersion((current) => current + 1);
          return {
            result: {
              id,
              kind: input.kind,
              version: version + 1,
              operationId: "88888888-8888-4888-8888-888888888888",
              replayed: false,
              warnings: [],
            },
          };
        },
      },
    };
    return React.createElement(WorkspaceDataProvider, { value }, React.createElement(Studio));
  }
  const rootRoute = createRootRoute({
    component: () => React.createElement(DemoProvider, null, React.createElement(Outlet)),
  });
  const studio = createRoute({
    getParentRoute: () => rootRoute,
    path: "/studio",
    component: PersistentStudio,
  });
  const placeholders = ["/book", "/services", "/welcome", "/", "/manage"].map((path) =>
    createRoute({ getParentRoute: () => rootRoute, path, component: () => null }),
  );
  const router = createRouter({
    routeTree: rootRoute.addChildren([studio, ...placeholders]),
    history: createMemoryHistory({ initialEntries: ["/studio"] }),
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await router.load();
    await act(async () => root.render(React.createElement(RouterProvider, { router })));
    const ui = within(host);
    const name = ui.getByLabelText("Business name");
    await act(async () => fireEvent.change(name, { target: { value: "Saved database business" } }));
    assert.equal(commands.length, 0, "Persistent profile edits remain drafts until save");
    await act(async () =>
      fireEvent.click(ui.getByRole("button", { name: "Save business profile" })),
    );
    assert.equal(commands[0].kind, "business.save");
    assert.equal(commands[0].name, "Saved database business");
    assert.equal(ui.getByLabelText("Business name").value, "Saved database business");

    await act(async () =>
      fireEvent.change(ui.getByLabelText("Welcome message"), {
        target: { value: "A real saved welcome." },
      }),
    );
    await act(async () => fireEvent.click(ui.getByRole("button", { name: "Save settings" })));
    assert.equal(commands[1].kind, "preferences.save");
    assert.equal(commands[1].preferences.welcome, "A real saved welcome.");
    assert.equal(demoMutations, 0, "Persistent Studio never writes through the demo reducer");
    assert.ok(!localStorage.getItem("bookslot-demo-v3")?.includes("Saved database business"));
    assert.ok(!localStorage.getItem("bookslot-demo-v3")?.includes("A real saved welcome."));

    await act(async () => setCanManage(false));
    assert.ok(ui.getByLabelText("Business name").disabled);
    assert.ok(ui.getByLabelText("Appearance").disabled);
    assert.ok(ui.getByRole("switch", { name: "Show prices" }).disabled);
    assert.match(host.textContent, /workspace owner or manager permission/);
    assert.equal(commands.length, 2, "Read-only workspace state cannot submit a mutation");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("booking recovery after reload checks server using only the operation capability", async () => {
  const originalFetch = globalThis.fetch;
  const key = "55555555-5555-4555-8555-555555555555";
  window.sessionStorage.setItem(
    "bookslot:pending-receipt:" + id,
    JSON.stringify({ key, expiresAt: Date.now() + 86400000 }),
  );
  let checks = 0;
  globalThis.fetch = async (url, options) => {
    if (url.endsWith("/config")) return Response.json(config);
    if (url.endsWith("/booking-status")) {
      checks++;
      assert.deepEqual(JSON.parse(options.body), { idempotencyKey: key });
      return Response.json({
        found: true,
        id: "44444444-4444-4444-8444-444444444444",
        status: "confirmed",
      });
    }
    throw new Error("Unexpected request");
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        React.createElement(
          DemoProvider,
          null,
          React.createElement(
            PublicBookingProvider,
            { id },
            React.createElement("p", null, "new booking form"),
          ),
        ),
      ),
    );
    assert.equal(checks, 1);
    assert.match(host.textContent, /Previous booking found/);
    assert.ok(!host.textContent.includes("new booking form"));
    assert.deepEqual(
      Object.keys(
        JSON.parse(window.sessionStorage.getItem("bookslot:pending-receipt:" + id)),
      ).sort(),
      ["expiresAt", "key"],
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.fetch = originalFetch;
  }
});
test("workspace switches hide previous tenant records while loading and session invalidation aborts pending reads", async () => {
  const originalFetch = globalThis.fetch;
  const other = "66666666-6666-4666-8666-666666666666";
  let finishOther;
  let capturedSignal;
  const snapshot = {
    ...config,
    from: "2026-12-01",
    to: "2027-02-01",
    services: [],
    staff: [],
    appointments: [],
  };
  globalThis.fetch = async (url, options) => {
    if (url.includes(other)) {
      capturedSignal = options.signal;
      return await new Promise((resolve) => {
        finishOther = () =>
          resolve(Response.json({ ...snapshot, id: other, name: "Other workspace" }));
      });
    }
    return Response.json({ ...snapshot, name: "Private workspace A" });
  };
  function Observe() {
    return React.createElement("p", null, useDemo().business);
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const render = (workspaceId) =>
    root.render(
      React.createElement(
        DemoProvider,
        null,
        React.createElement(
          PersistentWorkspaceProvider,
          { id: workspaceId },
          React.createElement(Observe),
        ),
      ),
    );
  try {
    await act(async () => render(id));
    assert.match(host.textContent, /Private workspace A/);
    await act(async () => render(other));
    assert.ok(!host.textContent.includes("Private workspace A"));
    assert.ok(capturedSignal);
    await act(async () => window.dispatchEvent(new window.Event("bookslot:session-changed")));
    assert.equal(capturedSignal.aborted, true);
    assert.match(host.textContent, /Session changed/);
    await act(async () => finishOther());
    assert.ok(!host.textContent.includes("Other workspace"));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.fetch = originalFetch;
  }
});

test("persistent appointment writes show pending state and refresh canonical data only after server confirmation", async () => {
  const originalFetch = globalThis.fetch;
  const appointmentId = "44444444-4444-4444-8444-444444444444";
  let value,
    finish,
    pending,
    storedNotes = "Original canonical note",
    version = 1,
    commandCount = 0;
  const snapshot = () => ({
    id,
    actorId: "55555555-5555-4555-8555-555555555555",
    permissions: { appointmentsWrite: true, businessWrite: true },
    name: "Writable workspace",
    preferences: config.preferences,
    from: "2026-12-01",
    to: "2027-01-31",
    services: config.services,
    staff: config.staff,
    appointments: [
      {
        id: appointmentId,
        version,
        name: "Synthetic customer",
        email: "private@example.test",
        notes: storedNotes,
        date: "2026-12-25",
        time: "12:00",
        duration: 30,
        buffer: 15,
        status: "Confirmed",
        service: "Consultation",
        staff: "Actual specialist",
        createdAt: 0,
        history: [],
      },
    ],
  });
  globalThis.fetch = async (url, options) => {
    if (url.includes("/snapshot")) return Response.json(snapshot());
    if (url.endsWith("/operation-status")) return Response.json({ found: false });
    if (url.endsWith("/commands")) {
      commandCount++;
      const input = JSON.parse(options.body);
      return new Promise((resolve) => {
        finish = () => {
          storedNotes = input.notes;
          version = 2;
          resolve(
            Response.json({
              id: appointmentId,
              version,
              status: "Confirmed",
              date: "2026-12-25",
              time: "12:00",
              operationId: input.operationId,
              replayed: false,
            }),
          );
        };
      });
    }
    throw new Error("Unexpected workspace request");
  };
  function Observe() {
    value = useDemo();
    return React.createElement("p", null, value.appointments[0]?.notes);
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        React.createElement(
          DemoProvider,
          null,
          React.createElement(PersistentWorkspaceProvider, { id }, React.createElement(Observe)),
        ),
      ),
    );
    assert.equal(value.appointments[0].serverId, appointmentId);
    await act(async () => {
      pending = value.persistentWorkspace.command({
        kind: "appointment.notes",
        appointmentId,
        expectedVersion: 1,
        notes: "New private canonical note",
      });
    });
    assert.equal(value.persistentWorkspace.saving, true);
    assert.equal(value.appointments[0].notes, "Original canonical note");
    assert.equal(commandCount, 1);
    assert.ok(
      !Object.values(window.sessionStorage).join("").includes("New private canonical note"),
    );
    await act(async () => {
      finish();
      await pending;
    });
    assert.equal(value.appointments[0].notes, "New private canonical note");
    assert.equal(value.appointments[0].version, 2);
    assert.equal(value.persistentWorkspace.saving, false);
    assert.ok(!localStorage.getItem("bookslot-demo-v3")?.includes("New private canonical note"));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.fetch = originalFetch;
  }
});

test("service editor preserves its original version and draft after a concurrent settings update", async () => {
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
  for (const key of ["MutationObserver", "CustomEvent", "NodeFilter", "HTMLInputElement"])
    globalThis[key] = dom.window[key];
  const originalFetch = globalThis.fetch;
  let provider,
    version = 1,
    name = "Consultation",
    submitted;
  const snapshot = () => ({
    id,
    actorId: "55555555-5555-4555-8555-555555555555",
    version,
    permissions: { appointmentsWrite: true, businessWrite: true },
    name: "Resource workspace",
    preferences: config.preferences,
    from: "2026-12-01",
    to: "2027-01-31",
    appointments: [],
    services: [
      {
        id: serviceId,
        version,
        name,
        duration: 30,
        buffer: 5,
        price: 20,
        capacity: 1,
        description: "Synthetic",
        location: "In person",
        enabled: true,
        staff: ["Actual specialist"],
      },
    ],
    staff: [
      {
        id: staffId,
        version: 1,
        name: "Actual specialist",
        role: "Staff",
        active: true,
        color: "mint",
        daysOff: [],
        timeOff: [],
      },
    ],
  });
  globalThis.fetch = async (url, options) => {
    if (url.includes("/snapshot")) return Response.json(snapshot());
    if (url.endsWith("/operation-status")) return Response.json({ found: false });
    if (url.endsWith("/commands")) {
      submitted = JSON.parse(options.body);
      return Response.json({ error: "VERSION_CONFLICT", currentVersion: 2 }, { status: 409 });
    }
    throw new Error("Unexpected resource editor request");
  };
  function Observe() {
    provider = useDemo();
    return React.createElement(Outlet);
  }
  const rootRoute = createRootRoute({
    component: () =>
      React.createElement(
        DemoProvider,
        null,
        React.createElement(PersistentWorkspaceProvider, { id }, React.createElement(Observe)),
      ),
  });
  const route = createRoute({
    getParentRoute: () => rootRoute,
    path: "/services",
    component: Services,
  });
  const book = createRoute({
    getParentRoute: () => rootRoute,
    path: "/book",
    component: () => null,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([route, book]),
    history: createMemoryHistory({ initialEntries: ["/services"] }),
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await router.load();
    await act(async () => root.render(React.createElement(RouterProvider, { router })));
    await act(async () => fireEvent.click(within(host).getByRole("button", { name: "Edit" })));
    const dialog = within(document.body).getByRole("dialog");
    await act(async () =>
      fireEvent.change(within(dialog).getByLabelText("Service name"), {
        target: { value: "My unsaved draft" },
      }),
    );
    version = 2;
    name = "Changed in another session";
    await act(async () => provider.persistentWorkspace.refresh());
    assert.equal(within(dialog).getByLabelText("Service name").value, "My unsaved draft");
    await act(async () => fireEvent.submit(dialog.querySelector("form")));
    assert.equal(submitted.expectedVersion, 1);
    assert.equal(submitted.serviceId, serviceId);
    assert.equal(submitted.draft.name, "My unsaved draft");
    assert.match(dialog.textContent, /another session/);
    assert.equal(within(dialog).getByLabelText("Service name").value, "My unsaved draft");
    assert.ok(!localStorage.getItem("bookslot-demo-v3")?.includes("My unsaved draft"));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.fetch = originalFetch;
  }
});

test("permission changes remount private drafts and remove previously readable notes", async () => {
  const originalFetch = globalThis.fetch;
  let value,
    viewer = false;
  const snapshot = () => ({
    id,
    actorId: "55555555-5555-4555-8555-555555555555",
    permissions: {
      role: viewer ? "viewer" : "owner",
      staffId: null,
      appointmentsWrite: !viewer,
      businessWrite: !viewer,
    },
    name: "Role workspace",
    preferences: config.preferences,
    from: "2026-12-01",
    to: "2027-01-31",
    services: config.services,
    staff: config.staff,
    appointments: [
      {
        id: "44444444-4444-4444-8444-444444444444",
        name: "Synthetic",
        email: "synthetic@example.test",
        notes: viewer ? "" : "Private draft marker",
        date: "2026-12-25",
        time: "12:00",
        duration: 30,
        status: "Confirmed",
        service: "Consultation",
        staff: "Actual specialist",
        createdAt: 0,
        history: [],
      },
    ],
  });
  globalThis.fetch = async () => Response.json(snapshot());
  function Draft() {
    value = useDemo();
    const [privateDraft] = React.useState(value.appointments[0].notes);
    return React.createElement("p", null, privateDraft || "Notes unavailable");
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        React.createElement(
          DemoProvider,
          null,
          React.createElement(PersistentWorkspaceProvider, { id }, React.createElement(Draft)),
        ),
      ),
    );
    assert.match(host.textContent, /Private draft marker/);
    viewer = true;
    await act(async () => value.persistentWorkspace.refresh());
    assert.ok(!host.textContent.includes("Private draft marker"));
    assert.match(host.textContent, /Notes unavailable/);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.fetch = originalFetch;
  }
});

test("real appointment table pages private-body search and retrieves a record outside the calendar snapshot", async () => {
  const originalFetch = globalThis.fetch,
    requests = [],
    changes = [];
  let value;
  const appointmentId = "88888888-8888-4888-8888-888888888888";
  const record = {
    id: appointmentId,
    version: 1,
    name: "Outside calendar customer",
    email: "private-paging@example.test",
    date: "2025-01-01",
    time: "12:00",
    duration: 30,
    status: "Completed",
    service: "Consultation",
    staff: "Actual specialist",
    notes: "Canonical outside note",
    createdAt: 0,
  };
  globalThis.fetch = async (url, options) => {
    requests.push({ url, body: options?.body });
    if (url.includes("/snapshot"))
      return Response.json({
        ...config,
        actorId: "55555555-5555-4555-8555-555555555555",
        eventCursor: "event-a",
        permissions: { role: "owner", appointmentsWrite: true, businessWrite: true },
        from: "2026-12-01",
        to: "2027-01-31",
        appointments: [],
      });
    if (url.endsWith("/appointments/search")) {
      const input = JSON.parse(options.body);
      return Response.json({
        appointments: [{ ...record, name: input.cursor ? "Second page customer" : record.name }],
        nextCursor: input.cursor ? null : "page-two",
      });
    }
    if (url.endsWith("/detail")) {
      const input = JSON.parse(options.body);
      return Response.json({
        appointment: record,
        history: [
          {
            at: 1,
            actor: "business",
            kind: "created",
            text: input.cursor ? "Older history" : "Booked by staff",
          },
        ],
        nextCursor: input.cursor ? null : "older",
      });
    }
    throw new Error("Unexpected appointment request");
  };
  function Table() {
    value = useDemo();
    const [search, setSearch] = React.useState({ when: "all" });
    return React.createElement(AppointmentsView, {
      search,
      onChange: (change) => {
        changes.push(change);
        setSearch((current) => ({ ...current, ...change }));
      },
    });
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        React.createElement(
          DemoProvider,
          null,
          React.createElement(PersistentWorkspaceProvider, { id }, React.createElement(Table)),
        ),
      ),
    );
    assert.ok(within(host).getByText("Outside calendar customer"));
    await act(async () => fireEvent.click(within(host).getByText("Next appointments")));
    assert.ok(within(host).getByText("Second page customer"));
    await act(async () => fireEvent.click(host.querySelector(".appointment-table-row")));
    const selected = value.appointments.find((row) => row.id === value.selectedId);
    assert.equal(selected.serverId, appointmentId);
    assert.equal(selected.notes, "Canonical outside note");
    assert.equal(selected.history[0].text, "Booked by staff");
    await act(async () => value.persistentWorkspace.historyPage.next());
    assert.equal(
      value.appointments.find((row) => row.id === value.selectedId).history[0].text,
      "Older history",
    );
    await act(async () =>
      fireEvent.change(within(host).getByLabelText("Search appointments"), {
        target: { value: "private-paging@example.test" },
      }),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 300)));
    assert.ok(
      requests.some(
        (request) => request.body && JSON.parse(request.body).q === "private-paging@example.test",
      ),
    );
    assert.ok(requests.every((request) => !request.url.includes("private-paging@example.test")));
    assert.ok(changes.every((change) => !change.q));
    await act(async () => window.dispatchEvent(new window.Event("bookslot:session-changed")));
    assert.match(host.textContent, /Session changed/);
    assert.ok(!host.textContent.includes("Outside calendar customer"));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.fetch = originalFetch;
  }
});

test("private customer management clears capability fragment and retries an uncertain committed change with the original operation", async () => {
  const originalFetch = globalThis.fetch,
    capability = "C".repeat(43),
    commands = [],
    exchanges = [];
  const appointment = {
    id: "88888888-8888-4888-8888-888888888888",
    version: 1,
    date: "2026-12-30",
    time: "12:00",
    timezone: "UTC",
    startsAt: Date.parse("2026-12-30T12:00Z"),
    duration: 30,
    service: "Private consultation",
    staff: "Alex",
    status: "Confirmed",
  };
  window.history.replaceState({}, "", `/manage?business=${id}#cap=${capability}`);
  globalThis.fetch = async (url, options) => {
    assert.ok(!url.includes(capability));
    if (url.endsWith("/exchange")) {
      assert.equal(window.location.hash, "");
      const input = JSON.parse(options.body);
      exchanges.push(input);
      assert.equal(input.capability, capability);
      return Response.json({
        session: input.session,
        expiresAt: new Date(Date.now() + 900000).toISOString(),
      });
    }
    assert.match(options.headers.authorization, /^Bearer [A-Za-z0-9_-]{43}$/);
    if (url.endsWith("/read"))
      return Response.json({
        business: "Private business",
        appointment,
        preferences: { ...config.preferences, advance: 60 },
        actions: ["cancel", "reschedule"],
        changeTimezone: "UTC",
        cancellationHours: 2,
      });
    if (url.endsWith("/change")) {
      const input = JSON.parse(options.body);
      commands.push(input);
      if (commands.length === 1) throw Error("Controlled response lost after commit");
      return Response.json({
        oldAppointment: appointment,
        appointment: { ...appointment, version: 2, status: "Cancelled" },
      });
    }
    throw Error("Unexpected management request");
  };
  const rootRoute = createRootRoute({
    component: () =>
      React.createElement(DemoProvider, null, React.createElement(PersistentManage, { id })),
  });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => {
      await router.load();
      root.render(
        React.createElement(
          React.StrictMode,
          null,
          React.createElement(RouterProvider, { router }),
        ),
      );
    });
    assert.ok(within(host).getByText("Private consultation"));
    assert.ok(exchanges.length >= 1);
    assert.ok(exchanges.every((input) => input.session === exchanges[0].session));
    await act(async () => fireEvent.click(within(host).getByText("Cancel appointment")));
    await act(async () => fireEvent.click(within(host).getByText("Confirm cancellation")));
    assert.match(host.textContent, /result is unknown/);
    assert.ok(!host.textContent.includes("Appointment cancelled"));
    await act(async () =>
      fireEvent.click(within(host).getByText("Check or retry original change")),
    );
    assert.equal(commands.length, 2);
    assert.deepEqual(commands[0], commands[1]);
    assert.match(host.textContent, /Appointment cancelled/);
    assert.match(host.textContent, /Previously:/);
    assert.match(host.textContent, /Confirmed:/);
    for (const storage of [localStorage, window.sessionStorage]) {
      assert.ok(!JSON.stringify(storage).includes(capability));
      assert.ok(!JSON.stringify(storage).includes(exchanges[0].session));
      assert.ok(!JSON.stringify(storage).includes("Private consultation"));
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.fetch = originalFetch;
    window.history.replaceState({}, "", "/");
  }
});

test("missing real management capability shows a generic failure and cannot fall back to demo lookup", async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    throw Error("Must not fetch without capability");
  };
  window.history.replaceState({}, "", `/manage?business=${id}`);
  const rootRoute = createRootRoute({
    component: () =>
      React.createElement(DemoProvider, null, React.createElement(PersistentManage, { id })),
  });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => {
      await router.load();
      root.render(React.createElement(RouterProvider, { router }));
    });
    assert.equal(requests, 0);
    assert.match(host.textContent, /link is unavailable/);
    assert.ok(!host.textContent.includes("Find your appointment"));
    assert.ok(!host.textContent.includes("demi@example.com"));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.fetch = originalFetch;
    window.history.replaceState({}, "", "/");
  }
});

test("account registration waits for verification and recovery submits only the email body", async () => {
  const originalFetch = globalThis.fetch,
    requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, body: options?.body });
    if (url === "/api/auth/get-session") return Response.json(null);
    if (url === "/api/auth/sign-up/email")
      return Response.json({ token: null, user: { id: "synthetic", emailVerified: false } });
    if (url === "/api/auth/send-verification-email") return Response.json({ status: true });
    if (url === "/api/auth/request-password-reset") return Response.json({ status: true });
    throw Error("Unexpected account request");
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(React.createElement(DemoProvider, null, React.createElement(ServerAccount))),
    );
    assert.equal(host.querySelectorAll(".account-auth-actions .text-button").length, 2);
    assert.equal(within(host).queryByRole("button", { name: "Resend verification email" }), null);
    await act(async () => fireEvent.click(within(host).getByText("Register a new account")));
    await act(async () => {
      fireEvent.change(within(host).getByLabelText("Your name"), {
        target: { value: "Synthetic account" },
      });
      fireEvent.change(within(host).getByLabelText("Email"), {
        target: { value: "fresh-account@example.test" },
      });
      fireEvent.change(within(host).getByLabelText("Password"), {
        target: { value: "  Deliberate edge spaces 123  " },
      });
    });
    await act(async () => fireEvent.submit(host.querySelector("form")));
    assert.match(host.textContent, /verification link before signing in/);
    assert.ok(within(host).getByRole("button", { name: "Resend verification email" }));
    assert.equal(within(host).getByLabelText("Password").value, "");
    assert.ok(!requests.some((request) => request.url === "/api/workspaces"));
    assert.equal(
      JSON.parse(requests.find((request) => request.url.endsWith("sign-up/email")).body).password,
      "  Deliberate edge spaces 123  ",
    );
    await act(async () =>
      fireEvent.click(within(host).getByRole("button", { name: "Resend verification email" })),
    );
    assert.deepEqual(
      JSON.parse(requests.find((request) => request.url.endsWith("send-verification-email")).body),
      { email: "fresh-account@example.test" },
    );
    await act(async () => fireEvent.click(within(host).getByText("Forgot password?")));
    assert.equal(within(host).queryByLabelText("Password"), null);
    await act(async () => fireEvent.submit(host.querySelector("form")));
    assert.deepEqual(
      JSON.parse(requests.find((request) => request.url.endsWith("request-password-reset")).body),
      { email: "fresh-account@example.test" },
    );
    assert.ok(!JSON.stringify(localStorage).includes("fresh-account@example.test"));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.fetch = originalFetch;
  }
});

test("expired two-factor challenge returns the account form to fresh sign-in", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (url === "/api/auth/get-session") return Response.json(null);
    if (url === "/api/auth/sign-in/email") return Response.json({ status: true });
    if (url === "/api/auth/two-factor/verify-totp")
      return Response.json({ error: "Invalid two factor cookie" }, { status: 401 });
    throw new Error(`Unexpected account request: ${url}`);
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const ui = within(host);
  try {
    await act(async () =>
      root.render(React.createElement(DemoProvider, null, React.createElement(ServerAccount))),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    await act(async () => {
      fireEvent.change(ui.getByLabelText("Email"), {
        target: { value: "admin@example.test" },
      });
      fireEvent.change(ui.getByLabelText("Password"), {
        target: { value: "synthetic-admin-password-123" },
      });
      fireEvent.submit(host.querySelector("form"));
    });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.ok(ui.getByLabelText("Authenticator code"));
    await act(async () => {
      fireEvent.change(ui.getByLabelText("Authenticator code"), {
        target: { value: "123456" },
      });
      fireEvent.submit(host.querySelector("form"));
    });
    assert.match(host.textContent, /sign-in check expired/i);
    assert.ok(ui.getByLabelText("Email"));
    assert.ok(ui.getByLabelText("Password"));
    assert.equal(ui.queryByLabelText("Authenticator code"), null);
    assert.equal(ui.queryByRole("alert"), null);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.fetch = originalFetch;
  }
});

test("landing page routes signed-out visitors to sign in or business setup and signed-in users to a workspace", async () => {
  const original = globalThis.fetch;
  let signedIn = false;
  globalThis.fetch = async (url) => {
    if (url === "/api/auth/get-session")
      return Response.json(
        signedIn
          ? { user: { id: "landing-user", name: "Landing User", email: "landing@example.test" } }
          : null,
      );
    if (url === "/api/workspaces") return Response.json({ workspaces: [{ id, name: "Business" }] });
    throw Error(`Unexpected request: ${url}`);
  };
  const rootRoute = createRootRoute({
    component: () => React.createElement(AccountSessionProvider, null, React.createElement(Outlet)),
  });
  const placeholder = () => null;
  const routes = ["/welcome", "/settings", "/onboarding", "/book"].map((path) =>
    createRoute({
      getParentRoute: () => rootRoute,
      path,
      component: path === "/welcome" ? () => React.createElement(Welcome) : placeholder,
    }),
  );
  const router = createRouter({
    routeTree: rootRoute.addChildren(routes),
    history: createMemoryHistory({ initialEntries: ["/welcome"] }),
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => {
      await router.load();
      root.render(React.createElement(RouterProvider, { router }));
    });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    const actions = () => host.querySelector(".welcome-nav-actions");
    assert.equal(actions().querySelector("a.button.primary").textContent.trim(), "Sign in");
    assert.equal(
      host.querySelector(".welcome-hero a.button.primary").textContent.trim(),
      "Create your booking page",
    );
    assert.equal(
      actions().querySelector("a.button.primary").getAttribute("href"),
      "/settings?section=account",
    );
    assert.equal(
      host.querySelector(".welcome-hero a.button.primary").getAttribute("href"),
      "/onboarding",
    );

    signedIn = true;
    await act(async () => {
      window.dispatchEvent(new window.Event("bookslot:session-changed"));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.match(actions().querySelector("a.button.primary").textContent, /Open the workspace/);
    assert.equal(
      actions().querySelector("a.button.primary").getAttribute("href"),
      `/?workspace=${id}`,
    );
    assert.equal(
      host.querySelector(".welcome-hero a.button.primary").textContent.trim(),
      "Add a business",
    );
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.fetch = original;
    window.history.replaceState({}, "", "/");
  }
});

test("sign out posts to the server, uses the danger button and navigates to the landing page", async () => {
  const original = globalThis.fetch;
  const requests = [];
  let sessionEvents = 0;
  globalThis.fetch = async (url, options) => {
    requests.push({ url, options });
    return Response.json({ success: true });
  };
  const rootRoute = createRootRoute({ component: () => React.createElement(Outlet) });
  const settingsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings",
    component: () => React.createElement(SignOutButton),
  });
  const welcomeRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/welcome",
    component: () => React.createElement("main", null, "Landing page"),
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([settingsRoute, welcomeRoute]),
    history: createMemoryHistory({ initialEntries: ["/settings"] }),
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const onSessionChanged = () => sessionEvents++;
  window.addEventListener("bookslot:session-changed", onSessionChanged);
  try {
    await act(async () => {
      await router.load();
      root.render(React.createElement(RouterProvider, { router }));
    });
    const button = within(host).getByRole("button", { name: "Sign out" });
    assert.ok(button.classList.contains("danger"));
    await act(async () => fireEvent.click(button));
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "/api/auth/sign-out");
    assert.equal(requests[0].options.method, "POST");
    assert.equal(sessionEvents, 1);
    assert.equal(router.state.location.pathname, "/welcome");
  } finally {
    window.removeEventListener("bookslot:session-changed", onSessionChanged);
    await act(async () => root.unmount());
    host.remove();
    globalThis.fetch = original;
  }
});

test("signed-in workspace profile menu exposes the shared red sign-out control", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (url === "/api/auth/get-session")
      return Response.json({
        user: { id: "shell-user", name: "Shell User", email: "shell@example.test" },
      });
    if (url === "/api/workspaces") return Response.json({ workspaces: [{ id, name: "Business" }] });
    throw Error(`Unexpected request: ${url}`);
  };
  const rootRoute = createRootRoute({
    component: () =>
      React.createElement(
        DemoProvider,
        null,
        React.createElement(
          AccountSessionProvider,
          null,
          React.createElement(Shell, null, React.createElement("p", null, "Workspace")),
        ),
      ),
  });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ["/?workspace=" + id] }),
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => {
      await router.load();
      root.render(React.createElement(RouterProvider, { router }));
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    await act(async () => {
      fireEvent.click(within(host).getByRole("button", { name: "Account menu" }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const signOut = await within(document.body).findByRole("button", { name: "Sign out" });
    assert.ok(signOut.classList.contains("danger"));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.fetch = original;
  }
});

test("persistent workspace disables browser-only Trust controls and links to saved policies", async () => {
  let mounted;
  try {
    mounted = await mountReadModel(React.createElement(Trust));
    const ui = within(mounted.host);
    assert.ok(ui.getByText(/disabled for a database workspace/i));
    assert.equal(ui.queryByRole("button", { name: "Pause online booking" }), null);
    assert.equal(ui.queryByRole("button", { name: "Exempt from limits" }), null);
    assert.equal(ui.queryByRole("button", { name: "No action needed" }), null);
    assert.ok(ui.getByRole("link", { name: "Edit saved booking policies" }));
  } finally {
    if (mounted) await mounted.dispose();
  }
});

test("persistent workspace never offers the browser demo reset as a live data action", async () => {
  let mounted;
  try {
    mounted = await mountReadModel(
      React.createElement(Settings, { section: "data", onSection: () => {} }),
    );
    const ui = within(mounted.host);
    assert.equal(ui.queryByText("Demo data"), null);
    assert.ok(ui.getByRole("heading", { name: "Business profile" }));
    assert.equal(ui.queryByRole("button", { name: "Restore sample workspace" }), null);
    assert.equal(ui.queryByRole("button", { name: "Restore sample data" }), null);
  } finally {
    if (mounted) await mounted.dispose();
  }
});

test("account link fragments are consumed privately and reset confirms only after the server response", async () => {
  const originalFetch = globalThis.fetch,
    token = "synthetic-reset-capability-123456",
    password = "  Replacement edge spaces 123  ";
  let finish,
    calls = 0,
    resets = 0;
  const activity = [];
  window.history.replaceState({}, "", "/settings?section=account#reset=" + token);
  globalThis.fetch = async (url, options) => {
    assert.equal(window.location.hash, "");
    assert.equal(url, "/api/auth/reset-password");
    assert.deepEqual(JSON.parse(options.body), { token, newPassword: password });
    calls++;
    return new Promise((resolve) => {
      finish = () => resolve(Response.json({ status: true }));
    });
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const onActive = (value) => activity.push(value),
    onReset = () => resets++;
  try {
    await act(async () =>
      root.render(
        React.createElement(
          React.StrictMode,
          null,
          React.createElement(AccountLinkFlow, { onActive, onReset }),
        ),
      ),
    );
    await act(async () =>
      fireEvent.change(within(host).getByLabelText("New password"), {
        target: { value: password },
      }),
    );
    await act(async () => {
      fireEvent.submit(host.querySelector("form"));
      fireEvent.submit(host.querySelector("form"));
    });
    assert.equal(calls, 1);
    assert.equal(resets, 0);
    assert.ok(!host.textContent.includes("Password updated"));
    await act(async () => finish());
    assert.equal(resets, 1);
    assert.match(host.textContent, /Password updated/);
    assert.equal(activity.at(-1), false);
    assert.equal(host.querySelector("input[type=password]"), null);
    assert.ok(!JSON.stringify(localStorage).includes(token));
    assert.ok(!JSON.stringify(window.sessionStorage).includes(token));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.fetch = originalFetch;
    window.history.replaceState({}, "", "/");
  }
});

test("verification links keep tokens private and require confirmation of the registered email", async () => {
  const originalFetch = globalThis.fetch,
    token = "V".repeat(43),
    activity = [];
  let requests = 0;
  window.history.replaceState({}, "", "/settings?section=account#verify=" + token);
  globalThis.fetch = async (url, options) => {
    requests++;
    assert.equal(window.location.hash, "");
    assert.equal(url, "/api/account/verify-email");
    assert.deepEqual(JSON.parse(options.body), { email: "verify-ui@example.test", token });
    return Response.json({ status: true, token: null });
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const onActive = (value) => activity.push(value);
  try {
    await act(async () =>
      root.render(
        React.createElement(
          React.StrictMode,
          null,
          React.createElement(AccountLinkFlow, {
            onActive,
            onReset: () => assert.fail("Verification cannot reset account or sign in"),
          }),
        ),
      ),
    );
    assert.equal(requests, 0);
    await act(async () =>
      fireEvent.change(within(host).getByLabelText("Registered email"), {
        target: { value: "verify-ui@example.test" },
      }),
    );
    await act(async () => fireEvent.submit(host.querySelector("form")));
    assert.equal(requests, 1);
    assert.match(host.textContent, /Email verified/);
    assert.equal(activity.at(-1), false);
    assert.ok(!JSON.stringify(localStorage).includes(token));
    assert.ok(!JSON.stringify(window.sessionStorage).includes(token));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.fetch = originalFetch;
    window.history.replaceState({}, "", "/");
  }
});

test("account workspace records are cleared after a session change in another tab", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (url === "/api/auth/get-session")
      return Response.json({
        user: {
          id: "synthetic",
          name: "Private operator",
          email: "private-operator@example.test",
          emailVerified: true,
        },
      });
    if (url === "/api/workspaces")
      return Response.json({
        workspaces: [{ id, name: "Private workspace marker", role: "owner", published: false }],
      });
    throw Error("Unexpected session test request");
  };
  const rootRoute = createRootRoute({
    component: () => React.createElement(DemoProvider, null, React.createElement(ServerAccount)),
  });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => {
      await router.load();
      root.render(React.createElement(RouterProvider, { router }));
    });
    assert.match(host.textContent, /Private workspace marker/);
    await act(async () =>
      window.dispatchEvent(
        new window.StorageEvent("storage", {
          key: "bookslot-session-event",
          newValue: String(Date.now()),
        }),
      ),
    );
    assert.ok(!host.textContent.includes("Private workspace marker"));
    assert.ok(!host.textContent.includes("Private operator"));
    assert.match(host.textContent, /Session changed/);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.fetch = originalFetch;
  }
});

test("real customer directory keeps duplicate contacts distinct and sends search only in POST bodies", async () => {
  for (const key of ["MutationObserver", "CustomEvent", "NodeFilter", "HTMLInputElement"])
    globalThis[key] = dom.window[key];
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
  const originalFetch = globalThis.fetch,
    requests = [],
    changes = [];
  const first = "66666666-6666-4666-8666-666666666666",
    second = "77777777-7777-4777-8777-777777777777";
  const record = (customerId) => ({
    id: customerId,
    version: 1,
    name: "Same person",
    email: "shared@example.test",
    phone: "",
    completed: 0,
    noShows: 0,
    cancelled: 0,
    upcoming: 0,
    nextDate: null,
    nextTime: null,
  });
  globalThis.fetch = async (url, options) => {
    requests.push({ url, body: options?.body });
    if (url.includes("/snapshot"))
      return Response.json({
        id,
        actorId: "55555555-5555-4555-8555-555555555555",
        version: 1,
        permissions: { role: "owner", staffId: null, appointmentsWrite: true, businessWrite: true },
        name: "Customer workspace",
        preferences: config.preferences,
        from: "2026-12-01",
        to: "2027-01-31",
        appointments: [],
        services: config.services,
        staff: config.staff,
      });
    if (url.endsWith("/customers/search"))
      return Response.json({
        customers: [record(first), record(second)],
        nextCursor: null,
        permissions: { canManage: true },
      });
    if (url.includes("/history"))
      return Response.json({
        customer: { ...record(first), notes: "Team <b>note</b>" },
        appointments: [],
        nextCursor: null,
        permissions: { canManage: true, canReadNotes: true },
      });
    throw new Error("Unexpected customer request");
  };
  function Directory() {
    const [search, setSearch] = React.useState({});
    return React.createElement(Customers, {
      search,
      onChange: (change) => {
        changes.push(change);
        setSearch((current) => ({ ...current, ...change }));
      },
    });
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        React.createElement(
          DemoProvider,
          null,
          React.createElement(PersistentWorkspaceProvider, { id }, React.createElement(Directory)),
        ),
      ),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 300)));
    assert.equal(host.querySelectorAll(".customer-row").length, 2);
    await act(async () =>
      fireEvent.change(within(host).getByLabelText("Search customers"), {
        target: { value: "shared@example.test" },
      }),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 300)));
    assert.ok(
      requests.some(
        (request) => request.body && JSON.parse(request.body).q === "shared@example.test",
      ),
    );
    assert.ok(requests.every((request) => !request.url.includes("shared@example.test")));
    assert.ok(changes.every((change) => !change.q));
    await act(async () => fireEvent.click(host.querySelector(".customer-row")));
    const dialog = within(document.body).getByRole("dialog");
    assert.ok(within(dialog).getByText("Team <b>note</b>"));
    assert.equal(dialog.querySelector("b"), null);
    assert.equal(changes.at(-1).customer, first);
    assert.ok(!localStorage.getItem("bookslot-demo-v3")?.includes("Team <b>note</b>"));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.fetch = originalFetch;
  }
});
