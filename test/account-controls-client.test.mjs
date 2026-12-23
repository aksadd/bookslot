import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React, { act } from "react";
const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "http://localhost:3100",
  pretendToBeVisual: true,
});
for (const key of ["window", "document", "HTMLElement", "Element", "Node", "localStorage"])
  globalThis[key] = dom.window[key];
globalThis.self = window;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
globalThis.matchMedia = window.matchMedia;
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window);
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window);
const { createRoot } = await import("react-dom/client"),
  { fireEvent, within } = await import("@testing-library/dom");
const { AccountSecurityEditor } =
  await import("../src/components/bookslot/account-security-editor.tsx");
const { AccountTwoFactor } = await import("../src/components/bookslot/account-two-factor.tsx");
const { AccountSecurityHistory } =
  await import("../src/components/bookslot/account-security-history.tsx");
const { PublicationControls } = await import("../src/components/bookslot/publication-controls.tsx");
const { WorkspaceInvitations } =
  await import("../src/components/bookslot/workspace-invitations.tsx");
const { WorkspaceOwnerTransfer } =
  await import("../src/components/bookslot/workspace-owner-transfer.tsx");
const { DemoProvider } = await import("../src/components/bookslot/provider.tsx");
const proof = "  Current exact password 123  ",
  replacement = "  New exact password 456  ";
