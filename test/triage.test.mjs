import assert from "node:assert/strict";
import { once } from "node:events";
import { after, test } from "node:test";

process.env.PORT = "0";
const { server } = await import("../server.mjs");
if (!server.listening) await once(server, "listening");
after(() => new Promise((resolve, reject) => {
  server.close((error) => error ? reject(error) : resolve());
}));

const endpoint = `http://127.0.0.1:${server.address().port}/api/triage`;

async function post(body, signal) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    signal,
  });
  return { status: response.status, body: await response.json() };
}

test("returns the expected topic and draft for valid requests", async () => {
  const cases = [
    ["Когда доставят заказ?", "delivery"],
    ["Какова стоимость подписки?", "pricing"],
    ["Хочу обновить контактный телефон.", "other"],
  ];
  for (const [text, topic] of cases) {
    assert.deepEqual(await post(JSON.stringify({ text })), {
      status: 200,
      body: { status: "ready", topic, draft: "Спасибо за обращение. Уточним детали заявки." },
    });
  }
});

test("returns 400 for invalid JSON or missing, blank and non-string text", async () => {
  const cases = ["", "{", "null", "{}", '{"text":null}', '{"text":4}', '{"text":[]}', '{"text":""}',
    JSON.stringify({ text: " \t\n " })];
  for (const body of cases) {
    assert.deepEqual(await post(body), {
      status: 400,
      body: { status: "invalid_input" },
    }, `Request body: ${JSON.stringify(body)}`);
  }
});

const manualReview = {
  status: 200,
  body: { status: "manual_review", topic: null, draft: null },
};

for (const marker of ["[error]", "[bad-json]", "[bad-topic]", "[empty-draft]"]) {
  test(`returns manual review for ${marker}`, async () => {
    assert.deepEqual(await post(JSON.stringify({ text: marker })), manualReview);
  });
}

test("returns manual review before the slow mock can finish", async () => {
  const result = await post(JSON.stringify({ text: "[timeout]" }), AbortSignal.timeout(1_000));
  assert.deepEqual(result, manualReview);
});
