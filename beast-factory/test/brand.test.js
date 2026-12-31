import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { WAIS_BRAND, waisLogoSvg, waisFaviconSvg } from "../modules/templates/brand.js";
const css = fs.readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const routes = fs.readFileSync(new URL("../src/server/routes-public.js", import.meta.url), "utf8");

test("brand: Awais Codex ink/white/lime palette, no purple accent", () => {
  assert.equal(WAIS_BRAND.dark.bg, "#07090A");
  assert.equal(WAIS_BRAND.dark.accent, "#A3E635");
  for (const m of ["--bg:#FFFFFF", "--bg:#0A0F1A", "--ink:#0A0F1A", "--accent:#A3E635", "--accent-text:#3F6212", "--stream:#A3E635"])
    assert.ok(css.includes(m), m);
  assert.ok(!css.includes("#5B3DF0") && !css.includes("#A78BFA"), "purple accent gone");
});
test("brand: logo in header/login/skeleton, stream cue, favicon", () => {
  assert.equal((html.match(/class="logo"/g) || []).length, 3);
  assert.ok(html.includes('class="brand-eyebrow"') && html.includes("Build · Ship · Prove") && html.includes("Awais Codex"));
  assert.ok(waisLogoSvg().includes("#A3E635") && waisFaviconSvg().includes("#07090A"));
  assert.ok(routes.includes("#A3E635") && routes.includes("#0A0F1A") && routes.includes("Awais Codex") && !routes.includes("#f5a623"), "icon/manifest branded");
});
