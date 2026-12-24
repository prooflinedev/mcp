import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

const binary = process.env.PROOFLINE_MCP_TEST_BIN ?? fileURLToPath(new URL("../src/cli.js", import.meta.url));
const { bridge } = await import(pathToFileURL(join(dirname(binary), "bridge.js")));
const token = "test-token-never-print";
const protocol = "2025-11-25";
const initialize = { jsonrpc: "2.0", id: "init", method: "initialize", params: {
  protocolVersion: protocol, capabilities: {}, clientInfo: { name: "test-agent", version: "1" },
} };
const notification = { jsonrpc: "2.0", method: "notifications/initialized" };
const call = { jsonrpc: "2.0", id: 7, method: "tools/call", params: {
  name: "request_reverification", arguments: { review_id: "review", commit_sha: "a".repeat(40), finding_ids: ["finding"] },
} };
const json = (response, value) => { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify(value)); };

async function server(t, responder, options = {}) {
  const requests = [];
  const http = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    assert.equal(request.url, "/mcp");
    assert.equal(request.headers.authorization, `Bearer ${token}`);
    assert.equal(request.headers.origin, origin);
    if (body.method === "initialize") {
      assert.equal(request.headers["mcp-protocol-version"], undefined);
      if (options.onInitialize) return options.onInitialize(body, response, request);
      return json(response, { jsonrpc: "2.0", id: body.id, result: { protocolVersion: protocol, capabilities: { tools: {} } } });
    }
    assert.equal(request.headers["mcp-protocol-version"], protocol);
    if (body.method === "notifications/initialized") { response.writeHead(202); return response.end(); }
    responder(body, response, request);
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const origin = `http://127.0.0.1:${http.address().port}`;
  t.after(() => { http.closeAllConnections(); http.close(); });
  return { origin, requests };
}

function start(origin, env = {}) {
  const child = spawn(process.execPath, [binary], {
    env: { ...process.env, PROOFLINE_TOKEN: token, PROOFLINE_BASE_URL: origin, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "", stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.stdin.on("error", () => {});
  const send = (message) => child.stdin.write(typeof message === "string" ? message : `${JSON.stringify(message)}\n`);
  const finish = async () => {
    const [code] = await once(child, "close");
    assert.ok(!stdout.includes(token) && !stderr.includes(token));
    return { code, stderr, responses: stdout.trim() ? stdout.trim().split("\n").map(JSON.parse) : [] };
  };
  return { child, send, finish };
}

async function run(origin, messages, env = {}) {
  const session = start(origin, env);
  session.child.stdin.end(typeof messages === "string" ? messages : messages.map((message) => JSON.stringify(message) + "\n").join(""));
  return session.finish();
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
  for (const mode of ["503", "302", "wrong-id", "sse", "session", "oversize"]) {
    await t.test(mode, async (t) => {
      const fixture = await server(t, (body, response) => {
        if (mode === "503" || mode === "302") {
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
      assert.equal(fixture.requests.length, 3);
      assert.ok(!JSON.stringify(outcome).includes("private-upstream-canary"));
    });
  }
});

test("invalid frames and lifecycle never reach the server", async (t) => {
  const fixture = await server(t, () => assert.fail("unexpected request"));
  for (const input of ["{\n", " ".repeat(8193) + "\n", JSON.stringify(initialize), "[]\n"]) {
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

test("notifications/cancelled aborts an in-flight request without emitting a response", { timeout: 5_000 }, async (t) => {
  const tools = { tools: [] };
  const started = Promise.withResolvers();
  const aborted = Promise.withResolvers();
  const fixture = await server(t, (body, response) => {
    if (body.method === "tools/call") {
      started.resolve();
      response.on("close", () => { if (!response.writableEnded) aborted.resolve(); });
      return;
    }
    json(response, { jsonrpc: "2.0", id: body.id, result: tools });
  });
  const session = start(fixture.origin);
  session.send(initialize);
  session.send(notification);
  session.send(call);
  await started.promise;
  session.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: call.id, reason: "user aborted" } });
  session.send({ jsonrpc: "2.0", id: 8, method: "tools/list" });
  session.child.stdin.end();
  await aborted.promise;
  const outcome = await session.finish();
  assert.equal(outcome.code, 0);
  assert.equal(outcome.stderr, "");
  assert.equal(outcome.responses.length, 2);
  assert.equal(outcome.responses[0].id, "init");
  assert.deepEqual(outcome.responses[1], { jsonrpc: "2.0", id: 8, result: tools });
  assert.deepEqual(fixture.requests.map((request) => request.method), [
    "initialize", "notifications/initialized", "tools/call", "tools/list",
  ]);
});

test("notifications/cancelled enforces strict requestId type matching and ignores late cancellations", { timeout: 5_000 }, async (t) => {
  const tools = { tools: [] };
  const result = { content: [{ type: "text", text: "ok" }] };
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let aborted = false;
  const fixture = await server(t, async (body, response) => {
    if (body.method === "tools/call") {
      started.resolve();
      response.on("close", () => { if (!response.writableEnded) aborted = true; });
      await release.promise;
      return json(response, { jsonrpc: "2.0", id: body.id, result });
    }
    json(response, { jsonrpc: "2.0", id: body.id, result: tools });
  });
  const session = start(fixture.origin);
  let callDone = Promise.withResolvers();
  let seen = "";
  session.child.stdout.on("data", (chunk) => {
    seen += chunk;
    if (seen.includes(`"id":${call.id}`)) callDone.resolve();
  });
  session.send(initialize);
  session.send(notification);
  session.send(call);
  await started.promise;
  // String "7" must not cancel numeric id 7; malformed params must also be ignored locally.
  session.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: String(call.id) } });
  session.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: {} });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(aborted, false);
  release.resolve();
  await callDone.promise;
  // Late cancellation after completion must be ignored locally and never reach the server.
  session.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: call.id } });
  session.send({ jsonrpc: "2.0", id: 8, method: "tools/list" });
  session.child.stdin.end();
  const outcome = await session.finish();
  assert.equal(outcome.code, 0);
  assert.equal(outcome.stderr, "");
  assert.equal(outcome.responses.length, 3);
  assert.deepEqual(outcome.responses[1], { jsonrpc: "2.0", id: call.id, result });
  assert.deepEqual(outcome.responses[2], { jsonrpc: "2.0", id: 8, result: tools });
  assert.deepEqual(fixture.requests.map((request) => request.method), [
    "initialize", "notifications/initialized", "tools/call", "tools/list",
  ]);
});

