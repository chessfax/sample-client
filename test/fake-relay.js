// A small stand-in for the Relay, for tests only: protocol v3.0 as protocol.md states it, for the
// requests and rules this client uses, on node:http with a minimal WebSocket server, with v3.2's Contact
// keys and v3.4's store of notes (NoteStore below, after the model Relay of chessfax/protocol's
// scripts/rating-vectors.mjs). It is not the
// Relay (github.com/chessfax/relay) and checks far less: README.md, "What the fake relay does not
// check", lists the difference. It records the raw request line of every request it receives, so a
// test can check that no id ever reached a path.

import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { b64u, decode, sign, token as noteToken, verify, dayNumber, dayDate } from "../protocol/rating/note.js";
import { update, START } from "../protocol/rating/glicko2.js";
import { replay, timeResult } from "../protocol/rules/chess.js";

const sha256hex = (data) => createHash("sha256").update(data).digest("hex");
const sha256 = (...parts) => createHash("sha256").update(Buffer.concat(parts)).digest();
const HEX64 = /^[0-9a-f]{64}$/;
const SECRET = /^[A-Za-z0-9_-]{43}$/;
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const DAY_MS = 86_400_000;

class Refusal extends Error {
  constructor(status, code, fields = {}) {
    super(code);
    Object.assign(this, { status, code, fields });
  }
}
const refuse = (status, code, fields) => {
  throw new Refusal(status, code, fields);
};
const HANG_UP = Symbol("the client hangs up");

const ROUTES = {
  "GET /health": "health",
  "POST /v3/games": "create",
  "POST /v3/invites/redeem": "redeem",
  "POST /v3/invites/cancel": "cancel",
  "POST /v3/sync": "sync",
  "POST /v3/events": "append",
  "POST /v3/live/ticket": "ticket",
  "POST /v3/match": "matchOpen",
  "GET /v3/match": "matchRead",
  "POST /v3/match/cancel": "matchCancel",
  "POST /v3/match/switch": "matchSwitch",
  "POST /v3/contact-invites/open": "contactOpen",
  "POST /v3/contact-invites/read": "contactRead",
  "POST /v3/contact-invites/redeem": "contactRedeem",
  "POST /v3/contact-invites/cancel": "contactCancel",
  "GET /v3/log": "logIndex",
  "POST /v3/log/day": "logDay",
  "POST /v3/log/entry": "logEntry",
  "POST /v3/note/settle": "noteSettle",
  "POST /v3/note/renew": "noteRenew",
  "GET /v3/note/keys": "noteKeys",
};

/** RFC 6962 section 2.1: the Merkle Tree Hash and the audit path PATH(m, D[n]). */
export function mth(leaves) {
  if (leaves.length === 0) return sha256();
  if (leaves.length === 1) return sha256(Buffer.from([0]), leaves[0]);
  const k = 2 ** Math.floor(Math.log2(leaves.length - 1));
  return sha256(Buffer.from([1]), mth(leaves.slice(0, k)), mth(leaves.slice(k)));
}
export function auditPath(m, leaves) {
  if (leaves.length <= 1) return [];
  const k = 2 ** Math.floor(Math.log2(leaves.length - 1));
  return m < k
    ? [...auditPath(m, leaves.slice(0, k)), mth(leaves.slice(k))]
    : [...auditPath(m - k, leaves.slice(k)), mth(leaves.slice(0, k))];
}

/** A Contact key as the Relay checks its form: 87 base64url characters, 65 bytes starting 0x04, canonical. */
const goodContactKey = (text) => {
  if (typeof text !== "string" || !/^[A-Za-z0-9_-]{87}$/.test(text)) return false;
  const bytes = Buffer.from(text, "base64url");
  return bytes.length === 65 && bytes[0] === 4 && bytes.toString("base64url") === text;
};
const goodHalf = (text) => typeof text === "string" && SECRET.test(text) && Buffer.from(text, "base64url").toString("base64url") === text;

const canonicalEntry = (e) =>
  `{"game":"${e.game}","timeControl":{"kind":"correspondence","days":${e.timeControl.days}},"moves":${JSON.stringify(e.moves)},` +
  `"days":${JSON.stringify(e.days)},"endDay":${e.endDay},"ending":"${e.ending}","result":"${e.result}"}`;
const canonicalDay = (d) => `{"day":"${d.day}","prev":"${d.prev}","count":${d.count},"root":"${d.root}"}`;
const dateOf = (ms) => new Date(Math.floor(ms / DAY_MS) * DAY_MS).toISOString().slice(0, 10);

const hex = (bytes) => Buffer.from(bytes).toString("hex");
const EXPIRY_DAYS = 180;
const OVERDUE_DAYS = 30;
const USE_KEPT_DAYS = EXPIRY_DAYS + 1;

/**
 * The Relay's store of notes and the Matchmaker's part in opening a rated Ticket (protocol.md "v3.4"),
 * written after the model Relay of chessfax/protocol's scripts/rating-vectors.mjs, which the spec and
 * vectors/rating-v3.4.json were checked against. Days are UTC days since 1970-01-01, from [now]. Nothing is
 * sealed or hashed under a key, and nothing is ever deleted: a use is found only through its `until`.
 */
export class NoteStore {
  /** [keys]: { kid, raw (32 bytes), privateKey (WebCrypto), signs, acceptedUntil (a day or null) }. */
  constructor({ now, keys, tokenKey }) {
    Object.assign(this, { now, keys, tokenKey, uses: new Map(), results: new Map(), writes: 0 });
  }

  static async create(now) {
    const store = new NoteStore({ now, keys: [], tokenKey: randomBytes(32) });
    await store.rotate();
    return store;
  }

  today() {
    return Math.floor(this.now() / DAY_MS);
  }

  /** The keys the Relay accepts: a replaced key until its `acceptedUntil`, then it leaves the list. */
  accepted() {
    return this.keys.filter((k) => k.acceptedUntil === null || this.today() <= k.acceptedUntil);
  }

