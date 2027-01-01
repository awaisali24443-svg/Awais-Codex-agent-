import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
const pub=fs.readFileSync(new URL("../public/app-js/publish.js",import.meta.url),"utf8");
const mis=fs.readFileSync(new URL("../public/app-js/missions.js",import.meta.url),"utf8");
test("share link only when published, plain labels",()=>{
 assert.match(pub,/p\.published === true/); assert.match(pub,/Private — publish to get a shareable link/);
 assert.doesNotMatch(mis,/Reclaim &amp; resume|Superseded"/); assert.match(mis,/Replaced/);});
