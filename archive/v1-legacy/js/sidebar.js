// ==========================================
// SIDEBAR & HISTORY MANAGEMENT
// ==========================================

import { state, el, escapeHtml, saveProjects, STORAGE_KEYS } from './state.js';

let renderConversationCallback = null;
let updateArtifactsDockCallback = null;
let showConfirmModalCallback = null;
let showToastCallback = null;

export function setSidebarHandlers(handlers) {
  if (handlers.renderConversation) renderConversationCallback = handlers.renderConversation;
  if (handlers.updateArtifactsDockForProject) updateArtifactsDockCallback = handlers.updateArtifactsDockForProject;
  if (handlers.showConfirmModal) showConfirmModalCallback = handlers.showConfirmModal;
  if (handlers.showToast) showToastCallback = handlers.showToast;
}

export function renderHistoryList(filterQuery = '') {
  if (!el.historyList) return;
  el.historyList.innerHTML = '';
  const q = String(filterQuery || '').toLowerCase().trim();

  const filtered = (Array.isArray(state.projects) ? state.projects : []).filter(p => {
    if (!p || typeof p !== 'object') return false;
    if (!q) return true;
    return String(p.title || p.prompt || '').toLowerCase().includes(q);
  });

  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'history-empty';
    empty.setAttribute('role', 'status');
    empty.style.padding = '20px 12px';
    empty.style.fontSize = '13px';
    empty.style.lineHeight = '1.5';
    empty.style.textAlign = 'center';
    empty.style.color = 'var(--text-faint, var(--text-subtle))';
    empty.textContent = q ? 'No tasks match your search.' : 'No tasks yet. Start a new chat.';
    el.historyList.appendChild(empty);
    return;
  }

  filtered.forEach(project => {
    const isActive = project.id === state.activeSessionId;
    const itemTitle = String(project.title || project.prompt || 'Conversation');
    const item = document.createElement('div');
    item.className = `history-item ${isActive ? 'active' : ''}`;
    item.dataset.id = project.id;
    item.setAttribute('role', 'button');
    item.setAttribute('tabindex', '0');
    item.setAttribute('aria-label', itemTitle);
    if (isActive) item.setAttribute('aria-current', 'true');

    // Whitelist: raw status in a class attribute is a breakout/XSS vector.
    const dotClass = ['success','running','failed','queued','paused','pending','daily_limit_reached','idle']
      .includes(project.status) ? project.status : 'success';
    const isWhatsApp = project.isWhatsApp || project.source === 'whatsapp';
    const waBadge = isWhatsApp ? `<span class="history-item-source-badge" title="WhatsApp" style="font-size: 10px; letter-spacing: 0.04em; background: var(--success-soft, rgba(34,197,94,0.12)); color: var(--success, #22c55e); border: 1px solid var(--border, rgba(34,197,94,0.3)); border-radius: 999px; padding: 1px 6px; font-weight: 600; flex-shrink: 0;">WA</span>` : '';

    item.innerHTML = `
      <div class="history-item-left">
        <span class="history-item-status-dot ${dotClass}" aria-hidden="true" title="${escapeHtml(dotClass)}"></span>
        ${waBadge}
        <span class="history-item-title" title="${escapeHtml(itemTitle)}">${escapeHtml(itemTitle)}</span>
        <input class="history-item-edit-input" style="display: none;" aria-label="Rename task" />
      </div>
      <div class="history-item-actions">
        <button type="button" class="history-item-btn rename-btn" title="Rename task" aria-label="Rename task">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path>
            <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path>
          </svg>
        </button>
        <button type="button" class="history-item-btn del-btn" title="Delete task" aria-label="Delete task">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <line x1="18" y1="6" x2="6" y2="18"></line>
            <line x1="6" y1="6" x2="18" y2="18"></line>
          </svg>
        </button>
      </div>
    `;

    const renameBtn = item.querySelector('.rename-btn');
    const delBtn = item.querySelector('.del-btn');
    const titleSpan = item.querySelector('.history-item-title');
    const editInput = item.querySelector('.history-item-edit-input');

    renameBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      titleSpan.style.display = 'none';
      editInput.style.display = 'block';
      editInput.value = String(project.title || project.prompt || 'Conversation');
      editInput.focus();
      editInput.select();
    });

    let isCommitting = false;
    const commitEdit = () => {
      if (isCommitting) return;
      isCommitting = true;
      const val = editInput.value.trim();
      if (val) {
        project.title = val;
        saveProjects();
        if (state.activeSessionId === project.id && el.activeSessionTitle) {
          el.activeSessionTitle.textContent = val;
        }
      }
      renderHistoryList(el.searchHistoryInput ? el.searchHistoryInput.value : '');
      el.historyList?.querySelector(`[data-id="${CSS.escape(String(project.id))}"]`)?.focus();
    };

    editInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        commitEdit();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        isCommitting = true;
        renderHistoryList(el.searchHistoryInput ? el.searchHistoryInput.value : '');
      }
    });

    editInput.addEventListener('blur', () => {
      commitEdit();
    });

    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (showConfirmModalCallback) {
        showConfirmModalCallback('Delete this conversation?', () => {
          deleteProject(project.id);
          if (showToastCallback) showToastCallback('Conversation deleted.', 'info');
        }, 'Delete Conversation', 'Delete');
      } else {
        deleteProject(project.id);
      }
    });

    const activateItem = () => {
      selectProject(project.id);
      if (window.innerWidth <= 768 && el.sidebar) {
        setSidebarCollapsed(true);
      }
    };

    item.addEventListener('click', (e) => {
      if (!e.target.closest('.history-item-actions') && !e.target.closest('.history-item-edit-input')) {
        activateItem();
      }
    });

    // Keyboard access: Enter/Space opens the task (actions keep their own keys).
    item.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && e.target === item) {
        e.preventDefault();
        activateItem();
      }
    });

    // Reveal rename/delete on keyboard focus too, not hover only.
    const actions = item.querySelector('.history-item-actions');
    item.addEventListener('focusin', () => { if (actions) actions.style.display = 'flex'; });
    item.addEventListener('focusout', () => { if (actions) actions.style.display = ''; });

    el.historyList.appendChild(item);
  });
}

