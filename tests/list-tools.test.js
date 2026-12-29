import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";

const binary = process.env.PROOFLINE_MCP_TEST_BIN ?? fileURLToPath(new URL("../src/cli.js", import.meta.url));
const token = "test-token-never-print";
const protocol = "2025-11-25";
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
    if (body.method === "initialize") {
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

async function listTools(origin, args = ["--list-tools"], env = {}) {
  const child = spawn(process.execPath, [binary, ...args], {
    env: { ...process.env, PROOFLINE_TOKEN: token, PROOFLINE_BASE_URL: origin, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "", stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  child.stdin.end();
  const [code] = await once(child, "close");
  assert.ok(!stdout.includes(token) && !stderr.includes(token));
  return { code, stderr, lines: stdout.trim() ? stdout.trim().split("\n") : [] };
}

test("--list-tools prints one line per tool after the normal handshake", async (t) => {
  const tools = { tools: [
    { name: "request_review", description: "Request a review for a pull request.\nMore detail on the next line.", inputSchema: { type: "object" } },
    { name: "get_review" },
    { name: "ask_codebase", description: "Ask a question " + "about the codebase ".repeat(10).trim() },
  ] };
  const fixture = await server(t, (body, response) => json(response, { jsonrpc: "2.0", id: body.id, result: tools }));
  const outcome = await listTools(fixture.origin);
  assert.equal(outcome.code, 0);
  assert.equal(outcome.stderr, "");
  assert.deepEqual(outcome.lines.slice(0, 2), [
    "request_review: Request a review for a pull request. More detail on the next line.",
    "get_review",
  ]);
  assert.ok(outcome.lines[2].startsWith("ask_codebase: Ask a question"));
  assert.ok(outcome.lines[2].length <= "ask_codebase: ".length + 100);
  assert.ok(outcome.lines[2].endsWith("…"));
  assert.deepEqual(fixture.requests.map((request) => request.method), [
    "initialize", "notifications/initialized", "tools/list",
  ]);
});

test("--list-tools prints a clear message when the token has no tools", async (t) => {
  const fixture = await server(t, (body, response) => json(response, { jsonrpc: "2.0", id: body.id, result: { tools: [] } }));
  const outcome = await listTools(fixture.origin);
  assert.equal(outcome.code, 0);
  assert.deepEqual(outcome.lines, ["No tools are available to this token."]);
});

test("--list-tools fails safely on configuration, HTTP and catalog errors", async (t) => {
  const fixture = await server(t, (body, response) => {
    assert.equal(body.id, "list-tools");
    json(response, { jsonrpc: "2.0", id: body.id, result: { tools: "not-a-list", secret: "private-upstream-canary" } });
  });
  const malformed = await listTools(fixture.origin);
  assert.equal(malformed.code, 1);
  assert.deepEqual(malformed.lines, []);
  assert.match(malformed.stderr, /response failure/);
  assert.ok(!malformed.stderr.includes("private-upstream-canary"));

  const missing = await listTools(fixture.origin, ["--list-tools"], { PROOFLINE_TOKEN: "" });
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /set PROOFLINE_TOKEN/);

  const refusing = await server(t, (_body, response) => {
    response.writeHead(401, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "private-upstream-canary" }));
  });
  const denied = await listTools(refusing.origin);
  assert.equal(denied.code, 1);
  assert.match(denied.stderr, /HTTP 401/);
  assert.ok(!denied.stderr.includes("private-upstream-canary"));

  const unknown = await listTools(fixture.origin, ["--list-tools", "extra"]);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /Unknown arguments/);
});
