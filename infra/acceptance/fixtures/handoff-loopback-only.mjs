// Runs before the API and worker (and is inherited by the native SDK subprocess).
import net from "node:net";

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host =
    typeof options === "object" ? options?.host : typeof args[1] === "string" ? args[1] : undefined;
  if (host && !["localhost", "127.0.0.1", "::1", "[::1]"].includes(host))
    throw Error("Only loopback services are available in hiring acceptance");
  return connect.apply(this, args);
};
