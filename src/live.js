// The live socket (protocol.md "The live socket (v3)"): a one-use ticket from `POST /v3/live/ticket`,
// then `GET /v3/live` offering `chessfax.v3` and `ticket.<ticket>`. The socket only says that
// something changed: every change is read again through `POST /v3/sync`, which is also the fallback
// when the socket cannot open. Polling misses nothing but presence.

export const TIMING = { pingMs: 5_000, backoffStartMs: 5_000, backoffMaxMs: 60_000, reopenMs: 1_000 };

// Ticket answers that a new ticket cannot change: following stops with the error.
const FATAL = new Set(["game_not_found", "bad_seat_secret", "version_mismatch", "unsupported_version"]);

/** The subprotocol list of the upgrade: the only place the ticket goes. */
export const liveProtocols = (ticket) => ["chessfax.v3", `ticket.${ticket}`];

export const liveUrl = (base) => {
  const url = new URL("/v3/live", base);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.href;
};

/**
 * Follows one Game until [isOver] says it is over or [signal] aborts. [readGame] reads the Game through
 * `/v3/sync`; [onPresence] gets each presence message. Follows "What a client does when the socket
 * closes or fails": no reconnect after 4001; after a failed open, one new ticket at once, then
 * polling with a wait from 5 seconds doubling to 60; after any other close, a read, then a new
 * ticket after `reopenMs`, so a socket that keeps closing is never reopened in a tight loop.
 * Each socket reads the Game once it opens, so an entry appended between the last read and the open
 * is not missed. `expiresAt` is never compared with this machine's clock. A read that fails, or a ticket answer no
 * retry can change, ends the follow with that error.
 */
export async function follow({ relay, seat, readGame, isOver, onPresence = () => {}, onNote = () => {}, signal, WebSocketImpl = WebSocket, timing = TIMING }) {
  timing = { ...TIMING, ...timing };
  let wait = timing.backoffStartMs;
  let failedOpens = 0;
  let state = await readGame();
  const done = () => isOver(state) || signal?.aborted;
  while (!done()) {
    const outcome = await openOnce({ relay, seat, WebSocketImpl, signal, pingMs: timing.pingMs, onPresence, onNote, onChange: async () => (state = await readGame()), isOver: () => isOver(state) });
    if (outcome.kind === "error") throw outcome.error;
    if (outcome.kind === "replaced") {
      onNote("another client took this Seat's live socket; not reconnecting");
      return state;
    }
    if (outcome.kind === "opened") {
      wait = timing.backoffStartMs;
      failedOpens = 0;
      state = await readGame();
      if (!done()) await sleep(timing.reopenMs, signal);
      continue;
    }
    failedOpens++;
    if (failedOpens === 1) continue;
    onNote(`live socket did not open (${outcome.reason}); polling every ${wait / 1000} s`);
    state = await readGame();
    if (done()) break;
    await sleep(wait, signal);
    state = await readGame();
    wait = Math.min(wait * 2, timing.backoffMaxMs);
  }
  return state;
}

/**
 * Opens one socket and holds it until it closes. Answers "failed" (it never opened), "replaced"
 * (4001), "opened" (any other close) or "error" (a read or a ticket answer that ends the follow).
 */
async function openOnce({ relay, seat, WebSocketImpl, signal, pingMs, onPresence, onNote, onChange, isOver }) {
  let ticket;
  try {
    ({ ticket } = await relay.liveTicket(seat));
  } catch (error) {
    if (FATAL.has(error.code)) return { kind: "error", error };
    return { kind: "failed", reason: error.code ?? error.message };
  }
  // Stopped while the ticket was asked for: an abort listener added now would never fire, and the
  // socket would be held open for good.
  if (signal?.aborted) return { kind: "failed", reason: "stopped" };
  return new Promise((resolve) => {
    const ws = new WebSocketImpl(liveUrl(relay.base), liveProtocols(ticket));
    let opened = false;
    let failure = null;
    let ping;
    let pending = Promise.resolve();
    const stop = () => ws.close(1000);
    signal?.addEventListener("abort", stop, { once: true });
    const readAgain = () => {
      pending = pending.then(onChange).then(() => {
        if (isOver()) stop();
      }).catch((error) => {
        failure ??= error;
        stop();
      });
    };
    ws.addEventListener("open", () => {
      opened = true;
      ws.send(JSON.stringify({ type: "ping" }));
      ping = setInterval(() => ws.send(JSON.stringify({ type: "ping" })), pingMs);
      readAgain();
    });
    ws.addEventListener("message", (event) => {
      let message;
      try {
        message = JSON.parse(String(event.data));
      } catch {
        onNote("the relay sent a socket message that is not JSON; ignored");
        return;
      }
      if (message?.type === "presence") onPresence(message);
      else if (message?.type === "error") onNote(`the relay refused a socket message (${message.code})`);
      else if (message?.type === "entry") readAgain();
    });
    let settled = false;
    const finish = async (code) => {
      if (settled) return;
      settled = true;
      clearInterval(ping);
      signal?.removeEventListener("abort", stop);
      await pending;
      if (failure) resolve({ kind: "error", error: failure });
      else if (!opened) resolve({ kind: "failed", reason: code === undefined ? "refused" : `closed before opening (${code})` });
      else if (code === 4001) resolve({ kind: "replaced" });
      else resolve({ kind: "opened" });
    };
    ws.addEventListener("close", (event) => finish(event.code));
    // Node 22's WebSocket fires "error" and no "close" when the upgrade is refused.
    ws.addEventListener("error", () => {
      if (!opened) finish(undefined);
    });
  });
}

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
