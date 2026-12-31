// Gallery/media: detection, lightbox/before-after/video, honesty, wiring.
import { test } from "node:test";
import assert from "node:assert/strict";
import { GALLERY, wantsGallery, galleryCss, galleryJs,
  formatGalleryGuidance, selectDesign, formatDesignGuidance }
  from "../modules/templates/backend.js";

test("detection: keywords + visual categories, dashboard/legal no", () => {
  for (const s of ["photo gallery of our work", "before after results",
    "portfolio with video tour", "pictures of rooms"])
    assert.equal(wantsGallery(s), true, s);
  assert.equal(wantsGallery("anything", "salon"), true);
  assert.equal(wantsGallery("anything", "real-estate"), true);
  assert.equal(wantsGallery("tax filing service", "legal"), false);
});

test("css/js: lightbox, slider, video poster, guards", () => {
  const css = galleryCss(), js = galleryJs();
  for (const k of [".w-gallery", ".w-lightbox", ".w-ba-after",
    "clip-path:inset(0 0 0 var(--pos))", ".w-video-play",
    "prefers-reduced-motion", "min-height:52px"])
    assert.ok(css.includes(k), k);
  for (const k of ["data-lb-close", "ArrowRight", "Escape",
    "touchend", "aria-valuetext", "dataset.playing", "lastFocus"])
    assert.ok(js.includes(k), k);
  assert.doesNotMatch(css + js, /https?:\/\//);
  assert.doesNotMatch(js, /autoplay/);
  new Function(js.replace(/^<script>|<\/script>$/g, "")); // syntax
});

test("guidance honesty + wiring", () => {
  const g = formatGalleryGuidance();
  assert.match(g, /GALLERY\/MEDIA SYSTEM/);
  assert.match(g, /same subject, same angle/);
  assert.match(g, /never autoplay with sound/);
  assert.match(g, /loading=lazy/);
  assert.ok(GALLERY.sections.includes("before-after"));
  const salon = selectDesign("salon haircut prices with before after photos");
  assert.equal(salon.gallery, true);
  assert.match(formatDesignGuidance(salon), /GALLERY\/MEDIA SYSTEM/);
  const dash = selectDesign("orders dashboard crud admin panel");
  assert.equal(dash.gallery, false);
  assert.doesNotMatch(formatDesignGuidance(dash), /GALLERY\/MEDIA SYSTEM/);
});
