// One function per v3 request. Each builds the request from src/requests.js, sends it, and returns
// the answer's body. Ids and secrets go in the body or the bearer, never in the path.

import { request, V_NOTE } from "./requests.js";
import { send } from "./transport.js";

export function relayClient(base, fetchImpl = fetch, timeoutMs = undefined) {
  const call = async (name, options) => (await send(base, request(name, options), fetchImpl, timeoutMs)).body;
  return {
    base,
    health: () => call("health"),

    /** A new Game with an Invite Code (`invite: "code"`) or a join token (`"token"`). No `gameV`: the Game gets the default pin. */
    createGame: ({ side, timeControl, invite = "code", gameV }) =>
      call("games_create", { body: { ...(gameV ? { gameV } : {}), side, timeControl, invite } }),
    redeemInvite: ({ inviteCode, seatSecret }) => call("invite_redeem", { body: { inviteCode, seatSecret } }),
    joinGame: ({ gameId, joinToken, seatSecret }) => call("game_join", { body: { gameId, joinToken, seatSecret } }),
    cancelInvite: ({ gameId, seatSecret }) => call("invite_cancel", { body: { gameId }, bearer: seatSecret }),

    /** Reads 1 to 5 Games, each with its own seat secret: `games` is a list of { gameId, seatSecret, since }. */
    sync: (games) => call("sync", { body: { games } }),
    /** Appends one entry. [entry] carries `v`, the Game's pin. */
    append: ({ gameId, seatSecret, entry }) => {
      const { v, ...rest } = entry;
      return call("events_append", { body: { v, gameId, ...rest }, bearer: seatSecret });
    },
    liveTicket: ({ gameId, seatSecret }) => call("live_ticket", { body: { gameId }, bearer: seatSecret }),

    /** Opens a Find an opponent Ticket; with [note] (a note or "new") it is rated (v3.4) and the answer carries `note` and `token`. */
    openTicket: ({ timeControl, seatSecret, note }) =>
      call("match_open", { body: note === undefined ? { timeControl, seatSecret } : { v: V_NOTE, timeControl, seatSecret, note } }),
    readTicket: ({ seatSecret }) => call("match_read", { bearer: seatSecret }),
    cancelTicket: ({ seatSecret }) => call("match_cancel", { body: {}, bearer: seatSecret }),
    /** Pairs a waiting Ticket with an older Ticket waiting at [timeControl], one of its `waitingTimeControls`. */
    switchTicket: ({ seatSecret, timeControl }) => call("match_switch", { body: { timeControl }, bearer: seatSecret }),

    openContactInvite: ({ contactInviteId, side, timeControl, seatSecret }) =>
      call("contact_invite_open", { body: { contactInviteId, side, timeControl, seatSecret } }),
    readContactInvite: ({ contactInviteId }) => call("contact_invite_read", { body: { contactInviteId } }),
    redeemContactInvite: ({ contactInviteId, seatSecret }) =>
      call("contact_invite_redeem", { body: { contactInviteId, seatSecret } }),
    cancelContactInvite: ({ contactInviteId, seatSecret }) =>
      call("contact_invite_cancel", { body: { contactInviteId }, bearer: seatSecret }),

    logIndex: () => call("log_index"),
    logDay: ({ day }) => call("log_day", { body: { day } }),
    logEntry: ({ day, h }) => call("log_entry", { body: { day, h } }),
    find: (keys) => call("find", { body: keys }),

    settleNote: ({ note }) => call("note_settle", { body: { v: V_NOTE, note } }),
    renewNote: ({ note }) => call("note_renew", { body: { v: V_NOTE, note } }),
    noteKeys: () => call("note_keys"),
  };
}
