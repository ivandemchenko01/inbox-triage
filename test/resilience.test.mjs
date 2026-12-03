import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import { test } from "node:test";
import { createTriageServer } from "../server.mjs";

const ready = { status: "ready", topic: "other", draft: "Готовый черновик." };
const manual = { status: "manual_review", topic: null, draft: null };

async function fixture(t, options) {
  const { server, stop } = createTriageServer(options);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(stop);
  return { base: `http://127.0.0.1:${server.address().port}`, server, stop };
}

function post(base, text, options = {}) {
  return fetch(base + "/api/triage", {
    method: "POST",
    ...options,
    headers: { "Content-Type": "application/json", ...options.headers },
    body: options.body ?? JSON.stringify({ text }),
  });
}

function turn() {
  let release;
  const wait = new Promise((resolve) => { release = resolve; });
  return { wait, release };
}

test("blocks foreign origins and oversized requests before invoking the model", async (t) => {
  let calls = 0;
  const { base } = await fixture(t, { classifier: () => {
    calls++;
    return JSON.stringify(ready);
  } });
  const foreign = await post(base, "Входящая заявка", { headers: { Origin: "https://example.org" } });
  assert.equal(foreign.status, 403);
  assert.equal((await foreign.json()).status, "forbidden");

  const large = await post(base, "я".repeat(9_000));
  assert.equal(large.status, 413);
  assert.deepEqual(await large.json(), { status: "body_too_large" });

  const chunked = await post(base, "", { duplex: "half", body: (async function* () {
    yield '{"text":"';
    yield "a".repeat(9_000);
    yield "b".repeat(9_000) + '"}';
  })() });
  assert.equal(chunked.status, 413);
  await chunked.json();
  assert.equal(calls, 0);

  const normal = await post(base, "Входящая заявка", { headers: { Origin: base } });
  assert.equal(normal.status, 200);
  assert.equal(normal.headers.get("cache-control"), "no-store");
  assert.match(normal.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.match(normal.headers.get("x-request-id"), /^[a-f0-9-]{36}$/);
  assert.deepEqual(await normal.json(), ready);
  assert.equal(calls, 1);
});

test("expires an unfinished upload without calling the model", { timeout: 2_000 }, async (t) => {
  const { base } = await fixture(t, { bodyDeadlineMs: 50, classifier: () => assert.fail("unexpected call") });
  const result = await new Promise((resolve, reject) => {
    const req = request(base + "/api/triage", { method: "POST" }, (response) => {
      response.once("error", reject);
      response.once("end", () => resolve(response.statusCode));
      response.resume();
    });
    req.once("error", reject);
    req.write('{"text":');
  });
  assert.equal(result, 408);
  const health = await fetch(base + "/healthz");
  assert.deepEqual(await health.json(), { status: "ok" });
});

test("keeps capacity bounded even if the provider ignores cancellation, then recovers", { timeout: 3_000 }, async (t) => {
  const started = turn();
  const unblock = turn();
  const idle = turn();
  let calls = 0;
  const { base } = await fixture(t, {
    capacity: 1,
    aiDeadlineMs: 120,
    classifier: async (text) => {
      calls++;
      if (text === "slow") {
        started.release();
        await unblock.wait;
      }
      return JSON.stringify(ready);
    },
    observers: [(event) => {
      if (event.type === "provider" && event.active === 0) idle.release();
    }],
  });

  const headers = { "Idempotency-Key": "slow-attempt" };
  const first = post(base, "slow", { headers });
  await started.wait;
  assert.deepEqual(await (await first).json(), manual);
  const repeated = await post(base, "slow", { headers });
  assert.equal(repeated.status, 409);
  assert.deepEqual(await repeated.json(), { status: "request_in_progress" });
  assert.deepEqual(await (await post(base, "next")).json(), manual);
  assert.equal(calls, 1);

  unblock.release();
  await idle.wait;
  assert.deepEqual(await (await post(base, "next")).json(), ready);
  const metrics = await (await fetch(base + "/metrics")).json();
  assert.deepEqual(metrics.provider, { active: 0, peak: 1 });
  assert.deepEqual(metrics.outcomes, { manual_timeout: 1, key_pending: 1, manual_capacity: 1, ready: 1 });
});

test("propagates client disconnect to the provider", { timeout: 3_000 }, async (t) => {
  const started = turn();
  const cancelled = turn();
  const recorded = turn();
  const { base } = await fixture(t, {
    aiDeadlineMs: 2_000,
    classifier: (_text, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => {
        cancelled.release();
        reject(new Error("cancelled"));
      }, { once: true });
      started.release();
    }),
    observers: [(event) => {
      if (event.outcome === "client_disconnected") recorded.release();
    }],
  });

  const controller = new AbortController();
  const response = assert.rejects(post(base, "Отменяемая заявка", { signal: controller.signal }), { name: "AbortError" });
  await started.wait;
  controller.abort();
  await Promise.all([response, cancelled.wait, recorded.wait]);
  const metrics = await (await fetch(base + "/metrics")).json();
  assert.equal(metrics.outcomes.client_disconnected, 1);
});

