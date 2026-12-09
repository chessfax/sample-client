// Every request of protocol v3.0 ("Request shapes (v3)" in protocol.md) and the three of v3.4's rating
// note ("Requests (v3.4)"), as a fixed method and path.
// No path holds an id: the ids travel in the JSON body, and the live socket carries a one-use ticket.
// test/vectors.test.js checks this table against protocol/vectors/requests-v3.json and the v3.4 table.

export const V = "3.0";
/** The `v` of a request that carries a rating note (protocol.md "Requests (v3.4)"). */
export const V_NOTE = "3.4";

export const REQUESTS = {
  health: { method: "GET", path: "/health" },
  games_create: { method: "POST", path: "/v3/games" },
  invite_redeem: { method: "POST", path: "/v3/invites/redeem" },
  game_join: { method: "POST", path: "/v3/games/join" },
  invite_cancel: { method: "POST", path: "/v3/invites/cancel" },
  sync: { method: "POST", path: "/v3/sync" },
  events_append: { method: "POST", path: "/v3/events" },
  live_ticket: { method: "POST", path: "/v3/live/ticket" },
  live: { method: "GET", path: "/v3/live" },
  match_open: { method: "POST", path: "/v3/match" },
  match_read: { method: "GET", path: "/v3/match" },
  match_cancel: { method: "POST", path: "/v3/match/cancel" },
  match_switch: { method: "POST", path: "/v3/match/switch" },
  contact_invite_open: { method: "POST", path: "/v3/contact-invites/open" },
  contact_invite_read: { method: "POST", path: "/v3/contact-invites/read" },
  contact_invite_redeem: { method: "POST", path: "/v3/contact-invites/redeem" },
  contact_invite_cancel: { method: "POST", path: "/v3/contact-invites/cancel" },
  log_index: { method: "GET", path: "/v3/log" },
  log_day: { method: "POST", path: "/v3/log/day" },
  log_entry: { method: "POST", path: "/v3/log/entry" },
  find: { method: "POST", path: "/v3/find" },
  note_settle: { method: "POST", path: "/v3/note/settle" },
  note_renew: { method: "POST", path: "/v3/note/renew" },
  note_keys: { method: "GET", path: "/v3/note/keys" },
};

/**
 * The request [name] with its body and, for a request that acts as one Seat, the bearer. A POST body
 * gets `v` first: "3.0", or for an append the Game's pin, which the caller puts in [body].
 */
export function request(name, { body = null, bearer = null } = {}) {
  const { method, path } = REQUESTS[name];
  const headers = bearer === null ? {} : { Authorization: `Bearer ${bearer}` };
  if (method === "GET") return { name, method, path, headers, body: null };
  return { name, method, path, headers, body: { v: V, ...body } };
}