async function mount(element) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(element));
  return {
    host,
    root,
    ui: within(host),
    async close() {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}
test("account editor confirms canonical name, preserves password bytes, guards double submit and stores no proof", async () => {
  const original = globalThis.fetch,
    requests = [];
  let resolve, saved;
  globalThis.fetch = async (url, options) => {
    if (!options?.method) return Response.json({ events: [], nextCursor: null });
    requests.push({ url, body: JSON.parse(options.body) });
    return new Promise((done) => {
      resolve = done;
    });
  };
  const m = await mount(
    React.createElement(
      React.StrictMode,
      null,
      React.createElement(AccountSecurityEditor, {
        name: "Original",
        onNameSaved: (name) => {
          saved = name;
        },
        onSessionChanged: () => assert.fail("Name change rotated session"),
      }),
    ),
  );
  try {
    await act(async () => fireEvent.click(m.ui.getByRole("button", { name: "Edit account name" })));
    await act(async () => {
      fireEvent.change(m.ui.getByLabelText("Account name"), { target: { value: " 李 😀 " } });
      fireEvent.change(m.ui.getByLabelText("Current account password"), {
        target: { value: proof },
      });
    });
    await act(async () => {
      fireEvent.submit(m.host.querySelector("form"));
      fireEvent.submit(m.host.querySelector("form"));
    });
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].body, {
      currentPassword: proof,
      name: " 李 😀 ",
      expectedName: "Original",
    });
    assert.equal(m.ui.getByLabelText("Current account password").value, "");
    assert.equal(saved, undefined);
    await act(async () => resolve(Response.json({ status: true, name: "李 😀" })));
    assert.equal(saved, "李 😀");
    assert.match(m.host.textContent, /Account name saved/);
    assert.ok(
      ![...Object.values(localStorage), ...Object.values(window.sessionStorage)]
        .join("")
        .includes(proof),
    );
  } finally {
    await m.close();
    globalThis.fetch = original;
  }
});
test("password editor announces only confirmed rotation, clears all proof fields and reports unknown result without false success", async () => {
  const original = globalThis.fetch,
    requests = [];
  let changed = 0,
    fail = true;
  globalThis.fetch = async (url, options) => {
    if (!options?.method) return Response.json({ events: [], nextCursor: null });
    requests.push(JSON.parse(options.body));
    if (fail) throw new TypeError("Lost response");
    return Response.json({ status: true, sessionChanged: true });
  };
  const m = await mount(
    React.createElement(AccountSecurityEditor, {
      name: "Original",
      onNameSaved: () => {},
      onSessionChanged: () => {
        changed++;
      },
    }),
  );
  const fill = async () =>
    act(async () => {
      fireEvent.change(m.ui.getByLabelText("Current account password"), {
        target: { value: proof },
      });
      fireEvent.change(m.ui.getByLabelText("New account password"), {
        target: { value: replacement },
      });
      fireEvent.change(m.ui.getByLabelText("Confirm new account password"), {
        target: { value: replacement },
      });
    });
  try {
    await act(async () => fireEvent.click(m.ui.getByRole("button", { name: "Change password" })));
    await fill();
    await act(async () => fireEvent.submit(m.host.querySelector("form")));
    assert.equal(changed, 0);
    assert.ok(m.ui.getByRole("alert"));
    for (const input of m.host.querySelectorAll('input[type="password"]'))
      assert.equal(input.value, "");
    fail = false;
    await fill();
    await act(async () => fireEvent.submit(m.host.querySelector("form")));
    assert.equal(changed, 1);
    assert.deepEqual(requests.at(-1), { currentPassword: proof, newPassword: replacement });
    assert.ok(!m.host.innerHTML.includes(replacement));
  } finally {
    await m.close();
    globalThis.fetch = original;
  }
});
test("account security history pages privacy-preserving activity from its private endpoint", async () => {
  const original = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    return requests.length === 1
      ? Response.json({
          events: [
            {
              id: "event-one",
              action: "account.password.changed",
              summary: {},
              occurredAt: new Date().toISOString(),
            },
          ],
          nextCursor: "older-events",
        })
      : Response.json({
          events: [
            {
              id: "event-two",
              action: "account.mfa.state.changed",
              summary: { enabled: true },
              occurredAt: new Date().toISOString(),
            },
          ],
          nextCursor: null,
        });
  };
  const m = await mount(React.createElement(AccountSecurityHistory));
  try {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    assert.match(m.host.textContent, /Password changed/);
    await act(async () =>
      fireEvent.click(m.ui.getByRole("button", { name: "Load older account events" })),
    );
    assert.match(m.host.textContent, /Two factor authentication enabled/);
    assert.equal(requests.length, 2);
    assert.match(requests[1], /cursor=older-events/);
  } finally {
    await m.close();
    globalThis.fetch = original;
  }
});
test("two-factor editor verifies setup before enabling and keeps recovery codes ephemeral", async () => {
  const original = globalThis.fetch,
    calls = [];
  let enabled = false,
    changed = 0;
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push({ url, body });
    if (url.endsWith("/two-factor/enable"))
      return Response.json({
        method: "totp",
        totpURI:
          "otpauth://totp/Bookslot:member@example.test?secret=JBSWY3DPEHPK3PXP&issuer=Bookslot",
        backupCodes: ["recovery-code-one", "recovery-code-two"],
      });
    if (url.endsWith("/two-factor/verify-totp")) return Response.json({ status: true });
    throw new Error("Unexpected two-factor request");
  };
  const m = await mount(
    React.createElement(AccountTwoFactor, {
      enabled,
      onChanged: () => {
        enabled = true;
        changed++;
      },
    }),
  );
  try {
    await act(async () =>
      fireEvent.change(m.ui.getByLabelText("Current account password"), {
        target: { value: proof },
      }),
    );
    await act(async () => fireEvent.submit(m.host.querySelector("form")));
    assert.deepEqual(calls[0], {
      url: "/api/auth/two-factor/enable",
      body: { password: proof },
    });
    assert.equal(
      m.ui.getByText("Authenticator setup key").parentElement.querySelector("code").textContent,
      "JBSWY3DPEHPK3PXP",
    );
    assert.equal(m.ui.getByRole("list", { name: "One-time recovery codes" }).children.length, 2);
    assert.equal(enabled, false);
    await act(async () =>
      fireEvent.change(m.ui.getByLabelText("Current authenticator code"), {
        target: { value: "123456" },
      }),
    );
    await act(async () => fireEvent.submit(m.host.querySelector("form")));
    assert.deepEqual(calls[1], {
      url: "/api/auth/two-factor/verify-totp",
      body: { code: "123456" },
    });
    assert.equal(enabled, true);
    assert.equal(changed, 1);
    assert.match(m.host.textContent, /Two-factor sign-in is enabled/);
    assert.match(m.host.textContent, /recovery-code-one/);
    await act(async () =>
      fireEvent.click(m.ui.getByRole("button", { name: "I saved these codes" })),
    );
    assert.equal(m.host.textContent.includes("recovery-code-one"), false);
    assert.ok(!m.host.innerHTML.includes(proof));
  } finally {
    await m.close();
    globalThis.fetch = original;
  }
});
test("workspace invitations disable sending when delivery is unavailable and queue only scoped requests", async () => {
  const original = globalThis.fetch;
  const requests = [];
  let deliveryAvailable = false;
  let closed = false;
  globalThis.fetch = async (url, options = {}) => {
    requests.push({ url, ...(options.body ? { body: JSON.parse(options.body) } : {}) });
    if (url === "/api/workspace/workspace-a/invitations") {
      if (options.body)
        return Response.json({
          invitation: {
            id: "invite-a",
            email: "member@example.test",
            role: "staff",
            state: "pending",
            expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
            replayed: false,
          },
          queued: true,
        });
      return Response.json({
        invitations: [],
        deliveryAvailable,
        ownerMfaRequired: false,
        version: 1,
      });
    }
    throw new Error(`Unexpected request: ${url}`);
  };
  const m = await mount(
    React.createElement(WorkspaceInvitations, {
      workspaceId: "workspace-a",
      canInviteManagers: false,
    }),
  );
  try {
    assert.equal(m.ui.getByLabelText("Invite email address").disabled, true);
    assert.equal(m.ui.getByRole("button", { name: "Send workspace invitation" }).disabled, true);
    assert.match(m.host.textContent, /Invitation delivery is not configured/);
    assert.equal(m.ui.queryByRole("option", { name: "Manager" }), null);
    assert.equal(
      requests.some((request) => request.body),
      false,
    );

    deliveryAvailable = true;
    // Remount so the panel reads the newly enabled server capability.
    await m.close();
    closed = true;
    const ready = await mount(
      React.createElement(WorkspaceInvitations, {
        workspaceId: "workspace-a",
        canInviteManagers: true,
      }),
    );
    try {
      await act(async () =>
        fireEvent.change(ready.ui.getByLabelText("Invite email address"), {
          target: { value: " Member@Example.test " },
        }),
      );
      assert.ok(ready.ui.getByRole("option", { name: "Manager" }));
      await act(async () => fireEvent.submit(ready.host.querySelector("form")));
      const posted = requests.find((request) => request.body);
      assert.equal(posted.url, "/api/workspace/workspace-a/invitations");
      assert.equal(posted.body.email, "member@example.test");
      assert.equal(posted.body.role, "staff");
      assert.match(posted.body.operationId, /^[0-9a-f-]{36}$/i);
      assert.match(ready.host.textContent, /Invitation email queued/);
      assert.equal(ready.host.innerHTML.includes(posted.body.operationId), false);
    } finally {
      await ready.close();
    }
  } finally {
    if (!closed) await m.close();
    globalThis.fetch = original;
  }
});
test("workspace owner MFA policy reauthenticates, updates the version and signs out current sessions", async () => {
  const original = globalThis.fetch;
  const requests = [];
  let sessionChanged = false;
  window.addEventListener("bookslot:session-changed", () => (sessionChanged = true), {
    once: true,
  });
  globalThis.fetch = async (url, options = {}) => {
    requests.push({ url, ...(options.body ? { body: JSON.parse(options.body) } : {}) });
    if (url === "/api/workspace/workspace-owner/invitations")
      return Response.json({
        invitations: [],
        deliveryAvailable: false,
        ownerMfaRequired: false,
        version: 7,
      });
    if (url === "/api/workspace/workspace-owner/security/owner-mfa")
      return Response.json({
        ownerMfaRequired: true,
        version: 8,
        sessionsRevoked: 2,
        changed: true,
      });
    throw new Error(`Unexpected request: ${url}`);
  };
  const m = await mount(
    React.createElement(WorkspaceInvitations, {
      workspaceId: "workspace-owner",
      canInviteManagers: true,
    }),
  );
  try {
    await act(async () => {
      fireEvent.change(m.ui.getByLabelText("Confirm with your current password"), {
        target: { value: proof },
      });
      fireEvent.click(
        m.ui.getByRole("checkbox", {
          name: "Require two-factor authentication for workspace owners",
        }),
      );
    });
    await act(async () =>
      fireEvent.submit(m.host.querySelector('section[aria-label="Owner sign-in security"] form')),
    );
    const save = requests.find((request) => request.url.endsWith("/security/owner-mfa"));
    assert.deepEqual(save.body, { required: true, expectedVersion: 7, currentPassword: proof });
    assert.equal(sessionChanged, true);
    assert.equal(m.ui.getByLabelText("Confirm with your current password").value, "");
    assert.match(m.host.textContent, /Owner two-factor policy enabled/);
    assert.equal(
      m.ui.getByRole("checkbox", { name: "Require two-factor authentication for workspace owners" })
        .checked,
      true,
    );
    assert.ok(!m.host.innerHTML.includes(proof));
  } finally {
    await m.close();
    globalThis.fetch = original;
  }
});
test("workspace ownership transfer asks for fresh reauthentication and explicit recipient consent", async () => {
  const original = globalThis.fetch;
  const requests = [];
  const transferId = "11111111-1111-4111-8111-111111111111";
  let pending = null;
  let sessionChanged = false;
  const listener = () => (sessionChanged = true);
  window.addEventListener("bookslot:session-changed", listener);
  globalThis.fetch = async (url, options = {}) => {
    requests.push({ url, ...(options.body ? { body: JSON.parse(options.body) } : {}) });
    if (url === "/api/workspace/workspace-owner/owner-transfer") {
      if (options.body) {
        pending = {
          id: transferId,
          fromUserId: "owner-user",
          toUserId: "manager-user",
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          isRecipient: false,
        };
        return Response.json({ transferId, targetUserId: "manager-user", version: 8 });
      }
      return Response.json({ transfer: pending });
    }
    if (url === "/api/workspace/workspace-owner/members")
      return Response.json({
        members: [
          {
            userId: "owner-user",
            name: "Owner",
            email: "owner@example.test",
            role: "owner",
            active: true,
            staffId: null,
          },
          {
            userId: "manager-user",
            name: "Manager",
            email: "manager@example.test",
            role: "manager",
            active: true,
            staffId: null,
          },
        ],
        staffResources: [],
        version: 7,
      });
    if (url === `/api/workspace/workspace-owner/owner-transfer/${transferId}/accept`) {
      pending = null;
      return Response.json({ transferred: true, version: 9, sessionsRevoked: 2 });
    }
    throw new Error(`Unexpected request: ${url}`);
  };
  const owner = await mount(
    React.createElement(WorkspaceOwnerTransfer, {
      workspaceId: "workspace-owner",
      actorId: "owner-user",
      role: "owner",
    }),
  );
  try {
    await act(async () => {
      fireEvent.change(
        owner.ui.getByLabelText("Confirm workspace changes with your current password"),
        {
          target: { value: proof },
        },
      );
      fireEvent.change(owner.ui.getByLabelText("Transfer ownership to"), {
        target: { value: "manager-user" },
      });
    });
    await act(async () => fireEvent.submit(owner.host.querySelector("form.inset-panel")));
    const requested = requests.find(
      (request) => request.url.endsWith("/owner-transfer") && request.body,
    );
    assert.equal(requested.body.targetUserId, "manager-user");
    assert.equal(requested.body.expectedVersion, 7);
    assert.equal(requested.body.currentPassword, proof);
    assert.match(requested.body.operationId, /^[0-9a-f-]{36}$/i);
    assert.match(owner.host.textContent, /waiting for the invited member to accept/);
  } finally {
    await owner.close();
  }

  pending = {
    id: transferId,
    fromUserId: "owner-user",
    toUserId: "manager-user",
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    isRecipient: true,
  };
  requests.length = 0;
  const manager = await mount(
    React.createElement(WorkspaceOwnerTransfer, {
      workspaceId: "workspace-owner",
      actorId: "manager-user",
      role: "manager",
    }),
  );
  try {
    await act(async () =>
      fireEvent.change(
        manager.ui.getByLabelText("Confirm workspace changes with your current password"),
        {
          target: { value: proof },
        },
      ),
    );
    await act(async () =>
      fireEvent.click(manager.ui.getByRole("button", { name: "Accept ownership transfer" })),
    );
    const accepted = requests.find((request) => request.url.endsWith("/accept"));
    assert.deepEqual(accepted.body, { consent: true, currentPassword: proof });
    assert.equal(sessionChanged, true);
    assert.match(manager.host.textContent, /Ownership transferred/);
  } finally {
    await manager.close();
    window.removeEventListener("bookslot:session-changed", listener);
    globalThis.fetch = original;
  }
});
test("workspace member role changes submit the selected role with password proof and version", async () => {
  const original = globalThis.fetch;
  const requests = [];
  let savedRole = "staff";
  let version = 4;
  globalThis.fetch = async (url, options = {}) => {
    requests.push({ url, ...(options.body ? { body: JSON.parse(options.body) } : {}) });
    if (url === "/api/workspace/workspace-owner/owner-transfer")
      return Response.json({ transfer: null });
    if (url === "/api/workspace/workspace-owner/members")
      return Response.json({
        members: [
          {
            userId: "owner-user",
            name: "Owner",
            email: "owner@example.test",
            role: "owner",
            active: true,
            staffId: null,
          },
          {
            userId: "staff-user",
            name: "Staff member",
            email: "staff@example.test",
            role: savedRole,
            active: true,
            staffId: "resource-a",
          },
        ],
        staffResources: [{ id: "resource-a", name: "Appointments" }],
        version,
      });
    if (url === "/api/workspace/workspace-owner/members/staff-user") {
      savedRole = JSON.parse(options.body).role;
      version++;
      return Response.json({ changed: true, version, sessionsRevoked: 1 });
    }
    throw new Error(`Unexpected request: ${url}`);
  };
  const m = await mount(
    React.createElement(WorkspaceOwnerTransfer, {
      workspaceId: "workspace-owner",
      actorId: "owner-user",
      role: "owner",
    }),
  );
  try {
    await act(async () => {
      fireEvent.change(
        m.ui.getByLabelText("Confirm workspace changes with your current password"),
        {
          target: { value: proof },
        },
      );
      fireEvent.change(m.ui.getByLabelText("Role for Staff member"), {
        target: { value: "viewer" },
      });
    });
    await act(async () => fireEvent.click(m.ui.getByRole("button", { name: "Save member role" })));
    const update = requests.find((request) => request.url.endsWith("/members/staff-user"));
    assert.deepEqual(update.body, {
      role: "viewer",
      active: true,
      staffId: null,
      expectedVersion: 4,
      currentPassword: proof,
    });
    assert.match(m.host.textContent, /Workspace member role saved/);
    assert.equal(m.ui.getByLabelText("Role for Staff member").value, "viewer");
  } finally {
    await m.close();
    globalThis.fetch = original;
  }
});
test("publication review keeps its original version and reconciles a committed lost response without a second write", async () => {
  window.sessionStorage.clear();
  const original = globalThis.fetch,
    commands = [];
  let receipt,
    refreshes = 0,
    version = 3;
  const id = "11111111-1111-4111-8111-111111111111",
    cursor = "22222222-2222-4222-8222-222222222222";
  globalThis.fetch = async (url, options) => {
    if (url.endsWith("/operation-status"))
      return Response.json(receipt ? { found: true, result: receipt } : { found: false });
    const body = JSON.parse(options.body);
    commands.push(body);
    receipt = {
      id,
      kind: "business.publication",
      version: 4,
      published: true,
      operationId: body.operationId,
      replayed: false,
    };
    throw new TypeError("Response lost after commit");
  };
  const render = () =>
    React.createElement(
      DemoProvider,
      null,
      React.createElement(PublicationControls, {
        id,
        actorId: "actor",
        version,
        eventCursor: cursor,
        published: false,
        canManage: true,
        onRefresh: () => {
          refreshes++;
        },
      }),
    );
  const m = await mount(render());
  try {
    await act(async () =>
      fireEvent.click(m.ui.getByRole("button", { name: "Publish booking configuration" })),
    );
    version = 9;
    await act(async () => m.root.render(render()));
    await act(async () => {
      fireEvent.click(m.ui.getByRole("button", { name: "Confirm publication change" }));
    });
    assert.equal(commands.length, 1);
    assert.equal(commands[0].expectedVersion, 3);
    assert.equal(commands[0].expectedEventCursor, cursor);
    assert.equal(refreshes, 0);
    assert.ok(!m.host.textContent.includes("Publication change confirmed"));
    await act(async () =>
      fireEvent.click(
        m.ui.getByRole("button", { name: "Check or retry original publication change" }),
      ),
    );
    assert.equal(commands.length, 1);
    assert.equal(refreshes, 1);
    assert.match(m.host.textContent, /Publication change confirmed/);
    assert.equal(window.sessionStorage.length, 0);
  } finally {
    await m.close();
    globalThis.fetch = original;
  }
});

