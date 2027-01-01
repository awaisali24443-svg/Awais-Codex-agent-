// Awais Codex — Settings: per-agent keys, WhatsApp key/poll, key forms.
import { $, esc, state } from "./state.js";
import { act, api, toast } from "./api.js";
import { load } from "./load.js";
import { AGENT_NAMES, agentName } from "./missions.js";

// Per-agent API keys (Settings): organization only, one quota ledger.
const AGENTS = Object.entries(AGENT_NAMES).map(([slug, name]) => ({ slug, name }));
function renderAgentKeys() {
  const el = $("#agentKeys"); if (!el) return;
  const typed = {}; // never wipe a half-typed key on a poll re-render
  el.querySelectorAll("[data-agent-key-input]").forEach((i) => { if (i.value) typed[i.dataset.agentKeyInput] = i.value; });
  const keys = state.settings?.agentKeys || {};
  el.innerHTML = AGENTS.map(({ slug, name }) => {
    const k = keys[slug] || {};
    const hint = k.configured ? (k.hint || "Configured") : "Not configured";
    return `<div class="agent-key-row">
      <div class="agent-key-head"><strong>${esc(name)}</strong><span class="badge ${k.configured ? "ok" : "warn"}">${esc(hint)}</span></div>
      <div class="pw-row"><input type="password" data-agent-key-input="${slug}" placeholder="Paste ${esc(name)} API key" autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="${esc(name)} API key">
      <button type="button" class="small-btn" data-agent-show="${slug}" aria-pressed="false" aria-label="Show or hide ${esc(name)} API key">Show</button></div>
      <div class="voice-row"><button type="button" class="primary small" data-agent-save="${slug}" disabled aria-label="Save ${esc(name)} API key">Save key</button>
      <button type="button" data-agent-clear="${slug}" aria-label="Clear ${esc(name)} API key" ${k.configured ? "" : "disabled"}>Clear key</button></div>
    </div>`;
  }).join("");
  el.querySelectorAll("[data-agent-key-input]").forEach((i) => { if (typed[i.dataset.agentKeyInput]) i.value = typed[i.dataset.agentKeyInput];
    const btn = el.querySelector(`[data-agent-save="${i.dataset.agentKeyInput}"]`); if (btn) btn.disabled = !i.value.trim();
    i.oninput = () => { if (btn) btn.disabled = !i.value.trim(); }; });
}
// WhatsApp config honesty (Settings only, clean front kept): the backend
// always sent state.whatsapp but the UI never showed it, so key rotation
// and poll proof were impossible from the app. Show agent + cloud state
// exactly as reported; never claim "connected" without a poll reply.
function renderWaSettings() {
  const el = $("#whatsappState"); if (!el) return;
  const wa = state?.whatsapp, agent = wa?.agent || {};
  if (!wa) { el.textContent = "WhatsApp status unavailable — the server didn't report it, so configuration can't be verified here."; return; }
  const bits = [];
  bits.push(agent.configured
    ? `Agent key configured (${agent.keySource || "saved"}${agent.keyHint ? " " + agent.keyHint : ""}).`
    : "Agent key NOT configured — paste it below, or set WHATSAPP_AGENT_API_KEY in server env.");
  if (agent.baseValid === false) bits.push(`Agent base invalid: ${agent.baseError || "check server env"}.`);
  if (agent.blocked) bits.push(`Blocked: ${typeof agent.blocked === "string" ? agent.blocked : agent.blocked.reason || JSON.stringify(agent.blocked)}`);
  bits.push(agent.lastPollAt
    ? `Last poll ${String(agent.lastPollAt).slice(0, 16).replace("T", " ")}${agent.lastPollResult ? " — " + (typeof agent.lastPollResult === "string" ? agent.lastPollResult : agent.lastPollResult.reason || (agent.lastPollResult.ok ? "ok" : "no reply")) : ""}.`
    : "Never polled yet — tap Poll now, then send “status” in WhatsApp. Only a reply proves the link.");
  bits.push(wa.configured ? "Cloud API configured — can receive and send."
    : `Cloud API not configured — missing in server env: ${(wa.missing || []).join(", ") || "unknown"}${wa.invalid?.length ? "; invalid: " + wa.invalid.join(", ") : ""}.`);
  el.textContent = bits.join(" ");
  const poll = $("#whatsappPollBtn"), clear = $("#clearWhatsappKeyBtn");
  if (poll) { poll.disabled = !agent.configured; poll.title = agent.configured ? "" : "Add the agent key first, then poll."; }
  if (clear) { clear.disabled = !(agent.keyHint && agent.keySource !== "env"); clear.title = clear.disabled ? "No saved key to clear — an env key is managed in server env." : ""; }
}
// Show/hide password toggles (global key, agent key)
document.querySelectorAll("[data-toggle-password]").forEach((b) => b.onclick = () => {
  const input = document.getElementById(b.dataset.togglePassword); if (!input) return;
  const show = input.type === "password"; input.type = show ? "text" : "password";
  b.textContent = show ? "Hide" : "Show"; b.setAttribute("aria-pressed", String(show));
});
const globalKeySaveBtn = $("#globalKeySaveBtn");
if (globalKeySaveBtn) { globalKeySaveBtn.disabled = true; const gi = $("#globalKeyInput"); if (gi) gi.oninput = () => { globalKeySaveBtn.disabled = !gi.value.trim(); }; }
$("#globalKeyForm").onsubmit = (e) => {
  e.preventDefault();
  const apiKey = ($("#globalKeyInput")?.value || "").trim(); // unnamed input: read by id, never via native form data
  if (!apiKey) { toast("Paste the Gemini API key first.", true); $("#globalKeyInput")?.focus(); return; }
  act(async () => { const r = await api("/api/settings/global-key", { method: "POST", body: JSON.stringify({ apiKey }) }); e.target.reset(); await load(); toast(r.note || "Global key saved."); });
};
// Per-agent key Save/Clear/Show (delegated: rows re-render on poll).
const agentKeysEl = $("#agentKeys");
if (agentKeysEl) agentKeysEl.addEventListener("click", (e) => {
  const showBtn = e.target.closest("[data-agent-show]");
  if (showBtn) {
    const input = agentKeysEl.querySelector(`[data-agent-key-input="${showBtn.dataset.agentShow}"]`);
    if (input) { const show = input.type === "password"; input.type = show ? "text" : "password"; showBtn.textContent = show ? "Hide" : "Show"; showBtn.setAttribute("aria-pressed", String(show)); }
    return;
  }
  const saveBtn = e.target.closest("[data-agent-save]");
  if (saveBtn) {
    const slug = saveBtn.dataset.agentSave;
    const input = agentKeysEl.querySelector(`[data-agent-key-input="${slug}"]`);
    const apiKey = input?.value.trim();
    if (!apiKey) { toast(`Paste the ${agentName(slug)} API key first.`, true); input?.focus(); return; }
    act(async () => {
      const r = await api("/api/settings/agent-key", { method: "POST", body: JSON.stringify({ factory: slug, apiKey }) });
      if (input) input.value = "";
      await load(); toast(r.note || `${agentName(slug)} key saved.`);
    }, null, saveBtn);
    return;
  }
  const clearBtn = e.target.closest("[data-agent-clear]");
  if (clearBtn) {
    const slug = clearBtn.dataset.agentClear;
    if (!clearBtn.dataset.armed) {
      clearBtn.dataset.armed = "1"; clearBtn.textContent = "Tap again to clear";
      setTimeout(() => { delete clearBtn.dataset.armed; clearBtn.textContent = "Clear key"; }, 4000);
      return;
    }
    act(async () => {
      const r = await api("/api/settings/agent-key/clear", { method: "POST", body: JSON.stringify({ factory: slug }) });
      await load(); toast(r.note || `${agentName(slug)} key cleared.`);
    }, null, clearBtn);
  }
});
// Two-tap arm for destructive key clears: first tap asks, second clears.
function armClear(btn, fn) {
  if (!btn) return;
  btn.onclick = () => {
    if (!btn.dataset.armed) {
      btn.dataset.armed = "1"; btn.dataset.label = btn.textContent;
      btn.textContent = "Tap again to clear";
      setTimeout(() => { delete btn.dataset.armed; btn.textContent = btn.dataset.label; }, 4000);
      return;
    }
    delete btn.dataset.armed; btn.textContent = btn.dataset.label;
    act(fn, null, btn);
  };
}
armClear($("#clearKeyBtn"), async () => { const r = await api("/api/settings/global-key/clear", { method: "POST", body: "{}" }); await load(); toast(r.note); });
armClear($("#clearWhatsappKeyBtn"), async () => { const r = await api("/api/settings/whatsapp-agent-key/clear", { method: "POST", body: "{}" }); await load(); toast(r.note); });
const whatsappKeySaveBtn = $("#whatsappKeySaveBtn");
if (whatsappKeySaveBtn) { whatsappKeySaveBtn.disabled = true; const wi = $("#whatsappKeyInput"); if (wi) wi.oninput = () => { whatsappKeySaveBtn.disabled = !wi.value.trim(); }; }
const whatsappKeyForm = $("#whatsappKeyForm");
if (whatsappKeyForm) whatsappKeyForm.onsubmit = (e) => {
  e.preventDefault();
  const apiKey = ($("#whatsappKeyInput")?.value || "").trim(); // unnamed input: read by id, never via native form data
  if (!apiKey) { toast("Paste the WhatsApp agent key first.", true); $("#whatsappKeyInput")?.focus(); return; }
  act(async () => { const r = await api("/api/settings/whatsapp-agent-key", { method: "POST", body: JSON.stringify({ apiKey }) }); e.target.reset(); await load(); toast(r.note || "WhatsApp key saved."); });
};
const whatsappPollBtn = $("#whatsappPollBtn");
if (whatsappPollBtn) whatsappPollBtn.onclick = () => act(async () => {
  const r = await api("/api/whatsapp/agent/poll", { method: "POST", body: JSON.stringify({ timeoutSec: 5 }) });
  await load();
  toast(r.ok ? `Poll OK — ${r.updates ?? 0} update(s). Send “status” in WhatsApp to prove replies work.` : `Poll didn't prove the link: ${r.reason || r.detail || "no reply"}`, !r.ok);
}, null, whatsappPollBtn);

export { renderAgentKeys, renderWaSettings };
