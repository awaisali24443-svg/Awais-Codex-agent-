// Long-lived process boot (split from src/server.js): same PORT env,
// same listen + supervisor start, same log line.
import { createApp } from "./app.js";

export function startServer() {
  const port = Number(process.env.PORT || 4173);
  const { server, startSupervisor } = createApp();
  server.listen(port, () => { startSupervisor();
    console.log(`WAIS Studio listening on :${port} (mock=${process.env.BEAST_MOCK === "1"})`); });
}