test("notifications/cancelled does not cancel initialize", { timeout: 5_000 }, async (t) => {
  const tools = { tools: [] };
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let aborted = false;
  const fixture = await server(t, (body, response) => json(response, { jsonrpc: "2.0", id: body.id, result: tools }), {
    onInitialize: async (body, response) => {
      started.resolve();
      response.on("close", () => { if (!response.writableEnded) aborted = true; });
      await release.promise;
      json(response, { jsonrpc: "2.0", id: body.id, result: { protocolVersion: protocol, capabilities: { tools: {} } } });
    },
  });
  const session = start(fixture.origin);
  session.send(initialize);
  await started.promise;
  session.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: initialize.id } });
  session.send(notification);
  session.send({ jsonrpc: "2.0", id: 3, method: "tools/list" });
  session.child.stdin.end();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(aborted, false);
  release.resolve();
  const outcome = await session.finish();
  assert.equal(outcome.code, 0);
  assert.equal(outcome.stderr, "");
  assert.equal(outcome.responses.length, 2);
  assert.equal(outcome.responses[0].id, initialize.id);
  assert.deepEqual(outcome.responses[1], { jsonrpc: "2.0", id: 3, result: tools });
  assert.deepEqual(fixture.requests.map((request) => request.method), [
    "initialize", "notifications/initialized", "tools/list",
  ]);
});

