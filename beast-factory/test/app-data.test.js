// Phase 12 app-data backend: validation, honeypot, dedupe, public
// sanitization, owner delete/status, generation contract.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../modules/storage/store.js";
import { createRecord, listRecords, deleteRecord, setRecordStatus, validateSubmission, needsBackend, backendGuidance } from "../modules/app-data/backend.js";

const KEY = "a".repeat(16);
test("create + owner list full, public list strips contact fields", () => {
  const s = new Store(null);
  const { record } = createRecord(s, KEY, "orders", { data: { name: "Ali", phone: "03001234567", item: "Cake", quantity: 2 } });
  assert.ok(record.id);
  assert.equal(listRecords(s, KEY, "orders")[0].data.phone, "03001234567");
  const pub = listRecords(s, KEY, "orders", { publicView: true })[0];
  assert.equal(pub.data.phone, undefined);
  assert.equal(pub.data.item, "Cake");
});
test("honeypot dropped, duplicate within 60s deduplicated", () => {
  const s = new Store(null);
  assert.equal(createRecord(s, KEY, "messages", { data: { name: "Bot" }, _hp: "http://spam" }).dropped, true);
  assert.equal(s.data.appRecords.length, 0);
  const a = createRecord(s, KEY, "orders", { data: { name: "Ali", item: "Cake" } });
  const b = createRecord(s, KEY, "orders", { data: { name: "Ali", item: "Cake" } });
  assert.equal(b.deduplicated, true); assert.equal(a.record.id, b.record.id);
  assert.equal(s.data.appRecords.length, 1);
});
test("validation rejects reserved collection, nested values, empty form", () => {
  const s = new Store(null);
  assert.throws(() => createRecord(s, KEY, "settings", { data: { name: "x" } }), /unknown collection/);
  assert.throws(() => validateSubmission({ data: { name: { evil: 1 } } }), /must be text/);
  assert.throws(() => validateSubmission({ data: { name: "  " } }), /empty/);
  assert.throws(() => validateSubmission({ data: Object.fromEntries(Array.from({ length: 21 }, (_, i) => ["f" + i, "x"])) }), /1-20 fields/);
});
test("owner status + delete scoped by publish key", () => {
  const s = new Store(null);
  const { record } = createRecord(s, KEY, "appointments", { data: { name: "Sara", date: "2027-01-02" } });
  assert.equal(setRecordStatus(s, KEY, record.id, "done").status, "done");
  assert.equal(deleteRecord(s, "b".repeat(16), record.id), false); // wrong app cannot delete
  assert.equal(deleteRecord(s, KEY, record.id), true);
  assert.equal(listRecords(s, KEY).length, 0);
});
test("generation contract only for form tasks, with offline fallback", () => {
  assert.equal(needsBackend("Dawn Brew Bakery order form"), true);
  assert.equal(needsBackend("Noor Coffee landing page hero menu"), false);
  const g = backendGuidance("Canal Dental appointment form");
  assert.match(g, /\/api\/app\//); assert.match(g, /OFFLINE FALLBACK/); assert.match(g, /never hardcode/);
  assert.equal(backendGuidance("plain landing page"), "");
});
