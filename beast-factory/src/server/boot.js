// Long-lived process boot (split from src/server.js): same PORT env,
// same listen + supervisor start, same log line.
import { createApp } from "./app.js";
import { mockAllowed } from "../config.js";

// PORT=abc used to become NaN and crash listen() with a stack; an
// out-of-range port did the same. Validate up front with a clear error.
export function parsePort(raw) {
  if (raw === undefined || raw === null || raw === "") return 4173;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error(`invalid PORT ${JSON.stringify(String(raw))}: expected an integer 0-65535`);
  return port;
}

export function startServer({ env = process.env, createAppImpl = createApp,
  exit = (code) => process.exit(code), signals = true } = {}) {
  const port = parsePort(env.PORT);
  const { server, store, startSupervisor, stopSupervisor } = createAppImpl({ env });
  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) { exit(1); return; } // second signal: force out
    shuttingDown = true;
    console.log(`${signal} received — stopping supervisor, closing server, flushing store`);
    try { stopSupervisor?.(); } catch {}
    const force = setTimeout(() => exit(1), 10_000);
    force.unref?.();
    try {
      await new Promise((resolve) => server.close(() => resolve()));
      // Flush pending state (leases, archive stamps, ledger rows) so a
      // rolling deploy does not lose the last window's writes.
      await Promise.race([Promise.resolve(store?.flush?.()),
        new Promise((resolve) => setTimeout(resolve, 5000).unref?.())]);
      clearTimeout(force);
      exit(0);
    } catch (e) {
      console.error("graceful shutdown failed:", e?.message || e);
      clearTimeout(force);
      exit(1);
    }
  }
  if (signals) {
    process.once("SIGTERM", () => shutdown("SIGTERM"));
    process.once("SIGINT", () => shutdown("SIGINT"));
  }
  // EADDRINUSE etc. must be a clear fatal, not an unhandled 'error' crash
  // after the supervisor has already started spending.
  server.once("error", (e) => {
    console.error(`server failed to listen on :${port}: ${e?.message || e}`);
    try { stopSupervisor?.(); } catch {}
    exit(1);
  });
  server.listen(port, () => { startSupervisor();
    // Mock is refused in production; the log must not claim it there.
    const mock = mockAllowed(env);
    console.log(`Awais Codex listening on :${server.address()?.port ?? port} (mock=${mock})`); });
  return { server, port, shutdown };
}
