import { randomBytes, createHmac } from "node:crypto";

export function createIdempotency(triage, { ttlMs = 60_000, limit = 256 } = {}) {
  const pending = new Map();
  const completed = new Map();
  const salt = randomBytes(32);

  function remove(key) {
    clearTimeout(completed.get(key)?.timer);
    completed.delete(key);
  }

  return async function resolve(text, key, signal) {
    if (key === undefined) return triage(text, signal);
    if (typeof key !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(key)) {
      return { statusCode: 400, body: { status: "invalid_input" }, outcome: "invalid_key" };
    }

    const digest = createHmac("sha256", salt).update(text).digest("hex");
    const cached = completed.get(key);
    if (cached && cached.expiresAt <= Date.now()) remove(key);
    const previous = completed.get(key) ?? pending.get(key);

    if (previous) {
      if (previous.digest !== digest) {
        return { statusCode: 409, body: { status: "idempotency_conflict" }, outcome: "key_conflict" };
      }
      if (previous.result) return { ...previous.result, outcome: "idempotent_replay" };
      return { statusCode: 409, body: { status: "request_in_progress" }, outcome: "key_pending" };
    }

    pending.set(key, { digest });
    let provider;
    try {
      const result = await triage(text, signal, (operation) => { provider = operation; });
      if (result.outcome === "ready" && !signal.aborted) {
        if (completed.size >= limit) remove(completed.keys().next().value);
        const timer = setTimeout(() => remove(key), ttlMs).unref();
        completed.set(key, { digest, result, expiresAt: Date.now() + ttlMs, timer });
      }
      return result;
    } finally {
      const releaseKey = () => pending.delete(key);
      if (provider) void provider.then(releaseKey, releaseKey);
      else releaseKey();
    }
  };
}
