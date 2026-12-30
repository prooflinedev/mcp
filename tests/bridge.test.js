import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { realpathSync } from "node:fs";
import { createServer } from "node:http";
import { Readable, Writable } from "node:stream";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const binary = process.env.PROOFLINE_MCP_TEST_BIN ?? fileURLToPath(new URL("../src/cli.js", import.meta.url));
// The bridge module next to the binary under test, so packed runs test the packed copy.
// Resolve a symlinked binary (such as node_modules/.bin/proofline-mcp) to its target first.
const { bridge } = await import(new URL("bridge.js", pathToFileURL(realpathSync(binary))).href);
const token = "test-token-never-print";
const protocol = "2025-11-25";
const initialize = { jsonrpc: "2.0", id: "init", method: "initialize", params: {
  protocolVersion: protocol, capabilities: {}, clientInfo: { name: "test-agent", version: "1" },
} };
const notification = { jsonrpc: "2.0", method: "notifications/initialized" };
const call = { jsonrpc: "2.0", id: 7, method: "tools/call", params: {
  name: "request_reverification", arguments: { review_id: "review", commit_sha: "a".repeat(40), finding_ids: ["finding"] },
} };
const inputLimit = 1024 * 1024;
const ping = (id) => ({ jsonrpc: "2.0", id, method: "ping" });
const frame = (message) => JSON.stringify(message) + "\n";
// A tools/call whose JSON line is exactly `bytes` long (newline excluded).
const callOfLength = (bytes) => {
  const shaped = (padding) => ({ ...call, params: { ...call.params, arguments: { ...call.params.arguments, padding } } });
  return shaped("a".repeat(bytes - Buffer.byteLength(JSON.stringify(shaped("")))));
};
const json = (response, value) => { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify(value)); };

async function server(t, responder) {
  const requests = [];
  const http = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    requests.push(body);
    assert.equal(request.url, "/mcp");
    assert.equal(request.headers.authorization, `Bearer ${token}`);
    assert.equal(request.headers.origin, origin);
    if (body.method === "initialize") {
      assert.equal(request.headers["mcp-protocol-version"], undefined);
      return json(response, { jsonrpc: "2.0", id: body.id, result: { protocolVersion: protocol, capabilities: { tools: {} } } });
    }
    assert.equal(request.headers["mcp-protocol-version"], protocol);
    if (body.method === "notifications/initialized") { response.writeHead(202); return response.end(); }
    responder(body, response);
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const origin = `http://127.0.0.1:${http.address().port}`;
  t.after(() => { http.closeAllConnections(); http.close(); });
  return { origin, requests };
}