  /** A new key gets the next kid and signs from now on; the key it replaces is accepted 181 more days. */
  async rotate() {
    const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
    const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    for (const k of this.keys) if (k.signs) Object.assign(k, { signs: false, acceptedUntil: this.today() + USE_KEPT_DAYS });
    this.keys.push({ kid: Math.max(0, ...this.keys.map((k) => k.kid)) + 1, raw, privateKey: pair.privateKey, signs: true, acceptedUntil: null });
  }

  /** A key taken out at once: it leaves the list, and when it was signing a new key replaces it. */
  async revoke(kid) {
    if (this.keys.find((k) => k.kid === kid)?.signs) await this.rotate();
    this.keys = this.keys.filter((k) => k.kid !== kid);
  }

  keysAnswer() {
    return {
      keys: this.accepted().sort((a, b) => b.kid - a.kid).map((k) => ({
        kid: k.kid, publicKey: b64u(k.raw), signs: k.signs, acceptedUntil: k.acceptedUntil === null ? null : dayDate(k.acceptedUntil),
      })),
    };
  }

  async issue(fields, day) {
    const signing = this.keys.find((k) => k.signs);
    return sign({ ...fields, kid: signing.kid, day: dayDate(day), id: new Uint8Array(randomBytes(16)) }, signing.privateKey);
  }

  /** A use or hold, unless it is past the used note's day + 181. */
  use(key) {
    const u = this.uses.get(key);
    return u && this.today() <= u.until ? u : undefined;
  }

  /** Steps 1 to 3 of "Errors (v3.4)": the key and signature, a stored use or hold, the expiry. The form was checked at step 10. */
  async read(text, request) {
    const d = decode(text);
    const key = this.accepted().find((k) => k.kid === d.note.kid);
    if (!key || !(await verify(d, key.raw))) refuse(401, "bad_note");
    const u = this.use(hex(d.note.id));
    if (u && u.request !== request) refuse(409, "note_spent");
    if (u?.answer) return { stored: u.answer };
    if (!u && this.today() > dayNumber(d.note.day) + EXPIRY_DAYS) refuse(409, "note_expired");
    return { note: d.note, held: u };
  }

  overdue(note) {
    return note.open.some((t) => {
      const r = this.results.get(hex(t));
      return r && !r.settled && this.today() > r.day + OVERDUE_DAYS;
    });
  }

  /**
   * `POST /v3/match` with a note or "new": the hold, then [matchmaker](token, shown), then the use with its
   * answer. [matchmaker] opens the Ticket with the token unless it already did, and gives the Ticket's state,
   * or null when it finds a Ticket for this seat that the request did not open, or "full". Gives the answer,
   * or null for a note that was not used. [hangUp] stops after the Matchmaker's step, as a client that hangs up.
   */
  async open(text, seatHash, matchmaker, { hangUp = false } = {}) {
    const request = `match ${hex(seatHash)}`;
    let note, key, held;
    if (text === "new") {
      key = `new ${hex(seatHash)}`;
      held = this.use(key);
      if (held?.answer) return held.answer;
      note = { ...START, games: 0, conduct: 0, open: [] };
    } else {
      const r = await this.read(text, request);
      if (r.stored) return r.stored;
      ({ note, held } = r);
      key = hex(note.id);
      if (!held && note.open.length >= 5) refuse(409, "note_full");
      if (!held && this.overdue(note)) refuse(409, "note_overdue");
    }
    if (!held) {
      held = { request, day: this.today(), token: await noteToken(this.tokenKey, seatHash, this.now()), until: (text === "new" ? this.today() : dayNumber(note.day)) + USE_KEPT_DAYS };
      this.uses.set(key, held);
    }
    const shown = { rating: note.rating, deviation: note.deviation, games: note.games, conduct: note.conduct, open: note.open.length + 1 };
    const state = matchmaker(held.token, shown);
    if (state === null || state === "full") {
      this.uses.delete(key);
      if (state === "full") refuse(429, "matchmaker_full");
      return null;
    }
    if (hangUp) return { hungUp: true };
    held.answer ??= { ...state, note: await this.issue({ ...note, open: [...note.open, held.token] }, held.day), token: b64u(held.token) };
    return held.answer;
  }

  async settle(text) {
    const r = await this.read(text, "settle");
    if (r.stored) return r.stored;
    const { note } = r;
    const written = note.open
      .map((t) => ({ t, r: this.results.get(hex(t)) }))
      .filter((x) => x.r && !x.r.settled)
      .sort((x, y) => x.r.at - y.r.at || Buffer.compare(Buffer.from(x.t), Buffer.from(y.t)));
    if (!written.length) refuse(409, "game_not_over");
    let fields = { ...note, open: note.open.filter((t) => !written.some((x) => x.t === t)) };
    const settled = [];
    for (const { t, r: result } of written) {
      if (result.outcome === "rated") {
        fields = { ...fields, ...update(fields, result.opponent, result.score), games: Math.min(4294967295, fields.games + 1), conduct: Math.min(65535, fields.conduct + result.conduct) };
        settled.push({ token: b64u(t), outcome: "rated", score: result.score, conduct: result.conduct });
      } else {
        settled.push({ token: b64u(t), outcome: "unrated" });
      }
      this.results.set(hex(t), { day: result.day, settled: true });
    }
    const answer = { note: await this.issue(fields, this.today()), settled };
    this.uses.set(hex(note.id), { request: "settle", answer, until: dayNumber(note.day) + USE_KEPT_DAYS });
    return answer;
  }

  async renew(text) {
    const r = await this.read(text, "renew");
    if (r.stored) return r.stored;
    if (this.overdue(r.note)) refuse(409, "note_overdue");
    const answer = { note: await this.issue(r.note, this.today()) };
    this.uses.set(hex(r.note.id), { request: "renew", answer, until: dayNumber(r.note.day) + USE_KEPT_DAYS });
    return answer;
  }

