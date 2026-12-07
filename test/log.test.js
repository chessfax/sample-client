import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { canonicalEntry, canonicalDayRecord, rootFromProof, sha256hex, checkIndex } from "../src/log.js";
import { mth, auditPath } from "./fake-relay.js";

const vector = JSON.parse(readFileSync(new URL("../protocol/vectors/log-entry.json", import.meta.url), "utf8"));

test("protocol/vectors/log-entry.json: canonical entry, Entry Hash, roots, day records, Fingerprints", () => {
  assert.equal(sha256hex(vector.gameId), vector.entry.game);
  assert.equal(canonicalEntry(vector.entry), vector.canonical);
  assert.equal(sha256hex(vector.canonical), vector.h);
  for (const day of vector.days) {
    const root = day.entries.length === 0 ? sha256hex("") : rootFromProof(day.entries[0], 0, day.count, []);
    assert.equal(root, day.root, day.day);
    assert.equal(canonicalDayRecord(day), day.canonical, day.day);
    assert.equal(sha256hex(day.canonical), day.fingerprint, day.day);
  }
  const index = { first: vector.days[0].day, days: vector.days.map(({ entries, canonical, ...d }) => d) };
  assert.equal(checkIndex(index).size, 2);
});

test("rootFromProof rebuilds RFC 6962's Merkle Tree Hash for every position of days of 1 to 17 entries", () => {
  for (let n = 1; n <= 17; n++) {
    const leaves = Array.from({ length: n }, (_, i) => createHash("sha256").update(String(i)).digest());
    const root = mth(leaves).toString("hex");
    for (let i = 0; i < n; i++) {
      const proof = auditPath(i, leaves).map((b) => b.toString("hex"));
      assert.equal(rootFromProof(leaves[i].toString("hex"), i, n, proof), root, `n ${n}, i ${i}`);
    }
  }
});

test("rootFromProof refuses a position outside the day and a proof of the wrong length", () => {
  const leaves = Array.from({ length: 5 }, (_, i) => createHash("sha256").update(String(i)).digest());
  const proof = auditPath(2, leaves).map((b) => b.toString("hex"));
  const h = leaves[2].toString("hex");
  assert.throws(() => rootFromProof(h, 5, 5, proof), /outside/);
  assert.throws(() => rootFromProof(h, 2, 5, [...proof, proof[0]]), /too long/);
  assert.throws(() => rootFromProof(h, 2, 5, proof.slice(1)), /too short/);
  assert.notEqual(rootFromProof(h, 2, 5, proof.toReversed()), mth(leaves).toString("hex"));
});

test("checkIndex refuses a gap, a broken prev and a wrong Fingerprint", () => {
  const day = (d, prev) => {
    const record = { day: d, prev, count: 0, root: sha256hex("") };
    return { ...record, fingerprint: sha256hex(canonicalDayRecord(record)) };
  };
  const a = day("2026-12-05", "0".repeat(64));
  const b = day("2026-12-06", a.fingerprint);
  const c = day("2026-12-07", b.fingerprint);
  checkIndex({ first: a.day, latest: c.day, days: [a, b, c] });
  assert.throws(() => checkIndex({ first: a.day, days: [a, c] }), /skips/);
  assert.throws(() => checkIndex({ first: a.day, days: [a, { ...b, prev: "0".repeat(64) }] }), /prev/);
  assert.throws(() => checkIndex({ first: a.day, days: [a, { ...b, fingerprint: c.fingerprint }] }), /Fingerprint/);
});
