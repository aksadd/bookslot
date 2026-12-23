export type WorkerLoopOptions<T> = {
  signal: AbortSignal;
  pollIntervalMs: number;
  initialBackoffMs: number;
  maxBackoffMs: number;
  shouldContinueImmediately: (result: T) => boolean;
  wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  onBatch?: (result: T) => void;
  onFailure?: (error: unknown, retryInMs: number) => void;
};

const validDelay = (value: number, minimum: number, maximum: number) =>
  Number.isInteger(value) && value >= minimum && value <= maximum;

export function waitForWorkerSignal(milliseconds: number, signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, milliseconds);
    signal.addEventListener("abort", finish, { once: true });
  });
}

/** Polls a bounded durable worker, draining ready work and backing off on failures. */
export async function runWorkerLoop<T>(runBatch: () => Promise<T>, options: WorkerLoopOptions<T>) {
  if (
    typeof runBatch !== "function" ||
    !options?.signal ||
    typeof options.shouldContinueImmediately !== "function" ||
    !validDelay(options.pollIntervalMs, 100, 300_000) ||
    !validDelay(options.initialBackoffMs, 100, 60_000) ||
    !validDelay(options.maxBackoffMs, options.initialBackoffMs, 300_000) ||
    (options.wait !== undefined && typeof options.wait !== "function")
  )
    throw new Error("Worker schedule unavailable");

  const wait = options.wait ?? waitForWorkerSignal;
  let batches = 0;
  let failures = 0;
  let backoffMs = options.initialBackoffMs;

  while (!options.signal.aborted) {
    try {
      const result = await runBatch();
      batches++;
      backoffMs = options.initialBackoffMs;
      options.onBatch?.(result);
      if (!options.shouldContinueImmediately(result))
        await wait(options.pollIntervalMs, options.signal);
    } catch (error) {
      failures++;
      options.onFailure?.(error, backoffMs);
      await wait(backoffMs, options.signal);
      backoffMs = Math.min(options.maxBackoffMs, backoffMs * 2);
    }
  }

  return { stopped: true, batches, failures };
}
