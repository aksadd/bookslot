import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React, { act } from "react";

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "http://localhost:3100/platform-admin",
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
const { PlatformAdmin } = await import("../src/components/bookslot/platform-admin.tsx");

async function mount() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(React.createElement(PlatformAdmin)));
  return {
    host,
    ui: within(host),
    async close() {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

test("platform dashboard requires separate grant, password and MFA before real health data", async () => {
  const original = globalThis.fetch;
  const calls = [];
  let sessionOpen = false;
  globalThis.fetch = async (url, options = {}) => {
    const parsed = options.body ? JSON.parse(options.body) : undefined;
    calls.push({ url, method: options.method ?? "GET", body: parsed });
    if (url === "/api/platform-admin/access") return Response.json({ eligible: true });
    if (url === "/api/platform-admin/session/status")
      return sessionOpen
        ? Response.json({
            audience: "platform-admin",
            permissions: ["platform.health.read"],
            expiresAt: new Date(Date.now() + 1_000_000).toISOString(),
            reauthRequired: false,
          })
        : Response.json({ error: "Access denied" }, { status: 403 });
    if (url === "/api/platform-admin/session/open") {
      sessionOpen = true;
      return Response.json({ audience: "platform-admin" });
    }
    if (url === "/api/platform-admin/health")
      return Response.json({ database: "available", checkedAt: new Date().toISOString() });
    if (url === "/api/platform-admin/session/close") {
      sessionOpen = false;
      return Response.json({ closed: true });
    }
    throw new Error(`Unexpected request: ${url}`);
  };
  const m = await mount();
  const password = "  Exact operator password 123  ";
  try {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.ok(m.ui.getByLabelText("Current password"));
    await act(async () => {
      fireEvent.change(m.ui.getByLabelText("Current password"), { target: { value: password } });
      fireEvent.change(m.ui.getByLabelText("Authenticator code"), {
        target: { value: "123456" },
      });
    });
    await act(async () => fireEvent.submit(m.host.querySelector("form")));
    assert.match(m.host.textContent, /Database health/);
    assert.match(m.host.textContent, /Available/);
    assert.deepEqual(calls.find((call) => call.url.endsWith("/session/open")).body, {
      currentPassword: password,
      code: "123456",
    });
    assert.equal(m.host.innerHTML.includes(password), false);
    assert.equal(m.host.querySelectorAll("input").length, 0);
    await act(async () =>
      fireEvent.click(m.ui.getByRole("button", { name: "Close privileged session" })),
    );
    assert.match(m.host.textContent, /Privileged session closed/);
  } finally {
    await m.close();
    globalThis.fetch = original;
  }
});

test("platform dashboard does not offer privileged actions without a grant", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ error: "Access denied" }, { status: 403 });
  const m = await mount();
  try {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.match(m.host.textContent, /no active platform administration grant/i);
    assert.equal(m.host.querySelector("form"), null);
    assert.equal(m.host.textContent.includes("Database health"), false);
  } finally {
    await m.close();
    globalThis.fetch = original;
  }
});

test("platform dashboard explains when its server API is not enabled", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ error: "Not found" }, { status: 404 });
  const m = await mount();
  try {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.match(m.host.textContent, /not enabled on this app server/i);
    assert.match(m.host.textContent, /backend-enabled Bookslot instance/i);
  } finally {
    await m.close();
    globalThis.fetch = original;
  }
});

test("platform dashboard shows redacted jobs and requires an audit reason for controls", async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url, options });
    if (url === "/api/platform-admin/access") return Response.json({ eligible: true });
    if (url === "/api/platform-admin/session/status")
      return Response.json({
        audience: "platform-admin",
        permissions: ["platform.jobs.read", "platform.jobs.operate", "platform.audit.read"],
        expiresAt: new Date(Date.now() + 1_000_000).toISOString(),
        reauthRequired: false,
      });
    if (String(url).startsWith("/api/platform-admin/jobs?"))
      return Response.json({
        globallyPaused: true,
        updatedAt: new Date().toISOString(),
        jobs: [
          {
            organization_id: "20000000-0000-4000-8000-000000000001",
            job_id: "30000000-0000-4000-8000-000000000001",
            consumer: "appointment-reconfirmation-reminder",
            event_kind: "appointment.reconfirmation.reminder.v1",
            aggregate_id: "40000000-0000-4000-8000-000000000001",
            operation_id: "50000000-0000-4000-8000-000000000001",
            state: "dead",
            due_at: new Date().toISOString(),
            expires_at: new Date(Date.now() + 60_000).toISOString(),
            next_attempt_at: new Date().toISOString(),
            event_created_at: new Date().toISOString(),
            created_at: new Date().toISOString(),
            attempts: 5,
            attempt_generation: 0,
            last_error_code: "attempts-exhausted",
            updated_at: new Date().toISOString(),
            tenant_paused: false,
            worker_seen_at: null,
            worker_state: null,
          },
        ],
        next: null,
      });
    if (String(url).startsWith("/api/platform-admin/audit?"))
      return Response.json({
        events: [
          {
            id: "60000000-0000-4000-8000-000000000001",
            actor_user_id: "admin_42",
            permission: "platform.jobs.operate",
            organization_id: "20000000-0000-4000-8000-000000000001",
            job_id: null,
            request_id: "70000000-0000-4000-8000-000000000001",
            action: "global.resume",
            reason: "Resume after provider review",
            outcome: "applied",
            before_state: { paused: true },
            after_state: { paused: false },
            created_at: new Date().toISOString(),
          },
        ],
        next: null,
      });
    if (url === "/api/platform-admin/jobs/action") return Response.json({ applied: true });
    throw new Error(`Unexpected request: ${url}`);
  };
  const m = await mount();
  try {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.match(m.host.textContent, /Durable job operations/);
    assert.match(m.host.textContent, /attempts-exhausted/);
    assert.match(m.host.textContent, /Operator audit log/);
    assert.match(m.host.textContent, /admin_42/);
    const reason = m.ui.getByLabelText("Reason for next operator action (8–200 characters)");
    await act(async () =>
      fireEvent.change(reason, { target: { value: "Resume after provider review" } }),
    );
    await act(async () =>
      fireEvent.click(m.ui.getByRole("button", { name: "Resume all workers" })),
    );
    const action = calls.find((call) => call.url === "/api/platform-admin/jobs/action");
    assert.equal(action.options.method, "POST");
    const actionBody = JSON.parse(action.options.body);
    assert.equal(actionBody.action, "global.resume");
    assert.equal(actionBody.reason, "Resume after provider review");
    assert.match(actionBody.requestId, /^[0-9a-f-]{36}$/i);
    assert.match(m.host.textContent, /Action recorded in the platform audit log/);
  } finally {
    await m.close();
    globalThis.fetch = original;
  }
});