async function run(origin, messages, env = {}) {
  const child = spawn(process.execPath, [binary], {
    env: { ...process.env, PROOFLINE_TOKEN: token, PROOFLINE_BASE_URL: origin, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "", stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.stdin.on("error", () => {});
  child.stdin.end(typeof messages === "string" ? messages : messages.map((message) => JSON.stringify(message) + "\n").join(""));
  const [code] = await once(child, "close");
  assert.ok(!stdout.includes(token) && !stderr.includes(token));
  return { code, stderr, responses: stdout.trim() ? stdout.trim().split("\n").map(JSON.parse) : [] };
}

test("packed stdio bridge preserves tools, untrusted results, incomplete status and tool refusals", async (t) => {
  const result = { content: [{ type: "text", text: '{"untrusted_text":"literal\\ntext"}' }],
    structuredContent: { status: "UNAVAILABLE", items: null, reason: "INCOMPLETE" }, isError: true };
  const tools = { tools: [{ name: "request_reverification", inputSchema: { type: "object" }, annotations: { readOnlyHint: false }, _meta: { untrustedContentHint: true } }] };
  const fixture = await server(t, (body, response) => json(response, {
    jsonrpc: "2.0", id: body.id, result: body.method === "tools/list" ? tools : result,
  }));
  const outcome = await run(fixture.origin, [initialize, notification, { jsonrpc: "2.0", id: 3, method: "tools/list" }, call]);
  assert.equal(outcome.code, 0);
  assert.equal(outcome.stderr, "");
  assert.equal(outcome.responses.length, 3);
  assert.deepEqual(outcome.responses[1].result, tools);
  assert.deepEqual(outcome.responses[2], { jsonrpc: "2.0", id: 7, result });
  assert.deepEqual(fixture.requests.at(-1), call);
});

test("HTTP refusals, redirects and malformed responses fail once without leaking bodies", async (t) => {
  for (const mode of ["500", "302", "wrong-id", "sse", "session", "oversize"]) {
    await t.test(mode, async (t) => {
      const fixture = await server(t, (body, response) => {
        if (mode === "500" || mode === "302") {
          response.writeHead(Number(mode), { Location: "https://must-not-follow.invalid", "Retry-After": "0" });
          return response.end("private-upstream-canary");
        }
        if (mode === "session") response.setHeader("MCP-Session-Id", "private-upstream-canary");
        if (mode === "sse") { response.writeHead(200, { "content-type": "text/event-stream" }); return response.end("private-upstream-canary"); }
        if (mode === "oversize") { response.writeHead(200, { "content-type": "application/json" }); return response.end("x".repeat(8 * 1024 * 1024 + 1)); }
        json(response, { jsonrpc: "2.0", id: mode === "wrong-id" ? 99 : body.id, result: { secret: "private-upstream-canary" } });
      });
      const outcome = await run(fixture.origin, [initialize, notification, call, call]);
      assert.equal(outcome.code, 1);
      assert.equal(outcome.responses.at(-1).id, 7);
      assert.equal(outcome.responses.at(-1).error.code, -32000);
      assert.ok(!("retry_after" in outcome.responses.at(-1).error.data));
      assert.equal(fixture.requests.length, 3);
      assert.ok(!JSON.stringify(outcome).includes("private-upstream-canary"));
    });
  }
});

test("invalid frames and lifecycle never reach the server", async (t) => {
  const fixture = await server(t, () => assert.fail("unexpected request"));
  for (const input of ["{\n", " ".repeat(inputLimit + 1) + "\n", JSON.stringify(initialize), "[]\n"]) {
    const outcome = await run(fixture.origin, input);
    assert.equal(outcome.code, 1);
    assert.equal(outcome.responses.length, 1);
  }
  const early = await run(fixture.origin, [call]);
  assert.equal(early.code, 0, "a lifecycle refusal is not fatal");
  assert.equal(early.responses[0].error.data.category, "lifecycle");
  assert.equal(fixture.requests.length, 0);
  for (const env of [{ PROOFLINE_TOKEN: "" }, { PROOFLINE_BASE_URL: "http://example.com" }, { PROOFLINE_BASE_URL: "https://user:private-upstream-canary@example.com" }]) {
    const outcome = await run(fixture.origin, "", env);
    assert.equal(outcome.code, 1);
    assert.equal(outcome.responses.length, 0);
    assert.ok(!outcome.stderr.includes("private-upstream-canary"));
  }
});

test("a full-length question in a CJK script is relayed and the session continues", async (t) => {
  const fixture = await server(t, (body, response) => json(response, { jsonrpc: "2.0", id: body.id, result: {} }));
  // ask_codebase allows 4,000 characters; in a CJK script that is 12,000 bytes.
  const ask = { jsonrpc: "2.0", id: 7, method: "tools/call", params: {
    name: "ask_codebase", arguments: { question: "代".repeat(4000) } } };
  const outcome = await run(fixture.origin, [initialize, notification, ask, ping(8)]);
  assert.equal(outcome.code, 0);
  assert.equal(outcome.stderr, "");
  assert.deepEqual(outcome.responses.map((response) => response.id), ["init", 7, 8]);
  assert.deepEqual(fixture.requests.at(-2), ask);
});

test("an input line is bounded at 1 MiB", async (t) => {
  const fixture = await server(t, (body, response) => json(response, { jsonrpc: "2.0", id: body.id, result: {} }));
  const atLimit = callOfLength(inputLimit);
  const accepted = await run(fixture.origin, [initialize, notification, atLimit, ping(8)]);
  assert.equal(accepted.code, 0);
  assert.deepEqual(accepted.responses.map((response) => response.id), ["init", 7, 8]);
  assert.deepEqual(fixture.requests.at(-2), atLimit);

  const sent = fixture.requests.length;
  const refused = await run(fixture.origin,
    frame(initialize) + frame(notification) + frame(callOfLength(inputLimit + 1)) + frame(ping(8)));
  assert.equal(refused.code, 1);
  assert.deepEqual(refused.responses.map((response) => response.id), ["init", null]);
  assert.equal(refused.responses[1].error.data.category, "input");
  assert.deepEqual(fixture.requests.slice(sent).map((request) => request.method),
    ["initialize", "notifications/initialized"], "the oversized call never reaches the server");
});

// Runs the bridge in-process on input delivered in pieces of exactly `size` bytes,
// so the test, not the operating system's pipe, decides where lines are split.
async function relayInPieces(origin, input, size) {
  const bytes = Buffer.from(input);
  const pieces = [];
  for (let offset = 0; offset < bytes.length; offset += size) pieces.push(bytes.subarray(offset, offset + size));
  let stdout = "";
  const output = new Writable({ write(chunk, _encoding, done) { stdout += chunk; done(); } });
  const diagnostic = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const code = await bridge(Readable.from(pieces), output, diagnostic, { token, origin });
  return { code, responses: stdout.trim() ? stdout.trim().split("\n").map(JSON.parse) : [] };
}

test("a line split into small pieces is relayed whole, and the limit counts the whole line", async (t) => {
  const fixture = await server(t, (body, response) => json(response, { jsonrpc: "2.0", id: body.id, result: {} }));
  const ask = { jsonrpc: "2.0", id: 7, method: "tools/call", params: {
    name: "ask_codebase", arguments: { question: "代".repeat(4000) } } };
  // 7-byte pieces split the 3-byte characters, and every line spans many pieces.
  const relayed = await relayInPieces(fixture.origin, [initialize, notification, ask, ping(8)].map(frame).join(""), 7);
  assert.equal(relayed.code, 0);
  assert.deepEqual(relayed.responses.map((response) => response.id), ["init", 7, 8]);
  assert.deepEqual(fixture.requests.at(-2), ask, "the line is reassembled byte for byte");

  const sent = fixture.requests.length;
  const refused = await relayInPieces(fixture.origin,
    frame(initialize) + frame(notification) + frame(callOfLength(inputLimit + 1)) + frame(ping(8)), 8192);
  assert.equal(refused.code, 1);
  assert.deepEqual(refused.responses.map((response) => response.id), ["init", null]);
  assert.equal(refused.responses[1].error.data.category, "input");
  assert.deepEqual(fixture.requests.slice(sent).map((request) => request.method),
    ["initialize", "notifications/initialized"], "no piece of the oversized line reaches the server");
});

test("pre-initialize probes are answered without ending the session", async (t) => {
  const tools = { tools: [] };
  const fixture = await server(t, (body, response) => json(response, { jsonrpc: "2.0", id: body.id, result: tools }));
  const outcome = await run(fixture.origin, [
    { jsonrpc: "2.0", id: "server-discover-probe-1", method: "server/discover" },
    { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "server-discover-probe-1" } },
    { jsonrpc: "2.0", id: "early-ping", method: "ping" },
    initialize, notification, { jsonrpc: "2.0", id: 3, method: "tools/list" },
  ]);
  assert.equal(outcome.code, 0);
  assert.equal(outcome.stderr, "");
  assert.equal(outcome.responses.length, 4);
  assert.equal(outcome.responses[0].id, "server-discover-probe-1");
  assert.equal(outcome.responses[0].error.code, -32000);
  assert.equal(outcome.responses[0].error.data.category, "lifecycle");
  assert.deepEqual(outcome.responses[1], { jsonrpc: "2.0", id: "early-ping", result: {} });
  assert.equal(outcome.responses[2].id, "init");
  assert.deepEqual(outcome.responses[3], { jsonrpc: "2.0", id: 3, result: tools });
  assert.deepEqual(fixture.requests.map((request) => request.method), ["initialize", "notifications/initialized", "tools/list"]);
});

test("a timed-out response produces a correlated error and leaves stdio open", { timeout: 10_000 }, async (t) => {
  const slow = { ...call, id: "timed-out" };
  const next = { jsonrpc: "2.0", id: 8, method: "tools/list" };
  const tools = { tools: [] };
  const fixture = await server(t, (body, response) => {
    if (body.id === slow.id) {
      response.writeHead(200, { "content-type": "application/json" });
      response.write("{");
      return;
    }
    json(response, { jsonrpc: "2.0", id: body.id, result: tools });
  });
  // Use the real fetch deadline and body cancellation without a 35-second test.
  const preload = `
    const timeout = AbortSignal.timeout;
    AbortSignal.timeout = (milliseconds) => {
      if (milliseconds < 35_000) throw new RangeError("MCP's transport deadline must be at least 35 seconds");
      return timeout.call(AbortSignal, 1_000);
    };
  `;
  const outcome = await run(fixture.origin, [initialize, notification, slow, next], {
    NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(preload)}`,
  });
  assert.equal(outcome.code, 0);
  assert.equal(outcome.responses[1].jsonrpc, "2.0");
  assert.equal(outcome.responses[1].id, slow.id);
  assert.equal(outcome.responses[1].error.code, -32000);
  assert.equal(outcome.responses[1].error.data.category, "timeout");
  assert.deepEqual(outcome.responses[2], { jsonrpc: "2.0", id: next.id, result: tools });
  assert.deepEqual(fixture.requests.map((request) => request.method), [
    "initialize", "notifications/initialized", "tools/call", "tools/list",
  ]);
});

test("a 429 or 503 answers only the refused request, carries Retry-After and keeps the session", { timeout: 10_000 }, async (t) => {
  const future = new Date(Date.now() + 120_000).toUTCString();
  const past = new Date(Date.now() - 60_000).toUTCString();
  const cases = [
    { id: "429-seconds", status: 429, header: "7", retryAfter: 7 },
    { id: "429-whitespace", status: 429, header: "  0  ", retryAfter: 0 },
    { id: "503-date", status: 503, header: future, range: [100, 120] },
    { id: "503-past", status: 503, header: past, retryAfter: 0 },
    { id: "429-capped", status: 429, header: "99999999999999999999", retryAfter: 86_400 },
    { id: "503-invalid", status: 503, header: "soon" },
    { id: "429-negative", status: 429, header: "-5" },
    { id: "503-absent", status: 503 },
  ];
  const fixture = await server(t, (body, response) => {
    const refused = cases.find((item) => item.id === body.id);
    if (!refused) return json(response, { jsonrpc: "2.0", id: body.id, result: { tools: [] } });
    response.writeHead(refused.status, {
      "content-type": "application/problem+json",
      ...(refused.header !== undefined ? { "Retry-After": refused.header } : {}),
    });
    return response.end("private-upstream-canary");
  });
  const refusedCalls = cases.map((item) => ({ ...call, id: item.id }));
  const after = { jsonrpc: "2.0", id: "after", method: "tools/list" };
  const outcome = await run(fixture.origin, [initialize, notification, ...refusedCalls, after]);
  assert.equal(outcome.code, 0, "a transient refusal is not fatal");
  assert.equal(outcome.stderr, "");
  cases.forEach((item, index) => {
    const response = outcome.responses[index + 1];
    assert.equal(response.jsonrpc, "2.0");
    assert.equal(response.id, item.id);
    assert.equal(response.error.code, -32000);
    assert.equal(response.error.data.category, "http");
    assert.equal(response.error.data.http_status, item.status);
    if ("retryAfter" in item) {
      assert.equal(response.error.data.retry_after, item.retryAfter, item.id);
    } else if (item.range) {
      assert.ok(response.error.data.retry_after >= item.range[0] &&
        response.error.data.retry_after <= item.range[1],
      `${item.id}: ${response.error.data.retry_after}`);
    } else {
      assert.ok(!("retry_after" in response.error.data), item.id);
    }
  });
  assert.deepEqual(outcome.responses.at(-1), { jsonrpc: "2.0", id: "after", result: { tools: [] } });
  assert.deepEqual(fixture.requests.map((request) => request.id ?? request.method),
    ["init", "notifications/initialized", ...cases.map((item) => item.id), "after"]);
  assert.ok(!JSON.stringify(outcome).includes("private-upstream-canary"));
});

test("a throttled notification still exits the bridge", async (t) => {
  const fixture = await server(t, (_body, response) => {
    response.writeHead(429, { "content-type": "application/problem+json", "Retry-After": "5" });
    return response.end("private-upstream-canary");
  });
  const cancelled = { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "probe" } };
  const outcome = await run(fixture.origin, [initialize, notification, cancelled, call]);
  assert.equal(outcome.code, 1);
  assert.deepEqual(outcome.responses.map((response) => response.id), ["init"]);
  assert.equal(outcome.stderr, "Proofline MCP http failure (HTTP 429).\n");
  assert.deepEqual(fixture.requests.map((request) => request.method),
    ["initialize", "notifications/initialized", "notifications/cancelled"]);
  assert.ok(!JSON.stringify(outcome).includes("private-upstream-canary"));
});
