// Sends one request of src/requests.js to the Relay over HTTPS and reads its JSON answer.

import { REQUESTS } from "./requests.js";

export const TIMEOUT_MS = 30_000;

/**
 * An error answer from the Relay: its status, its `code`, and any fields beside the code. An answer
 * that is not 2xx and carries no `error` object gets the code null. `retryAfter` is the
 * `Retry-After` header of a 429, in seconds, or null.
 */
export class RelayError extends Error {
  constructor(status, error, retryAfter = null) {
    super(RelayError.describe(status, error, retryAfter));
    this.status = status;
    this.code = error.code;
    this.fields = error;
    this.retryAfter = retryAfter;
  }

  static describe(status, error, retryAfter) {
    if (error.code === null) return `the relay answered ${status} with no error code`;
    if (error.code === "version_mismatch") return `the relay says this Game is pinned ${error.gameV}, not the pin this client sent; update the client`;
    if (error.code === "unsupported_version") return `the relay does not serve this protocol (it serves majors ${error.majors?.join(", ")})`;
    const wait = retryAfter === null ? "" : `; try again in ${retryAfter} s`;
    return `${status} ${error.code}${wait}`;
  }
}

// HTTPS only (protocol.md "Conventions"), except a local `wrangler dev` or a test relay.
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function checkBase(base) {
  const url = new URL(base);
  if (url.protocol === "https:") return;
  if (url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname)) return;
  throw new Error(`the relay must be https:// (or http://localhost), not ${base}`);
}

const retryAfterOf = (res) => {
  const value = res.headers.get("retry-after");
  return value !== null && /^\d+$/.test(value) ? Number(value) : null;
};

/**
 * Sends [req] to the Relay at [base] and returns the answer's status and body. An answer with an
 * `error` object, or any answer that is not 2xx, throws a RelayError. A redirect is refused, never
 * followed: it could take the request to a path this client never sends. [fetchImpl] is the global
 * fetch unless a test passes its own.
 */
export async function send(base, req, fetchImpl = fetch, timeoutMs = TIMEOUT_MS) {
  const known = Object.values(REQUESTS).some((r) => r.method === req.method && r.path === req.path);
  if (!known) throw new Error(`not a v3 request: ${req.method} ${req.path}`);
  const url = new URL(req.path, base);
  const init = { method: req.method, headers: { ...req.headers }, redirect: "error", signal: AbortSignal.timeout(timeoutMs) };
  if (req.body !== null) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(req.body);
  }
  let res, text;
  try {
    res = await fetchImpl(url.href, init);
    text = await res.text();
  } catch (error) {
    throw unreachable(error, req, timeoutMs);
  }
  let body = null;
  if (text !== "") {
    try {
      body = JSON.parse(text);
    } catch {
      if (!res.ok) throw new RelayError(res.status, { code: null }, retryAfterOf(res));
      throw new Error(`the relay answered ${req.method} ${req.path} with ${res.status} and a body that is not JSON`);
    }
  }
  const error = body !== null && typeof body.error === "object" && body.error !== null ? body.error : null;
  if (error !== null || !res.ok) throw new RelayError(res.status, error ?? { code: null }, retryAfterOf(res));
  return { status: res.status, body };
}

/** A plain error for a request that got no answer, with the cause fetch gives ("fetch failed" alone says nothing). */
function unreachable(error, req, timeoutMs) {
  if (error.name === "TimeoutError") return new Error(`no answer from the relay to ${req.method} ${req.path} within ${timeoutMs / 1000} s`);
  const cause = error.cause;
  const why = cause?.code ?? cause?.message ?? error.message;
  if (/redirect/i.test(String(cause?.message ?? error.message))) {
    return new Error(`the relay answered ${req.method} ${req.path} with a redirect, which this client never follows`);
  }
  return new Error(`could not reach the relay for ${req.method} ${req.path}: ${why}`);
}
