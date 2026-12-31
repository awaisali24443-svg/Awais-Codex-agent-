// ==========================================
// PERSISTENT MEMORY UI & CLIENT CONTROLLER
// ==========================================

import { escapeHtml } from './state.js';

let memoryToastCallback = null;

export function setMemoryHandlers(handlers = {}) {
  if (handlers.showToast) memoryToastCallback = handlers.showToast;
}

function notify(msg, type = 'info') {
  if (memoryToastCallback) {
    memoryToastCallback(msg, type);
  } else {
    console.log(`[Memory UI] (${type}) ${msg}`);
  }
}

let cachedMemories = [];
let cachedProfile = null;
let refreshSeq = 0;
let refreshAbort = null;
let searchDebounce = null;
let memoryUiInitialized = false;

const asArray = (v) => (Array.isArray(v) ? v : []);
const asText = (v) => (typeof v === 'string' ? v : (v == null ? '' : String(v)));

async function fetchWithTimeout(url, opts = {}, ms = 20000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  const onAbort = () => ctrl.abort();
  opts.signal?.addEventListener?.('abort', onAbort, { once: true });
  try { return await fetch(url, { ...opts, signal: ctrl.signal }); }
  finally { clearTimeout(timer); opts.signal?.removeEventListener?.('abort', onAbort); }
}

export async function fetchMemories(signal) {
  try {
    const res = await fetchWithTimeout('/api/memory', signal ? { signal } : {});
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    cachedMemories = asArray(data?.memories).filter(m => m && typeof m === 'object');
    cachedProfile = data?.profile && typeof data.profile === 'object' ? data.profile : null;
    return { memories: cachedMemories, profile: cachedProfile };
  } catch (err) {
    if (err?.name === 'AbortError') return { memories: cachedMemories, profile: cachedProfile, aborted: true };
    console.error('Failed to fetch memories:', err);
    // Keep last-known data: an outage must not look like data loss.
    return { memories: cachedMemories, profile: cachedProfile, error: err };
  }
}

export async function addMemory(category, content, tags = []) {
  try {
    const res = await fetchWithTimeout('/api/memory', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ category, content, tags })
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    const data = await res.json();
    notify('Memory saved.', 'info');
    await refreshMemoryUI();
    return data.memory;
  } catch (err) {
    notify(`Couldn't save memory: ${err.message}`, 'rose');
    throw err;
  }
}

