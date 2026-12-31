// Architect Factory — API routes (mounted by modules/factories/routers.js).
import FACTORY from "./data.js";
import { factoryRoutes } from "../_runtime.js";
export const routes = (ctx) => factoryRoutes(FACTORY, ctx);
export default routes;
