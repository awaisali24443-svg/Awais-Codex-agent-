import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../modules/storage/backend.js";
import { registerArtifact } from "../modules/evidence/backend.js";
import { artifactVersions, deployArtifact, lineageKey, stablePath, versionPath, resolveLineage, previewRepoName } from "../modules/preview-deploy/backend.js";
import { createApp } from "../src/server.js";
const HTML=(t)=>`<!doctype html><html><head><title>${t}</title></head><body><h1>${t}</h1>${"<p>x</p>".repeat(50)}</body></html>`;
const tmp=()=>new Store(`/tmp/wais-depver-${Date.now()}-${Math.random()}.json`);
test("stable + immutable version paths, lineage resolve",()=>{
 const s=tmp(); const v1=registerArtifact(s,{name:"index.html",content:HTML("One"),missionId:"m1"});
 const v2=registerArtifact(s,{name:"index.html",content:HTML("Two"),missionId:"m1"});
 assert.equal(stablePath(v1),stablePath(v2)); assert.match(versionPath(v2),/\/v\/2$/);
 assert.equal(resolveLineage(s,lineageKey(v1)).id,v2.id);
 assert.equal(resolveLineage(s,lineageKey(v1),1).id,v1.id);
 assert.equal(resolveLineage(s,lineageKey(v1),9),null);
 const vs=artifactVersions(s,v2); assert.equal(vs[0].versionPath,versionPath(v1)); assert.equal(vs[1].deployment,null);
});
test("deploy: one lineage repo, v/<n>/ immutable + stable root, per-version liveUrl",async()=>{
 const s=tmp(); const v1=registerArtifact(s,{name:"index.html",content:HTML("One"),missionId:"m1"});
 const v2=registerArtifact(s,{name:"index.html",content:HTML("Two"),missionId:"m1"});
 assert.equal(previewRepoName(v1),previewRepoName(v2));
 const pushed=[],repos=[];
 const github={getRepo:async()=>{const e=new Error("nf");e.githubStatus=404;throw e;},
  createRepo:async(r)=>{repos.push(r);return{defaultBranch:"main"};},
  upsertFile:async(o,r,f)=>{pushed.push({r,...f});return{commitSha:"abc"};},
  enablePages:async()=>({htmlUrl:"https://awais.github.io/wais-app-index-x"})};
 const r1=await deployArtifact(s,v1,{approved:true,github,owner:"awais"});
 const r2=await deployArtifact(s,v2,{approved:true,github,owner:"awais"});
 assert.equal(r1.liveUrl,"https://awais.github.io/wais-app-index-x/v/1/");
 assert.equal(r2.liveUrl,"https://awais.github.io/wais-app-index-x/v/2/");
 assert.equal(r1.stableUrl,r2.stableUrl); assert.equal(r2.stablePath,stablePath(v2));
 assert.deepEqual(pushed.map(p=>p.path),[".nojekyll","v/1/index.html","index.html",".nojekyll","v/2/index.html","index.html"]);
 assert.ok(pushed[1].content.includes("One")&&pushed[5].content.includes("Two")); assert.equal(artifactVersions(s,v2)[1].isPublished,true); assert.equal(artifactVersions(s,v2)[0].isPublished,false);
 // stable resolves to latest deployed; exact v1 still resolvable
 assert.equal(resolveLineage(s,lineageKey(v1)).id,v2.id);
 assert.equal(artifactVersions(s,v2)[0].deployment.liveUrl,r1.liveUrl);
});
test("HTTP /app/<key> and /app/<key>/v/1 serve exact bodies",async()=>{
 const s=tmp(); const v1=registerArtifact(s,{name:"index.html",content:HTML("One"),missionId:"m1"});
 registerArtifact(s,{name:"index.html",content:HTML("Two"),missionId:"m1"});
 const {server}=createApp({store:s,env:{...process.env,BEAST_MOCK:"1"}});
 await new Promise(r=>server.listen(0,r)); const base=`http://127.0.0.1:${server.address().port}`;
 try{
  const stable=await fetch(base+stablePath(v1)); assert.equal(stable.status,200);
  assert.match(await stable.text(),/Two/); assert.equal(stable.headers.get("x-wais-artifact-version"),"2");
  const exact=await fetch(base+versionPath(v1)); assert.match(await exact.text(),/One/);
  assert.equal((await fetch(base+stablePath(v1)+"/v/9")).status,404);
  const api=await (await fetch(`${base}/api/artifacts/${v1.id}`)).json();
  assert.equal(api.artifact.stablePath,stablePath(v1)); assert.equal(api.artifact.versions.length,2);
 } finally { server.close(); }
});
