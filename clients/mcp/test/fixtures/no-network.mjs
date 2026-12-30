// Preloaded with `node --import` by no-settings.test.ts: any network use writes a marker to stderr and fails.
import net from "node:net";

const blocked = (what) => {
  process.stderr.write(`NETWORK_USED ${what}\n`);
  return new Error(`network blocked in test: ${what}`);
};

globalThis.fetch = async (input) => {
  throw blocked(`fetch ${String(input)}`);
};
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  // Pipes (a path) are not network; anything with a port or host is.
  const first = args[0];
  if (typeof first === "string" && Number.isNaN(Number(first))) return connect.apply(this, args);
  throw blocked("socket connect");
};
