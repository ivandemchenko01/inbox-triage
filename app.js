const form = document.querySelector("form");
const message = document.querySelector("#message");
const status = document.querySelector("#status");
const result = document.querySelector("#result");
const topic = document.querySelector("#topic");
const draft = document.querySelector("#draft");
const topicLabels = new Map([
  ["delivery", "Доставка"],
  ["pricing", "Стоимость"],
  ["other", "Другое"],
]);
const manualReview = "Нужен ручной разбор. Проверьте заявку, выберите тему и подготовьте ответ.";
let latestRequest;

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  latestRequest?.abort();
  const request = new AbortController();
  latestRequest = request;
  const text = message.value.trim();

  result.hidden = true;
  topic.textContent = "";
  draft.textContent = "";
  if (!text) {
    status.textContent = "Введите текст заявки.";
    message.focus();
    return;
  }

  status.textContent = "Разбираем заявку…";
  const timeout = setTimeout(() => request.abort(), 5_000);
  try {
    const reply = await fetch("/api/triage", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
      body: JSON.stringify({ text }),
      signal: request.signal,
    });
    const data = await reply.json();
    if (request !== latestRequest) return;

    if (reply.status === 400 && data?.status === "invalid_input") {
      status.textContent = "Введите текст заявки.";
      return;
    }
    if (reply.status === 413) {
      status.textContent = "Текст заявки слишком большой. Сократите его или разберите заявку вручную.";
      return;
    }
    if (reply.ok && data?.status === "ready" && topicLabels.has(data.topic) &&
        typeof data.draft === "string" && data.draft.trim()) {
      topic.textContent = topicLabels.get(data.topic);
      draft.textContent = data.draft;
      result.hidden = false;
      status.textContent = "Черновик готов к проверке.";
      return;
    }
  } catch {
    // The current request can still fall back to manual review if transport fails.
  } finally {
    clearTimeout(timeout);
  }

  if (request === latestRequest) status.textContent = manualReview;
});
