// Team Bus — API surface (routes wired in src/server.js composition root;
// per-factory services/request-service mounted via factories/_runtime.js).
export const ROUTES = [
  "GET /api/team/services", "GET /api/team/status", "GET /api/team/requests",
  "POST /api/team/requests", "POST /api/team/requests/:id/accept",
  "POST /api/team/requests/:id/complete", "POST /api/team/requests/:id/block",
  "POST /api/team/requests/:id/execute", "GET /api/missions/:id/timeline",
  "GET /api/factories/:slug/services", "POST /api/factories/:slug/request-service",
];
