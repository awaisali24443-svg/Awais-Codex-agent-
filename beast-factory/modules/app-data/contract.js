// Generation contract for form/backend wiring (Phase 12). When a task
// needs orders/appointments/bookings/messages, the generated page
// must wire its form to the WAIS app-data API — with an offline
// fallback so the page still works in preview / unpublished.
const NEEDS_BACKEND = /\b(order|orders|appointment|appointments|booking|bookings|reserve|reservation|contact form|message|messages|inquiry|enquiry|lead|leads|feedback|subscribe|dashboard|crud|add\/edit|checkout)\b/i;
export const needsBackend = (text) => NEEDS_BACKEND.test(String(text || ""));

export function backendGuidance(text) {
  if (!needsBackend(text)) return "";
  return [
    "BACKEND (WAIS app-data API — forms must really save, never fake-submit):",
    "- Pick ONE collection name per form: orders | appointments | bookings | messages | leads | feedback.",
    "- Derive the publish key at runtime from the page URL (never hardcode a key/secret):",
    "  const KEY=(location.pathname.match(/\\/app\\/([a-f0-9]{16})/)||[])[1];",
    "- Submit: fetch('/api/app/'+KEY+'/records/<collection>',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({data:{name,phone,item,quantity,note},_hp:''})}) — field names short english slugs, values text/number only, max 20 fields. Include a hidden honeypot input named _hp (empty for humans).",
    "- On {ok:true} show a clear success message with the returned id's last 6 chars as reference. GET same URL lists recent records (contact fields are hidden publicly) — use it for order/appointment lists and totals; never display phone/email from GET.",
    "- OFFLINE FALLBACK (preview/unpublished/no KEY/fetch fails): save the submission to localStorage queue 'wais-pending', show 'saved on this device — will send when live' plus a tel:/WhatsApp call-to-action if the business number is in the brief. Never show fake 'order confirmed' when the API did not answer.",
    "- Validate required fields + phone shape in JS before submit; disable the button while sending (double-tap safe).",
  ].join("\n");
}
