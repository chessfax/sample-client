// What the transport does with answers that are not a plain JSON 2xx, against a real HTTP server.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { send, RelayError } from "../src/transport.js";
import { request } from "../src/requests.js";

const GAME_ID = "5f0c1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e";
const SECRET_LOOKING = "qIuqZK9xsl3m2Vh0aD7rT1yW4bE6cN8pF5gJ2kL0oQs";
const received = [];
let answers;
let server, base;

before(async () => {
  server = createServer((req, res) => {
    received.push(`${req.method} ${req.url}`);
    const answer = answers[req.url];
    if (!answer) return res.writeHead(404).end();
    if (answer === "hang") return;
    res.writeHead(answer.status, answer.headers ?? {});
    res.end(answer.body ?? "");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});

const failure = (promise) => promise.then(() => assert.fail("no error"), (e) => e);

test("a redirect is refused, so the request never reaches the path it points to", async () => {
  received.length = 0;
  answers = { "/v3/sync": { status: 307, headers: { Location: `/v2/games/${GAME_ID}/events` } } };
  const error = await failure(send(base, request("sync", { body: { games: [] } })));
  assert.match(error.message, /redirect, which this client never follows/);
  assert.deepEqual(received, ["POST /v3/sync"]);
});

test("an answer that is not 2xx and has no error object throws, without quoting the body", async () => {
  answers = { "/health": { status: 502, body: `<html>${SECRET_LOOKING}</html>` } };
  const error = await failure(send(base, request("health")));
  assert.ok(error instanceof RelayError);
  assert.equal(error.status, 502);
  assert.equal(error.code, null);
  assert.ok(!error.message.includes(SECRET_LOOKING));
});

test("a body that is not JSON throws a plain message that quotes no part of it", async () => {
  answers = { "/health": { status: 200, body: `{"broken": "${SECRET_LOOKING}"` } };
  const error = await failure(send(base, request("health")));
  assert.match(error.message, /not JSON/);
  assert.ok(!error.message.includes(SECRET_LOOKING));
  assert.ok(!(error instanceof SyntaxError));
});

test("a relay that does not answer times out", async () => {
  answers = { "/health": "hang" };
  const error = await failure(send(base, request("health"), fetch, 100));
  assert.match(error.message, /no answer from the relay to GET \/health within 0.1 s/);
});

test("a 429 reports its Retry-After", async () => {
  answers = { "/v3/games": { status: 429, headers: { "Retry-After": "30" }, body: JSON.stringify({ error: { code: "rate_limited", message: "…" } }) } };
  const error = await failure(send(base, request("games_create", { body: {} })));
  assert.equal(error.code, "rate_limited");
  assert.equal(error.retryAfter, 30);
  assert.match(error.message, /try again in 30 s/);
});

test("a relay that cannot be reached says why, not only \"fetch failed\"", async () => {
  const closed = createServer();
  await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const { port } = closed.address();
  await new Promise((resolve) => closed.close(resolve));
  const error = await failure(send(`http://127.0.0.1:${port}`, request("health")));
  assert.match(error.message, /could not reach the relay for GET \/health: ECONNREFUSED/);
});
