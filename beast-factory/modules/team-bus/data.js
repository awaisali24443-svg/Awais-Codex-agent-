// Team Bus — data owned by this module. Factories collaborate ONLY through
// Main Office: a factory never imports/calls a sibling; it files a service
// request here, Main Office routes it, the helper runs a child mission.
export const MAX_TEAM_DEPTH = 4;
export const SERVICE_REQUEST_CAP = 300;
