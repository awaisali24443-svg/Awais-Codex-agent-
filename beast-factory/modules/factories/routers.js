// Factory routers — mounts every factory module's api.js routes.
// Composition only; auth/body/flush stay in src/server.js.
import { routes as mainOffice } from "./main-office/api.js";
import { routes as architect } from "./architect/api.js";
import { routes as code } from "./code/api.js";
import { routes as qa } from "./qa/api.js";
import { routes as research } from "./research/api.js";
import { routes as design } from "./design/api.js";
import { routes as security } from "./security/api.js";
import { routes as deploy } from "./deploy/api.js";
import { routes as video } from "./video/api.js";
import { routes as study } from "./study/api.js";

const MOUNTERS = [mainOffice, architect, code, qa, research, design, security, deploy, video, study];

// Returns { status, body } when a factory route matches, else null.
export async function handleFactoryRoute(method, path, body, ctx) {
  for (const mount of MOUNTERS)
    for (const route of mount(ctx))
      if (route.method === method && route.path === path) return route.handler(body || {});
  return null;
}
export const FACTORY_ROUTE_COUNT = MOUNTERS.length;
