const topics = new Set(["delivery", "pricing", "other"]);
const manual = { status: "manual_review", topic: null, draft: null };

function fallback(reason) {
  return { statusCode: 200, body: manual, outcome: "manual_" + reason };
}

function validate(output) {
  let result;
  try {
    result = JSON.parse(output);
  } catch {
    return fallback("bad_json");
  }
  if (!topics.has(result?.topic)) return fallback("unknown_topic");
  const draft = typeof result.draft === "string" ? result.draft.trim() : "";
  if (!draft) return fallback("empty_draft");
  return { statusCode: 200, body: { status: "ready", topic: result.topic, draft }, outcome: "ready" };
}

export function createTriage({ classify, emit, capacity = 16, deadlineMs = 300 }) {
  let active = 0;
  return async function triage(text, clientSignal, onProvider) {
    if (clientSignal.aborted) return fallback("cancelled");
    if (active >= capacity) return fallback("capacity");

    const providerController = new AbortController();
    let resolveInterrupted;
    const interrupted = new Promise((resolve) => { resolveInterrupted = resolve; });
    const interrupt = (reason) => {
      resolveInterrupted(fallback(reason));
      providerController.abort();
    };
    const onDisconnect = () => interrupt("cancelled");
    const timer = setTimeout(() => interrupt("timeout"), deadlineMs);
    clientSignal.addEventListener("abort", onDisconnect, { once: true });

    emit({ type: "provider", active: ++active });
    const operation = Promise.resolve()
      .then(() => classify(text, { signal: providerController.signal }))
      .then(validate, () => fallback("provider_error"))
      .finally(() => emit({ type: "provider", active: --active }));

    onProvider?.(operation);

    try {
      return await Promise.race([operation, interrupted]);
    } finally {
      clearTimeout(timer);
      clientSignal.removeEventListener("abort", onDisconnect);
    }
  };
}
