import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React, { act } from "react";

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "http://localhost:3100/settings",
  pretendToBeVisual: true,
});
for (const key of ["window", "document", "HTMLElement", "Element", "Node"])
  globalThis[key] = dom.window[key];
globalThis.self = window;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
globalThis.matchMedia = window.matchMedia;
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window);
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window);
const { createRoot } = await import("react-dom/client");
const { fireEvent, within } = await import("@testing-library/dom");
const { SupportTickets } = await import("../src/components/bookslot/support-tickets.tsx");
const { PlatformSupportConsole } =
  await import("../src/components/bookslot/platform-support-console.tsx");
const ticketId = "20000000-0000-4000-8000-000000000001";
const organizationId = "10000000-0000-4000-8000-000000000001";
const pageTicket = {
  id: ticketId,
  receipt_id: "BS-0123456789AB",
  organization_id: organizationId,
  requester_user_id: "requester-id",
  category: "booking",
  state: "open",
  priority: "normal",
  description: "Booking page did not save.",
  assigned_user_id: null,
  escalated: false,
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
  response_target_at: new Date(Date.now() + 48 * 60 * 60_000).toISOString(),
  first_response_at: null,
  version: 1,
};

async function mount(component) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(component));
  return {
    host,
    ui: within(host),
    close: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}
const tick = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

test("workspace support form requires explicit case scope and keeps the user timeline usable", async () => {
  const original = globalThis.fetch;
  const calls = [];
  let version = 1;
  let caseCreated = false;
  globalThis.fetch = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ url: String(url), method: options.method ?? "GET", body });
    if (String(url) === `/api/support/tickets?organizationId=${organizationId}`)
      return Response.json(
        caseCreated ? [{ ...pageTicket, version, state: version > 2 ? "closed" : "open" }] : [],
      );
    if (String(url).includes(`/api/support/tickets/${ticketId}?`))
      return Response.json({
        ticket: {
          id: ticketId,
          receiptId: pageTicket.receipt_id,
          category: "general",
          description: "Cannot save a booking setting.",
          state: version > 2 ? "closed" : "open",
          priority: "normal",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          version,
        },
        messages:
          version >= 2
            ? [
                {
                  id: "message-1",
                  role: "requester",
                  body: "I tried twice.",
                  createdAt: new Date().toISOString(),
                },
              ]
            : [],
        events: [{ event: "created", details: {}, createdAt: new Date().toISOString() }],
      });
    if (String(url) === "/api/support/tickets" && options.method === "POST") {
      caseCreated = true;
      return Response.json({ id: ticketId, receipt_id: pageTicket.receipt_id }, { status: 201 });
    }
    if (String(url).endsWith("/action") && options.method === "POST") {
      version++;
      return Response.json({ version, state: version > 2 ? "closed" : "open" });
    }
    throw new Error(`Unexpected request ${url}`);
  };
  const m = await mount(React.createElement(SupportTickets, { organizationId }));
  try {
    await tick();
    const consent = m.ui.getByRole("checkbox");
    const submit = m.ui.getByRole("button", { name: "Send support request" });
    assert.equal(submit.disabled, true);
    await act(async () => {
      fireEvent.change(m.ui.getByLabelText("Category"), { target: { value: "booking" } });
      fireEvent.change(m.ui.getByLabelText(/What do you need help with/), {
        target: { value: "A booking cannot be saved after choosing a service." },
      });
      fireEvent.click(consent);
    });
    await act(async () => fireEvent.click(submit));
    await tick();
    assert.match(m.host.textContent, /Case BS-0123456789AB was saved/);
    assert.match(m.host.textContent, /Bookslot support can read this case only/);
    assert.equal(
      calls.find((call) => call.method === "POST" && call.url === "/api/support/tickets").body
        .consent,
      true,
    );
    assert.equal(m.ui.getAllByText("BS-0123456789AB").length, 2);
    await act(async () => {
      fireEvent.change(m.ui.getByLabelText("Reply"), { target: { value: "I tried twice." } });
    });
    await act(async () => fireEvent.click(m.ui.getByRole("button", { name: "Add reply" })));
    await tick();
    assert.equal(calls.filter((call) => call.url.endsWith("/action")).at(-1).body.action, "reply");
    await act(async () => fireEvent.click(m.ui.getByRole("button", { name: "Close case" })));
    await tick();
    assert.match(m.host.textContent, /Reopen case/);
    await act(async () => fireEvent.click(m.ui.getByRole("button", { name: "Reopen case" })));
    await tick();
    assert.equal(calls.filter((call) => call.url.endsWith("/action")).length, 3);
  } finally {
    await m.close();
    globalThis.fetch = original;
  }
});