test("protects an idempotency key from concurrent or mismatched use and replays completion", { timeout: 3_000 }, async (t) => {
  const started = turn();
  const unblock = turn();
  let calls = 0;
  const { base } = await fixture(t, {
    aiDeadlineMs: 2_000,
    classifier: async () => {
      calls++;
      started.release();
      await unblock.wait;
      return JSON.stringify(ready);
    },
  });

  const headers = { "Idempotency-Key": "same-attempt" };
  const first = post(base, "Заявка А", { headers });
  await started.wait;

  const same = await post(base, "Заявка А", { headers });
  assert.equal(same.status, 409);
  assert.deepEqual(await same.json(), { status: "request_in_progress" });
  const different = await post(base, "Заявка Б", { headers });
  assert.equal(different.status, 409);
  assert.deepEqual(await different.json(), { status: "idempotency_conflict" });

  unblock.release();
  assert.deepEqual(await (await first).json(), ready);
  assert.deepEqual(await (await post(base, "Заявка А", { headers })).json(), ready);
  assert.equal(calls, 1);
});

test("a degraded result can be retried and failing observers are isolated", async (t) => {
  const events = [];
  let calls = 0;
  const requestText = "Текст заявки, который нельзя писать в лог";
  const { base } = await fixture(t, {
    classifier: () => {
      if (++calls === 1) throw new Error("transient");
      return JSON.stringify(ready);
    },
    observers: [
      () => { throw new Error("offline"); },
      async () => { throw new Error("offline"); },
      (event) => { events.push(event); },
    ],
  });

  const headers = { "Idempotency-Key": "retry-same-attempt" };
  assert.deepEqual(await (await post(base, requestText, { headers })).json(), manual);
  assert.deepEqual(await (await post(base, requestText, { headers })).json(), ready);
  assert.equal(calls, 2);
  assert.ok(events.some((event) => event.outcome === "manual_provider_error"));
  assert.ok(events.every(Object.isFrozen));
  assert.ok(!JSON.stringify(events).includes(requestText));
  assert.ok(!JSON.stringify(events).includes(ready.draft));
});

test("shutdown lets an existing request finish", { timeout: 3_000 }, async (t) => {
  const started = turn();
  const unblock = turn();
  const { base, stop, server } = await fixture(t, {
    aiDeadlineMs: 2_000,
    classifier: async () => {
      started.release();
      await unblock.wait;
      return JSON.stringify(ready);
    },
  });

  const response = post(base, "Запрос уже выполняется");
  await started.wait;
  const stopped = stop();
  unblock.release();
  assert.deepEqual(await (await response).json(), ready);
  await stopped;
  assert.equal(server.listening, false);
});
