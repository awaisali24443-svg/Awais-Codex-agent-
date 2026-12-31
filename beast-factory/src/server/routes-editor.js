// Variant picker + deterministic editor routes (P1). No model call:
// applying a variant/editor opts transforms the HTML and saves a NEW
// artifact version in the same lineage; old version stays in history.
import { createHash } from "node:crypto";
import { hasBody } from "../../modules/preview-deploy/backend.js";
import { publicArtifact } from "../../modules/evidence/backend.js";
import { buildVariants, variantById } from "../../modules/templates/variants.js";
import { applyEditor, listSections } from "../../modules/templates/editor.js";
import { versionHistory } from "../../modules/factories/deploy/publish.js";

export async function handleEditorRoutes(ctx, req, res, url, path) {
  const m = path.match(/^\/api\/artifacts\/([\w-]+)\/(variants|editor)$/);
  if (!m) return;
  const { store, json, body } = ctx;
  const a = store.get("artifacts", m[1]);
  if (!a) return json(res, 404, { error: "artifact not found" });
  const mission = a.missionId ? store.get("missions", a.missionId) : null;
  const objective = mission?.objective || a.name;
  if (m[2] === "variants" && req.method === "GET")
    return json(res, 200, { variants: buildVariants(objective), sections: hasBody(a) ? listSections(a.content) : [] });
  if (m[2] === "editor" && req.method === "POST") {
    if (!hasBody(a)) return json(res, 409, { error: "summary-only artifact: no file body to edit." });
    const b = await body(req);
    const variant = b.variantId ? variantById(objective, "", b.variantId) : null;
    if (b.variantId && !variant) return json(res, 400, { error: "unknown variant" });
    const opts = variant
      ? { palette: variant.palette, font: variant.font, density: variant.density, sectionsOff: b.sectionsOff || [] }
      : { palette: b.palette || {}, font: b.font, density: b.density, sectionsOff: b.sectionsOff || [] };
    const content = applyEditor(a.content, opts);
    const saved = store.insert("artifacts", { missionId: a.missionId, name: a.name,
      version: (a.version || 1) + 1, content, bytes: Buffer.byteLength(content),
      sha256: createHash("sha256").update(content).digest("hex"),
      summary: variant ? `Variant applied: ${variant.name} (no model call)` : "Deterministic editor save (no model call)" });
    store.log("artifact.editor", { artifactId: a.id, newArtifactId: saved.id, variantId: b.variantId || null });
    return json(res, 201, { artifact: publicArtifact(saved), versions: versionHistory(store, saved) });
  }
}
