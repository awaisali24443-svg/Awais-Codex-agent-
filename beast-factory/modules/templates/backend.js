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
export { FONT_PAIRINGS, typographyForCategory, typeScale, detectScript, typographyCss, formatTypographyGuidance } from "./typography.js";
export { ECOMMERCE, wantsEcommerce, ecommerceCss, ecommerceJs, formatEcommerceGuidance } from "./ecommerce.js";
export { COPY_SYSTEMS, NO_FAKE_RULES, copyForCategory, lintCopy, formatCopyGuidance } from "./copy.js";
export { DASHBOARD, wantsDashboard, sparklineSvg, areaChartSvg, barChartSvg, donutSvg, dashboardCss, dashboardJs, formatDashboardGuidance } from "./dashboard.js";
export { SCHEMA_TYPES, seoTitle, seoDescription, metaTags, localBusinessJsonLd, jsonLdScript, robotsTxt, sitemapXml, formatSeoGuidance } from "./seo.js";
export { FORMS, wantsForms, FORM_CATEGORIES, collectionForCategory, formsCss, formsJs, formatFormsGuidance } from "./forms.js";
export { GALLERY, wantsGallery, galleryCss, galleryJs, formatGalleryGuidance } from "./gallery.js";
export { PRICING_MENU, DIETARY_TAGS, dietaryTag, MENU_CATEGORIES, TIER_CATEGORIES, wantsMenu, wantsPricingTiers, wantsPricingMenu, annualSavings, pricingMenuCss, pricingMenuJs, formatPricingMenuGuidance } from "./pricing-menu.js";
