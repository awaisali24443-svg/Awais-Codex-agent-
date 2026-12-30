// Per-table Postgres strangler (2026-12-30): shadow dual-write first.
// Whole-document beast_store stays source of truth. When
// BEAST_PER_TABLE=shadow, changed records also upsert into
// beast_records(collection,id,value,updated_at). Shadow failure NEVER
// breaks the main write; parity check proves shadow == document before
// any future cutover. No cutover in this round — honestly not done.
import { COLLECTIONS } from "./backend.js";
export const PER_TABLE_DDL=`CREATE TABLE IF NOT EXISTS beast_records (
  collection text NOT NULL, id text NOT NULL, value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (collection, id))`;
export const perTableMode=(env=process.env)=>env.BEAST_PER_TABLE==="shadow"?"shadow":"off";
const canon=(v)=>JSON.stringify(v,(k,x)=>x&&typeof x==="object"&&!Array.isArray(x)?Object.fromEntries(Object.keys(x).sort().map(y=>[y,x[y]])):x);
// Changed records vs base: inserts+updates only (app never deletes records;
// settings stay in document until cutover design).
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
export async function shadowSync(store,base,data){
  const changed=changedRecords(base,data);
  if(!changed.length) return {ok:true,synced:0};
  await store.query(PER_TABLE_DDL);
  for(const r of changed)
    await store.query(`INSERT INTO beast_records (collection,id,value,updated_at) VALUES ($1,$2,$3::jsonb,now())
      ON CONFLICT (collection,id) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`,
      [r.collection,r.id,JSON.stringify(r.value)]);
  return {ok:true,synced:changed.length};
}
export function parityReport(data,shadowRows){
  const shadow=new Map(shadowRows.map(r=>[`${r.collection}:${r.id}`,r.value]));
  let missing=0,mismatch=0,total=0;
  for(const coll of COLLECTIONS) for(const rec of data?.[coll]||[]){
    total++; const s=shadow.get(`${coll}:${rec.id}`);
    if(!s) missing++; else if(canon(s)!==canon(rec)) mismatch++;
  }
  return {total,missing,mismatch,ok:missing===0&&mismatch===0,
    note:"cutover only when ok over real production data — not claimed yet"};
}