test("account data controls retain the private deletion receipt in memory, guard repeated requests and clear the session after confirmation", async () => {
  window.sessionStorage.clear();
  localStorage.clear();
  const original = globalThis.fetch;
  const requests = [];
  let confirmed = 0;
  const receipt = "A".repeat(43),
    requestId = "11111111-1111-4111-8111-111111111111";
  globalThis.fetch = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : {};
    requests.push({ url, body });
    if (url === "/api/account/deletion/request")
      return Response.json({ requestId, state: "requested", executeAt: null });
    if (url === "/api/account/deletion/confirm")
      return Response.json({ requestId, state: "queued", executeAt: Date.now() + 86400000 });
    if (url === "/api/account/deletion/status")
      return Response.json({
        requestId,
        state: "queued",
        executeAt: Date.now() + 86400000,
        events: [],
      });
    if (url === "/api/account/deletion/cancel")
      return Response.json({ requestId, state: "cancelled" });
    throw new Error(`Unexpected account data request: ${url}`);
  };
  const { AccountDataControls } =
    await import("../src/components/bookslot/account-data-controls.tsx");
  const m = await mount(
    React.createElement(AccountDataControls, {
      userId: "account-user",
      name: "Account owner",
      email: "owner@example.test",
      onConfirmed: () => {
        confirmed++;
      },
    }),
  );
  try {
    await act(async () => {
      fireEvent.change(m.ui.getByLabelText("Current password to request deletion"), {
        target: { value: proof },
      });
      const form = m.ui.getByLabelText("Current password to request deletion").closest("form");
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    assert.equal(
      requests.filter((request) => request.url === "/api/account/deletion/request").length,
      1,
    );
    const requestBody = requests.find((request) => request.url.endsWith("/request")).body;
    assert.equal(requestBody.password, proof);
    assert.equal(requestBody.acknowledgeSharedData, true);
    assert.match(requestBody.receipt, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(requestBody.receipt, receipt);
    assert.equal(
      m.ui.getByLabelText("Private cancellation and status receipt").value,
      requestBody.receipt,
    );
    assert.ok(m.host.textContent.includes("shared workspaces"));
    assert.equal(m.ui.getByLabelText("Current password to confirm deletion").value, "");
    await act(async () => {
      fireEvent.change(m.ui.getByLabelText("Current password to confirm deletion"), {
        target: { value: proof },
      });
      fireEvent.click(m.ui.getByRole("button", { name: "Confirm and schedule deletion" }));
    });
    const confirmation = requests.find((request) => request.url.endsWith("/confirm"));
    assert.deepEqual(confirmation.body, {
      requestId,
      receipt: requestBody.receipt,
      password: proof,
      acknowledgeConsequences: true,
    });
    assert.equal(confirmed, 1);
    assert.equal(
      m.ui.getByLabelText("Private cancellation and status receipt").value,
      requestBody.receipt,
    );
    assert.equal(window.sessionStorage.length, 0);
    assert.equal(localStorage.length, 0);
  } finally {
    await m.close();
    globalThis.fetch = original;
  }
});

test("account export downloads role-scoped appointment and customer pages through the short-lived grant", async () => {
  const originalFetch = globalThis.fetch,
    originalCreate = URL.createObjectURL,
    originalRevoke = URL.revokeObjectURL,
    originalAnchorClick = window.HTMLAnchorElement.prototype.click,
    requests = [];
  let downloadedBlob,
    downloadedName = "";
  const token = "B".repeat(43),
    workspaceId = "22222222-2222-4222-8222-222222222222";
  URL.createObjectURL = (blob) => {
    downloadedBlob = blob;
    return "blob:account-export";
  };
  URL.revokeObjectURL = () => {};
  window.HTMLAnchorElement.prototype.click = function () {
    downloadedName = this.download;
  };
  globalThis.fetch = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : {};
    requests.push({ url, body });
    if (url === "/api/account/export/start")
      return Response.json({
        token,
        expiresAt: Date.now() + 60000,
        workspaces: [{ id: workspaceId, name: "Readable workspace", role: "staff" }],
      });
    if (url === "/api/account/export/page") {
      if (body.kind === "appointments" && !body.cursor)
        return Response.json({
          workspaceId,
          kind: body.kind,
          appointments: [{ id: "appointment-a", customer_name: "Private customer" }],
          nextCursor: "appointment-next",
        });
      if (body.kind === "appointments")
        return Response.json({
          workspaceId,
          kind: body.kind,
          appointments: [{ id: "appointment-b" }],
          nextCursor: null,
        });
      return Response.json({
        workspaceId,
        kind: body.kind,
        customers: [{ id: "customer-a", name: "Readable customer" }],
        nextCursor: null,
      });
    }
    throw new Error(`Unexpected account export request: ${url}`);
  };
  const { AccountDataControls } =
    await import("../src/components/bookslot/account-data-controls.tsx");
  const m = await mount(
    React.createElement(AccountDataControls, {
      userId: "account-user",
      name: "Account owner",
      email: "owner@example.test",
      onConfirmed: () => {},
    }),
  );
  try {
    await act(async () => {
      fireEvent.change(m.ui.getByLabelText("Current password for export"), {
        target: { value: proof },
      });
      fireEvent.submit(m.ui.getByLabelText("Current password for export").closest("form"));
    });
    assert.equal(
      downloadedName,
      `bookslot-account-export-${new Date().toISOString().slice(0, 10)}.jsonl`,
    );
    const lines = (await downloadedBlob.text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(lines[0].type, "bookslot-export");
    assert.equal(lines.filter((line) => line.type === "appointment").length, 2);
    assert.equal(lines.filter((line) => line.type === "customer").length, 1);
    assert.equal(lines.filter((line) => line.type === "workspace").length, 1);
    assert.ok(
      requests
        .filter((request) => request.url.endsWith("/page"))
        .every(
          (request) => request.body.token === token && request.body.workspaceId === workspaceId,
        ),
    );
    assert.ok(
      ![...Object.values(localStorage), ...Object.values(window.sessionStorage)]
        .join("")
        .includes(token),
    );
    assert.ok(!m.host.textContent.includes("accessToken"));
  } finally {
    await m.close();
    globalThis.fetch = originalFetch;
    window.HTMLAnchorElement.prototype.click = originalAnchorClick;
    if (originalCreate) URL.createObjectURL = originalCreate;
    else delete URL.createObjectURL;
    if (originalRevoke) URL.revokeObjectURL = originalRevoke;
    else delete URL.revokeObjectURL;
  }
});
