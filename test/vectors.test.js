// Every request of protocol/vectors/requests-v3.json, sent by this client, and every answer read back.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { REQUESTS } from "../src/requests.js";
import { relayClient } from "../src/relay.js";
import { send, RelayError } from "../src/transport.js";
import { liveProtocols, liveUrl } from "../src/live.js";
import { checkIndex, canonicalEntry, rootFromProof, canonicalDayRecord, sha256hex } from "../src/log.js";

const vectors = JSON.parse(readFileSync(new URL("../protocol/vectors/requests-v3.json", import.meta.url), "utf8"));
const BASE = "https://relay.test";

/** A fetch that records each request and answers with [response]. */
function answering(response) {
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url, method: init.method, headers: init.headers, body: init.body === undefined ? null : JSON.parse(init.body) });
    return new Response(response.body === null ? "" : JSON.stringify(response.body), { status: response.status });
  };
  return { sent, fetchImpl };
}

const bearerOf = (headers) => headers.Authorization?.replace(/^Bearer /, "") ?? null;

// How this client sends each request: the client function and its arguments, from the example.
const CALLS = {
  health: (r) => r.health(),
  games_create: (r, b) => r.createGame(b),
  invite_redeem: (r, b) => r.redeemInvite(b),
  game_join: (r, b) => r.joinGame(b),
  invite_cancel: (r, b, s) => r.cancelInvite({ ...b, seatSecret: s }),
  sync: (r, b) => r.sync(b.games),
  events_append: (r, b, s, v) => {
    const { gameId, ...entry } = b;
    return r.append({ gameId, seatSecret: s, entry: { v, ...entry } });
  },
  live_ticket: (r, b, s) => r.liveTicket({ ...b, seatSecret: s }),
  match_open: (r, b) => r.openTicket(b),
  match_read: (r, b, s) => r.readTicket({ seatSecret: s }),
  match_cancel: (r, b, s) => r.cancelTicket({ seatSecret: s }),
  match_switch: (r, b, s) => r.switchTicket({ ...b, seatSecret: s }),
  contact_invite_open: (r, b) => r.openContactInvite(b),
  contact_invite_read: (r, b) => r.readContactInvite(b),
  contact_invite_redeem: (r, b) => r.redeemContactInvite(b),
  contact_invite_cancel: (r, b, s) => r.cancelContactInvite({ ...b, seatSecret: s }),
  log_index: (r) => r.logIndex(),
  log_day: (r, b) => r.logDay(b),
  log_entry: (r, b) => r.logEntry(b),
  find: (r, b) => r.find(b),
};

// v3.4's requests under /v3/note/, from the table of protocol.md "Requests (v3.4)": requests-v3.json holds v3.0's only.
const SPEC = readFileSync(new URL("../protocol/protocol.md", import.meta.url), "utf8");
const NOTE_REQUESTS = [...SPEC.split("### Requests (v3.4)")[1].split("####")[0].matchAll(/^\| `(GET|POST) (\/v3\/note\/[a-z]+)` \|/gm)]
  .map(([, method, path]) => `note_${path.split("/").at(-1)} ${method} ${path}`);

test("the client's requests are exactly the vectors' method and path pairs, and v3.4's note requests", () => {
  assert.equal(NOTE_REQUESTS.length, 3);
  const ours = Object.entries(REQUESTS).map(([name, r]) => `${name} ${r.method} ${r.path}`).sort();
  const theirs = [...vectors.requests.map((r) => `${r.name} ${r.method} ${r.path}`), ...NOTE_REQUESTS].sort();
  assert.deepEqual(ours, theirs);
});

for (const vector of vectors.requests.filter((r) => r.name !== "live")) {
  test(`request ${vector.name}: the client sends the example and reads its answer`, async () => {
    const { sent, fetchImpl } = answering(vector.response);
    const relay = relayClient(BASE, fetchImpl);
    const { body = null, headers } = vector.example;
    const { v, ...fields } = body ?? {};
    const call = () => CALLS[vector.name](relay, fields, bearerOf(headers), v);
    if (vector.response.body?.error) {
      const error = await call().then(() => null, (e) => e);
      assert.ok(error instanceof RelayError, "an error answer throws a RelayError");
      assert.equal(error.code, vector.response.body.error.code);
      assert.deepEqual(error.fields, vector.response.body.error);
    } else {
      assert.deepEqual(await call(), vector.response.body);
    }
    assert.equal(sent.length, 1);
    assert.equal(sent[0].url, BASE + vector.path, "no query string, no id in the path");
    assert.equal(sent[0].method, vector.method);
    assert.equal(bearerOf(sent[0].headers), bearerOf(headers));
    assert.deepEqual(sent[0].body, body);
    if (body) assert.equal(Object.keys(sent[0].body)[0], "v", "v comes first");
  });
}

