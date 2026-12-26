// Factory registry — composition of the 10 factory modules.
// Order is the sidebar/board order. Data only: no sibling behaviour here.
import mainOffice from "./main-office/data.js";
import architect from "./architect/data.js";
import code from "./code/data.js";
import qa from "./qa/data.js";
import research from "./research/data.js";
import design from "./design/data.js";
import security from "./security/data.js";
import deploy from "./deploy/data.js";
import video from "./video/data.js";
import study from "./study/data.js";

export const FACTORY_MODULES = [mainOffice, architect, code, qa, research, design, security, deploy, video, study];
export const FACTORIES = FACTORY_MODULES;
export const factoryBySlug = (slug) => FACTORIES.find((f) => f.slug === slug) || null;
export const STARTER_SKILLS = Object.fromEntries(FACTORIES.map((f) => [f.slug, f.starterSkills]));
export const VOICE_ALIASES = Object.fromEntries(FACTORIES.map((f) => [f.slug, f.voiceAliases]));
export const UPSTREAM_DEPENDENCIES = Object.fromEntries(
  FACTORIES.filter((f) => f.upstreamDependencies?.length || ["architect", "code"].includes(f.slug))
    .map((f) => [f.slug, f.upstreamDependencies]));
export const FRESH_CONTEXT_FACTORIES = FACTORIES.filter((f) => f.freshContext).map((f) => f.slug);
