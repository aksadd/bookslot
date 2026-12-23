import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { WorkspaceDataProvider } from "../src/components/bookslot/provider.tsx";
import { AccountPreferencesEditor } from "../src/components/bookslot/account-preferences.tsx";
import { TenantAuditPanel } from "../src/components/bookslot/tenant-audit.tsx";

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "http://localhost:3100/settings?section=account",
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

test("personal account preferences load, switch theme and save server version", async () => {
  const original = globalThis.fetch;
  const calls = [];
  const themes = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url, options });
    if (!options.method || options.method === "GET")
      return Response.json({
        locale: "en",
        theme: "system",
        notifications: {
          appointmentReminders: true,
          securityAlerts: true,
          marketingEmail: false,
        },
        version: 1,
        updatedAt: new Date().toISOString(),
      });
    return Response.json({
      locale: "fr",
      theme: "dark",
      notifications: {
        appointmentReminders: false,
        securityAlerts: true,
        marketingEmail: false,
      },
      version: 2,
      updatedAt: new Date().toISOString(),
    });
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        React.createElement(
          WorkspaceDataProvider,
          { value: { setAppearance: (theme) => themes.push(theme) } },
          React.createElement(AccountPreferencesEditor),
        ),
      ),
    );
    const ui = within(host);
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.ok(ui.getByLabelText("Preferred language"));
    await act(async () => {
      fireEvent.change(ui.getByLabelText("Preferred language"), { target: { value: "fr" } });
      fireEvent.change(ui.getByLabelText("Personal theme"), { target: { value: "dark" } });
      fireEvent.click(ui.getByLabelText("Appointment reminder preferences"));
    });
    await act(async () => fireEvent.submit(host.querySelector("form")));
    const update = calls.find((call) => call.options.method === "PUT");
    assert.ok(update);
    assert.deepEqual(JSON.parse(update.options.body), {
      expectedVersion: 1,
      locale: "fr",
      theme: "dark",
      notifications: {
        appointmentReminders: false,
        securityAlerts: true,
        marketingEmail: false,
      },
    });
    assert.deepEqual(themes, ["system", "dark"]);
    assert.match(host.textContent, /Your account preferences were saved/);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.fetch = original;
  }
});

test("tenant audit viewer pages redacted events and does not request for a non-owner", async () => {
  const original = globalThis.fetch;
  const requests = [];
  let responseIndex = 0;
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    if (String(url).includes("/audit/export"))
      return Response.json({ events: [{ id: "event-1" }], nextCursor: null, truncated: false });
    responseIndex++;
    if (responseIndex === 1)
      return Response.json({
        events: [
          {
            id: "event-1",
            actorUserId: "actor-1",
            permission: "appointments:write",
            operationId: "operation-1",
            action: "appointment.notes",
            reason: "user-requested",
            outcome: "success",
            before: { version: 1 },
            after: { version: 2 },
            occurredAt: new Date().toISOString(),
          },
        ],
        nextCursor: "older-page",
      });
    return Response.json({ events: [], nextCursor: null });
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  const originalAnchorClick = window.HTMLAnchorElement.prototype.click;
  let downloaded = false;
  URL.createObjectURL = () => "blob:tenant-audit-export";
  URL.revokeObjectURL = () => {};
  window.HTMLAnchorElement.prototype.click = () => {
    downloaded = true;
  };
  try {
    await act(async () =>
      root.render(
        React.createElement(TenantAuditPanel, { organizationId: "workspace-1", canRead: true }),
      ),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    const ui = within(host);
    assert.match(host.textContent, /appointment\.notes/);
    assert.match(host.textContent, /Operation operation-1/);
    await act(async () => fireEvent.click(ui.getByRole("button", { name: "Load older events" })));
    assert.equal(requests.length, 2);
    assert.match(requests[1], /cursor=older-page/);
    assert.equal(ui.queryByRole("button", { name: "Load older events" }), null);
    await act(async () =>
      fireEvent.click(ui.getByRole("button", { name: "Download recent audit events" })),
    );
    assert.ok(requests.some((url) => url.includes("/audit/export?limit=1000")));
    assert.equal(downloaded, true);
    assert.match(host.textContent, /Downloaded 1 audit events/);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    globalThis.fetch = original;
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    window.HTMLAnchorElement.prototype.click = originalAnchorClick;
  }
  const previousFetch = globalThis.fetch;
  let deniedCalls = 0;
  globalThis.fetch = async () => {
    deniedCalls++;
    return Response.json({ error: "Access denied" }, { status: 403 });
  };
  const deniedHost = document.createElement("div");
  document.body.append(deniedHost);
  const deniedRoot = createRoot(deniedHost);
  try {
    await act(async () =>
      deniedRoot.render(
        React.createElement(TenantAuditPanel, { organizationId: "workspace-1", canRead: false }),
      ),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.equal(deniedCalls, 0);
    assert.match(deniedHost.textContent, /available to workspace owners/);
  } finally {
    await act(async () => deniedRoot.unmount());
    deniedHost.remove();
    globalThis.fetch = previousFetch;
  }
});
