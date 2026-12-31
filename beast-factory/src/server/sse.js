// SSE client registry + broadcast (split from src/server.js).

export function createSse() {
  const sseClients = new Set();
  const broadcast = (type, data) => {
    for (const res of [...sseClients]) {
      if (res.writableEnded || res.destroyed) { sseClients.delete(res); continue; }
      try { res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`); }
      catch { sseClients.delete(res); } // dead client must never break the mutation that triggered the broadcast
    }
  };
  return { sseClients, broadcast };
}
