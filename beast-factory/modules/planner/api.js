// Planner — API surface (no direct route; wired into POST /api/missions in
// src/server.js: every user task without projectId and with plan !== false
// is planned by Hydrogen before its mission is created).
export const ROUTES = ["POST /api/missions (planner runs first for user tasks)"];
