import { test } from "node:test";
import assert from "node:assert/strict";
import { runWorkerLoop } from "../src/server/worker-loop.ts";

const base = (signal, overrides = {}) => ({
  signal,
  pollIntervalMs: 30000,
  initialBackoffMs: 1000,
  maxBackoffMs: 60000,
  shouldContinueImmediately: (result) => result.more === true,
  ...overrides,
});

test("durable worker loop drains ready batches and stops after an idle poll", async () => {
  const controller = new AbortController();
  let calls = 0;
  const waits = [];
  const result = await runWorkerLoop(
    async () => ({ more: ++calls === 1 }),
    base(controller.signal, {
      wait: async (ms) => {
        waits.push(ms);
        controller.abort();
      },
    }),
  );
  assert.deepEqual(result, { stopped: true, batches: 2, failures: 0 });
  assert.deepEqual(waits, [30000]);
});

test("worker loop exponentially backs off after database failures and resets after recovery", async () => {
  const controller = new AbortController();
  const delays = [];
  let calls = 0;
  const result = await runWorkerLoop(
    async () => {
      calls++;
      if (calls < 3) throw new Error("private connection details");
      return { more: false };
    },
    base(controller.signal, {
      initialBackoffMs: 100,
      maxBackoffMs: 400,
      wait: async (ms) => {
        delays.push(ms);
        if (delays.length === 3) controller.abort();
      },
    }),
  );
  assert.deepEqual(result, { stopped: true, batches: 1, failures: 2 });
  assert.deepEqual(delays, [100, 200, 30000]);
});

test("invalid worker schedules fail closed before running a batch", async () => {
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(
    runWorkerLoop(
      async () => {
        calls++;
      },
      base(controller.signal, { maxBackoffMs: 999999 }),
    ),
    /Worker schedule unavailable/,
  );
  assert.equal(calls, 0);
});
