// Architect Factory — API routes (mounted by modules/factories/routers.js).
import FACTORY from "./data.js";
import { factoryRoutes } from "../_runtime.js";
export const ROUTES = [`GET /api/factories/${FACTORY.slug}`, `GET /api/factories/${FACTORY.slug}/skills`,
  `POST /api/factories/${FACTORY.slug}/missions`, `POST /api/factories/${FACTORY.slug}/run`, `GET /api/factories/${FACTORY.slug}/services`,
  `POST /api/factories/${FACTORY.slug}/request-service`];
export const routes = (ctx) => factoryRoutes(FACTORY, ctx);
export default routes;