test("platform support console exposes scoped replies, internal notes and assignment only with operator permissions", async () => {
  const original = globalThis.fetch;
  const calls = [];
  let version = 1;
  globalThis.fetch = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ url: String(url), method: options.method ?? "GET", body });
    if (String(url).startsWith("/api/platform-admin/support?"))
      return Response.json({ tickets: [{ ...pageTicket, version }], next: null });
    if (String(url) === "/api/platform-admin/support/operators")
      return Response.json([{ user_id: "admin-id", display_name: "Support admin" }]);
    if (String(url) === `/api/platform-admin/support/${ticketId}`)
      return Response.json({
        ticket: {
          ...pageTicket,
          receiptId: pageTicket.receipt_id,
          organizationId,
          requesterUserId: pageTicket.requester_user_id,
          assignedUserId: null,
          createdAt: pageTicket.created_at,
          updatedAt: pageTicket.updated_at,
          responseTargetAt: pageTicket.response_target_at,
          firstResponseAt: null,
          version,
        },
        messages: [],
      });
    if (String(url).endsWith("/action") && options.method === "POST") {
      version++;
      return Response.json({ version });
    }
    throw new Error(`Unexpected request ${url}`);
  };
  const m = await mount(
    React.createElement(PlatformSupportConsole, { canRead: true, canOperate: true }),
  );
  try {
    await tick();
    await act(async () => fireEvent.click(m.ui.getByRole("button", { name: /BS-0123456789AB/ })));
    await tick();
    assert.match(
      m.host.textContent,
      /Customer rosters, credentials and identity recovery are not available/,
    );
    await act(async () =>
      fireEvent.change(m.ui.getByLabelText("Approved response"), { target: { value: "received" } }),
    );
    await act(async () => fireEvent.click(m.ui.getByRole("button", { name: "Send reply" })));
    await tick();
    assert.equal(calls.filter((call) => call.url.endsWith("/action")).at(-1).body.action, "reply");
    await act(async () => {
      fireEvent.click(m.ui.getByLabelText("Save as internal note"));
      fireEvent.change(m.ui.getByLabelText("Internal note (requester cannot see this)"), {
        target: { value: "Escalated for product review." },
      });
    });
    await act(async () => fireEvent.click(m.ui.getByRole("button", { name: "Add internal note" })));
    await tick();
    assert.equal(
      calls.filter((call) => call.url.endsWith("/action")).at(-1).body.action,
      "internal_note",
    );
    await act(async () =>
      fireEvent.change(m.ui.getByLabelText("Assign to"), { target: { value: "admin-id" } }),
    );
    await tick();
    assert.equal(
      calls.filter((call) => call.url.endsWith("/action")).at(-1).body.value,
      "admin-id",
    );
  } finally {
    await m.close();
    globalThis.fetch = original;
  }
});

test("support console renders nothing without platform support read permission", async () => {
  const m = await mount(
    React.createElement(PlatformSupportConsole, { canRead: false, canOperate: false }),
  );
  try {
    assert.equal(m.host.textContent, "");
  } finally {
    await m.close();
  }
});
