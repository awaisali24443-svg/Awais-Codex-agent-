// Shim — real code split into state/store/merge/pg/fallback/query/persist/postgres
// in this folder (mechanical modularization, zero behaviour change).
export { COLLECTIONS, COLLECTION_CAPS, emptyState, normalizeState, DEDUPE_TTL_MS, pruneDedupe, today } from "./state.js";
export { Store } from "./store.js";
export { mergeStates } from "./merge.js";
export { neonEndpoint, parseDatabaseUrl, databaseDriver, pgPoolConfig, redactDbError, isQuotaDbError, isTransientDbError, isDegradedDbError } from "./pg.js";
export { PostgresStore, NeonStore } from "./postgres.js";
export { planCleanup, trimState, needsTrim, STATE_CAPS, stateMaxBytes } from "./cleanup.js";
