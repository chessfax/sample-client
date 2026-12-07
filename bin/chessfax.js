#!/usr/bin/env node
// chessfax: a command-line client for ChessFax, protocol 3.0. Run with no command for the help.
// The version check runs before any other module loads: Node 20's WebSocket cannot open the live
// socket, and its error would be far from the cause.

const major = Number(process.versions.node.split(".")[0]);
if (major < 22) {
  console.error(`chessfax needs Node 22 or later; this is Node ${process.versions.node}.`);
  process.exit(1);
}
const { run } = await import("../src/cli.js");
await run(process.argv.slice(2));
