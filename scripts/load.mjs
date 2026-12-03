import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";

const port = Number(process.argv[2] ?? 3000);
const concurrency = Number(process.argv[3] ?? 24);
if (!Number.isInteger(port) || port < 1 || port > 65_535 ||
    !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 64) {
  throw new Error("Usage: node scripts/load.mjs [local-port] [concurrency 1–64]");
}

const base = `http://127.0.0.1:${port}`;
for (let attempt = 0; ; attempt++) {
  try {
    const response = await fetch(base, { signal: AbortSignal.timeout(500) });
    if (response.ok) {
      await response.arrayBuffer();
      break;
    }
  } catch {
    // Allow the local server to finish starting.
  }
  if (attempt === 19) throw new Error("The local server did not respond");
  await delay(100);
}

async function runPhase(name, requests, makeText) {
  const records = [];
  let next = 0;
  const startedAt = performance.now();
  async function worker() {
    while (next < requests) {
      const index = next++;
      const text = makeText(index);
      const at = performance.now();
      try {
        const response = await fetch(`${base}/api/triage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text }),
          signal: AbortSignal.timeout(3_000),
        });
        const body = await response.json();
        records.push({ ms: performance.now() - at, result: body.status, slow: text === "[timeout]" });
      } catch {
        records.push({ ms: performance.now() - at, result: "transport_error", slow: text === "[timeout]" });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, requests) }, worker));
  const wallMs = performance.now() - startedAt;
  const durations = records.map(({ ms }) => ms).sort((a, b) => a - b);
  const percentile = (p) => Math.round(durations[Math.ceil(p * durations.length) - 1]);
  const outcomes = {};
  for (const { result } of records) outcomes[result] = (outcomes[result] ?? 0) + 1;
  console.log(JSON.stringify({
    phase: name, requests, concurrency, outcomes,
    ordinaryReady: records.filter(({ slow, result }) => !slow && result === "ready").length,
    perSecond: Math.round(requests / wallMs * 1_000),
    durationMs: { p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99) },
  }));
  return outcomes;
}

const ordinary = () => "Когда доставят заказ?";
const healthy = await runPhase("healthy", 96, ordinary);
const mixed = await runPhase("mixed", 96, (index) => index % 4 === 0 ? "[timeout]" : ordinary());
const recovered = await runPhase("recovered", 24, ordinary);
const metrics = await fetch(`${base}/metrics`, { signal: AbortSignal.timeout(1_000) });
const snapshot = await metrics.json();
if (metrics.ok) console.log(JSON.stringify({ metrics: snapshot }));

if (healthy.ready !== 96 || recovered.ready !== 24 || !mixed.manual_review || (mixed.ready ?? 0) + mixed.manual_review !== 96) {
  process.exitCode = 1;
}
