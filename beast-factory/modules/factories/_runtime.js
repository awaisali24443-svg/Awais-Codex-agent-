// Factory runtime — shared machinery behind every factory module.
// A factory module owns identity/contract/skills/aliases (data.js); this
// runtime turns that data into skill selection, model resolution, context
// pack, prompt and run. Execution (engine + model call) is INJECTED by the
// composition root: factory modules never import sibling factories and
// never import the workers module directly.
import { selectSkills as selectFactorySkills } from "../skills/backend.js";
import { resolveModel as resolveFactoryModel } from "../models/backend.js";
import { buildContextPack as buildPack, buildPrompt as promptFromPack } from "../evidence/backend.js";

export function assertNoCrossFactoryImports(source, ownSlug) {
  const imports = [...String(source).matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]);
  for (const spec of imports) {
    const m = spec.match(/(?:factories\/|\.\.\/)(main-office|architect|code|qa|research|design|security|deploy|video|study)\//);
    if (m && m[1] !== ownSlug)
      throw new Error(`cross-factory import forbidden: ${ownSlug} imports ${m[1]} (${spec}) — factories talk only through Main Office`);
  }
  return true;
}

export function createFactoryBackend(factory) {
  return {
    factory,
    selectSkills: (store) => selectFactorySkills(store, factory.slug),
    resolveModel: (store, mission = null, env = process.env) =>
      resolveFactoryModel(store, { factory: factory.slug, mission }, env),
    buildContextPack: (store, mission, env = process.env) => buildPack(store, mission, env),
    buildPrompt: (pack) => promptFromPack(pack),
    // run via injected execution: ctx = { engine, runNext, env, fetchImpl }
    async run(ctx, { projectId = null } = {}) {
      if (!ctx?.engine || typeof ctx.runNext !== "function")
        throw new Error(`${factory.slug}.run requires injected { engine, runNext } from the composition root`);
      return ctx.runNext(ctx.engine, { factory: factory.slug, projectId, env: ctx.env, fetchImpl: ctx.fetchImpl });
    },
  };
}

// Route table for one factory. ctx injected by server composition root:
// { engine, store, runNext, runMission, env, fetchImpl, skillsFor, collectReports, team }
// Handlers return { status, body } or null when the route does not match;
// server.js owns auth, body parsing, flush and JSON writing.
export function factoryRoutes(factory, ctx) {
  const base = `/api/factories/${factory.slug}`;
  return [
    { method: "GET", path: base, handler: async () => ({
        status: 200,
        body: { factory, effectiveModel: resolveFactoryModel(ctx.store, { factory: factory.slug }, ctx.env),
          missions: ctx.store.all("missions", (m) => m.factory === factory.slug).length },
      }) },
    { method: "GET", path: `${base}/skills`, handler: async () => ({
        status: 200,
        body: { factory: factory.slug, starterSkills: factory.starterSkills,
          skills: ctx.skillsFor(factory.slug), selected: selectFactorySkills(ctx.store, factory.slug) },
      }) },
    { method: "POST", path: `${base}/missions`, handler: async (b) => {
        const r = ctx.engine.createMission({ ...b, factory: factory.slug });
        return { status: r.deduplicated ? 200 : 201, body: r };
      } },
    { method: "POST", path: `${base}/run`, handler: async (b) => {
        const r = await ctx.runNext(ctx.engine, { factory: factory.slug,
          projectId: typeof b?.projectId === "string" ? b.projectId : null, env: ctx.env, fetchImpl: ctx.fetchImpl });
        return { status: 200, body: { ok: r.ok, reason: r.reason || null, detail: r.detail || null,
          mission: r.mission || null, evidence: r.evidence || null } };
      } },
    { method: "GET", path: `${base}/services`, handler: async () => ({
        status: 200, body: { factory: factory.slug, services: ctx.team.servicesForFactory(factory.slug) } }) },
    { method: "POST", path: `${base}/request-service`, handler: async (b) => {
        // This factory asks a teammate for help — through Main Office/team
        // bus only, never a sibling import. Execute immediately unless the
        // caller asks to only file the request (execute:false).
        const { request } = ctx.team.createServiceRequest(ctx.engine, { ...b, fromFactory: factory.slug });
        if (b?.execute === false) return { status: 201, body: { request } };
        const r = await ctx.team.executeServiceRequest(ctx.engine, request.id,
          { runMission: ctx.runMission, env: ctx.env, fetchImpl: ctx.fetchImpl });
        return { status: 201, body: r };
      } },
    ...(factory.slug === "main-office" ? [
      { method: "GET", path: `${base}/reports`, handler: async () => ({
          status: 200, body: ctx.collectReports(ctx.store) }) },
    ] : []),
  ];
}
