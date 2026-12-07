// Adds one Game to the Seats file at argv[2] through updateSeats, holding the lock for argv[4] ms,
// so a test can run several processes against one file at once.
import { updateSeats, addGame } from "../../src/seats.js";

const [path, gameId, holdMs] = process.argv.slice(2);
await updateSeats(path, async (seats) => {
  await new Promise((resolve) => setTimeout(resolve, Number(holdMs)));
  addGame(seats, { relay: "http://127.0.0.1:1", gameId, seatSecret: gameId.slice(0, 43), side: "white", v: "2.0" });
});
