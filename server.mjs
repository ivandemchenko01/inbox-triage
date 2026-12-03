import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { classify } from "./mock-ai.mjs";
import { createTriage } from "./triage.mjs";
import { createIdempotency } from "./idempotency.mjs";
import { createJsonLogger, createTelemetry } from "./observability.mjs";

const files = new Map(await Promise.all([
  ["/", "./index.html", "text/html"],
  ["/app.js", "./app.js", "text/javascript"],
  ["/styles.css", "./styles.css", "text/css"],
].map(async ([route, path, type]) => [route, { type, content: await readFile(new URL(path, import.meta.url)) }])));
const bodyLimitBytes = 16_384;
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

function json(response, statusCode, body) {
  response.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

function isLocalRequest(request) {
  const host = request.headers.host?.toLowerCase();
  const port = request.socket.localPort;
  const allowed = host === `127.0.0.1:${port}` || host === `localhost:${port}` ||
    port === 80 && (host === "127.0.0.1" || host === "localhost");
  const origin = request.headers.origin;
  return allowed && (origin === undefined || origin === `http://${host}`);
}

function readBody(request, signal, deadlineMs) {
  if (Number(request.headers["content-length"]) > bodyLimitBytes) {
    request.pause();
    return Promise.resolve({ errorStatus: 413 });
  }

  return new Promise((resolve) => {
    const chunks = [];
    let length = 0;
    let settled = false;
    const timer = setTimeout(() => stop(408), deadlineMs);
    const onAbort = () => stop(0);
    function settle(result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.off("data", onData);
      request.off("end", onEnd);
      signal.removeEventListener("abort", onAbort);
      resolve(result);
      chunks.length = 0;
    }
    function stop(errorStatus) {
      request.pause();
      settle({ errorStatus });
    }
    function onData(chunk) {
      length += chunk.length;
      if (length > bodyLimitBytes) stop(413);
      else chunks.push(chunk);
    }
    function onEnd() {
      settle({ raw: Buffer.concat(chunks, length).toString("utf8") });
    }
    request.on("data", onData);
    request.once("end", onEnd);
    request.once("error", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function readText(raw) {
  try {
    const input = JSON.parse(raw);
    if (typeof input?.text === "string") return input.text.trim();
  } catch {
    // Invalid and empty input share the public 400 response.
  }
  return "";
}

export function createTriageServer({
  classifier = classify,
  observers = [],
  capacity = 16,
  aiDeadlineMs = 300,
  bodyDeadlineMs = 2_000,
} = {}) {
  const telemetry = createTelemetry(observers);
  const triage = createTriage({ classify: classifier, emit: telemetry.emit, capacity, deadlineMs: aiDeadlineMs });
  const resolveTriage = createIdempotency(triage);
  let draining = false;
  let stopped;
  const inFlight = new Set();
  const connections = new Set();

  const server = createServer({ headersTimeout: 5_000, requestTimeout: 10_000, keepAliveTimeout: 5_000, connectionsCheckingInterval: 1_000 }, async (request, response) => {
    inFlight.add(response);
    const forget = () => inFlight.delete(response);
    response.once("finish", forget);
    response.once("close", forget);
    const startedAt = performance.now();
    const requestId = randomUUID();
    const record = (result, statusCode) => telemetry.emit({
      type: "request", requestId, outcome: result, statusCode,
      durationMs: Math.round((performance.now() - startedAt) * 10) / 10,
    });
    response.setHeader("X-Request-Id", requestId);
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Content-Security-Policy", csp);
    response.setHeader("Referrer-Policy", "no-referrer");

    if (!isLocalRequest(request)) {
      response.once("finish", () => record("forbidden", 403));
      return json(response, 403, { status: "forbidden" });
    }

    if (request.method === "GET" && request.url === "/healthz") {
      return json(response, draining ? 503 : 200, { status: draining ? "draining" : "ok" });
    }
    if (draining) return json(response, 503, { status: "draining" });
    if (request.method === "GET" && request.url === "/metrics") {
      return json(response, 200, telemetry.snapshot());
    }
    if (request.method === "GET" && files.has(request.url)) {
      const { type, content } = files.get(request.url);
      response.writeHead(200, { "Content-Type": `${type}; charset=utf-8` });
      return response.end(content);
    }
    if (request.method !== "POST" || request.url !== "/api/triage") {
      return json(response, 404, { status: "not_found" });
    }

    const client = new AbortController();
    let outcome = "internal_error";
    response.once("finish", () => record(outcome, response.statusCode));
    response.once("close", () => {
      if (response.writableFinished) return;
      client.abort();
      record("client_disconnected", null);
    });

    try {
      const body = await readBody(request, client.signal, bodyDeadlineMs);
      if (client.signal.aborted || body.errorStatus === 0) return;
      if (body.errorStatus) {
        outcome = body.errorStatus === 413 ? "body_too_large" : "body_timeout";
        response.setHeader("Connection", "close");
        return json(response, body.errorStatus, { status: outcome });
      }
      const text = readText(body.raw);
      if (!text) {
        outcome = "invalid_input";
        return json(response, 400, { status: outcome });
      }

      const result = await resolveTriage(text, request.headers["idempotency-key"], client.signal);
      if (!client.signal.aborted) {
        outcome = result.outcome;
        return json(response, result.statusCode, result.body);
      }
    } catch {
      if (!client.signal.aborted) json(response, 500, { status: "server_error" });
    }
  });

  server.maxConnections = 128;
  server.on("connection", (socket) => {
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
  });

  function stop() {
    if (stopped) return stopped;
    draining = true;
    const busySockets = new Set();
    for (const response of inFlight) {
      busySockets.add(response.socket);
      response.shouldKeepAlive = false;
      if (!response.headersSent) response.setHeader("Connection", "close");
    }
    stopped = new Promise((resolve) => {
      const deadline = setTimeout(() => server.closeAllConnections(), 3_000).unref();
      server.close(() => {
        clearTimeout(deadline);
        resolve();
      });
    });
    for (const socket of connections) {
      if (!busySockets.has(socket)) socket.destroy();
    }
    return stopped;
  }

  return { server, stop };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { server, stop } = createTriageServer({ observers: [createJsonLogger()] });
  server.listen(Number(process.env.PORT || 3000), "127.0.0.1");
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}
