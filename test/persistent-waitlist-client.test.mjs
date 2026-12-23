import { test } from "node:test";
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
  "HTMLButtonElement",
  "HTMLSelectElement",
  "Element",
  "Node",
  "localStorage",
])
  globalThis[key] = dom.window[key];
globalThis.EventTarget = dom.window.EventTarget;
globalThis.self = window;
globalThis.location = window.location;
globalThis.Event = window.Event;
globalThis.CustomEvent = window.CustomEvent;
globalThis.NodeFilter = window.NodeFilter;
globalThis.getComputedStyle = window.getComputedStyle.bind(window);
globalThis.MutationObserver = window.MutationObserver;
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window);
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
window.scrollTo = () => {};
HTMLElement.prototype.scrollIntoView = () => {};
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
globalThis.matchMedia = window.matchMedia;

const { createRoot } = await import("react-dom/client");
const { fireEvent, within } = await import("@testing-library/dom");
const { WorkspaceDataProvider } = await import("../src/components/bookslot/provider.tsx");
const { WaitlistView } = await import("../src/components/bookslot/waitlist.tsx");
const { WaitlistVerificationPage, WaitlistOfferPage } =
  await import("../src/components/bookslot/waitlist-links.tsx");
const { seedState } = await import("../src/lib/bookslot/seed.ts");
const { zoned } = await import("../src/lib/bookslot/time.ts");

