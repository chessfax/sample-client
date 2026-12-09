// protocol/vectors/rating-v3.4.json: every valid note reads and verifies as stated, every refused note
// gets the Relay's code from the client's own check, the Glicko-2 grid holds for the protocol copy, and every
// request scenario replays on the fake relay's store of notes with the answers the spec's model gives.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { checkNote, readNote } from "../src/rating.js";
import { decode, b64u } from "../protocol/rating/note.js";
import { update, period } from "../protocol/rating/glicko2.js";
import { NoteStore } from "./fake-relay.js";

const vectors = JSON.parse(readFileSync(new URL("../protocol/vectors/rating-v3.4.json", import.meta.url), "utf8"));
const hexToB64u = (hex) => b64u(Buffer.from(hex, "hex"));
const PUBLISHED = vectors.keys.map(({ kid, publicKey }) => ({ kid, publicKey }));

/** The code a Relay gives a note, by the client's checks: 400 for its form, 401 for its key or signature. */
async function verdict(text) {
  if (decode(text).error) return "bad_request";
  try {
    await checkNote(text, PUBLISHED);
    return "accept";
  } catch {
    return "bad_note";
  }
}

test("every valid note reads with its fields, its tokens in ascending order, and verifies under its key", async () => {
  assert.equal(vectors.valid.length, 4);
  for (const v of vectors.valid) {
    const note = await checkNote(v.text, PUBLISHED);
    const { id, open, ...numbers } = v.fields;
    assert.deepEqual({ ...note, id: Buffer.from(decode(v.text).note.id).toString("hex") }, { ...numbers, id, open: [...open].sort().map(hexToB64u) }, v.name);
    assert.equal(Buffer.from(decode(v.text).body).toString("hex"), v.body, v.name);
  }
});

test("an answer's note must hold exactly the open Games its request leaves", async () => {
  const v = vectors.valid.find((x) => x.fields.open.length >= 2);
  const { open } = readNote(v.text);
  assert.deepEqual((await checkNote(v.text, PUBLISHED, { open: [...open].reverse() })).open, open);
  for (const wrong of [open.slice(1), [...open, open[0].replace(/^./, (c) => (c === "A" ? "B" : "A"))], [...open.slice(1), undefined]]) {
    await assert.rejects(checkNote(v.text, PUBLISHED, { open: wrong }), /open Games are not the ones the request leaves/);
  }
});

test("every refused note gets the Relay's code from the client's own check", async () => {
  assert.equal(vectors.refused.length, 18);
  for (const r of vectors.refused) assert.equal(await verdict(r.text), r.relay, r.name);
  assert.throws(() => readNote(vectors.refused.find((r) => r.relay === "bad_request").text), /not well formed/);
});

test("the Glicko-2 grid and Glickman's example hold for protocol/rating/glicko2.js", () => {
  const { expected } = vectors.glicko.glickman2013;
  const got = period({ rating: 1500, deviation: 200, volatility: 0.06 }, [
    { rating: 1400, deviation: 30, score: 1 },
    { rating: 1550, deviation: 100, score: 0 },
    { rating: 1700, deviation: 300, score: 0 },
  ]);
  assert.ok(Math.abs(got.rating - expected.rating) < 0.01 && Math.abs(got.deviation - expected.deviation) < 0.01);
  assert.ok(Math.abs(got.volatility - expected.volatility) < 0.00001);
  assert.equal(vectors.glicko.updates.length, 60);
  for (const u of vectors.glicko.updates) assert.deepEqual(update(u.before, u.opponent, u.score), u.after, `${u.player} against ${u.opponent.rating}, score ${u.score}`);
});

