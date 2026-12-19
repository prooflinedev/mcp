import { once } from "node:events";

export const PROTOCOL = "2025-11-25";
const REQUEST_LIMIT = 8192;
const RESPONSE_LIMIT = 8 * 1024 * 1024;
const REQUEST_TIMEOUT = 35_000;
// The server declares these refusals transient and unprocessed: answer the one request, keep the session.
const TRANSIENT_STATUSES = new Set([429, 503]);
const RETRY_AFTER_LIMIT = 86_400;
const TRANSPORT_TIMEOUTS = new Set(["UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "ETIMEDOUT"]);
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const identity = (value) => typeof value === "string" || Number.isSafeInteger(value);

class BridgeError extends Error {
  constructor(category, code = -32000, status, retryAfter) {
    super(`Proofline MCP ${category} failure${status ? ` (HTTP ${status})` : ""}.`);
    this.category = category;
    this.code = code;
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

/** Whole seconds from a Retry-After header (delta-seconds or HTTP-date), or undefined when absent or invalid. */
export function retryAfterSeconds(value, now = Date.now()) {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  let seconds;
  if (/^\d+$/u.test(text)) seconds = Number(text);
  else if (/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/u.test(text)) {
    const at = Date.parse(text);
    if (Number.isNaN(at)) return undefined;
    seconds = Math.max(0, Math.ceil((at - now) / 1000));
  } else return undefined;
  return Number.isSafeInteger(seconds) ? Math.min(seconds, RETRY_AFTER_LIMIT) : undefined;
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

async function post(frame, config, protocol, notification) {
  let response;
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT);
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
      throw new BridgeError("http", -32000, response.status,
        TRANSIENT_STATUSES.has(response.status) ? retryAfterSeconds(response.headers.get("retry-after")) : undefined);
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
    if (notification) return;
    try {
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    } catch { throw new BridgeError("response"); }
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    if (signal.aborted || TRANSPORT_TIMEOUTS.has(error.cause?.code ?? error.code)) {
      throw new BridgeError("timeout");
    }
    throw new BridgeError("transport");
  }
}

function failure(error, id) {
  return { jsonrpc: "2.0", id, error: {
    code: error.code, message: error.message,
    data: { category: error.category, ...(error.status ? { http_status: error.status } : {}),
      ...(error.retryAfter !== undefined ? { retry_after: error.retryAfter } : {}) },
  } };
}

/** Serial, bounded bridge for Proofline's stateless JSON MCP endpoint. Never retries; a timeout, 429 or 503
 * answers only the request it hit, so the agent decides when to try again. */
export async function bridge(input, output, diagnostic, config) {
  let protocol;
  let ready = false;
  let id = null;
  let notification = false;
  try {
    for await (const frame of frames(input)) {
      let request;
      try {
        request = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(frame));
      } catch { throw new BridgeError("jsonrpc", -32700); }
      if (!object(request) || request.jsonrpc !== "2.0" || typeof request.method !== "string" ||
          !request.method || "result" in request || "error" in request ||
          ("id" in request && !identity(request.id)) ||
          ("params" in request && !object(request.params) && !Array.isArray(request.params))) {
        throw new BridgeError("jsonrpc", -32600);
      }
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
      let response;
      try {
        response = await post(frame, config, protocol, notification);
      } catch (error) {
        if (notification || !(error instanceof BridgeError) ||
            !(error.category === "timeout" || (error.category === "http" && TRANSIENT_STATUSES.has(error.status)))) {
          throw error;
        }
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
  }
}
