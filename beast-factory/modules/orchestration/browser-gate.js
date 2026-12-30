// Step 3 (final plan): REAL browser test gate — Playwright Chromium.
// Runs where Chromium exists (local / GitHub Actions / sandbox worker),
// never in a Vercel function. When playwright is not installed this
// reports available:false honestly; it never fakes a browser pass.
// Checks per HTML artifact, mobile 390 + desktop 1280: boot, console
// errors, page errors, failed requests, horizontal overflow, tap
// targets, blank page, main CTA click (first visible button/link),
// screenshot evidence (base64, capped) on each viewport.
const cap = (v, n) => String(v ?? "").slice(0, n);
export const BROWSER_VIEWPORTS = Object.freeze([
  { name: "mobile", width: 390, height: 844 },
  { name: "desktop", width: 1280, height: 800 },
]);
const isHtml = (a) => /\.html?$/i.test(a?.name || "") || /<html[\s>]/i.test(String(a?.content || "").slice(0, 2000));

export async function loadPlaywright(env = process.env) {
  // Unit suite must stay deterministic even where Playwright is installed
  // (CI browser-gate job): BEAST_BROWSER_GATE=off makes the gate report
  // available:false honestly instead of launching Chromium inside
  // orchestration tests. The real Chromium proof is the explicit CLI
  // step (scripts/browser-gate.mjs) with the env unset.
  if (String(env.BEAST_BROWSER_GATE || "").toLowerCase() === "off") return null;
  try { return await import("playwright"); } catch { return null; }
}

export async function playwrightGate(artifacts = [], { loadDriver = loadPlaywright, screenshot = true } = {}) {
  const html = (artifacts || []).filter((a) => a && isHtml(a));
  if (!html.length) return { available: true, browserRun: false, ok: true, findings: [], screenshots: [],
    note: "no HTML artifact to browser-test" };
  const lib = await loadDriver();
  if (!lib?.chromium) return { available: false, browserRun: false, ok: null, findings: [], screenshots: [],
    note: "playwright/Chromium not installed here (Vercel function) — real browser test NOT run, no pass claimed; run scripts/browser-gate.mjs in CI/local" };
  const findings = [], screenshots = [];
  let browser;
  try {
    try { browser = await lib.chromium.launch({ args: ["--no-sandbox"] }); }
    catch (e) { // package present, executable missing (Vercel): unavailable, never a throw/toast
      return { available: false, browserRun: false, ok: null, findings: [], screenshots: [],
        note: `playwright Chromium executable unavailable here (${cap(e?.message || e, 180)}) — real browser test NOT run, no pass claimed; run scripts/browser-gate.mjs in CI/local` };
    }
    for (const a of html) {
      const body = String(a.content || "");
      for (const vp of BROWSER_VIEWPORTS) {
        const page = await browser.newPage({ viewport: { width: vp.width, height: vp.height } });
        const errors = [], failed = [];
        page.on("console", (m) => { if (m.type() === "error") errors.push(cap(m.text(), 200)); });
        page.on("pageerror", (e) => errors.push(cap(e?.message || e, 200)));
        page.on("requestfailed", (r) => failed.push(cap(r.url(), 160)));
        page.on("dialog", async (d) => { try { await d.dismiss(); } catch {} });
        try {
          await page.setContent(body, { waitUntil: "load", timeout: 15000 });
          await page.waitForTimeout?.(150);
          const m = await page.evaluate(() => ({
            sw: document.documentElement.scrollWidth, iw: window.innerWidth,
            text: (document.body?.innerText || "").trim().length,
            small: [...document.querySelectorAll("button,a,input,select")].filter((e) => {
              const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.height < 40; }).length,
          }));
          const add = (severity, check, detail) => findings.push({ severity, check: `browser:${check}`,
            detail: `${a.name || "artifact"} @${vp.name} ${vp.width}px: ${detail}` });
          if (m.sw > m.iw + 1) add("blocker", "h-overflow", `scrollWidth ${m.sw} > viewport ${m.iw} — sideways scroll`);
          if (m.text < 20) add("blocker", "blank", "almost no visible text in real browser — blank page");
          if (m.small) add("warning", "tap-target", `${m.small} tap target(s) under 40px tall`);
          // Main journey: click first visible CTA like a real user.
          let clicked = null;
          const cta = page.locator("button:visible, a:visible, input[type=submit]:visible").first();
          if (await cta.count().catch(() => 0)) {
            clicked = cap(await cta.innerText().catch(() => ""), 60) || "(cta)";
            await cta.click({ timeout: 3000 }).catch((e) => add("warning", "cta-click", `CTA "${clicked}" click failed: ${cap(e?.message, 120)}`));
            await page.waitForTimeout?.(150);
          }
          for (const e of [...new Set(errors)].slice(0, 5)) add("blocker", "console-error", e);
          for (const f of [...new Set(failed)].slice(0, 5))
            if (!/favicon/.test(f)) add("warning", "request-failed", f);
          if (screenshot) {
            const shot = await page.screenshot({ type: "png" }).catch(() => null);
            if (shot) screenshots.push({ artifact: a.name || "artifact", viewport: vp.name,
              width: vp.width, bytes: shot.length,
              // Evidence for the result card; capped so state stays small.
              dataUrl: shot.length <= 350000 ? `data:image/png;base64,${shot.toString("base64")}` : null,
              note: shot.length <= 350000 ? "screenshot evidence" : "screenshot too large to embed, bytes recorded" });
          }
        } catch (e) {
          findings.push({ severity: "blocker", check: "browser:boot",
            detail: `${a.name || "artifact"} @${vp.name}: page failed to load in Chromium — ${cap(e?.message || e, 180)}` });
        } finally { await page.close().catch(() => {}); }
      }
    }
  } finally { await browser?.close().catch(() => {}); }
  return { available: true, browserRun: true, driver: "playwright-chromium",
    ok: !findings.some((f) => f.severity === "blocker"),
    viewports: BROWSER_VIEWPORTS.map((v) => v.width), artifactsChecked: html.length,
    screenshots, findings,
    note: "real Chromium render: boot/console/network/CTA-click/mobile+desktop/screenshot" };
}