export async function deleteMemory(id) {
  try {
    const res = await fetchWithTimeout(`/api/memory/${encodeURIComponent(id)}`, {
      method: 'DELETE'
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    notify('Memory deleted.', 'info');
    await refreshMemoryUI();
  } catch (err) {
    notify(`Couldn't delete memory: ${err.message}`, 'rose');
  }
}

export async function clearAllMemories() {
  try {
    const res = await fetchWithTimeout('/api/memory/clear', { method: 'POST' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    notify('Memory reset.', 'info');
    await refreshMemoryUI();
  } catch (err) {
    notify(`Couldn't clear memory: ${err.message}`, 'rose');
  }
}

export async function saveUserProfile(updates) {
  try {
    const res = await fetchWithTimeout('/api/memory/profile/update', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updates)
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    notify('Profile saved.', 'info');
    await refreshMemoryUI();
  } catch (err) {
    notify(`Couldn't save profile: ${err.message}`, 'rose');
  }
}

export async function refreshMemoryUI(filterQuery = '') {
  const container = document.getElementById('memory-items-list');
  const countBadge = document.getElementById('memory-count-badge');
  const profileNameInput = document.getElementById('memory-profile-name');
  const profileRoleInput = document.getElementById('memory-profile-role');
  const profileDirectives = document.getElementById('memory-profile-directives');

  const seq = ++refreshSeq;
  refreshAbort?.abort();
  refreshAbort = new AbortController();
  const data = await fetchMemories(refreshAbort.signal);
  if (seq !== refreshSeq || data.aborted) return; // stale response; a newer refresh owns the UI
  const memories = asArray(data.memories);
  const profile = data.profile && typeof data.profile === 'object' ? data.profile : {};
  if (data.error && memories.length === 0 && container) {
    container.innerHTML = '<div role="alert" style="padding: 36px 24px; text-align: center; font-size: 13px; color: var(--text-muted);">Couldn\'t load memories. Check your connection and reopen this panel.</div>';
    if (countBadge) countBadge.textContent = '—';
    return;
  }

  if (countBadge) {
    countBadge.textContent = `${memories.length} item${memories.length === 1 ? '' : 's'}`;
  }

  if (profileNameInput && !profileNameInput.matches(':focus')) {
    profileNameInput.value = asText(profile.name);
  }
  if (profileRoleInput && !profileRoleInput.matches(':focus')) {
    profileRoleInput.value = asText(profile.role);
  }
  if (profileDirectives && !profileDirectives.matches(':focus')) {
    profileDirectives.value = asArray(profile.customDirectives).map(asText).join('\n');
  }

  if (!container) return;

  const query = String(filterQuery || '').toLowerCase().trim();
  const filtered = query
    ? memories.filter(m =>
        asText(m.content).toLowerCase().includes(query) ||
        asText(m.category).toLowerCase().includes(query) ||
        asArray(m.tags).some(t => asText(t).toLowerCase().includes(query))
      )
    : memories;

  if (filtered.length === 0) {
    container.innerHTML = `
      <div role="status" style="padding: 36px 24px; text-align: center;">
        <div style="font-size: 14px; font-weight: 600; color: var(--text, var(--text-main));">
          ${query ? 'No matches' : 'Nothing saved yet'}
        </div>
        <div style="margin: 5px auto 0; max-width: 340px; font-size: 12.5px; line-height: 1.55; color: var(--text-muted);">
          ${query
            ? 'Try a different search.'
            : 'Memories the agent learns as you chat will appear here. You can also add one above.'}
        </div>
      </div>
    `;
    return;
  }

  container.innerHTML = filtered.map(m => {
    const parsedDate = new Date(m.updatedAt || m.createdAt);
    const dateStr = (Number.isNaN(parsedDate.getTime()) ? new Date() : parsedDate).toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });
    const category = String(m.category || 'fact');

    const tagsHtml = asArray(m.tags).map(t =>
      `<span style="display: inline-block; padding: 1px 7px; font-size: 11px; border-radius: 999px; background: var(--surface-hover, var(--bg-surface-hover)); color: var(--text-muted);">#${escapeHtml(t)}</span>`
    ).join('');

    return `
      <article class="memory-card-item" style="padding: 14px 16px; margin-bottom: 8px; border-radius: 12px; background: var(--surface, var(--bg-surface)); border: 1px solid var(--border, var(--border-subtle)); display: flex; flex-direction: column; gap: 7px;">
        <div style="display: flex; align-items: center; justify-content: space-between; gap: 12px;">
          <div style="display: flex; align-items: center; gap: 8px; min-width: 0; flex-wrap: wrap;">
            <span style="display: inline-flex; align-items: center; gap: 6px; font-size: 11px; font-weight: 600; letter-spacing: .02em; text-transform: capitalize; padding: 2px 8px; border-radius: 999px; background: var(--accent-soft, var(--accent-subtle)); color: var(--accent);">
              <span aria-hidden="true" style="width: 5px; height: 5px; border-radius: 999px; background: currentColor;"></span>${escapeHtml(category)}
            </span>
            <span style="font-size: 11px; color: var(--text-faint, var(--text-subtle)); font-variant-numeric: tabular-nums;">
              ${escapeHtml(asText(m.source) || 'auto')} · ${dateStr}
            </span>
          </div>
          <button type="button" class="delete-memory-btn" data-id="${escapeHtml(m.id)}" title="Delete memory" aria-label="Delete memory" style="flex: none; width: 32px; height: 32px; display: grid; place-items: center; background: none; border: none; color: var(--text-faint, var(--text-subtle)); cursor: pointer; border-radius: 8px;">
            <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round">
              <line x1="18" y1="6" x2="6" y2="18"></line>
              <line x1="6" y1="6" x2="18" y2="18"></line>
            </svg>
          </button>
        </div>
        <p style="margin: 0; font-size: 13.5px; color: var(--text, var(--text-main)); line-height: 1.55; overflow-wrap: anywhere;">
          ${escapeHtml(asText(m.content))}
        </p>
        ${tagsHtml ? `<div style="display: flex; flex-wrap: wrap; gap: 5px; margin-top: 1px;">${tagsHtml}</div>` : ''}
      </article>
    `;
  }).join('');

  // Attach delete handlers
  container.querySelectorAll('.delete-memory-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.getAttribute('data-id');
      if (id) deleteMemory(id);
    });
  });
}

