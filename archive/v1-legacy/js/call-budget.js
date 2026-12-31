// ==========================================
// CALL BUDGET TRACKER
// ==========================================

function getTodayKey() {
  const d = new Date();
  return `awais_codex_calls_${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function storageGet(key) {
  try { return localStorage.getItem(key); } catch (_) { return null; }
}

function storageSet(key, value) {
  try { localStorage.setItem(key, value); return true; } catch (_) { return false; }
}

export function getCallCount() {
  const key = getTodayKey();
  const parsed = parseInt(storageGet(key) || '0', 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    // Repair a corrupt counter instead of persisting NaN forever (A-M16).
    storageSet(key, '0');
    return 0;
  }
  return Math.floor(parsed);
}

function pruneOldDayKeys(todayKey) {
  try {
    const stale = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith('awais_codex_calls_') && key !== todayKey) stale.push(key);
    }
    stale.forEach(key => { try { localStorage.removeItem(key); } catch (_) {} });
  } catch (_) {}
}

export function recordApiCall() {
  const key = getTodayKey();
  const count = getCallCount() + 1;
  // A storage failure (quota/private mode) must never fail the turn (A-M16).
  storageSet(key, String(count));
  pruneOldDayKeys(key);
  updateCallBudgetUI().catch(() => {});
}

export const incrementCallCount = recordApiCall;

let budgetUpdateSeq = 0;

export async function updateCallBudgetUI() {
  const seq = ++budgetUpdateSeq;
  const localCount = getCallCount();
  const elBudget = document.getElementById('call-budget-indicator');

  const render = (displayCount) => {
    if (!elBudget || seq !== budgetUpdateSeq) return;
    elBudget.textContent = `${displayCount} / 100 today`;
    elBudget.title = 'API calls used today';
    elBudget.setAttribute('aria-label', `${displayCount} of 100 API calls used today`);
    elBudget.style.fontVariantNumeric = 'tabular-nums';
    if (displayCount >= 90) {
      elBudget.style.color = 'var(--danger, var(--rose))';
      elBudget.style.fontWeight = '600';
    } else if (displayCount >= 70) {
      elBudget.style.color = 'var(--warning, var(--amber))';
      elBudget.style.fontWeight = '500';
    } else {
      elBudget.style.color = 'var(--text-muted)';
      elBudget.style.fontWeight = '500';
    }
  };

  render(localCount);

  let serverCount = 0;
  try {
    // No hardcoded fallback secret (A-C2): send only a user-provided secret;
    // otherwise rely on the server session cookie and let the server fail
    // closed (401) rather than fabricating a credential client-side.
    const secret = (storageGet('awais_whatsapp_admin_secret') || '').trim();
    const headers = {};
    if (secret) {
      headers['Authorization'] = `Bearer ${secret}`;
      headers['x-whatsapp-admin-secret'] = secret;
    }
    const res = await fetch('/api/call-budget', { headers, credentials: 'same-origin' });
    if (res.ok) {
      const data = await res.json();
      if (data && Number.isFinite(data.totalCount) && data.totalCount >= 0) {
        serverCount = Math.floor(data.totalCount);
      }
    }
  } catch (_) {}

  // Ignore out-of-order responses from earlier calls (A-M16).
  if (seq !== budgetUpdateSeq) return;
  render(Math.max(localCount, serverCount));
}
