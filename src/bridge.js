import { once } from "node:events";

export const PROTOCOL = "2025-11-25";
const REQUEST_LIMIT = 8192;
const QUEUE_LIMIT = 64;
const RESPONSE_LIMIT = 8 * 1024 * 1024;
const REQUEST_TIMEOUT = 35_000;
const TRANSPORT_TIMEOUTS = new Set(["UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "ETIMEDOUT"]);
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const identity = (value) => typeof value === "string" || Number.isSafeInteger(value);

class BridgeError extends Error {
  constructor(category, code = -32000, status) {
    super(`Proofline MCP ${category} failure${status ? ` (HTTP ${status})` : ""}.`);
    this.category = category;
    this.code = code;
    this.status = status;
  }
}

export function configuration(env) {
  const token = env.PROOFLINE_TOKEN;
  if (!token || /[\s\x00-\x1f\x7f]/u.test(token)) {
    throw new BridgeError("configuration: set PROOFLINE_TOKEN");
  }
  const raw = env.PROOFLINE_BASE_URL ?? "https://proofline.sh";
  let origin;
  try { origin = new URL(raw); } catch { throw new BridgeError("configuration: invalid origin"); }
  if (raw !== raw.trim() || origin.username || origin.password || origin.search || origin.hash ||
      origin.pathname !== "/" ||
      !(origin.protocol === "https:" || (origin.protocol === "http:" &&
        ["127.0.0.1", "[::1]"].includes(origin.hostname)))) {
    throw new BridgeError("configuration: require an HTTPS origin or loopback IP");
  }
  return { token, origin: origin.origin };
}

async function* frames(input) {
  let pending = Buffer.alloc(0);
  for await (const chunk of input) {
    let bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    while (bytes.length) {
      const newline = bytes.indexOf(10);
      const end = newline === -1 ? bytes.length : newline;
      if (pending.length + end > REQUEST_LIMIT) throw new BridgeError("input", -32600);
      pending = Buffer.concat([pending, bytes.subarray(0, end)]);
      if (newline === -1) break;
      yield pending;
      pending = Buffer.alloc(0);
      bytes = bytes.subarray(newline + 1);
    }
  }
  if (pending.length) throw new BridgeError("input", -32600);
}

async function send(output, message) {
  if (!output.write(`${JSON.stringify(message)}\n`)) await once(output, "drain");
}

async function post(frame, config, protocol, notification, cancelSignal) {
  let response;
  const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT);
  const signal = cancelSignal ? AbortSignal.any([timeoutSignal, cancelSignal]) : timeoutSignal;
  try {
    response = await fetch(`${config.origin}/mcp`, {
      method: "POST",
      redirect: "manual",
      signal,
      headers: {
        Authorization: `Bearer ${config.token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Origin: config.origin,
        ...(protocol ? { "MCP-Protocol-Version": protocol } : {}),
      },
      body: frame,
    });
    if (response.status !== (notification ? 202 : 200)) {
      await response.body?.cancel();
      throw new BridgeError("http", -32000, response.status);
    }
    if (response.headers.has("mcp-session-id") || (!notification &&
        response.headers.get("content-type")?.split(";")[0].trim() !== "application/json")) {
      await response.body?.cancel();
      throw new BridgeError("transport");
    }
    const chunks = [];
    let size = 0;
    if (response.body) {
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > (notification ? 0 : RESPONSE_LIMIT)) throw new BridgeError("response");
        chunks.push(chunk);
      }
    }
    if (cancelSignal?.aborted) throw new BridgeError("cancelled");
    if (notification) return;
    try {
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    } catch { throw new BridgeError("response"); }
  } catch (error) {
    if (cancelSignal?.aborted) throw new BridgeError("cancelled");
    if (error instanceof BridgeError) throw error;
    if (timeoutSignal.aborted || TRANSPORT_TIMEOUTS.has(error.cause?.code ?? error.code)) {
      throw new BridgeError("timeout");
    }
    throw new BridgeError("transport");
  }
}

function parse(frame) {
  let message;
  try {
    message = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(frame));
  } catch { throw new BridgeError("jsonrpc", -32700); }
  if (!object(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string" ||
      !message.method || "result" in message || "error" in message ||
      ("id" in message && !identity(message.id)) ||
      ("params" in message && !object(message.params) && !Array.isArray(message.params))) {
    throw new BridgeError("jsonrpc", -32600);
  }
  return message;
}

function cancellation(frame) {
  let message;
  try { message = parse(frame); } catch { return null; }
  if ("id" in message || message.method !== "notifications/cancelled") return null;
  return { requestId: object(message.params) && identity(message.params.requestId) ? message.params.requestId : null };
}

/** Drops a request that was cancelled before it was forwarded. */
function withdraw(queue, requestId) {
  const index = queue.findIndex((item) => {
    if (item.status !== "value") return false;
    try {
      const message = parse(item.value);
      return "id" in message && message.id === requestId && message.method !== "initialize";
    } catch { return false; }
  });
  if (index !== -1) queue.splice(index, 1);
}

function failure(error, id) {
  return { jsonrpc: "2.0", id, error: {
    code: error.code, message: error.message,
    data: { category: error.category, ...(error.status ? { http_status: error.status } : {}) },
  } };
}

/** Serial, bounded bridge for Proofline's stateless JSON MCP endpoint. Never retries. */
export async function bridge(input, output, diagnostic, config) {
  let protocol;
  let ready = false;
  let id = null;
  let notification = false;
  const iterator = frames(input);
  let pending = null;
  const queue = [];
  let ended = false;
  const peek = () => {
    if (!pending) {
      pending = iterator.next().then(
        (result) => (result.done ? { status: "done" } : { status: "value", value: result.value }),
        (error) => ({ status: "error", error }),
      );
    }
    return pending;
  };
  try {
    while (true) {
      let item;
      if (queue.length) {
        item = queue.shift();
      } else if (ended) {
        break;
      } else {
        item = await peek();
        pending = null;
      }
      if (item.status === "done") break;
      if (item.status === "error") throw item.error;
      const frame = item.value;
      const request = parse(frame);
      notification = !("id" in request);
      id = notification ? null : request.id;
      const initializing = request.method === "initialize";
      const initialized = request.method === "notifications/initialized";
      if (initializing ? protocol || notification :
          initialized ? !protocol || ready || !notification :
          !ready && !(protocol && request.method === "ping" && !notification)) {
        // A client may probe before the handshake, as Claude Code does with
        // `server/discover`. Refuse that message and keep the session. MCP
        // allows `ping` at any time, but the server refuses requests without
        // a negotiated version, so an early ping is answered here.
        if (!notification) {
          await send(output, !protocol && request.method === "ping" ?
            { jsonrpc: "2.0", id, result: {} } : failure(new BridgeError("lifecycle"), id));
        }
        id = null;
        notification = false;
        continue;
      }
      if (notification && request.method === "notifications/cancelled") {
        id = null;
        notification = false;
        continue;
      }
      let response;
      try {
        if (ready && !notification && !initializing) {
          const cancel = new AbortController();
          let outcome = null;
          let wake;
          // One reaction for the whole request: racing `settled` per frame
          // would retain a reaction per frame until the request finishes.
          const settled = post(frame, config, protocol, notification, cancel.signal).then(
            (value) => { outcome = { ok: true, value }; wake?.(null); },
            (error) => { outcome = { ok: false, error }; wake?.(null); },
          );
          while (!outcome && !ended && !cancel.signal.aborted && queue.length < QUEUE_LIMIT) {
            const next = await new Promise((resolve) => {
              wake = resolve;
              peek().then(resolve);
            });
            if (!next) break;
            pending = null;
            if (next.status === "done") {
              ended = true;
              break;
            }
            const cancelNotice = next.status === "value" ? cancellation(next.value) : null;
            if (!cancelNotice) queue.push(next);
            else if (cancelNotice.requestId === id) cancel.abort();
            else if (cancelNotice.requestId !== null) withdraw(queue, cancelNotice.requestId);
          }
          await settled;
          // The response may have completed just before the notice was read.
          if (cancel.signal.aborted) throw new BridgeError("cancelled");
          if (!outcome.ok) throw outcome.error;
          response = outcome.value;
        } else {
          response = await post(frame, config, protocol, notification);
        }
      } catch (error) {
        if (!notification && error instanceof BridgeError && error.category === "cancelled") {
          id = null;
          notification = false;
          continue;
        }
        if (notification || !(error instanceof BridgeError) || error.category !== "timeout") throw error;
        await send(output, failure(error, id));
        id = null;
        continue;
      }
      if (!notification) {
        if (!object(response) || response.jsonrpc !== "2.0" || response.id !== id ||
            ("result" in response) === ("error" in response) ||
            ("result" in response && !object(response.result)) ||
            ("error" in response && (!object(response.error) || !Number.isInteger(response.error.code) ||
              typeof response.error.message !== "string"))) {
          throw new BridgeError("response");
        }
        if (initializing && "result" in response) {
          if (response.result.protocolVersion !== PROTOCOL) throw new BridgeError("lifecycle");
          protocol = PROTOCOL;
        }
        await send(output, response);
      }
      if (initialized) ready = true;
      id = null;
      notification = false;
    }
    return 0;
  } catch (error) {
    const safe = error instanceof BridgeError ? error : new BridgeError("transport");
    if (!notification) {
      try {
        await send(output, failure(safe, id));
      } catch { /* A closed output cannot receive the failure. */ }
    }
    diagnostic.write(`${safe.message}\n`);
    return 1;
  } finally {
    // Destroy first: iterator.return() waits behind a pending read, which would
    // never finish while the client keeps stdin open.
    input.destroy();
    await iterator.return();
  }
}
