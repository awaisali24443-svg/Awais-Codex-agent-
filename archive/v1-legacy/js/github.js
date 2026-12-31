// ==========================================
// GITHUB INTEGRATION (ISOLATED MODULE)
// ==========================================

const GITHUB_TOKEN_KEY = 'awais_codex_github_token';

let githubToastCallback = null;
let githubOpenSettingsCallback = null;

export function setGitHubHandlers(handlers = {}) {
  if (handlers.showToast) githubToastCallback = handlers.showToast;
  if (handlers.openSettings) githubOpenSettingsCallback = handlers.openSettings;
}

function notify(msg, type = 'info') {
  if (githubToastCallback) {
    githubToastCallback(msg, type);
  } else {
    console.log(`[GitHub] (${type}) ${msg}`);
  }
}

export function getGitHubToken() {
  return localStorage.getItem(GITHUB_TOKEN_KEY) || '';
}

export function setGitHubToken(token) {
  const t = typeof token === 'string' ? token.trim() : '';
  if (t) localStorage.setItem(GITHUB_TOKEN_KEY, t);
  else localStorage.removeItem(GITHUB_TOKEN_KEY);
}

async function fetchWithTimeout(url, opts = {}, ms = 30000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try { return await fetch(url, { ...opts, signal: ctrl.signal }); }
  finally { clearTimeout(timer); }
}

export async function checkGitHubStatus() {
  try {
    const token = getGitHubToken();
    const headers = {};
    if (token) headers['x-github-token'] = token;
    const res = await fetchWithTimeout('/api/github/status', { headers });
    if (res.ok) {
      return await res.json();
    }
  } catch (e) {
    console.warn('Failed to check GitHub status:', e);
  }
  return { connected: false, hasToken: false, username: null };
}

export async function testGitHubConnection(token) {
  const t = (token || getGitHubToken()).trim();
  
  const res = await fetchWithTimeout('/api/github/repos', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(t ? { token: t } : {})
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `HTTP ${res.status}`);
  }

  const data = await res.json();
  if (t) setGitHubToken(t);
  return data.repos || [];
}

export async function pushTaskToGitHub(project, turn) {
  let token = getGitHubToken();
  if (!token) {
    const status = await checkGitHubStatus();
    if (!status.hasToken) {
      notify('Add your GitHub token in Settings first.', 'rose');
      if (githubOpenSettingsCallback) githubOpenSettingsCallback();
      return;
    }
  }

  const repoName = (project?.title || 'awais-codex-export')
    .toLowerCase()
    .replace(/[^a-z0-9_\-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100)
    .replace(/-+$/g, '') || 'awais-codex-export';

  notify(`Pushing “${repoName}” to GitHub…`, 'info');

  try {
    const res = await fetchWithTimeout('/api/github/export-repo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: token || undefined,
        repoName,
        projectTitle: project?.title || 'Awais Codex Project',
        projectContent: (typeof turn?.output === 'string' ? turn.output : '') || (typeof turn?.prompt === 'string' ? turn.prompt : ''),
        description: `Exported from Awais Codex project "${project?.title || 'Untitled'}"`,
        isPrivate: true, // private by default; never publish exports silently
        environmentId: project?.environmentId || turn?.environmentId,
      })
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      notify(`GitHub push failed: ${data.error || res.statusText}`, 'rose');
      return;
    }

    if (data.repoUrl) {
      notify(`Pushed to GitHub: ${data.repoUrl}`, 'info');
    } else {
      notify('Pushed to GitHub.', 'info');
    }
  } catch (err) {
    notify(`GitHub push failed: ${err.message}`, 'rose');
  }
}