test("request live: the upgrade goes to /v3/live and offers chessfax.v3 and the ticket", () => {
  const vector = vectors.requests.find((r) => r.name === "live");
  const ticket = vectors.requests.find((r) => r.name === "live_ticket").response.body.ticket;
  assert.equal(new URL(liveUrl(BASE)).pathname, vector.path);
  assert.equal(liveUrl(BASE), "wss://relay.test/v3/live");
  assert.equal(liveProtocols(ticket).join(", "), vector.example.headers["Sec-WebSocket-Protocol"]);
  assert.ok(vectors.live.valid.some((v) => v.ticket === ticket));
  assert.equal(vectors.live.selected, liveProtocols(ticket)[0]);
  assert.equal(ticket.length, vectors.live.ticketLength);
});

test("sync: a per-Game error is a result inside a 200, in request order", async () => {
  const { sent, fetchImpl } = answering(vectors.sync.response);
  const answer = await relayClient(BASE, fetchImpl).sync(vectors.sync.request.games);
  assert.deepEqual(sent[0].body, vectors.sync.request);
  assert.deepEqual(answer.results.map((r) => r.ok), [true, false, false]);
  assert.deepEqual(answer.results.map((r) => r.error?.code ?? null), [null, "game_not_found", "bad_seat_secret"]);
});

// The cases are the Relay's behaviour. This client must read each error answer they give, with the
// fields beside the code (gameV, majors, deadline, …), when one of its own v3 requests meets it. The
// cases not_found and method_not_allowed send a request no client sends, so they are not here.
const pairOf = (c) => Object.values(REQUESTS).find((r) => r.method === c.request.method && r.path === c.request.path);
for (const c of vectors.cases.filter((c) => c.code !== null && pairOf(c))) {
  test(`case ${c.name}: the client reads ${c.status} ${c.code}`, async () => {
    const error = { code: c.code, message: "…", ...(c.extra ?? {}) };
    const { fetchImpl } = answering({ status: c.status, body: { error } });
    const req = { ...pairOf(c), headers: {}, body: c.request.method === "POST" ? { v: "3.0" } : null };
    const thrown = await send(BASE, req, fetchImpl).then(() => null, (e) => e);
    assert.equal(thrown.status, c.status);
    assert.equal(thrown.code, c.code);
    for (const [key, value] of Object.entries(c.extra ?? {})) assert.deepEqual(thrown.fields[key], value);
  });
}

test("the only cases left out are the Relay's own: v1 and v2 requests, an unknown path, a wrong method", () => {
  const left = vectors.cases.filter((c) => !pairOf(c)).map((c) => c.name);
  const relayOnly = vectors.cases.filter((c) => !c.request.path.startsWith("/v3/")).map((c) => c.name);
  assert.deepEqual(left.sort(), [...relayOnly, "not_found", "method_not_allowed"].sort());
});

test("a request outside the table is refused before it is sent", async () => {
  const { sent, fetchImpl } = answering({ status: 200, body: {} });
  const gameId = "5f0c1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e";
  for (const req of [
    { method: "GET", path: `/v2/games/${gameId}/events`, headers: {}, body: null },
    { method: "POST", path: "/v3/sync?since=3", headers: {}, body: { v: "3.0" } },
    { method: "GET", path: "/v3/log?", headers: {}, body: null },
  ]) {
    await assert.rejects(send(BASE, req, fetchImpl), /not a v3 request/);
  }
  assert.equal(sent.length, 0);
});

test("the Public Log answers of the vectors check out: index chain, entry hash, proof and Fingerprint", () => {
  const index = vectors.requests.find((r) => r.name === "log_index").response.body;
  const days = checkIndex(index);
  const one = vectors.requests.find((r) => r.name === "log_entry").response.body;
  const { h, ...entry } = one.entry;
  assert.equal(sha256hex(canonicalEntry(entry)), h);
  const root = rootFromProof(h, one.i, one.count, one.proof);
  assert.equal(root, one.root);
  assert.equal(sha256hex(canonicalDayRecord({ day: one.day, prev: one.prev, count: one.count, root })), days.get(one.day).fingerprint);
});
