// End-to-end demo (mock mode): realistic clinic SaaS through all phases.
import { Store } from "../src/db.js";
import { Engine } from "../src/engine.js";
import { createClientProject, runProjectPipeline, createChangeRequest, clientProgressReport } from "../src/pipeline.js";
import { runNext } from "../src/workers.js";

const env = { ...process.env, BEAST_MOCK: "1" };
const store = new Store(null);
const engine = new Engine(store);
const { project } = createClientProject(store, {
  clientName: "Shabqadar Clinic", business: "clinic", projectName: "Clinic Manager",
  intake: { features: ["Patient records", "Appointments with double-booking guard", "Prescriptions"], users: ["admin", "doctor", "reception"], later: ["SMS reminders"] },
});
const report = await runProjectPipeline(engine, project.id, { env, autoApprove: true, autoVerify: true, approver: "Awais (demo)" });
console.log("PIPELINE:", report.steps.join(" | "));
console.log("MISSIONS:", report.missions.map((m) => `${m.factory}:${m.status}`).join(", "));
const cr = createChangeRequest(engine, { projectId: project.id, kind: "bug", detail: "Appointment list slow on phone" });
let r; let guard = 0;
while (guard++ < 10 && (r = await runNext(engine, { env })).ok) engine.verifyMission(r.mission.id, { pass: true });
console.log("CHANGE REQUEST missions:", cr.missions.map((m) => store.get("missions", m.id).status).join(", "));
console.log("CLIENT REPORT:", JSON.stringify(clientProgressReport(store, project.id), null, 1));
console.log("QUOTA:", engine.quotaMeters().map((q) => `${q.lane} ${q.used}/${q.budget}`).join(" · "));
console.log("SKILLS+REQUESTS per mission:");
for (const m of store.all("missions")) console.log(`  ${m.factory} "${m.title}" status=${m.status} requests=${m.requestCount} quotaEntries=${engine.quotaEntriesFor(m.id).length} skills_applied=[${(m.skillsApplied || []).map((x) => x.skill).join(", ")}]`);