const PKCS8_ED25519 = Buffer.from("302e020100300506032b657004220420", "hex");
async function keyOf({ kid, seed, publicKey }) {
  const privateKey = await crypto.subtle.importKey("pkcs8", Buffer.concat([PKCS8_ED25519, Buffer.from(seed, "hex")]), { name: "Ed25519" }, false, ["sign"]);
  return { kid, raw: Buffer.from(publicKey, "base64url"), privateKey, signs: kid === 1, acceptedUntil: null };
}
const sha = (s) => createHash("sha256").update(s).digest();

/**
 * Replays one scenario on a fresh NoteStore with the vectors' keys and token key, at the vectors' moments.
 * The Matchmaker is the model's: it opens a Ticket per token, and finds a seat's Ticket that another request opened.
 */
async function replayScenario(scenario) {
  const all = await Promise.all([...vectors.keys, vectors.unpublishedKey].map(keyOf));
  let clock = 0;
  const store = new NoteStore({ now: () => clock, keys: all.filter((k) => k.kid !== 9), tokenKey: Buffer.from(vectors.tokenKey, "hex") });
  const tickets = new Map();
  const tokens = new Map();
  const opened = new Set();
  let full = false;
  const ours = new Map();
  const noteFor = (text) => (text === "new" ? "new" : ours.get(text));
  for (const [i, step] of scenario.steps.entries()) {
    const at = (day) => Date.parse(`${day}T12:00:00Z`) + i;
    if (step.rotate) {
      for (const k of store.keys) k.signs = k.kid === step.rotate;
    } else if (step.acceptedKids) {
      store.keys = all.filter((k) => step.acceptedKids.includes(k.kid));
      for (const k of store.keys) k.signs = k.kid === Math.max(...step.acceptedKids);
    } else if (step.matchmakerFull !== undefined) {
      full = step.matchmakerFull;
    } else if (step.forget) {
      tickets.delete(step.forget);
    } else if (step.end) {
      clock = at(step.day);
      store.write(Buffer.from(tokens.get(step.end), "hex"), step.result);
    } else {
      clock = at(step.day);
      const note = noteFor(step.body.note);
      const where = `${scenario.name}, step ${i} (${step.request} on ${step.day})`;
      let answer;
      try {
        if (step.request === "match") {
          answer = await store.open(note, sha(sha(`seat ${step.body.seat}`)), (token) => {
            const t = Buffer.from(token).toString("hex");
            if (opened.has(t)) return { status: "waiting" };
            if (tickets.has(step.body.seat)) return null;
            if (full) return "full";
            tickets.set(step.body.seat, t);
            tokens.set(step.body.seat, t);
            opened.add(t);
            return { status: "waiting" };
          }, { hangUp: step.hangUp });
          answer ??= { status: "waiting" };
        } else {
          answer = await (step.request === "settle" ? store.settle(note) : store.renew(note));
        }
      } catch (refusal) {
        answer = { status: refusal.status, code: refusal.code };
      }
      if (step.expect.code || step.expect.hungUp) {
        assert.deepEqual(answer, step.expect, where);
        continue;
      }
      assert.equal(answer.code, undefined, where);
      if (step.expect.token !== undefined) assert.equal(answer.token, step.expect.token, where);
      assert.deepEqual(answer.settled, step.expect.settled, where);
      if (step.expect.note === undefined) {
        assert.equal(answer.note, undefined, where);
        continue;
      }
      if (ours.has(step.expect.note)) {
        assert.equal(answer.note, ours.get(step.expect.note), `${where}: a retry gets the earlier answer byte for byte`);
        continue;
      }
      const { id, ...fields } = step.expect.fields;
      const got = decode(answer.note).note;
      assert.deepEqual({ ...got, id: undefined, open: got.open.map((t) => Buffer.from(t).toString("hex")) }, { ...fields, id: undefined }, where);
      await checkNote(answer.note, vectors.keys);
      ours.set(step.expect.note, answer.note);
    }
  }
}

for (const scenario of vectors.scenarios) {
  test(`scenario on the fake relay's store of notes: ${scenario.name}`, () => replayScenario(scenario));
}
