// App-data backend module (Phase 12): per-published-app collections
// (orders/appointments/messages) in the existing state store,
// public POST/GET scoped by publish key + live publish record,
// owner list/delete/status behind the Studio login gate.
export { COLLECTION_RE, MAX_FIELDS, validCollection, validateSubmission, sanitizePublic } from "./validate.js";
export { MAX_PER_APP, createRecord, listRecords, collectionCounts, deleteRecord, setRecordStatus } from "./records.js";
export { needsBackend, backendGuidance } from "./contract.js";
