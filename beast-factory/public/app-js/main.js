// WAIS Studio — entry point: loads every app-js module (each wires its own
// controls), then boots the first state load + poll loop.
import "./state.js";
import "./nav.js";
import { classifyApiError, showLogin, showNetError } from "./api.js";
import "./missions.js";
import { schedulePoll } from "./poll.js";
import "./composer.js";
import "./intake.js";
import { load } from "./load.js";
import "./settings.js";
import "./preview.js";
import "./render.js";
import "./voice.js";
import "./projects.js";
import "./chrome.js";

load().catch((e) => {
  if (classifyApiError(e.status) === "auth") showLogin();
  else if (e.code === "login_not_configured") showLogin(e.message);
  else showNetError(e.message);
});
schedulePoll();
