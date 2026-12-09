// INFERRED Luma isolation: the proof worker evaluates JavaScript that arrived
// through the Pin's egress, which Center cannot authenticate as Google's, in
// JSDOM, which is not a security sandbox. This host runs that worker in its own
// container: no secrets in its environment or filesystem, no volume, and a
// network that reaches nothing but Center. It relays the worker's line protocol
// over one TCP connection at a time and holds no state of its own.
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const WORKER = join(dirname(fileURLToPath(import.meta.url)), "youtube-proof-worker.mjs");
const PORT = 18082;
let active = null;

function close(session) {
  if (session.closed) return;
  session.closed = true;
  if (active === session) active = null;
  session.child?.kill("SIGKILL");
  session.socket.destroy();
}

const server = createServer((socket) => {
  const session = { socket, child: null, closed: false };
  socket.on("error", () => close(session));
  socket.on("close", () => close(session));
  // The worker starts on the first byte, so a connection that only probes the
  // port (the container health check) never displaces the session in use.
  socket.on("data", (chunk) => {
    if (session.closed) return;
    if (!session.child) {
      if (active) close(active);
      active = session;
      const child = spawn(process.execPath, ["--no-env-file", WORKER], {
        env: { NODE_ENV: "production", DO_NOT_TRACK: "1" },
        stdio: ["pipe", "pipe", "ignore"],
      });
      session.child = child;
      child.on("exit", () => close(session));
      child.on("error", () => close(session));
      child.stdin.on("error", () => close(session));
      child.stdout.on("error", () => close(session));
      child.stdout.on("data", (output) => { if (!socket.destroyed) socket.write(output); });
    }
    if (!session.child.stdin.destroyed) session.child.stdin.write(chunk);
  });
});
const shutdown = () => {
  if (active) close(active);
  server.close(() => process.exit(0));
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
server.on("error", () => process.exit(1));
server.listen(PORT, "0.0.0.0");