test("queued invalid frames fail only after the in-flight response is sent", { timeout: 5_000 }, async (t) => {
  for (const [name, badFrame, code, category] of [
    ["invalid json", "{\n", -32700, "jsonrpc"],
    ["oversize frame", `${" ".repeat(8193)}\n`, -32600, "input"],
  ]) {
    await t.test(name, async (t) => {
      const result = { content: [{ type: "text", text: "ok" }] };
      const started = Promise.withResolvers();
      const release = Promise.withResolvers();
      const fixture = await server(t, async (body, response) => {
        started.resolve();
        await release.promise;
        json(response, { jsonrpc: "2.0", id: body.id, result });
      });
      const session = start(fixture.origin);
      session.send(initialize);
      session.send(notification);
      session.send(call);
      await started.promise;
      session.send(badFrame);
      session.child.stdin.end();
      await new Promise((resolve) => setTimeout(resolve, 30));
      release.resolve();
      const outcome = await session.finish();
      assert.equal(outcome.code, 1);
      assert.equal(outcome.responses.length, 3);
      assert.deepEqual(outcome.responses[1], { jsonrpc: "2.0", id: call.id, result });
      assert.equal(outcome.responses[2].id, null);
      assert.equal(outcome.responses[2].error.code, code);
      assert.equal(outcome.responses[2].error.data.category, category);
    });
  }
});

test("a frame arriving while stdout is paused on drain is never dropped", { timeout: 5_000 }, async (t) => {
  const tools = { tools: [] };
  const result = { content: [{ type: "text", text: "ok" }] };
  const fixture = await server(t, (body, response) => json(response, {
    jsonrpc: "2.0", id: body.id, result: body.method === "tools/list" ? tools : result,
  }));
  const input = new PassThrough();
  const output = new EventEmitter();
  const paused = Promise.withResolvers();
  let stdout = "", stderr = "";
  output.write = (chunk) => {
    stdout += chunk;
    if (chunk.includes(`"id":${call.id}`)) {
      paused.resolve();
      return false;
    }
    return true;
  };
  const diagnostic = { write(chunk) { stderr += chunk; } };
  const done = bridge(input, output, diagnostic, { token, origin: fixture.origin });
  input.write(`${JSON.stringify(initialize)}\n${JSON.stringify(notification)}\n${JSON.stringify(call)}\n`);
  await paused.promise;
  // Write the next request while send() is suspended on drain and pending iterator.next() resolves.
  input.end(`${JSON.stringify({ jsonrpc: "2.0", id: 8, method: "tools/list" })}\n`);
  await new Promise((resolve) => setTimeout(resolve, 20));
  output.emit("drain");
  const code = await done;
  const responses = stdout.trim() ? stdout.trim().split("\n").map(JSON.parse) : [];
  assert.equal(code, 0);
  assert.equal(stderr, "");
  assert.equal(responses.length, 3);
  assert.deepEqual(responses[1], { jsonrpc: "2.0", id: call.id, result });
  assert.deepEqual(responses[2], { jsonrpc: "2.0", id: 8, result: tools });
  assert.deepEqual(fixture.requests.map((request) => request.method), [
    "initialize", "notifications/initialized", "tools/call", "tools/list",
  ]);
});

const cancelled = (requestId) => ({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } });
const lines = (...messages) => messages.map((message) => `${JSON.stringify(message)}\n`).join("");

/** Runs the bridge in process against a stubbed fetch, for tests that need exact timing. */
function embedded(t, onCall) {
  const input = new PassThrough();
  const session = { input, stdout: "", stderr: "", requests: [] };
  const reply = (id, result = {}) => new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    headers: { "content-type": "application/json" },
  });
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    const body = JSON.parse(options.body.toString());
    session.requests.push(body.id ?? body.method);
    if (body.method === "initialize") return reply(body.id, { protocolVersion: protocol });
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    return onCall(body, options, reply);
  });
  session.done = bridge(input, { write(chunk) { session.stdout += chunk; return true; } },
    { write(chunk) { session.stderr += chunk; } }, { token, origin: "http://127.0.0.1" });
  session.ids = () => session.stdout.trim().split("\n").map((line) => JSON.parse(line).id);
  return session;
}

test("notifications/cancelled reaches the active request behind pipelined frames", { timeout: 5_000 }, async (t) => {
  const started = Promise.withResolvers();
  const aborted = Promise.withResolvers();
  const fixture = await server(t, (body, response) => {
    if (body.id === call.id) {
      started.resolve();
      response.on("close", () => { if (!response.writableEnded) aborted.resolve(); });
      return;
    }
    json(response, { jsonrpc: "2.0", id: body.id, result: {} });
  });
  const session = start(fixture.origin);
  session.send(lines(initialize, notification, call));
  await started.promise;
  session.send(lines({ ...call, id: 8 }, { ...call, id: 9 }, cancelled(call.id)));
  await aborted.promise;
  session.child.stdin.end();
  const outcome = await session.finish();
  assert.equal(outcome.code, 0);
  assert.deepEqual(outcome.responses.map((response) => response.id), ["init", 8, 9]);
});

