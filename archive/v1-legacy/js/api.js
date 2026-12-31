// ==========================================
// API CLIENT & ERROR CLASSIFICATION
// ==========================================

function errorMessage(errObj, status) {
  if (typeof errObj === 'string' && errObj.trim()) return errObj;
  if (typeof errObj === 'number' || typeof errObj === 'boolean') return String(errObj);
  const nested = errObj?.message ?? errObj?.error;
  if (typeof nested === 'string' && nested.trim()) return nested;
  if (nested && typeof nested === 'object') {
    const inner = nested.message ?? nested.error;
    if (typeof inner === 'string' && inner.trim()) return inner;
  }
  return `HTTP ${status}`;
}

export function classifyAntigravityError(errObj, statusCode) {
  const rawStatus = Number(statusCode ?? errObj?.status);
  const status = Number.isFinite(rawStatus) && rawStatus > 0 ? rawStatus : 500;
  const rawMsg = errorMessage(errObj, status);
  const lowerMsg = rawMsg.toLowerCase();

  // Word-boundary matches only: "monkey"/"keyboard" must not read as auth,
  // and a real 401/403 outranks any "daily" wording in the body.
  const isAuth = status === 401 || status === 403
    || /\b(api key|invalid key|unauthorized|unauthenticated|authentication failed|permission denied)\b/.test(lowerMsg);
  const isDaily = /\b(per day|daily (limit|quota)|requests per day|quota.*\bday\b)\b/.test(lowerMsg);
  const isQuota = status === 429 || /\b(quota|rate limit|too many requests|resource exhausted)\b/.test(lowerMsg);

  let type = typeof errObj?.type === 'string' && errObj.type ? errObj.type : 'unknown_error';
  if (isAuth) {
    type = 'auth_failed';
  } else if (isDaily && (status === 429 || isQuota)) {
    type = 'daily_quota_exhausted';
  } else if (isQuota) {
    type = 'quota_exceeded';
  } else if (status === 404) {
    type = 'agent_unavailable';
  }

  let userMessage = rawMsg;
  if (type === 'daily_quota_exhausted') {
    userMessage = "Daily limit reached. This won't retry automatically — try again after your quota resets.";
  } else if (type === 'quota_exceeded') {
    userMessage = 'Antigravity model is not available: quota exceeded (429). Check your Google AI Studio limits or billing.';
  } else if (type === 'auth_failed') {
    userMessage = 'Antigravity model is not available: your API key is invalid or not authorized.';
  } else if (type === 'agent_unavailable') {
    userMessage = 'Antigravity model is not available: model or endpoint not found (404).';
  } else if (!rawMsg.includes('Antigravity model is not available')) {
    userMessage = `Antigravity model is not available: ${rawMsg}`;
  }

  return { type, status, message: userMessage, rawMessage: rawMsg };
}
