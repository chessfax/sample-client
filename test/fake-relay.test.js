// The fake relay's own checks that the client's tests rely on: the byte limit and the order of checks
// of protocol.md "Order of checks (v3)".

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startFakeRelay } from "./fake-relay.js";

let relay;
before(async () => (relay = await startFakeRelay()));
after(() => relay.close());

const post = async (path, body, bearer = null) => {
  const headers = { "Content-Type": "application/json", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) };
  const res = await fetch(relay.base + path, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
  return `${res.status} ${(await res.json()).error?.code ?? "ok"}`;
};
const SECRET = "A".repeat(43);
const UNKNOWN = "a".repeat(64);
const MOVE = { seq: 1, ply: 1, kind: "move", uci: "e2e4", hash: "b".repeat(64) };

test("the body limit counts bytes, not characters", async () => {
  const pad = (n) => JSON.stringify({ v: "3.0", pad: "é".repeat(n) });
  assert.ok(pad(2040).length < 4096 && Buffer.byteLength(pad(2040)) > 4096);
  assert.equal(await post("/v3/games", pad(2040)), "413 body_too_large");
  assert.equal(await post("/v3/games", pad(2000)), "400 bad_request");
});

test("a malformed id is refused before a missing bearer; a missing bearer before an unknown Game", async () => {
  assert.equal(await post("/v3/invites/cancel", { v: "3.0", gameId: "nope" }), "404 game_not_found");
  assert.equal(await post("/v3/live/ticket", { v: "3.0", gameId: "nope" }), "404 game_not_found");
  assert.equal(await post("/v3/live/ticket", { v: "3.0", gameId: UNKNOWN }), "401 bad_seat_secret");
  assert.equal(await post("/v3/live/ticket", { v: "3.0", gameId: UNKNOWN }, SECRET), "404 game_not_found");
  assert.equal(await post("/v3/live/ticket", { v: "3.0" }), "400 bad_request");
});

test("an append: v, then the body's format, then the bearer, then the Game", async () => {
  assert.equal(await post("/v3/events", { v: "two", gameId: UNKNOWN, ...MOVE }), "400 bad_request");
  assert.equal(await post("/v3/events", { v: "9.0", gameId: UNKNOWN, ...MOVE }), "400 unsupported_version");
  assert.equal(await post("/v3/events", { v: "2.0", gameId: UNKNOWN, ...MOVE, hash: "x" }), "400 bad_request");
  assert.equal(await post("/v3/events", { v: "2.0", gameId: UNKNOWN, ...MOVE, end: true }), "400 bad_request");
  assert.equal(await post("/v3/events", { v: "2.0", gameId: UNKNOWN, ...MOVE }), "401 bad_seat_secret");
  assert.equal(await post("/v3/events", { v: "2.0", gameId: UNKNOWN, ...MOVE }, SECRET), "404 game_not_found");
});
