const boundsMs = [5, 10, 25, 50, 100, 250, 350, 500, 1_000];

/** @typedef {{ type: "request", requestId: string, outcome: string, statusCode: number | null, durationMs: number }} RequestEvent */
/** @typedef {{ type: "provider", active: number }} ProviderEvent */
/** @typedef {(event: Readonly<RequestEvent | ProviderEvent>) => (void | Promise<unknown>)} Observer */

/** @param {Observer[]} observers */
export function createTelemetry(observers = []) {
  const outcomes = Object.create(null);
  const counts = Array(boundsMs.length + 1).fill(0);
  let requests = 0;
  let totalMs = 0;
  let providerActive = 0;
  let providerPeak = 0;

  /** @param {RequestEvent | ProviderEvent} event */
  function emit(event) {
    if (event.type === "request") {
      requests++;
      outcomes[event.outcome] = (outcomes[event.outcome] ?? 0) + 1;
      totalMs += event.durationMs;
      const bucket = boundsMs.findIndex((bound) => event.durationMs <= bound);
      counts[bucket === -1 ? boundsMs.length : bucket]++;
    } else {
      providerActive = event.active;
      providerPeak = Math.max(providerPeak, providerActive);
    }

    Object.freeze(event);
    for (const observe of observers) {
      try {
        const result = observe(event);
        if (result) void result.catch(() => {});
      } catch {
        // A failed observability sink must not fail a request.
      }
    }
  }

  function snapshot() {
    return {
      requests,
      outcomes: { ...outcomes },
      durationMs: { bounds: [...boundsMs], counts: [...counts], sum: Math.round(totalMs) },
      provider: { active: providerActive, peak: providerPeak },
    };
  }

  return { emit, snapshot };
}

export function createJsonLogger(write = (line) => console.warn(line)) {
  const lastReported = new Map();
  const notableOutcomes = new Set(["forbidden", "body_too_large", "body_timeout", "client_disconnected"]);
  return (event) => {
    if (event.type !== "request") return;
    const significant = event.statusCode >= 500 || event.outcome.startsWith("manual_") || notableOutcomes.has(event.outcome);
    if (!significant) return;
    const now = Date.now();
    if (now - (lastReported.get(event.outcome) ?? 0) < 1_000) return;
    lastReported.set(event.outcome, now);
    return write(JSON.stringify({ level: "warn", ...event }));
  };
}
