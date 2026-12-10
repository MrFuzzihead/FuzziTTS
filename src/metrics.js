/**
 * Minimal in-process Prometheus metrics. No labels with unbounded cardinality
 * (voice ids and text are deliberately not labels).
 */
export class Metrics {
  constructor() {
    this.sayRequests = 0;
    this.sayErrors = 0;
    this.durationMsTotal = 0;
    /** @type {Map<string, number>} */
    this.statusCounts = new Map();
    /** @type {Map<string, number>} */
    this.cacheCounts = new Map();
    this.authFailures = 0;
    this.rateLimited = 0;
  }

  /**
   * @param {{ status: number, durationMs: number, cacheStatus?: string }} request
   */
  recordSay({ status, durationMs, cacheStatus = "none" }) {
    this.sayRequests += 1;
    if (status >= 500) this.sayErrors += 1;
    this.durationMsTotal += Math.max(0, Number(durationMs) || 0);

    const statusKey = String(status);
    this.statusCounts.set(statusKey, (this.statusCounts.get(statusKey) ?? 0) + 1);

    const cacheKey = String(cacheStatus || "none").toLowerCase();
    this.cacheCounts.set(cacheKey, (this.cacheCounts.get(cacheKey) ?? 0) + 1);
  }

  recordAuthFailure() {
    this.authFailures += 1;
  }

  recordRateLimited() {
    this.rateLimited += 1;
  }

  /**
   * @param {{
   *   cache?: { enabled?: boolean, entries?: number, bytes?: number },
   *   limiter?: { queued?: number },
   *   runtime?: { activeWorkers?: number, spare?: boolean } | null,
   *   rateLimit?: { buckets?: number },
   *   inflight?: number,
   *   voices?: number,
   *   uptimeSeconds?: number,
   * }} [state]
   */
  render({
    cache = {},
    limiter = {},
    runtime = null,
    rateLimit = {},
    inflight = 0,
    voices = 0,
    uptimeSeconds = 0,
  } = {}) {
    const lines = [];
    const number = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
    const counter = (name, help, value) => {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} counter`, `${name} ${number(value)}`);
    };
    const gauge = (name, help, value) => {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, `${name} ${number(value)}`);
    };

    counter("fuzzitts_say_requests_total", "Total /say requests.", this.sayRequests);
    counter(
      "fuzzitts_say_errors_total",
      "Total /say responses with status >= 500.",
      this.sayErrors,
    );

    lines.push(
      "# HELP fuzzitts_say_responses_total /say responses by status.",
      "# TYPE fuzzitts_say_responses_total counter",
    );
    for (const [status, count] of [...this.statusCounts.entries()].sort()) {
      lines.push(`fuzzitts_say_responses_total{status="${status}"} ${number(count)}`);
    }

    lines.push(
      "# HELP fuzzitts_say_cache_total /say responses by cache result.",
      "# TYPE fuzzitts_say_cache_total counter",
    );
    for (const result of ["hit", "shared", "miss", "bypass", "none"]) {
      lines.push(
        `fuzzitts_say_cache_total{result="${result}"} ${number(this.cacheCounts.get(result) ?? 0)}`,
      );
    }

    lines.push(
      "# HELP fuzzitts_say_duration_seconds /say request duration in seconds.",
      "# TYPE fuzzitts_say_duration_seconds summary",
      `fuzzitts_say_duration_seconds_sum ${number(this.durationMsTotal / 1000)}`,
      `fuzzitts_say_duration_seconds_count ${number(this.sayRequests)}`,
    );

    counter(
      "fuzzitts_auth_failures_total",
      "Requests rejected due to a missing or invalid token.",
      this.authFailures,
    );
    counter(
      "fuzzitts_rate_limited_total",
      "Requests rejected by the rate limiter.",
      this.rateLimited,
    );

    gauge("fuzzitts_queue_depth", "Requests waiting for a synthesis slot.", limiter.queued);
    gauge(
      "fuzzitts_active_workers",
      "Live synthesis workers.",
      runtime?.activeWorkers ?? 0,
    );
    gauge("fuzzitts_prewarm_spare", "1 if a prewarmed worker exists.", runtime?.spare ? 1 : 0);
    gauge("fuzzitts_cache_enabled", "1 if the audio cache is enabled.", cache.enabled ? 1 : 0);
    gauge("fuzzitts_cache_entries", "Entries in the audio cache.", cache.entries);
    gauge("fuzzitts_cache_bytes", "Bytes held by the audio cache.", cache.bytes);
    gauge("fuzzitts_inflight", "In-flight single-flight syntheses.", inflight);
    gauge("fuzzitts_voices_available", "Installed voices.", voices);
    gauge("fuzzitts_rate_limit_buckets", "Tracked per-IP rate-limit buckets.", rateLimit.buckets);
    gauge("fuzzitts_uptime_seconds", "Process uptime in seconds.", uptimeSeconds);

    return `${lines.join("\n")}\n`;
  }
}
