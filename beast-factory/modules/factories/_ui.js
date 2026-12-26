// Factory UI helpers — shared allowlist + descriptor lookup.
// Live controller stays public/app.js (ESM cutover deferred, owner review).
import { FACTORIES } from "./registry.js";

export const FACTORY_UI_SLUGS = FACTORIES.map((f) => f.slug);
export const isFactoryUiSlug = (slug) => FACTORY_UI_SLUGS.includes(slug);
export const factoryUiPath = (slug) => `/modules/factories/${slug}/ui.js`;
