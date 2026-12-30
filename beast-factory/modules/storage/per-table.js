// Per-table Postgres strangler (2026-12-30): shadow dual-write first.
// Whole-document beast_store stays source of truth. When
// BEAST_PER_TABLE=shadow, changed records also upsert into
// beast_records(collection,id,value,updated_at). Shadow failure NEVER
// breaks the main write; parity check proves shadow == document before
// any future cutover. No cutover in this round — honestly not done.
//
// Quota audit (2026-12-30): the first shadow ran CREATE TABLE + one
// INSERT per changed record on EVERY persist — on Neon free tier that
// multiplied the very quota burn per-table storage is meant to cut.
// Now: DDL once per store instance, ONE batched upsert per chunk
// (unnest arrays), ONE batched delete for pruned records, zero queries
// when nothing changed.
import { COLLECTIONS } from "./backend.js";
export const PER_TABLE_DDL=`CREATE TABLE IF NOT EXISTS beast_records (
  collection text NOT NULL, id text NOT NULL, value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (collection, id))`;
export const perTableMode=(env=process.env)=>env.BEAST_PER_TABLE==="shadow"?"shadow":"off";
const canon=(v)=>JSON.stringify(v,(k,x)=>x&&typeof x==="object"&&!Array.isArray(x)?Object.fromEntries(Object.keys(x).sort().map(y=>[y,x[y]])):x);
// Changed records vs base: inserts+updates.
export function changedRecords(base,data){
  const out=[];
  for(const coll of COLLECTIONS){
    const baseById=new Map((base?.[coll]||[]).map(r=>[r.id,r]));
    for(const rec of data?.[coll]||[])
      if(!baseById.has(rec.id)||canon(baseById.get(rec.id))!==canon(rec))
        out.push({collection:coll,id:rec.id,value:rec});
  }
  return out;
}
// Records present in base but pruned/trimmed out of data (collection
// caps, dedupe TTL). Without deleting these from the shadow, parity
// could never pass and the shadow grew stale rows forever.
export function deletedRecords(base,data){
  const out=[];
  for(const coll of COLLECTIONS){
    const ids=new Set((data?.[coll]||[]).map(r=>r.id));
    for(const rec of base?.[coll]||[])
      if(!ids.has(rec.id)) out.push({collection:coll,id:rec.id});
  }
  return out;
}
const CHUNK=100;
export async function shadowSync(store,base,data){
  const changed=changedRecords(base,data);
  const deleted=deletedRecords(base,data);
  if(!changed.length&&!deleted.length) return {ok:true,synced:0,deleted:0,queries:0};
  let queries=0;
  if(!store.perTableDdlDone){ await store.query(PER_TABLE_DDL); queries++; store.perTableDdlDone=true; }
  for(let i=0;i<changed.length;i+=CHUNK){
    const part=changed.slice(i,i+CHUNK);
    await store.query(
      `INSERT INTO beast_records (collection,id,value,updated_at)
       SELECT c,i,v,now() FROM unnest($1::text[],$2::text[],$3::jsonb[]) AS t(c,i,v)
       ON CONFLICT (collection,id) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`,
      [part.map(r=>r.collection),part.map(r=>r.id),part.map(r=>JSON.stringify(r.value))]);
    queries++;
  }
  for(let i=0;i<deleted.length;i+=CHUNK){
    const part=deleted.slice(i,i+CHUNK);
    await store.query(
      `DELETE FROM beast_records WHERE (collection,id) IN
       (SELECT c,i FROM unnest($1::text[],$2::text[]) AS t(c,i))`,
      [part.map(r=>r.collection),part.map(r=>r.id)]);
    queries++;
  }
  return {ok:true,synced:changed.length,deleted:deleted.length,queries};
}
export function parityReport(data,shadowRows){
  const shadow=new Map(shadowRows.map(r=>[`${r.collection}:${r.id}`,r.value]));
  let missing=0,mismatch=0,total=0;
  for(const coll of COLLECTIONS) for(const rec of data?.[coll]||[]){
    total++; const s=shadow.get(`${coll}:${rec.id}`);
    if(!s) missing++; else if(canon(s)!==canon(rec)) mismatch++;
  }
  const extra=shadowRows.filter(r=>!(data?.[r.collection]||[]).some(x=>x.id===r.id)).length;
  return {total,missing,mismatch,extra,ok:missing===0&&mismatch===0&&extra===0,
    note:"cutover only when ok over real production data — not claimed yet"};
}
