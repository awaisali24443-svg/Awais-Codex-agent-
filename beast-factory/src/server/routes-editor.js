// Variant picker + deterministic editor routes (P1). No model call:
// applying a variant/editor opts transforms the HTML and saves a NEW
// artifact version in the same lineage; old version stays in history.
import { hasBody, stablePath } from "../../modules/preview-deploy/backend.js";
import { ARTIFACT_CONTENT_CAP, publicArtifact, registerArtifact } from "../../modules/evidence/backend.js";
import { buildVariants, variantById } from "../../modules/templates/variants.js";
import { applyEditor, listSections } from "../../modules/templates/editor.js";
import { versionHistory } from "../../modules/factories/deploy/publish.js";
import { claimIdempotency, completeIdempotency, confirmIdempotency, failIdempotency } from "../../modules/reliability/backend.js";
import { httpStatusForError } from "./http-helpers.js";

// BUGFIX3-05 (H6/L8): editor opts are validated at the route boundary.
// applyEditor sanitizes most values, but its accent2 fallback inserts
// palette.accent RAW when accent2 is invalid — a crafted accent could
// break out of the injected <style> into stored HTML. Whitelist here:
// hex6 palette values only, known font/density enums, section ids only.
const PALETTE_KEYS = ["bg", "surface", "ink", "accent", "accent2"];
const FONTS = new Set(["sans", "serif", "mono-labels"]);
const DENSITIES = new Set(["comfortable", "compact", "spacious"]);
const HEX6 = /^#[0-9a-f]{6}$/i;
const SECTION_ID = /^[\w-]{1,64}$/;

function validateEditorOpts(b) {
  if (!b || typeof b !== "object" || Array.isArray(b)) return { error: "editor body must be an object" };
  let sectionsOff = [];
  if (b.sectionsOff != null) {
    if (!Array.isArray(b.sectionsOff) || b.sectionsOff.length > 24
      || b.sectionsOff.some((s) => typeof s !== "string" || !SECTION_ID.test(s)))
      return { error: "sectionsOff must be an array of up to 24 section ids" };
    sectionsOff = [...new Set(b.sectionsOff)];
  }
  if (b.variantId != null && (typeof b.variantId !== "string" || b.variantId.length > 64))
    return { error: "variantId must be a short string" };
  const palette = {};
  if (b.palette != null) {
    if (typeof b.palette !== "object" || Array.isArray(b.palette))
      return { error: "palette must be an object" };
    for (const k of PALETTE_KEYS) {
      if (b.palette[k] == null) continue;
      if (typeof b.palette[k] !== "string" || !HEX6.test(b.palette[k]))
        return { error: `palette.${k} must be a #rrggbb colour` };
      palette[k] = b.palette[k];
    }
  }
  if (b.font != null && !FONTS.has(b.font)) return { error: "unknown font" };
  if (b.density != null && !DENSITIES.has(b.density)) return { error: "unknown density" };
  return { sectionsOff, palette, font: b.font, density: b.density };
}

