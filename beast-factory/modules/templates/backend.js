// Templates/design-system module: curated metadata index (index-data.js,
// generated), WAIS design tokens (tokens.js), deterministic selection +
// prompt recipe (select.js). Metadata/recipes only — no template code.
export { TEMPLATE_INDEX, CATALOG_TOTAL } from "./index-data.js";
export { TOKEN_SETS, CATEGORY_GROUP, tokensForCategory, TYPE_SCALE, SPACING, MOTION, cssVariables } from "./tokens.js";
export { componentCss, componentRecipe } from "./components.js";
export { detectCategory, selectDesign, formatDesignGuidance } from "./select.js";
export { VERTICAL_RECIPES, recipeForCategory, pickPalette, formatRecipe } from "./recipes.js";
export { INTAKE_CHECKLIST, isLocalBusinessTask, intakeGuidance, intakeTemplate } from "./intake.js";
export { LIGHT_STREAM, wantsLightStream, lightStreamCss, lightStreamJs, formatLightStreamGuidance } from "./light-stream.js";
export { HERO_OBJECT, wantsHeroObject, heroWorldFor, heroObjectCss, heroObjectJs, formatHeroObjectGuidance } from "./hero-object.js";
export { EFFECTS, wantsEffects, pickEffects, effectsCss, effectsJs, formatEffectsGuidance } from "./effects.js";
export { SHOWCASE, wantsShowcase, showcaseCss, showcaseJs, formatShowcaseGuidance } from "./showcase.js";
export { FRUIT_PALETTES, TRADE_PALETTES, paletteById, paletteForCategory, tradePaletteFor, contrastRatio, formatPaletteGuidance } from "./palettes.js";
export { DESIGN_FUNDAMENTALS, formatFundamentalsGuidance } from "./fundamentals.js";
export { LOGO_CUES, logoCueFor, wordmarkSvg, faviconSvg, formatLogoGuidance } from "./logo.js";
export { STOCK_SOURCES, STOCK_PACKS, stockPackFor, stockSearchUrls, validateStockLog, formatStockLog, formatStockGuidance } from "./stock.js";
export { MOTION_PROFILES, motionProfileFor, motionTokens, motionCss, motionJs, formatMotionGuidance } from "./motion.js";
export { detectReference, validateReferenceNotes, formatReferenceGuidance } from "./reference.js";