test("cancelling a waiting request drops it before it reaches the server", { timeout: 5_000 }, async (t) => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const session = embedded(t, async (body, _options, reply) => {
    if (body.id === call.id) { started.resolve(); await release.promise; }
    return reply(body.id);
  });
  session.input.write(lines(initialize, notification, call, { ...call, id: 8 }, cancelled("8"), cancelled(8), { ...call, id: 9 }));
  session.input.end();
  await started.promise;
  await new Promise((resolve) => setTimeout(resolve, 20));
  release.resolve();
  assert.equal(await session.done, 0);
  assert.deepEqual(session.requests, ["init", "notifications/initialized", call.id, 9]);
  assert.deepEqual(session.ids(), ["init", call.id, 9]);
});

test("more pipelined requests than the queue holds are all answered in order", { timeout: 5_000 }, async (t) => {
  const session = embedded(t, (body, _options, reply) => reply(body.id));
  const ids = Array.from({ length: 200 }, (_, index) => index);
  session.input.end(lines(initialize, notification, ...ids.map((id) => ({ ...call, id }))));
  assert.equal(await session.done, 0);
  assert.deepEqual(session.ids(), ["init", ...ids]);
});

test("a cancellation read as the response completes still suppresses it", { timeout: 20_000 }, async (t) => {
  let accepted = 0;
  // Finish the body at every nearby tick so that some runs land between the
  // response completing and the bridge consuming it.
  for (let ticks = 0; ticks < 5; ticks += 1) {
    for (let turns = 0; turns < 20; turns += 1) {
      const settled = Promise.withResolvers();
      let signal;
      const session = embedded(t, (body, options) => {
        signal = options.signal;
        return { status: 200, headers: new Headers({ "content-type": "application/json" }), body: {
          async *[Symbol.asyncIterator]() {
            yield Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }));
            session.input.write(lines(cancelled(body.id)));
            for (let i = 0; i < ticks; i += 1) await new Promise((resolve) => process.nextTick(resolve));
            for (let i = 0; i < turns; i += 1) await null;
            settled.resolve();
          },
        } };
      });
      session.input.write(lines(initialize, notification, call));
      await settled.promise;
      await new Promise((resolve) => setImmediate(resolve));
      session.input.end();
      assert.equal(await session.done, 0);
      if (signal.aborted) {
        accepted += 1;
        assert.deepEqual(session.ids(), ["init"], `answered after cancellation (${ticks} ticks, ${turns} turns)`);
      }
      t.mock.restoreAll();
    }
  }
  assert.ok(accepted > 0, "no run accepted the cancellation");
});

test("unmatched cancellations do not accumulate while a request is in flight", { timeout: 20_000 }, async (t) => {
  setFlagsFromString("--expose-gc");
  const collect = runInNewContext("gc");
  const heap = () => { collect(); return process.memoryUsage().heapUsed; };
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const session = embedded(t, async (body, _options, reply) => {
    started.resolve();
    await release.promise;
    return reply(body.id);
  });
  session.input.write(lines(initialize, notification, call));
  await started.promise;
  const block = lines(cancelled("unknown")).repeat(1_000);
  const before = heap();
  for (let sent = 0; sent < 40; sent += 1) {
    if (!session.input.write(block)) await once(session.input, "drain");
  }
  await new Promise((resolve) => setImmediate(resolve));
  const retained = heap() - before;
  release.resolve();
  session.input.end();
  assert.equal(await session.done, 0);
  assert.ok(retained < 4 * 1024 * 1024, `retained ${retained} bytes after 40,000 notices`);
});

test("a fatal error releases input that the client keeps open", { timeout: 5_000 }, async (t) => {
  for (const [name, frame] of [["parse error", "{\n"], ["transport error with a pending read", lines(call)]]) {
    await t.test(name, async (t) => {
      const session = embedded(t, async () => { throw new TypeError("fetch failed"); });
      session.input.write(lines(initialize, notification) + frame);
      assert.equal(await session.done, 1);
      assert.equal(session.input.destroyed, true);
    });
  }
});