async function mount(element) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(element));
  return {
    host,
    root,
    ui: within(document.body),
    async close() {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

function workspaceValue() {
  const now = Date.UTC(2026, 11, 21, 12);
  return {
    ...seedState(zoned(now, "Europe/Paris"), now),
    hydrated: true,
    now,
    today: zoned(now, "Europe/Paris"),
    dark: false,
    appearance: "system",
    setAppearance() {},
    toggleTheme() {},
    savedAt: 0,
    selectedId: null,
    select() {},
    run() {
      throw new Error("Persistent workspace must not run local demo actions");
    },
    resetDemo() {},
    persistentWorkspace: {
      id: "11111111-1111-4111-8111-111111111111",
      from: "2026-12-01",
      to: "2027-03-01",
      canWrite: true,
      canManage: true,
      version: 7,
      refresh() {},
    },
  };
}

test("persistent waitlist records consent and local windows, retries one idempotent payload after a lost response", async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  let listCount = 0;
  let firstPost = true;
  const empty = { entries: [], offers: [], releasedSlots: [], version: 5 };
  const saved = {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    name: "Waitlist Customer",
    service: "",
    staff: "",
    state: "active",
    version: 1,
    earliestAt: Date.UTC(2027, 0, 1, 8, 30),
    latestAt: Date.UTC(2027, 0, 3, 11, 30),
    joinedAt: Date.UTC(2026, 11, 21, 12),
    contactConsent: true,
    contactVerified: false,
  };
  globalThis.fetch = async (url, options) => {
    if (!options?.method) {
      listCount++;
      return Response.json(
        listCount === 1 ? empty : { entries: [saved], offers: [], releasedSlots: [], version: 6 },
      );
    }
    const payload = JSON.parse(options.body);
    requests.push(payload);
    if (firstPost) {
      firstPost = false;
      throw new TypeError("Server may have committed before the reply was lost");
    }
    return Response.json({ id: saved.id, state: "active", replayed: true }, { status: 200 });
  };
  const mounted = await mount(
    React.createElement(
      WorkspaceDataProvider,
      { value: workspaceValue() },
      React.createElement(WaitlistView),
    ),
  );
  try {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
    assert.match(mounted.host.textContent, /No active waitlist entries/);
    assert.match(mounted.host.textContent, /Customer messages remain disabled/);
    await act(async () =>
      fireEvent.click(mounted.ui.getByRole("button", { name: /add to waitlist/i })),
    );
    await act(async () => {
      fireEvent.change(mounted.ui.getByLabelText("Customer name"), {
        target: { value: "Waitlist Customer" },
      });
      fireEvent.change(mounted.ui.getByLabelText("Email address"), {
        target: { value: "private-waitlist@example.test" },
      });
      fireEvent.change(mounted.ui.getByLabelText("Available from"), {
        target: { value: "2027-01-01T09:30" },
      });
      fireEvent.change(mounted.ui.getByLabelText("Available until"), {
        target: { value: "2027-01-03T12:30" },
      });
      fireEvent.click(document.body.querySelector('input[type="checkbox"]'));
    });
    await act(async () => fireEvent.submit(document.body.querySelector("form")));
    assert.equal(requests.length, 1);
    assert.equal(requests[0].contactConsent, true);
    assert.equal(requests[0].earliestAt, Date.UTC(2027, 0, 1, 8, 30));
    assert.equal(requests[0].latestAt, Date.UTC(2027, 0, 3, 11, 30));
    assert.ok(mounted.ui.getByRole("alert"));
    assert.equal(mounted.ui.getByRole("button", { name: "Retry same add" }).disabled, false);
    assert.equal(document.body.querySelector('input[type="email"]').disabled, true);
    assert.ok(!window.sessionStorage.length);

    await act(async () =>
      fireEvent.click(mounted.ui.getByRole("button", { name: "Retry same add" })),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
    assert.equal(requests.length, 2);
    assert.equal(requests[1].operationId, requests[0].operationId);
    assert.deepEqual(requests[1], requests[0]);
    assert.match(mounted.host.textContent, /Waitlist Customer/);
    assert.match(mounted.host.textContent, /Contact unverified/);
    assert.ok(!mounted.host.textContent.includes("private-waitlist@example.test"));
    assert.ok(!window.sessionStorage.length);
  } finally {
    await mounted.close();
    globalThis.fetch = originalFetch;
  }
});

test("persistent Slot Rescue explains matching, shows offer expiry and saves pause/mode policy", async () => {
  const originalFetch = globalThis.fetch;
  const value = workspaceValue();
  let saved;
  value.persistentWorkspace.command = async (input) => {
    saved = input;
    return { result: {} };
  };
  const now = value.now;
  const entry = {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    name: "Waitlist Customer",
    service: "Consultation",
    staff: "Mina",
    state: "active",
    version: 1,
    earliestAt: Date.UTC(2027, 0, 2, 10),
    latestAt: Date.UTC(2027, 0, 2, 12),
    joinedAt: now,
    contactConsent: true,
    contactVerified: true,
  };
  globalThis.fetch = async () =>
    Response.json({
      entries: [entry],
      offers: [
        {
          id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          entryId: entry.id,
          customer: entry.name,
          state: "issued",
          expiresAt: now + 18 * 60_000,
          originalId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
          appointmentId: null,
          date: "2027-01-02",
          time: "10:30",
          service: "Consultation",
          staff: "Mina",
        },
      ],
      releasedSlots: [
        {
          id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
          version: 3,
          date: "2027-01-02",
          time: "10:30",
          startsAt: Date.UTC(2027, 0, 2, 10, 30),
          duration: 30,
          service: "Consultation",
          staff: "Mina",
          skippedEntryIds: [],
        },
      ],
      version: 7,
    });
  const mounted = await mount(
    React.createElement(WorkspaceDataProvider, { value }, React.createElement(WaitlistView)),
  );
  try {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
    assert.ok(mounted.ui.getByRole("link", { name: "Recovery settings" }));
    assert.ok(mounted.ui.getByRole("button", { name: "Offer to Waitlist Customer" }));
    assert.match(mounted.host.textContent, /Matches Consultation, Mina, and requested window/);
    assert.match(mounted.host.textContent, /in 18 min/);

    await act(async () =>
      fireEvent.click(mounted.ui.getByRole("switch", { name: /Pause Slot Rescue offers/ })),
    );
    await act(async () =>
      fireEvent.change(mounted.ui.getByLabelText("Offer mode"), { target: { value: "auto" } }),
    );
    await act(async () =>
      fireEvent.click(mounted.ui.getByRole("button", { name: "Save settings" })),
    );
    assert.equal(saved.kind, "preferences.save");
    assert.equal(saved.expectedVersion, 7);
    assert.equal(saved.preferences.waitlistRecovery, false);
    assert.equal(saved.preferences.recoveryMode, "auto");
    assert.equal(mounted.ui.queryByText("You have unsaved settings changes."), null);
  } finally {
    await mounted.close();
    globalThis.fetch = originalFetch;
  }
});

test("persistent Slot Rescue skips one candidate per slot and returns a cancelled slot to public availability", async () => {
  const originalFetch = globalThis.fetch;
  const workspaceId = "11111111-1111-4111-8111-111111111111";
  const entryId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const slotId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const entry = {
    id: entryId,
    name: "Waitlist Customer",
    service: "Consultation",
    staff: "Mina",
    state: "active",
    version: 1,
    earliestAt: Date.UTC(2027, 0, 2, 10),
    latestAt: Date.UTC(2027, 0, 2, 12),
    joinedAt: Date.UTC(2026, 11, 20, 12),
    contactConsent: true,
    contactVerified: true,
  };
  const actions = [];
  let skipped = false;
  let returned = false;
  let reads = 0;
  globalThis.fetch = async (url, options) => {
    if (!options?.method) {
      reads++;
      return Response.json({
        entries: [entry],
        offers: [],
        releasedSlots: returned
          ? []
          : [
              {
                id: slotId,
                version: 3,
                date: "2027-01-02",
                time: "10:30",
                startsAt: Date.UTC(2027, 0, 2, 10, 30),
                duration: 30,
                service: "Consultation",
                staff: "Mina",
                skippedEntryIds: skipped ? [entryId] : [],
              },
            ],
        version: 7 + reads - 1,
      });
    }
    actions.push({ url: String(url), body: JSON.parse(options.body) });
    if (String(url).endsWith("/skip")) skipped = true;
    if (String(url).endsWith("/return-public")) returned = true;
    return Response.json({ replayed: false });
  };
  const mounted = await mount(
    React.createElement(
      WorkspaceDataProvider,
      { value: workspaceValue() },
      React.createElement(WaitlistView),
    ),
  );
  try {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
    await act(async () =>
      fireEvent.click(
        mounted.ui.getByRole("button", { name: "Skip Waitlist Customer for this slot" }),
      ),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
    assert.equal(actions[0].url, `/api/workspace/${workspaceId}/waitlist/slots/${slotId}/skip`);
    assert.equal(actions[0].body.entryId, entryId);
    assert.equal(actions[0].body.expectedWorkspaceVersion, 7);
    assert.equal(actions[0].body.expectedSlotVersion, 3);
    assert.match(mounted.host.textContent, /remains on the waitlist for other times/);
    assert.match(mounted.host.textContent, /Waitlist Customer/);
    assert.equal(mounted.ui.queryByRole("button", { name: "Offer to Waitlist Customer" }), null);

    await act(async () =>
      fireEvent.click(mounted.ui.getByRole("button", { name: "Return to public availability" })),
    );
    const dialog = mounted.ui.getByRole("alertdialog");
    await act(async () =>
      fireEvent.click(
        within(dialog).getByRole("button", { name: "Return to public availability" }),
      ),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
    assert.equal(
      actions[1].url,
      `/api/workspace/${workspaceId}/waitlist/slots/${slotId}/return-public`,
    );
    assert.equal(actions[1].body.expectedWorkspaceVersion, 8);
    assert.equal(actions[1].body.expectedSlotVersion, 3);
    assert.equal(mounted.ui.queryByRole("button", { name: "Return to public availability" }), null);
    assert.match(mounted.host.textContent, /Returned to public availability/);
    assert.equal(reads, 3);
  } finally {
    await mounted.close();
    globalThis.fetch = originalFetch;
  }
});

test("waitlist verification consumes the fragment capability after removing it from browser history", async () => {
  const originalFetch = globalThis.fetch;
  const workspaceId = "11111111-1111-4111-8111-111111111111";
  const entryId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const token = "A".repeat(43);
  let payload;
  window.history.replaceState(
    null,
    "",
    `/waitlist/verify#workspace=${workspaceId}&entry=${entryId}&token=${token}`,
  );
  globalThis.fetch = async (url, options) => {
    payload = { url: String(url), body: JSON.parse(options.body) };
    assert.equal(window.location.hash, "");
    return Response.json({ verified: true });
  };
  const mounted = await mount(React.createElement(WaitlistVerificationPage));
  try {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
    assert.match(mounted.host.textContent, /Contact verified/);
    assert.equal(payload.url, "/api/public/waitlist/verify");
    assert.deepEqual(payload.body, { workspaceId, entryId, token });
    assert.equal(window.location.hash, "");
  } finally {
    await mounted.close();
    globalThis.fetch = originalFetch;
  }
});

test("waitlist offer link shows a reserved slot and accepts through its private capability", async () => {
  const originalFetch = globalThis.fetch;
  const workspaceId = "11111111-1111-4111-8111-111111111111";
  const offerId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const token = "B".repeat(43);
  const bodies = [];
  window.history.replaceState(
    null,
    "",
    `/waitlist/offer#workspace=${workspaceId}&offer=${offerId}&token=${token}`,
  );
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    bodies.push(body);
    return Response.json(
      body.action === "read"
        ? {
            state: "issued",
            expiresAt: Date.now() + 60000,
            date: "2027-01-04",
            time: "12:00",
            timezone: "UTC",
            duration: 30,
            service: "Consultation",
          }
        : {
            state: "accepted",
            appointmentId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
            replayed: false,
          },
    );
  };
  const mounted = await mount(React.createElement(WaitlistOfferPage));
  try {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
    assert.match(mounted.host.textContent, /reserved for you/);
    assert.equal(window.location.hash, "");
    await act(async () =>
      fireEvent.click(mounted.ui.getByRole("button", { name: /accept offer/i })),
    );
    assert.match(mounted.host.textContent, /appointment is confirmed/);
    assert.equal(bodies[0].action, "read");
    assert.equal(bodies[1].action, "accept");
    assert.equal(bodies[1].offerId, offerId);
    assert.equal(bodies[1].token, token);
  } finally {
    await mounted.close();
    globalThis.fetch = originalFetch;
  }
});
