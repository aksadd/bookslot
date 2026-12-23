import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { WorkspaceCommandClient } from "../src/lib/bookslot/workspace-client.ts";

const input = () => ({
  kind: "appointment.notes",
  appointmentId: randomUUID(),
  expectedVersion: 1,
  notes: "Private synthetic note",
});
function memory() {
  const values = new Map();
  return {
    values,
    getItem: (key) => values.get(key) || null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  };
}
test("workspace save reconciles lost response without duplicate mutation or persisted PII", async () => {
  const original = globalThis.fetch,
    storage = memory(),
    states = [];
  const command = input();
  let result,
    posts = 0,
    refreshes = 0;
  globalThis.fetch = async (url, options) => {
    if (url.endsWith("/operation-status"))
      return Response.json(result ? { found: true, result } : { found: false });
    posts++;
    const submitted = JSON.parse(options.body);
    result = {
      id: command.appointmentId,
      version: 2,
      status: "Confirmed",
      date: "2027-01-01",
      time: "12:00",
      operationId: submitted.operationId,
      replayed: false,
    };
    throw new TypeError("Response lost after commit");
  };
  try {
    const client = new WorkspaceCommandClient(
      "workspace-a",
      "actor-a",
      (state) => states.push(state),
      () => refreshes++,
      storage,
    );
    assert.ok((await client.submit(command)).error);
    assert.equal(refreshes, 0);
    assert.equal(states.at(-1).uncertain, true);
    const persisted = [...storage.values.values()].join("");
    assert.ok(!persisted.includes(command.notes));
    assert.ok(!persisted.includes(command.appointmentId));
    const retry = await client.submit(command);
    assert.equal(retry.result.version, 2);
    assert.equal(posts, 1);
    assert.equal(refreshes, 1);
    assert.equal(storage.values.size, 0);
    client.dispose();
  } finally {
    globalThis.fetch = original;
  }
});
test("reload recovers only the scoped actor operation and blocks a different unresolved payload", async () => {
  const original = globalThis.fetch,
    storage = memory();
  let operationId;
  const command = input();
  globalThis.fetch = async (url, options) => {
    if (url.endsWith("/operation-status")) return Response.json({ found: false });
    operationId = JSON.parse(options.body).operationId;
    throw new TypeError("Unknown result");
  };
  try {
    const first = new WorkspaceCommandClient(
      "workspace-a",
      "actor-a",
      () => {},
      () => {},
      storage,
    );
    await first.submit(command);
    assert.ok((await first.submit({ ...command, notes: "Different draft" })).error);
    first.dispose();
    const other = new WorkspaceCommandClient(
      "workspace-a",
      "actor-b",
      () => {},
      () => {},
      storage,
    );
    assert.equal(other.hasUnresolvedOperation, false);
    other.dispose();
    let refreshed = 0;
    const second = new WorkspaceCommandClient(
      "workspace-a",
      "actor-a",
      () => {},
      () => refreshed++,
      storage,
    );
    assert.equal(second.hasUnresolvedOperation, true);
    assert.ok(
      (await second.submit(command)).error,
      "Reload must not create a replacement operation",
    );
    globalThis.fetch = async () =>
      Response.json({
        found: true,
        result: {
          id: command.appointmentId,
          version: 2,
          operationId,
          status: "Confirmed",
          date: "2027-01-01",
          time: "12:00",
          replayed: true,
        },
      });
    assert.equal((await second.reconcile()).result.operationId, operationId);
    assert.equal(refreshed, 1);
    second.dispose();
  } finally {
    globalThis.fetch = original;
  }
});
test("repeat submission is synchronous guarded and disposed requests cannot refresh another workspace", async () => {
  const original = globalThis.fetch,
    storage = memory();
  let release;
  let refreshes = 0;
  globalThis.fetch = async (_url, options) =>
    new Promise((resolve, reject) => {
      release = resolve;
      options.signal.addEventListener("abort", () =>
        reject(new DOMException("Aborted", "AbortError")),
      );
    });
  try {
    const client = new WorkspaceCommandClient(
      "workspace-a",
      "actor-a",
      () => {},
      () => refreshes++,
      storage,
    );
    const command = input();
    const pending = client.submit(command);
    assert.match((await client.submit(command)).error, /already/);
    client.dispose();
    await pending;
    assert.equal(refreshes, 0);
    assert.ok(release);
  } finally {
    globalThis.fetch = original;
  }
});
test("definitive version rejection clears pending operation and inaccessible storage remains usable", async () => {
  const original = globalThis.fetch;
  let rejected = true,
    posts = 0;
  const storage = {
    getItem() {
      throw new Error("Denied");
    },
    setItem() {
      throw new Error("Denied");
    },
    removeItem() {
      throw new Error("Denied");
    },
  };
  globalThis.fetch = async (url, options) => {
    if (url.endsWith("/operation-status")) return Response.json({ found: false });
    posts++;
    if (rejected) return Response.json({ error: "VERSION_CONFLICT" }, { status: 409 });
    const c = JSON.parse(options.body);
    return Response.json({
      id: c.appointmentId,
      version: 3,
      status: "Confirmed",
      date: "2027-01-01",
      time: "12:00",
      operationId: c.operationId,
      replayed: false,
    });
  };
  try {
    const client = new WorkspaceCommandClient(
      "workspace-a",
      "actor-a",
      () => {},
      () => {},
      storage,
    );
    assert.match((await client.submit(input())).error, /another session/);
    assert.equal(client.hasUnresolvedOperation, false);
    rejected = false;
    assert.equal((await client.submit(input())).result.version, 3);
    assert.equal(posts, 2);
    client.dispose();
  } finally {
    globalThis.fetch = original;
  }
});