export function selectProject(projectId) {
  const project = state.projects.find(p => p.id === projectId);
  if (!project) return;
  state.activeSessionId = projectId;
  try { localStorage.setItem(STORAGE_KEYS.ACTIVE_SESSION, String(projectId)); } catch (e) {}

  if (el.activeSessionTitle) {
    el.activeSessionTitle.textContent = String(project.title || project.prompt || 'Conversation');
    el.activeSessionTitle.title = el.activeSessionTitle.textContent;
  }
  showWelcomeHero(false);
  if (renderConversationCallback) renderConversationCallback(project);
  renderHistoryList(el.searchHistoryInput ? el.searchHistoryInput.value : '');
  if (updateArtifactsDockCallback) updateArtifactsDockCallback(project);
}

export function deleteProject(projectId) {
  const project = state.projects.find(p => p.id === projectId);
  // Abort a running turn for this project so it cannot finish/reply as an orphan.
  if (state.activeTask && state.activeTask.projectId === projectId) {
    try { state.abortController?.abort(); } catch (e) {}
    if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
    state.activeTask = null;
  }
  state.taskQueue = state.taskQueue.filter(id => (typeof id === 'object' && id !== null ? id.projectId !== projectId : id !== projectId));

  if (projectId && (String(projectId).startsWith('wa_') || project?.isWhatsApp)) {
    fetch(`/api/whatsapp/conversations/${encodeURIComponent(projectId)}`, { method: 'DELETE' })
      .then(res => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      })
      .catch(err => {
        console.warn('Failed to delete WhatsApp conversation on server:', err);
        if (showToastCallback) showToastCallback('Deleted locally, but the server copy could not be removed and may reappear.', 'error');
      });
  }

  state.projects = state.projects.filter(p => p.id !== projectId);
  saveProjects();

  if (state.activeSessionId === projectId) {
    if (state.projects.length > 0) {
      selectProject(state.projects[0].id);
    } else {
      state.activeSessionId = null;
      try { localStorage.removeItem(STORAGE_KEYS.ACTIVE_SESSION); } catch (e) {}
      if (el.messagesList) el.messagesList.innerHTML = '';
      showWelcomeHero(true);
      if (el.activeSessionTitle) el.activeSessionTitle.textContent = 'Awais Codex';
      if (updateArtifactsDockCallback) updateArtifactsDockCallback(null);
    }
  }
  renderHistoryList(el.searchHistoryInput ? el.searchHistoryInput.value : '');
  updateQueueBadge();
  // Keep keyboard focus in the list instead of dropping it to <body>.
  el.historyList?.querySelector('.history-item')?.focus();
}

export function showWelcomeHero(show) {
  if (el.welcomeHero) {
    el.welcomeHero.style.display = show ? 'flex' : 'none';
  }
}

export function updateAgentStatusHeader(isRunning) {
  if (!el.agentStatusPill || !el.agentStatusLabel) return;
  el.agentStatusPill.className = isRunning ? 'agent-status-badge running' : 'agent-status-badge';
  el.agentStatusLabel.textContent = isRunning ? 'Running' : 'Ready';
  el.agentStatusPill.setAttribute('role', 'status');
  el.agentStatusPill.setAttribute('aria-label', `Agent status: ${el.agentStatusLabel.textContent}`);
  el.agentStatusPill.title = `Agent status: ${el.agentStatusLabel.textContent}`;
}

export function updateQueueBadge() {
  const count = Array.isArray(state.taskQueue) ? state.taskQueue.length : 0;
  if (!el.queueCounter || !el.queueCounterText) return;
  if (count > 0) {
    el.queueCounter.style.display = 'inline-flex';
    el.queueCounter.classList.add('has-items');
    el.queueCounterText.textContent = `${count} queued`;
    el.queueCounter.setAttribute('aria-label', `${count} task${count === 1 ? '' : 's'} queued`);
  } else {
    el.queueCounter.style.display = 'none';
    el.queueCounter.classList.remove('has-items');
    el.queueCounterText.textContent = '';
    el.queueCounter.removeAttribute('aria-label');
  }
}

// Keep collapse buttons' expanded state/label in sync with the sidebar.
export function syncSidebarToggleState() {
  if (!el.sidebar) return;
  const expanded = !el.sidebar.classList.contains('collapsed');
  [el.sidebarCollapseBtn, el.toggleSidebarNavBtn].forEach(btn => {
    if (!btn) return;
    btn.setAttribute('aria-expanded', String(expanded));
    btn.setAttribute('aria-controls', 'sidebar');
    btn.setAttribute('aria-label', expanded ? 'Collapse sidebar' : 'Expand sidebar');
    btn.title = expanded ? 'Collapse sidebar' : 'Expand sidebar';
  });
}

export function setSidebarCollapsed(collapsed) {
  if (!el.sidebar) return;
  el.sidebar.classList.toggle('collapsed', collapsed);
  syncSidebarToggleState();
}

export function toggleSidebarCollapse() {
  if (el.sidebar) {
    setSidebarCollapsed(!el.sidebar.classList.contains('collapsed'));
  }
}
