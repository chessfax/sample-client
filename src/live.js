// The live socket (protocol.md "The live socket (v3)"): a one-use ticket from `POST /v3/live/ticket`,
// then `GET /v3/live` offering `chessfax.v3` and `ticket.<ticket>`. The socket only says that
// something changed: every change is read again through `POST /v3/sync`, which is also the fallback
// when the socket cannot open. Polling misses nothing but presence.

export const TIMING = { pingMs: 5_000, backoffStartMs: 5_000, backoffMaxMs: 60_000 };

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
 * ticket. `expiresAt` is never compared with this machine's clock.
 */
export async function follow({ relay, seat, readGame, isOver, onPresence = () => {}, onNote = () => {}, signal, WebSocketImpl = WebSocket, timing = TIMING }) {
  let wait = timing.backoffStartMs;
  let failedOpens = 0;
  let state = await readGame();
  while (!isOver(state) && !signal?.aborted) {
    const outcome = await openOnce({ relay, seat, WebSocketImpl, signal, pingMs: timing.pingMs, onPresence, onChange: async () => (state = await readGame()), isOver: () => isOver(state) });
    if (outcome.kind === "replaced") {
      onNote("another client took this Seat's live socket; not reconnecting");
      return state;
    }
    if (outcome.kind === "opened") {
      wait = timing.backoffStartMs;
      failedOpens = 0;
      state = await readGame();
      continue;
    }
    failedOpens++;
    if (failedOpens === 1) continue;
    onNote(`live socket did not open (${outcome.reason}); polling every ${wait / 1000} s`);
    state = await readGame();
    await sleep(wait, signal);
    state = await readGame();
    wait = Math.min(wait * 2, timing.backoffMaxMs);
  }
  return state;
}

/** Opens one socket and holds it until it closes. Answers "failed" (it never opened), "replaced" (4001) or "opened". */
async function openOnce({ relay, seat, WebSocketImpl, signal, pingMs, onPresence, onChange, isOver }) {
  let ticket;
  try {
    ({ ticket } = await relay.liveTicket(seat));
  } catch (error) {
    return { kind: "failed", reason: error.code ?? error.message };
  }
  return new Promise((resolve) => {
    const ws = new WebSocketImpl(liveUrl(relay.base), liveProtocols(ticket));
    let opened = false;
    let ping;
    let pending = Promise.resolve();
    const stop = () => ws.close(1000);
    signal?.addEventListener("abort", stop, { once: true });
    ws.addEventListener("open", () => {
      opened = true;
      ws.send(JSON.stringify({ type: "ping" }));
      ping = setInterval(() => ws.send(JSON.stringify({ type: "ping" })), pingMs);
    });
    ws.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (message.type === "presence") onPresence(message);
      if (message.type === "entry") {
        pending = pending.then(onChange).then(() => {
          if (isOver()) stop();
        });
      }
    });
    ws.addEventListener("close", async (event) => {
      clearInterval(ping);
      signal?.removeEventListener("abort", stop);
      await pending;
      if (!opened) resolve({ kind: "failed", reason: `closed before opening (${event.code})` });
      else if (event.code === 4001) resolve({ kind: "replaced" });
      else resolve({ kind: "opened" });
    });
    ws.addEventListener("error", () => {});
  });
}

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