  /** A Game closes, or a Ticket ends unpaired: the result of [token] (16 bytes), written once and never after its settle. */
  write(token, result) {
    const t = hex(token);
    if (!this.results.has(t)) this.results.set(t, { ...result, day: this.today(), at: ++this.writes });
  }
}

/** A note's form (step 10): a well-formed note, or "new" where [fresh] allows it. */
const checkNoteForm = (note, { fresh = false } = {}) => {
  if (fresh && note === "new") return;
  if (typeof note !== "string" || decode(note).error) refuse(400, "bad_request");
};

/**
 * Starts the fake relay. [now] is its clock. With [ratings] false it is a 3.2 Relay: it ignores a `note`,
 * answers none, and has no `/v3/note/` requests.
 */
export async function startFakeRelay({ now = () => Date.now(), ratings = true } = {}) {
  const notes = ratings ? await NoteStore.create(now) : null;
  const requests = [];
  const games = new Map();
  const tickets = new Map();
  let ticketCount = 0;
  const liveTickets = new Map();
  const sockets = new Map();
  const waitingTickets = [];
  const pending = [];
  const sealed = [];
  const presenceAt = new Map();
  const contactInvites = new Map();
  const refusals = new Map();

  const seatHash = (secret) => sha256hex(secret);
  const sideOf = (game, secret) =>
    secret && SECRET.test(secret) ? (["white", "black"].find((s) => game.seats[s] === seatHash(secret)) ?? null) : null;
  const bearerOf = (req) => /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? null;
  const gameFor = (gameId) => {
    if (typeof gameId !== "string") refuse(400, "bad_request");
    if (!HEX64.test(gameId)) refuse(404, "game_not_found");
    return games.get(gameId) ?? refuse(404, "game_not_found");
  };
  const checkV = (v) => {
    if (typeof v !== "string" || !/^\d+\.\d+$/.test(v)) refuse(400, "bad_request");
    const major = Number(v.split(".")[0]);
    if (![1, 2, 3].includes(major)) refuse(400, "unsupported_version", { majors: [1, 2, 3] });
    if (major !== 3) refuse(400, "bad_request");
  };
  const checkPin = (v) => {
    if (typeof v !== "string" || !/^\d+\.\d+$/.test(v)) refuse(400, "bad_request");
    if (!["1", "2", "3"].includes(v.split(".")[0])) refuse(400, "unsupported_version", { majors: [1, 2, 3] });
  };
  /** Step 9 of "Order of checks (v3)": a missing id is 400, a malformed one 404, before the bearer. */
  const checkGameId = (gameId) => {
    if (gameId === undefined) refuse(400, "bad_request");
    if (typeof gameId !== "string" || !HEX64.test(gameId)) refuse(404, "game_not_found");
  };
  /** Step 10: the append body's own format, before the bearer and before the Game is asked. */
  const checkAppendBody = (body) => {
    const KINDS = ["move", "resign", "drawOffer", "drawAccept", "drawDecline", "timeResult", "contactOffer"];
    if (!Number.isInteger(body.seq) || !Number.isInteger(body.ply) || !KINDS.includes(body.kind)) refuse(400, "bad_request");
    if (typeof body.hash !== "string" || !HEX64.test(body.hash)) refuse(400, "bad_request");
    if (body.kind === "move" && !/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(body.uci ?? "")) refuse(400, "bad_request");
    const carriesResult = (body.kind === "move" && body.end === true) || body.kind === "timeResult";
    if (carriesResult !== (body.result !== undefined)) refuse(400, "bad_request");
    if (body.result !== undefined && !["1-0", "0-1", "1/2-1/2"].includes(body.result)) refuse(400, "bad_request");
    if (body.kind === "contactOffer") {
      if ((body.contactKey === undefined) === (body.contact === undefined)) refuse(400, "bad_request");
      if (body.contactKey !== undefined && !goodContactKey(body.contactKey)) refuse(400, "bad_request");
      if (body.contact !== undefined && !goodHalf(body.contact)) refuse(400, "bad_request");
    } else if (body.contactKey !== undefined || body.contact !== undefined) refuse(400, "bad_request");
  };
  const checkTimeControl = (tc) => {
    if (!tc || typeof tc.kind !== "string") refuse(400, "bad_request");
    if (tc.kind !== "correspondence") refuse(400, "unsupported_time_control");
    if (![1, 3, 7].includes(tc.days)) refuse(400, "bad_request");
  };

  function newGame({ v, timeControl, startedAt = null }) {
    const game = {
      v, gameId: randomBytes(32).toString("hex"), timeControl, seats: { white: null, black: null },
      createdAt: now(), startedAt, entries: [], openDrawBy: null, ended: null, inviteCode: null, published: false,
    };
    games.set(game.gameId, game);
    return game;
  }

  /** The seq of the latest entry the Relay has sent [side], in a read or on the live socket: the conduct count's "abandoned". */
  function sent(game, side, entries) {
    game.sentUpTo ??= { white: 0, black: 0 };
    for (const e of entries) game.sentUpTo[side] = Math.max(game.sentUpTo[side], e.seq);
  }

  function view(game, side, since) {
    sent(game, side, game.entries.filter((e) => e.seq > since));
    const latest = game.entries.at(-1);
    const turnStart = game.entries.findLast((e) => e.kind === "move")?.serverTime ?? game.startedAt;
    const status = game.ended ? "closed" : game.startedAt === null ? "waiting" : "active";
    return {
      v: game.v, gameId: game.gameId, status, side, timeControl: game.timeControl,
      createdAt: game.createdAt, startedAt: game.startedAt,
      inviteExpiresAt: game.startedAt === null ? game.createdAt + 2 * DAY_MS : null,
      latestSeq: latest?.seq ?? 0, latestPly: latest?.ply ?? 0, openDrawBy: game.openDrawBy,
      deadline: status === "active" ? turnStart + game.timeControl.days * DAY_MS : null,
      ended: game.ended, rematch: null, serverTime: now(),
      entries: game.entries.filter((e) => e.seq > since),
      ...(game.rating ? { rating: game.rating } : {}),
    };
  }

  /** The Seat's score in half points by the Game's Result; a Game closed by time takes the time rule's Result. */
  function scoreOf(game, side) {
    const { ended } = game;
    let result = ended.result;
    if (ended.reason === "resignation") result = ended.side === "white" ? "0-1" : "1-0";
    if (ended.reason === "agreement") result = "1/2-1/2";
    if (ended.reason === "time") {
      const { plies } = replay(game.entries.filter((e) => e.kind === "move").map((e) => e.uci));
      result = timeResult(plies.at(-1).pos);
    }
    if (result === "1/2-1/2") return 1;
    return (result === "1-0") === (side === "white") ? 2 : 0;
  }

  /** "The conduct count": 1 for a Seat that ran out of time without having been sent the Opponent's latest Move, or after a refusal of its own since that Move. */
  function conductOf(game, side) {
    if (game.ended.reason !== "time" || game.ended.side !== side) return 0;
    const theirs = game.entries.findLast((e) => e.kind === "move" && e.side !== side)?.seq ?? 0;
    const abandoned = theirs > 0 && (game.sentUpTo?.[side] ?? 0) < theirs;
    const refusedSince = (game.refusedAt?.[side] ?? -1) >= theirs;
    return abandoned || refusedSince ? 1 : 0;
  }

  /** Writes the result of each Seat's token when the Game closes ("Results"). */
  function writeResults(game) {
    if (!notes) return;
    const rated = Boolean(game.rating) && game.entries.some((e) => e.kind === "move");
    for (const side of ["white", "black"]) {
      const token = game.tokens?.[side];
      if (!token) continue;
      const other = game.rating?.[side === "white" ? "black" : "white"];
      notes.write(token, rated
        ? { outcome: "rated", score: scoreOf(game, side), conduct: conductOf(game, side), opponent: { rating: other.rating, deviation: other.deviation } }
        : { outcome: "unrated" });
    }
  }

  /** A read's `since` says the Seat holds every entry up to it. A key is forgotten once both Seats do (protocol.md "v3.2"). */
  function noteRead(game, side, since) {
    game.readUpTo ??= { white: 0, black: 0 };
    game.readUpTo[side] = Math.max(game.readUpTo[side], Math.min(since, game.entries.length));
    for (const e of game.entries) {
      if (e.contactKey === undefined || Math.min(game.readUpTo.white, game.readUpTo.black) < e.seq) continue;
      delete e.contactKey;
      e.contactForgotten = true;
    }
  }

  function close(game, ended) {
    game.ended = ended;
    game.openDrawBy = null;
    writeResults(game);
    const moves = game.entries.filter((e) => e.kind === "move");
    if (moves.length === 0) return;
    const first = Math.floor(moves[0].serverTime / DAY_MS);
    const end = game.entries.at(-1).serverTime;
    const result = ended.result ?? (ended.reason === "resignation" ? (ended.side === "white" ? "0-1" : "1-0") : "1/2-1/2");
    const entry = {
      game: sha256hex(game.gameId), timeControl: game.timeControl, moves: moves.map((e) => e.uci),
      days: moves.map((e) => Math.floor(e.serverTime / DAY_MS) - first + 1), endDay: Math.floor(end / DAY_MS) - first + 1,
      ending: ended.reason, result,
    };
    pending.push({ day: dateOf(end), entry: { h: sha256hex(canonicalEntry(entry)), ...entry } });
  }

  function append(game, side, body) {
    if (game.startedAt === null) refuse(409, "game_not_started");
    if (body.v !== game.v) refuse(409, "version_mismatch", { gameV: game.v });
    const latest = game.entries.at(-1);
    const latestSeq = latest?.seq ?? 0, latestPly = latest?.ply ?? 0;
    const { v, gameId, seq, ply, kind, uci, hash, end, result, contact, contactKey } = body;
    const same = game.entries[seq - 1];
    // A stored entry whose key was forgotten matches any key: a retry gets the stored entry.
    const sameKey = (stored, sent) => stored === sent || (stored === undefined && same?.contactForgotten === true);
    if (same && same.side === side && same.kind === kind && same.uci === uci && same.hash === hash && same.ply === ply && same.result === result
      && sameKey(same.contactKey, contactKey) && sameKey(same.contact, contact)) {
      return { status: 200, body: { entry: same } };
    }
    if (kind === "contactOffer" && game.entries.some((e) => e.kind === "contactOffer" && e.side === side)) refuse(409, "contact_already_offered");
    if (kind === "timeResult") {
      if (!game.ended && !game.startedAt) refuse(409, "game_not_started");
      if (!game.ended) refuse(409, "game_not_over");
      if (game.ended.reason !== "time" || game.ended.result !== undefined) refuse(409, "game_closed");
      const winner = game.ended.side === "white" ? "0-1" : "1-0";
      if (![winner, "1/2-1/2"].includes(result)) refuse(400, "bad_request");
    } else if (game.ended && kind !== "contactOffer") refuse(409, "game_closed");
    if (seq !== latestSeq + 1) refuse(409, "seq_conflict", { latestSeq });
    const toMove = latestPly % 2 === 0 ? "white" : "black";
    const other = side === "white" ? "black" : "white";
    if (kind === "move") {
      if (ply !== latestPly + 1) refuse(400, "bad_request");
      if (side !== toMove) refuse(403, "not_your_turn");
    } else if (ply !== latestPly) refuse(400, "bad_request");
    if (kind === "drawOffer") {
      if (side === toMove || latestPly === 0) refuse(403, "not_your_turn");
      if (game.openDrawBy === side) refuse(409, "draw_already_offered");
    }
    if ((kind === "drawAccept" || kind === "drawDecline") && game.openDrawBy !== other) refuse(409, "no_draw_offer");
    const entry = {
      v, gameId: game.gameId, seq, ply, side, kind, ...(contactKey ? { contactKey } : {}), ...(contact ? { contact } : {}), ...(uci ? { uci } : {}), ...(end || kind === "timeResult" ? { result } : {}),
      ...(end ? { end } : {}), hash, serverTime: now(),
    };
    game.entries.push(entry);
    if (kind === "move" || kind === "drawDecline") game.openDrawBy = null;
    if (kind === "drawOffer") game.openDrawBy = side;
    if (kind === "move" && end) close(game, { reason: "final-move", result });
    if (kind === "resign") close(game, { reason: "resignation", side });
    if (kind === "drawAccept") close(game, { reason: "agreement" });
    if (kind === "timeResult") game.ended = { ...game.ended, result };
    for (const s of ["white", "black"]) {
      const socket = sockets.get(`${game.gameId}/${s}`);
      if (socket?.send({ type: "entry", entry })) sent(game, s, [entry]);
    }
    return { status: 201, body: { entry } };
  }

  /** Pairs two Tickets into a new Game at the older one's Time Control, pinned "2.0". */
  function pair(older, ticket) {
    const game = newGame({ v: "2.0", timeControl: older.timeControl, startedAt: now() });
    game.createdAt = game.startedAt;
    const [a, b] = randomBytes(1)[0] % 2 ? [older, ticket] : [ticket, older];
    Object.assign(a, { gameId: game.gameId, side: "white" });
    Object.assign(b, { gameId: game.gameId, side: "black" });
    game.seats = { white: a.key, black: b.key };
    game.tokens = { white: a.token, black: b.token };
    if (a.shown && b.shown) game.rating = { white: a.shown, black: b.shown };
  }

  function matchAnswer(ticket) {
    if (ticket.gameId === null) {
      const others = waitingTickets.filter((t) => t.order < ticket.order && t.timeControl.days !== ticket.timeControl.days);
      const waitingTimeControls = [...new Map(others.map((t) => [t.timeControl.days, t.timeControl])).values()];
      return { status: "waiting", ticketExpiresAt: ticket.openedAt + 7 * DAY_MS, ...(waitingTimeControls.length ? { waitingTimeControls } : {}) };
    }
    const game = games.get(ticket.gameId);
    return {
      status: "matched", v: game.v, gameId: game.gameId, side: ticket.side, timeControl: game.timeControl, startedAt: game.startedAt, serverTime: now(),
      ...(game.rating ? { rating: game.rating } : {}),
    };
  }

  /** Opens a Ticket and pairs it with a waiting one at the same Time Control. [token] and [shown] are a rated Ticket's. */
  function openTicket(key, timeControl, token = null, shown = null) {
    const ticket = { key, timeControl, openedAt: now(), order: ++ticketCount, gameId: null, side: null, token, shown };
    tickets.set(key, ticket);
    const i = waitingTickets.findIndex((t) => JSON.stringify(t.timeControl) === JSON.stringify(ticket.timeControl));
    if (i < 0) waitingTickets.push(ticket);
    else pair(waitingTickets.splice(i, 1)[0], ticket);
    return ticket;
  }
  // The Matchmaker's keyed hashes of the tokens it opened a Ticket with, here the tokens in hex.
  const openedTokens = new Set();

  /** A waiting Ticket expires 7 days after it opened, and a rated one gets its result (`unrated`) then. */
  function expireTickets() {
    for (const ticket of waitingTickets.filter((t) => now() >= t.openedAt + 7 * DAY_MS)) {
      waitingTickets.splice(waitingTickets.indexOf(ticket), 1);
      tickets.delete(ticket.key);
      if (ticket.token) notes?.write(ticket.token, { outcome: "unrated" });
    }
  }

  const contactId = (id) => {
    if (typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id)) refuse(400, "bad_request");
    return id;
  };
  const contactOpened = (game) => ({
    v: game.v, gameId: game.gameId, side: game.creator, timeControl: game.timeControl,
    inviteExpiresAt: game.createdAt + 2 * DAY_MS, serverTime: now(),
  });

  const handlers = {
    health: () => ({ status: 200, body: { status: "ok", protocol: ratings ? "3.4" : "3.2", majors: [1, 2, 3], commit: "fake" } }),
    create: (body) => {
      checkTimeControl(body.timeControl);
      if (!["white", "black"].includes(body.side) || !["code", "token"].includes(body.invite ?? "code")) refuse(400, "bad_request");
      if (body.gameV !== undefined && !["2.0", "3.0"].includes(body.gameV)) refuse(400, "bad_request");
      const game = newGame({ v: body.gameV ?? "2.0", timeControl: body.timeControl });
      const seatSecret = randomBytes(32).toString("base64url");
      game.seats[body.side] = seatHash(seatSecret);
      game.creator = body.side;
      const raw = [...randomBytes(8)].map((b) => CROCKFORD[b % 32]).join("");
      game.inviteCode = raw;
      return {
        status: 201,
        body: { v: game.v, gameId: game.gameId, side: body.side, timeControl: game.timeControl, seatSecret,
          inviteCode: `${raw.slice(0, 4)}-${raw.slice(4)}`, inviteExpiresAt: game.createdAt + 2 * DAY_MS, serverTime: now() },
      };
    },
    redeem: (body) => {
      if (typeof body.inviteCode !== "string" || !SECRET.test(body.seatSecret ?? "")) refuse(400, "bad_request");
      const code = body.inviteCode.toUpperCase().replace(/[-\s]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
      if (!/^[0-9A-Z]{8}$/.test(code)) refuse(400, "bad_request");
      const game = [...games.values()].find((g) => g.inviteCode === code) ?? refuse(404, "invite_not_found");
      const side = game.creator === "white" ? "black" : "white";
      if (game.seats[side] !== null && game.seats[side] !== seatHash(body.seatSecret)) refuse(409, "invite_used");
      if (game.seats[game.creator] === seatHash(body.seatSecret)) refuse(400, "bad_request");
      if (game.seats[side] === null) {
        game.seats[side] = seatHash(body.seatSecret);
        game.startedAt = now();
      }
      return { status: 200, body: { v: game.v, gameId: game.gameId, side, timeControl: game.timeControl, startedAt: game.startedAt, serverTime: now() } };
    },
    cancel: (body, bearer) => {
      checkGameId(body.gameId);
      if (bearer === null) refuse(401, "bad_seat_secret");
      const game = gameFor(body.gameId);
      if (sideOf(game, bearer) !== game.creator) refuse(401, "bad_seat_secret");
      if (game.startedAt !== null) refuse(409, "invite_redeemed");
      games.delete(game.gameId);
      return { status: 200, body: { cancelled: true, gameId: game.gameId } };
    },
    sync: (body) => {
      const list = body.games;
      if (!Array.isArray(list) || list.length < 1 || list.length > 5 || list.some((g) => !SECRET.test(g?.seatSecret ?? ""))) refuse(400, "bad_request");
      const results = list.map(({ gameId, seatSecret, since = 0 }) => {
        try {
          const game = gameFor(gameId);
          const side = sideOf(game, seatSecret) ?? refuse(401, "bad_seat_secret");
          noteRead(game, side, since);
          return { gameId, ok: true, game: view(game, side, since) };
        } catch (error) {
          if (!(error instanceof Refusal)) throw error;
          return { gameId, ok: false, error: { code: error.code, message: error.code } };
        }
      });
      return { status: 200, body: { results } };
    },
    append: (body, bearer) => {
      checkGameId(body.gameId);
      checkAppendBody(body);
      if (bearer === null) refuse(401, "bad_seat_secret");
      const game = gameFor(body.gameId);
      const side = sideOf(game, bearer) ?? refuse(401, "bad_seat_secret");
      return append(game, side, body);
    },
    ticket: (body, bearer) => {
      checkGameId(body.gameId);
      if (bearer === null) refuse(401, "bad_seat_secret");
      const game = gameFor(body.gameId);
      const side = sideOf(game, bearer) ?? refuse(401, "bad_seat_secret");
      if (game.startedAt === null) refuse(409, "game_not_started");
      const ticket = randomBytes(100).toString("base64url");
      liveTickets.set(ticket, { gameId: game.gameId, side, expiresAt: now() + 60_000 });
      return { status: 200, body: { ticket, expiresAt: now() + 60_000 } };
    },
    matchOpen: async (body) => {
      if (!SECRET.test(body.seatSecret ?? "")) refuse(400, "bad_request");
      const key = seatHash(body.seatSecret);
      if (!tickets.has(key)) checkTimeControl(body.timeControl);
      if (notes && body.note !== undefined) {
        checkNoteForm(body.note, { fresh: true });
        const hangUpNow = hangUp;
        hangUp = false;
        const answer = await notes.open(body.note, Buffer.from(key, "hex"), (token, shown) => {
          if (openedTokens.has(hex(token))) {
            // A retry that finishes after its Ticket is gone: "waiting" with no ticketExpiresAt (v3.4).
            const opened = [...tickets.values()].find((t) => t.token && hex(t.token) === hex(token));
            return opened ? matchAnswer(opened) : { status: "waiting" };
          }
          if (tickets.has(key)) return null;
          openedTokens.add(hex(token));
          return matchAnswer(openTicket(key, body.timeControl, token, shown));
        }, { hangUp: hangUpNow });
        if (answer?.hungUp) throw HANG_UP;
        if (answer) return { status: 200, body: answer };
      } else if (!tickets.has(key)) {
        openTicket(key, body.timeControl);
      }
      return { status: 200, body: matchAnswer(tickets.get(key)) };
    },
    matchRead: (body, bearer) => {
      if (!SECRET.test(bearer ?? "")) refuse(401, "bad_seat_secret");
      const ticket = tickets.get(seatHash(bearer)) ?? refuse(404, "ticket_not_found");
      return { status: 200, body: matchAnswer(ticket) };
    },
    matchSwitch: (body, bearer) => {
      checkTimeControl(body.timeControl);
      if (!SECRET.test(bearer ?? "")) refuse(401, "bad_seat_secret");
      const ticket = tickets.get(seatHash(bearer)) ?? refuse(404, "ticket_not_found");
      if (ticket.gameId !== null) refuse(409, "ticket_matched", matchAnswer(ticket));
      const older = waitingTickets.find((t) => t.order < ticket.order && JSON.stringify(t.timeControl) === JSON.stringify(body.timeControl));
      if (!older) refuse(409, "no_ticket_waiting");
      waitingTickets.splice(waitingTickets.indexOf(older), 1);
      waitingTickets.splice(waitingTickets.indexOf(ticket), 1);
      pair(older, ticket);
      return { status: 200, body: matchAnswer(ticket) };
    },
    matchCancel: (body, bearer) => {
      if (!SECRET.test(bearer ?? "")) refuse(401, "bad_seat_secret");
      const ticket = tickets.get(seatHash(bearer)) ?? refuse(404, "ticket_not_found");
      if (ticket.gameId !== null) refuse(409, "ticket_matched", matchAnswer(ticket));
      tickets.delete(ticket.key);
      waitingTickets.splice(waitingTickets.indexOf(ticket), 1);
      if (ticket.token) notes?.write(ticket.token, { outcome: "unrated" });
      return { status: 200, body: { cancelled: true } };
    },
    contactOpen: (body) => {
      const id = contactId(body.contactInviteId);
      checkTimeControl(body.timeControl);
      if (!["white", "black"].includes(body.side) || !SECRET.test(body.seatSecret ?? "")) refuse(400, "bad_request");
      const known = contactInvites.get(id);
      if (known) {
        if (known.seats[known.creator] !== seatHash(body.seatSecret)) refuse(409, "invite_used");
        return { status: 200, body: contactOpened(known) };
      }
      const game = newGame({ v: "2.0", timeControl: body.timeControl });
      game.seats[body.side] = seatHash(body.seatSecret);
      game.creator = body.side;
      contactInvites.set(id, game);
      return { status: 201, body: contactOpened(game) };
    },
    contactRead: (body) => {
      const game = contactInvites.get(contactId(body.contactInviteId));
      if (!game || game.startedAt !== null) refuse(404, "invite_not_found");
      return { status: 200, body: { timeControl: game.timeControl, side: game.creator === "white" ? "black" : "white", inviteExpiresAt: game.createdAt + 2 * DAY_MS } };
    },
    contactRedeem: (body) => {
      const game = contactInvites.get(contactId(body.contactInviteId));
      if (!SECRET.test(body.seatSecret ?? "")) refuse(400, "bad_request");
      if (!game) refuse(404, "invite_not_found");
      const side = game.creator === "white" ? "black" : "white";
      if (game.seats[side] !== null && game.seats[side] !== seatHash(body.seatSecret)) refuse(409, "invite_used");
      if (game.seats[game.creator] === seatHash(body.seatSecret)) refuse(409, "invite_used");
      if (game.seats[side] === null) {
        game.seats[side] = seatHash(body.seatSecret);
        game.startedAt = now();
      }
      return { status: 200, body: { v: game.v, gameId: game.gameId, side, timeControl: game.timeControl, startedAt: game.startedAt, serverTime: now() } };
    },
    contactCancel: (body, bearer) => {
      const id = contactId(body.contactInviteId);
      if (bearer === null) refuse(401, "bad_seat_secret");
      const game = contactInvites.get(id) ?? refuse(404, "game_not_found");
      if (sideOf(game, bearer) !== game.creator) refuse(401, "bad_seat_secret");
      if (game.startedAt !== null) refuse(409, "invite_redeemed");
      games.delete(game.gameId);
      contactInvites.delete(id);
      return { status: 200, body: { cancelled: true, gameId: game.gameId } };
    },
    noteSettle: async (body) => {
      checkNoteForm(body.note);
      return { status: 200, body: await notes.settle(body.note) };
    },
    noteRenew: async (body) => {
      checkNoteForm(body.note);
      return { status: 200, body: await notes.renew(body.note) };
    },
    noteKeys: () => ({ status: 200, body: notes.keysAnswer() }),
    logIndex: () => ({
      status: 200,
      body: { first: sealed[0]?.day ?? null, latest: sealed.at(-1)?.day ?? null, days: sealed.map(({ entries, ...d }) => d) },
    }),
    logDay: (body) => {
      const day = sealed.find((d) => d.day === body.day) ?? refuse(404, "not_found");
      return { status: 200, body: day };
    },
    logEntry: (body) => {
      const day = sealed.find((d) => d.day === body.day) ?? refuse(404, "not_found");
      const i = day.entries.findIndex((e) => e.h === body.h);
      if (i < 0) refuse(404, "not_found");
      const leaves = day.entries.map((e) => Buffer.from(e.h, "hex"));
      const { entries, ...record } = day;
      return { status: 200, body: { ...record, i, proof: auditPath(i, leaves).map((b) => b.toString("hex")), entry: entries[i] } };
    },
  };

  const server = createServer(async (req, res) => {
    requests.push({ method: req.method, url: req.url });
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    const answer = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    try {
      const path = req.url.split("?")[0];
      const known = Object.keys(ROUTES).some((r) => r.endsWith(` ${path}`)) && (ratings || !path.startsWith("/v3/note/"));
      const handler = ROUTES[`${req.method} ${path}`];
      if (!known) refuse(404, "not_found");
      if (!handler) refuse(405, "method_not_allowed");
      if (req.url.includes("?")) refuse(400, "bad_request");
      const injected = refusals.get(`${req.method} ${path}`);
      if (injected) {
        refusals.delete(`${req.method} ${path}`);
        if (injected[0] === 422 && path === "/v3/events") refusedEntry(bytes, bearerOf(req));
        refuse(...injected);
      }
      if (bytes.length > 4096) refuse(413, "body_too_large");
      expireTickets();
      let body = null;
      if (req.method === "POST") {
        try {
          body = JSON.parse(bytes.toString("utf8"));
        } catch {
          refuse(400, "bad_request");
        }
        if (body === null || typeof body !== "object" || Array.isArray(body)) refuse(400, "bad_request");
        if (handler === "append") checkPin(body.v);
        else checkV(body.v);
      }
      const { status, body: out } = await handlers[handler](body, bearerOf(req));
      answer(status, out);
    } catch (error) {
      if (error === HANG_UP) return req.socket.destroy();
      if (!(error instanceof Refusal)) throw error;
      answer(error.status, { error: { code: error.code, message: error.code, ...error.fields } });
    }
  });

  server.on("upgrade", (req, socket) => {
    requests.push({ method: req.method, url: req.url, upgrade: true });
    const fail = (status, code) => {
      const body = JSON.stringify({ error: { code, message: code } });
      socket.end(`HTTP/1.1 ${status} Refused\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
    };
    if (req.url !== "/v3/live") return fail(req.url.startsWith("/v3/live?") ? 400 : 404, req.url.includes("?") ? "bad_request" : "not_found");
    const values = (req.headers["sec-websocket-protocol"] ?? "").split(",").map((v) => v.trim());
    const ticket = values.find((v) => v.startsWith("ticket."))?.slice(7);
    if (values.length !== 2 || !values.includes("chessfax.v3") || !/^[A-Za-z0-9_-]{133}[AQgw]$/.test(ticket ?? "")) return fail(400, "bad_request");
    const opened = liveTickets.get(ticket);
    liveTickets.delete(ticket);
    if (!opened || opened.expiresAt < now()) return fail(401, "bad_live_ticket");
    const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: chessfax.v3\r\n\r\n`);
    const key = `${opened.gameId}/${opened.side}`;
    const peer = `${opened.gameId}/${opened.side === "white" ? "black" : "white"}`;
    sockets.get(key)?.close(4001);
    const conn = wsConnection(socket, {
      onText: (text) => {
        let message;
        try {
          message = JSON.parse(text);
        } catch {}
        if (text.length > 256 || message?.type !== "ping") return conn.send({ type: "error", code: "bad_request" });
        presenceAt.set(key, now());
        conn.send(presence(key, peer));
      },
      onClose: () => {
        if (sockets.get(key) === conn) sockets.delete(key);
        presenceAt.delete(key);
        sockets.get(peer)?.send(presence(peer, key));
      },
    });
    sockets.set(key, conn);
    presenceAt.set(key, now());
    sockets.get(peer)?.send(presence(peer, key));
  });

  /** A referee refusal of an entry: the Seat's latest refused entry, at the Game's latest seq, for the conduct count. */
  function refusedEntry(bytes, bearer) {
    try {
      const game = games.get(JSON.parse(bytes.toString("utf8")).gameId);
      const side = game && sideOf(game, bearer);
      if (side) (game.refusedAt ??= {})[side] = game.entries.at(-1)?.seq ?? 0;
    } catch {}
  }

  let hangUp = false;

  function presence(self, peer) {
    const here = (k) => sockets.has(k) && now() - (presenceAt.get(k) ?? -Infinity) <= 10_000;
    return { type: "presence", live: here(self) && here(peer), opponent: here(peer) ? "here" : "gone", serverTime: now() };
  }

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    requests,
    /**
     * Seals every day up to the last that holds a pending entry, empty days included, as the 00:05 UTC
     * trigger would. An entry whose day is already sealed goes in the earliest unsealed day.
     */
    seal() {
      const nextDay = (day) => dateOf(Date.parse(`${day}T00:00:00Z`) + DAY_MS);
      const unsealed = (day) => (sealed.length && day <= sealed.at(-1).day ? nextDay(sealed.at(-1).day) : day);
      for (const p of pending) p.day = unsealed(p.day);
      const last = pending.map((p) => p.day).sort().at(-1);
      let day = sealed.length ? nextDay(sealed.at(-1).day) : pending.map((p) => p.day).sort()[0];
      while (last && day <= last) {
        const entries = pending.filter((p) => p.day === day).map((p) => p.entry).sort((a, b) => (a.h < b.h ? -1 : 1));
        const root = mth(entries.map((e) => Buffer.from(e.h, "hex"))).toString("hex");
        const record = { day, prev: sealed.at(-1)?.fingerprint ?? "0".repeat(64), count: entries.length, root };
        sealed.push({ ...record, fingerprint: sha256hex(canonicalDay(record)), entries });
        day = nextDay(day);
      }
      pending.length = 0;
    },
    /** Closes every live socket, as the Relay does when a Game is deleted or an instance restarts. */
    dropSockets(code = 1001) {
      for (const conn of sockets.values()) conn.close(code);
    },
    /** Answers the next request to [route] ("POST /v3/events") with this error, for one request. */
    refuseNext(route, status, code, fields = {}) {
      refusals.set(route, [status, code, fields]);
    },
    /** Sends [text] as it is, as one text frame, on every live socket. */
    sendRaw(text) {
      for (const conn of sockets.values()) conn.sendText(text);
    },
    /** Closes a Game by time, as the Relay does when the side to move's Deadline passes. Adds no entry. */
    closeByTime(gameId) {
      const game = games.get(gameId);
      const plies = game.entries.findLast((e) => e.kind === "move")?.ply ?? 0;
      game.ended = { reason: "time", side: plies % 2 === 0 ? "white" : "black" };
      game.openDrawBy = null;
      writeResults(game);
    },
    /** The store of notes, for a test to look into. */
    notes,
    /** Replaces the signing key, as a rotation does: the old key is accepted 181 more days. */
    rotateNoteKey: () => notes.rotate(),
    /** Takes a key out at once, as for a leaked key: its notes get 401 bad_note. */
    revokeNoteKey: (kid) => notes.revoke(kid),
    /** The next rated POST /v3/match stops after the Matchmaker's step and closes the connection: its answer is lost. */
    hangUpNextMatch: () => {
      hangUp = true;
    },
    /** Makes every live ticket fail to open, as a replaced ticket key does. */
    forgetTickets: () => liveTickets.clear(),
    close: () => new Promise((resolve) => {
      for (const conn of sockets.values()) conn.close(1001);
      server.closeAllConnections();
      server.close(resolve);
    }),
  };
}

