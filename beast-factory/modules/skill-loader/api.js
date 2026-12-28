// Skill Loader — API surface (no direct route yet; parent wires
// routeSkillsForTask(task, 2) + skillGuidanceBlock(...) into planner/worker
// prompt assembly in src/server.js / src/pipeline.js).
export const ROUTES = [];
export const HOOK = "routeSkillsForTask(task, topK=2) -> [{id,name,category,source_url,content,score}]";
