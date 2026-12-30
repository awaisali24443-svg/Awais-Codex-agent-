// Storage — API surface (routes wired in src/server.js composition root)
export const ROUTES = ["GET /healthz liveness (always 200, degraded disclosed)", "GET /readyz readiness (503 until state servable)"];