/** A server-side WebSocket over a raw socket: text frames, ping and close (RFC 6455). */
function wsConnection(socket, { onText, onClose }) {
  let buffer = Buffer.alloc(0);
  let closed = false;
  const frame = (opcode, payload) => {
    const len = payload.length;
    const head = len < 126 ? Buffer.from([0x80 | opcode, len]) : Buffer.from([0x80 | opcode, 126, len >> 8, len & 255]);
    socket.write(Buffer.concat([head, payload]));
  };
  const finish = () => {
    if (closed) return;
    closed = true;
    onClose();
  };
  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const opcode = buffer[0] & 15;
      let len = buffer[1] & 127, offset = 2;
      if (len === 126) {
        len = buffer.readUInt16BE(2);
        offset = 4;
      }
      if (buffer.length < offset + 4 + len) return;
      const mask = buffer.subarray(offset, offset + 4);
      const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + len)).map((b, i) => b ^ mask[i % 4]);
      buffer = buffer.subarray(offset + 4 + len);
      if (opcode === 1) onText(payload.toString("utf8"));
      if (opcode === 9) frame(10, payload);
      if (opcode === 8) {
        if (!closed) frame(8, payload.subarray(0, 2));
        socket.end();
        finish();
      }
    }
  });
  socket.on("close", finish);
  socket.on("error", finish);
  return {
    send: (message) => {
      if (closed) return false;
      frame(1, Buffer.from(JSON.stringify(message)));
      return true;
    },
    sendText: (text) => !closed && frame(1, Buffer.from(text)),
    close: (code) => {
      if (closed) return;
      const payload = Buffer.alloc(2);
      payload.writeUInt16BE(code);
      frame(8, payload);
      socket.end();
      finish();
    },
  };
}
