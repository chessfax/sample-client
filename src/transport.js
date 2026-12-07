// Sends one request of src/requests.js to the Relay over HTTPS and reads its JSON answer.

import { REQUESTS } from "./requests.js";

/** An error answer from the Relay: its status, its `code`, and any fields beside the code. */
export class RelayError extends Error {
  constructor(status, error) {
    super(`${status} ${error.code}: ${error.message ?? ""}`);
    this.status = status;
    this.code = error.code;
    this.fields = error;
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

/**
 * Sends [req] to the Relay at [base] and returns the answer's status and body. An answer with an
 * `error` object throws a RelayError. [fetchImpl] is the global fetch unless a test passes its own.
 */
export async function send(base, req, fetchImpl = fetch) {
  const known = Object.values(REQUESTS).some((r) => r.method === req.method && r.path === req.path);
  if (!known) throw new Error(`not a v3 request: ${req.method} ${req.path}`);
  const url = new URL(req.path, base);
  const init = { method: req.method, headers: { ...req.headers } };
  if (req.body !== null) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(req.body);
  }
  const res = await fetchImpl(url.href, init);
  const text = await res.text();
  const body = text === "" ? null : JSON.parse(text);
  if (body && typeof body.error === "object") throw new RelayError(res.status, body.error);
  return { status: res.status, body };
}
