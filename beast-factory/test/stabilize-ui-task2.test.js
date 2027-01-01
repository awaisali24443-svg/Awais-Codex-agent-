import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
const read=(f)=>fs.readFileSync(new URL("../public/app-js/"+f,import.meta.url),"utf8");
test("ready reflects storage",()=>{assert.match(read("render.js"),/storageDegraded \? "Storage problem"/);assert.match(read("chrome.js"),/Storage problem/);assert.match(read("render.js"),/storeEphemeral \|\| state\.server\?\.storageDegraded/);});
test("greeting karachi",()=>{assert.match(read("nav.js"),/Asia\/Karachi/);assert.match(read("nav.js"),/Good morning/);});
test("settings save disabled empty",()=>{const s=read("settings.js");assert.match(s,/globalKeySaveBtn\.disabled = true/);assert.match(s,/whatsappKeySaveBtn\.disabled = true/);assert.match(s,/data-agent-save=.*disabled/);});
test("counts single source",()=>{assert.match(read("missions.js"),/blocked: boardMissions\("queued"\)/);assert.match(read("chrome.js"),/boardCounts\(\)/);});
test("approval not counted running",()=>{const m=read("missions.js");assert.match(m,/awaiting_approval.*approval|approval.*awaiting_approval/s);assert.match(m,/running: runningCards\.length - approval/);const c=read("chrome.js");assert.match(c,/waiting for your approval/);assert.ok(c.indexOf("c.approval")<c.indexOf("c.running) setStatusLine"));});
