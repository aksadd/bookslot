type MetricGroup = "auth" | "booking" | "platform" | "other";

export type OperationalMetricsSnapshot = {
  scope: "this process";
  measuredAt: string;
  processStartedAt: string;
  uptimeSeconds: number;
  requestCount: number;
  latencySampleCount: number;
  latencyMs: { p50: number | null; p95: number | null; p99: number | null };
  responses: { success: number; redirect: number; clientError: number; serverError: number };
  booking: { success: number; conflicts: number; rejected: number; errors: number };
  activeRequests: number;
};

/** Bounded, PII-free per-process measurements. These do not survive a restart or aggregate replicas. */
export class OperationalMetrics {
  private readonly startedAt = Date.now();
  private readonly latencies: number[] = [];
  private active = 0;
  private requestCount = 0;
  private readonly responses = { success: 0, redirect: 0, clientError: 0, serverError: 0 };
  private readonly booking = { success: 0, conflicts: 0, rejected: 0, errors: 0 };

  start() {
    this.active++;
    return performance.now();
  }

  finish(started: number, path: string, status: number) {
    this.active = Math.max(0, this.active - 1);
    const elapsed = Math.max(0, performance.now() - started);
    this.requestCount++;
    this.latencies.push(elapsed);
    if (this.latencies.length > 2048) this.latencies.shift();
    if (status < 300) this.responses.success++;
    else if (status < 400) this.responses.redirect++;
    else if (status < 500) this.responses.clientError++;
    else this.responses.serverError++;
    const group: MetricGroup = /\/api\/(?:auth|account\/verify)/.test(path)
      ? "auth"
      : /\/api\/(?:public\/booking|booking|appointments|waitlist|recovery)/.test(path)
        ? "booking"
        : path.startsWith("/api/platform-admin/")
          ? "platform"
          : "other";
    if (group === "booking") {
      if (status >= 200 && status < 300) this.booking.success++;
      else if (status === 409) this.booking.conflicts++;
      else if (status >= 500) this.booking.errors++;
      else if (status >= 400) this.booking.rejected++;
    }
  }

  snapshot(now = Date.now()): OperationalMetricsSnapshot {
    const samples = [...this.latencies].sort((a, b) => a - b);
    const percentile = (fraction: number) =>
      samples.length ? Math.round(samples[Math.ceil(samples.length * fraction) - 1] ?? 0) : null;
    return {
      scope: "this process",
      measuredAt: new Date(now).toISOString(),
      processStartedAt: new Date(this.startedAt).toISOString(),
      uptimeSeconds: Math.max(0, Math.floor((now - this.startedAt) / 1000)),
      requestCount: this.requestCount,
      latencySampleCount: samples.length,
      latencyMs: { p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99) },
      responses: { ...this.responses },
      booking: { ...this.booking },
      activeRequests: this.active,
    };
  }
}