export function openMemoryModal() {
  const modal = document.getElementById('memory-modal');
  if (modal) {
    modal.style.display = 'flex';
    modal.classList.add('open');
    refreshMemoryUI();
  }
}

export function closeMemoryModal() {
  const modal = document.getElementById('memory-modal');
  if (modal) {
    modal.style.display = 'none';
    modal.classList.remove('open');
  }
}

export function initMemoryUI() {
  if (memoryUiInitialized) return;
  memoryUiInitialized = true;
  const openBtn = document.getElementById('sidebar-nav-memory');
  const headerOpenBtn = document.getElementById('header-memory-btn');
  const closeBtn = document.getElementById('close-memory-modal-btn');
  const dismissBtn = document.getElementById('dismiss-memory-modal-btn');
  const searchInput = document.getElementById('memory-search-input');
  const addBtn = document.getElementById('add-memory-submit-btn');
  const addCategorySelect = document.getElementById('add-memory-category');
  const addContentInput = document.getElementById('add-memory-content');
  const clearBtn = document.getElementById('clear-all-memories-btn');
  const saveProfileBtn = document.getElementById('save-memory-profile-btn');

  if (openBtn) openBtn.addEventListener('click', openMemoryModal);
  if (headerOpenBtn) headerOpenBtn.addEventListener('click', openMemoryModal);
  if (closeBtn) closeBtn.addEventListener('click', closeMemoryModal);
  if (dismissBtn) dismissBtn.addEventListener('click', closeMemoryModal);

  const modal = document.getElementById('memory-modal');
  if (modal) {
    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeMemoryModal();
    });
  }

  if (searchInput) {
    searchInput.addEventListener('input', () => {
      clearTimeout(searchDebounce);
      searchDebounce = setTimeout(() => refreshMemoryUI(searchInput.value), 250);
    });
  }

  if (addBtn && addContentInput && addCategorySelect) {
    addBtn.addEventListener('click', async () => {
      const content = addContentInput.value.trim();
      const category = addCategorySelect.value || 'fact';
      if (!content) {
        notify('Write something to remember first.', 'rose');
        return;
      }
      try {
        addBtn.disabled = true;
        await addMemory(category, content);
        addContentInput.value = '';
      } catch (err) {
        // addMemory already toasted; keep the draft so nothing is lost.
      } finally {
        addBtn.disabled = false;
      }
    });

    addContentInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        addBtn.click();
      }
    });
  }

  if (saveProfileBtn) {
    saveProfileBtn.addEventListener('click', async () => {
      const name = document.getElementById('memory-profile-name')?.value || '';
      const role = document.getElementById('memory-profile-role')?.value || '';
      const directivesRaw = document.getElementById('memory-profile-directives')?.value || '';
      const customDirectives = directivesRaw.split('\n').map(l => l.trim()).filter(Boolean);

      saveProfileBtn.textContent = 'Saving…';
      try {
        await saveUserProfile({ name, role, customDirectives });
      } finally {
        saveProfileBtn.textContent = 'Save Profile';
      }
    });
  }

  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      if (window.confirm ? window.confirm('Delete all saved memories and reset to defaults?') : true) {
        clearAllMemories();
      }
    });
  }

  // Pre-fetch memories
  fetchMemories();
}
