import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { seedState, zoned } from "../src/lib/bookslot.ts";
import { WorkspaceDataProvider } from "../src/components/bookslot/provider.tsx";
import { Reconfirmation } from "../src/components/bookslot/reconfirmation.tsx";

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "http://localhost:3100/reconfirmation",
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

test("persistent reconfirmation saves real policy and never offers demo send or release actions", async () => {
  const now = Date.now();
  const state = seedState(zoned(now, "Europe/Paris"), now);
  const appointment = state.appointments.find((item) => item.status === "Confirmed");
  assert.ok(appointment, "seed data includes a confirmed appointment");
  const calls = [];
  const value = {
    ...state,
    appointments: [
      {
        ...appointment,
        status: "Confirmed",
        reminderSentAt: now - 60_000,
        reconfirmationPolicy: {
          enabled: true,
          reminder: 24,
          deadline: 4,
          grace: 30,
          autoRelease: false,
          manualReview: true,
          channels: ["Email"],
        },
        reconfirmationDelivery: {
          reminder: { state: "retry", nextAttemptAt: now + 5 * 60_000 },
          deadline: null,
        },
      },
    ],
    persistentWorkspace: {
      id: "10000000-0000-4000-8000-000000000001",
      from: "2026-12-01",
      to: "2027-02-01",
      refresh() {},
      canManage: true,
      version: 7,
      command: async (input) => {
        calls.push(input);
        return { result: { warnings: [] } };
      },
    },
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        React.createElement(WorkspaceDataProvider, { value }, React.createElement(Reconfirmation)),
      ),
    );
    const ui = within(host);
    assert.ok(ui.getByText("Retry scheduled"));
    assert.ok(ui.getByText(/Next attempt/));
    assert.ok(ui.getByText(/does not claim a customer/));
    assert.equal(ui.queryByRole("button", { name: /send due reminders/i }), null);
    assert.equal(ui.queryByRole("button", { name: /apply release policy/i }), null);

    await act(async () =>
      fireEvent.change(ui.getByLabelText("Send the reminder"), { target: { value: "48" } }),
    );
    assert.ok(ui.getByText("You have unsaved settings changes."));
    await act(async () => fireEvent.click(ui.getByRole("button", { name: "Save settings" })));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].kind, "preferences.save");
    assert.equal(calls[0].expectedVersion, 7);
    assert.equal(calls[0].preferences.reminder, 48);
    assert.equal(ui.queryByText("You have unsaved settings changes."), null);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
