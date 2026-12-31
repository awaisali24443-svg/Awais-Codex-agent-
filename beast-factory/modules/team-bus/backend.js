// Shim — implementation split into services.js / requests.js / execute.js / status.js.
export { MAX_TEAM_DEPTH, SERVICE_REQUEST_CAP } from "./data.js";
export { teamServices, servicesForFactory, findService, routeService } from "./services.js";
export { createServiceRequest, acceptServiceRequest, blockServiceRequest,
  completeServiceRequest } from "./requests.js";
export { executeServiceRequest } from "./execute.js";
export { teamStatus, missionTimeline, listServiceRequests } from "./status.js";