export async function handleEditorRoutes(ctx, req, res, url, path) {
  const m = path.match(/^\/api\/artifacts\/([\w-]+)\/(variants|editor)$/);
  if (!m) return;
  const { store, json, body } = ctx;
  const allowed = m[2] === "variants" ? "GET" : "POST";
  if (req.method !== allowed)
    return json(res, 405, { error: "method not allowed" }, { allow: allowed });
  const a = store.get("artifacts", m[1]);
  if (!a) return json(res, 404, { error: "artifact not found" });
  const mission = a.missionId ? store.get("missions", a.missionId) : null;
  const objective = mission?.objective || a.name;
  if (m[2] === "variants")
    return json(res, 200, { variants: buildVariants(objective), sections: hasBody(a) ? listSections(a.content) : [] });
  if (!hasBody(a)) return json(res, 409, { error: "summary-only artifact: no file body to edit." });
  const b = await body(req);
  const checked = validateEditorOpts(b);
  if (checked.error) return json(res, 400, { error: checked.error });
  const variant = b.variantId ? variantById(objective, "", b.variantId) : null;
  if (b.variantId && !variant) return json(res, 400, { error: "unknown variant" });
  const opts = variant
    ? { palette: variant.palette, font: variant.font, density: variant.density, sectionsOff: checked.sectionsOff }
    : { palette: checked.palette, font: checked.font, density: checked.density, sectionsOff: checked.sectionsOff };
  const content = applyEditor(a.content, opts);
  // Never let registerArtifact silently truncate an edited body at the
  // content cap — a cut-off HTML file is worse than an honest refusal.
  if (content.length > ARTIFACT_CONTENT_CAP)
    return json(res, 413, { error: `edited artifact exceeds the ${ARTIFACT_CONTENT_CAP}-character artifact cap — save refused, nothing truncated` });
  // Idempotency claim (was missing): the client sends one pending key
  // per logical apply (api.js actionKey, reused on retry until
  // success). Same key+payload replays the saved version instead of
  // minting another; same key+different payload 409s. Keyless calls
  // keep the old behaviour (claim is a no-op without a key).
  let idem;
  try {
    idem = claimIdempotency(store, { key: req.headers?.["idempotency-key"] || b.idempotencyKey,
      scope: `editor:${a.id}`, payload: { variantId: b.variantId || null, opts } });
  } catch (e) { return json(res, httpStatusForError(e), { error: e.message, ...(e.code ? { code: e.code } : {}) }); }
  if (idem.replay) return json(res, 200, { ...idem.result, idempotentReplay: true });
  try {
    const confirmed = await confirmIdempotency(store, idem);
    if (confirmed.replay) return json(res, 200, { ...confirmed.result, idempotentReplay: true });
  // BUGFIX3-05 (H6): register through registerArtifact with the source
  // artifact's full lineage scope. The old hand-rolled insert dropped
  // projectId/factory/producer/status/parentId, so a project-only
  // artifact's edit landed in the "solo" lineage (different lineageKey,
  // invisible to versionHistory/publish of the original), and
  // version = source+1 duplicated versions when editing an old version.
  // registerArtifact versions as max-in-lineage+1, sets parentId/sha256/
  // bytes/summaryOnly, and dedupes a byte-identical re-save.
  const saved = registerArtifact(store, {
    name: a.name, content,
    summary: variant ? `Variant applied: ${variant.name} (no model call)` : "Deterministic editor save (no model call)",
    missionId: a.missionId || null,
    projectId: a.projectId || mission?.projectId || null,
    factory: a.factory || mission?.factory || null,
    producer: "deterministic-editor",
    // A fresh edit is unverified even if the source was verified.
    status: "verify",
  });
  // Provenance the registry has no fields for: which exact version was
  // edited (parentId points at the lineage tip, which differs when an
  // old version is edited) and who produced/verified the source.
  if (saved.id !== a.id) {
    saved.editedFromId = a.id;
    saved.editedFromVersion = Number.isInteger(a.version) ? a.version : 1;
    saved.sourceProducer = a.producer || null;
    saved.sourceStatus = a.status || null;
    if (variant) saved.editorVariantId = variant.id;
  }
  store.log("artifact.editor", { artifactId: a.id, newArtifactId: saved.id, variantId: b.variantId || null });
  // Relative paths only — never build an absolute preview URL from
  // request/forwarded host headers (host-poisoning, M11 class).
  const stable = stablePath(saved);
  const out = { artifact: publicArtifact(saved), versions: versionHistory(store, saved),
    previewPath: `/preview/${encodeURIComponent(saved.id)}`,
    stablePath: stable, versionPath: `${stable}/v/${saved.version || 1}` };
  completeIdempotency(store, idem.record, out);
  return json(res, 201, out);
  } catch (e) { // fail the claim so a same-key retry re-runs, never wedges pending
    failIdempotency(store, idem.record, e);
    return json(res, httpStatusForError(e), { error: e.message, ...(e.code ? { code: e.code } : {}) });
  }
}
