// ==========================================
// EXECUTION CARDS & CONVERSATION RENDERING
// ==========================================

import { state, el, escapeHtml, formatFileSize, normalizeProject, saveProjects } from './state.js';
import { generateThoughtStream } from './thinking-panel.js';
import { openLightbox, updateArtifactsDockForProject, openArtifactByCodeIndex } from './artifacts.js';
import { getGitHubToken, pushTaskToGitHub } from './github.js';

const asText = (v) => (typeof v === 'string' ? v : (v == null ? '' : String(v)));
// Only inline media / blob URLs may reach src=""; anything else (quotes,
// javascript:, remote tracking) renders as a plain file pill.
const safeMediaUrl = (v) => (typeof v === 'string'
  && /^(data:(image|video|audio)\/[a-z0-9.+-]+(;base64)?,|blob:)/i.test(v) ? v : '');

let cancelTaskCallback = null;
let retryTaskCallback = null;
let openSettingsCallback = null;

export function setExecutionCardHandlers(handlers) {
  if (handlers.cancelTask) cancelTaskCallback = handlers.cancelTask;
  if (handlers.retryTask) retryTaskCallback = handlers.retryTask;
  if (handlers.openSettings) openSettingsCallback = handlers.openSettings;
}

export function renderConversation(project) {
  if (!project) return;
  normalizeProject(project);
  if (!el.messagesList) return;
  const scroller = el.chatContainer;
  const wasNearBottom = !scroller
    || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 240;
  el.messagesList.innerHTML = '';

  const messages = Array.isArray(project.messages) && project.messages.length > 0
    ? project.messages
    : [{
        id: `turn_${project.id}`,
        prompt: project.prompt,
        files: project.files || [],
        status: project.status || 'success',
        steps: project.steps || [],
        output: project.output || null,
        error: project.error || null,
        startedAt: project.startedAt || project.createdAt,
        durationMs: project.durationMs || null,
        currentSubAgent: project.currentSubAgent || null
      }];

  messages.forEach((rawTurn) => {
    const turn = rawTurn && typeof rawTurn === 'object' ? rawTurn : {};
    // 1. User Message (Text + File Attachments)
    let attachmentsHtml = '';
    const files = Array.isArray(turn.files) ? turn.files.filter(x => x && typeof x === 'object') : [];
    if (files.length > 0) {
      attachmentsHtml = '<div class="user-attached-files-container">';
      files.forEach(f => {
        const name = asText(f.name) || 'file';
        const type = asText(f.type);
        const url = safeMediaUrl(f.dataUrl);
        if (url && type.startsWith('image/')) {
          attachmentsHtml += `
            <div class="user-attached-file-img-wrap">
              <img src="${escapeHtml(url)}" class="user-attached-img" alt="${escapeHtml(name)}" title="View full image" loading="lazy" />
              <span class="user-attached-img-tag">${escapeHtml(name)} (${formatFileSize(f.size)})</span>
            </div>
          `;
        } else if (url && type.startsWith('video/')) {
          attachmentsHtml += `
            <div class="user-attached-file-video-wrap">
              <video src="${escapeHtml(url)}" controls class="user-attached-video"></video>
              <span class="user-attached-file-tag">${escapeHtml(name)} (${formatFileSize(f.size)})</span>
            </div>
          `;
        } else if (url && type.startsWith('audio/')) {
          attachmentsHtml += `
            <div class="user-attached-file-audio-wrap">
              <audio src="${escapeHtml(url)}" controls class="user-attached-audio"></audio>
              <span class="user-attached-file-tag">${escapeHtml(name)} (${formatFileSize(f.size)})</span>
            </div>
          `;
        } else {
          attachmentsHtml += `
            <div class="user-attached-file-doc-pill" title="${escapeHtml(name)}">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
                <polyline points="14 2 14 8 20 8"></polyline>
                <line x1="16" y1="13" x2="8" y2="13"></line>
                <line x1="16" y1="17" x2="8" y2="17"></line>
              </svg>
              <span>${escapeHtml(name)}</span>
              <span class="doc-size">(${formatFileSize(f.size)})</span>
            </div>
          `;
        }
      });
      attachmentsHtml += '</div>';
    }

    const isQueuedTurn = turn.status === 'queued';
    let editBtnHtml = '';
    if (isQueuedTurn) {
      editBtnHtml = `
        <button type="button" class="btn-edit-queued-prompt" title="Edit prompt before it runs" aria-label="Edit queued prompt">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path>
            <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path>
          </svg>
          <span>Edit</span>
        </button>
      `;
    }

    const userRow = document.createElement('div');
    userRow.className = 'message-row user';
    userRow.innerHTML = `
      <div class="user-bubble">
        ${attachmentsHtml}
        ${typeof turn.prompt === 'string' && turn.prompt ? `<div class="user-bubble-text">${escapeHtml(turn.prompt)}</div>` : ''}
        <input class="user-bubble-edit-input" style="display: none;" aria-label="Edit prompt" />
        ${editBtnHtml}
      </div>
    `;

    userRow.querySelectorAll('.user-attached-img').forEach(img => {
      img.addEventListener('click', () => {
        const src = img.getAttribute('src');
        const alt = img.getAttribute('alt');
        openLightbox(src, alt);
      });
    });

    const editBtn = userRow.querySelector('.btn-edit-queued-prompt');
    const userTextEl = userRow.querySelector('.user-bubble-text');
    const editInputEl = userRow.querySelector('.user-bubble-edit-input');

    if (editBtn && userTextEl && editInputEl) {
      editBtn.addEventListener('click', () => {
        userTextEl.style.display = 'none';
        editBtn.style.display = 'none';
        editInputEl.style.display = 'block';
        editInputEl.value = asText(turn.prompt);
        editInputEl.focus();
        editInputEl.select();
      });

      let isCommitting = false;
      const saveEdit = () => {
        if (isCommitting) return;
        isCommitting = true;
        const val = editInputEl.value.trim();
        if (val) {
          turn.prompt = val;
          saveProjects();
          userTextEl.textContent = val;
        }
        userTextEl.style.display = 'block';
        editBtn.style.display = 'inline-flex';
        editInputEl.style.display = 'none';
      };

      const cancelEdit = () => {
        isCommitting = true;
        userTextEl.style.display = 'block';
        editBtn.style.display = 'inline-flex';
        editInputEl.style.display = 'none';
      };

      editInputEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          saveEdit();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          cancelEdit();
        }
      });

      editInputEl.addEventListener('blur', () => {
        saveEdit();
      });
    }

    el.messagesList.appendChild(userRow);

    // 2. Agent Execution Container for this turn
    const agentRow = document.createElement('div');
    agentRow.className = 'message-row agent';

    const wrapper = document.createElement('div');
    wrapper.className = 'agent-wrapper';
    wrapper.id = `agent-exec-${turn.id}`;
    wrapper.appendChild(createExecutionCard(turn, project));

    agentRow.appendChild(wrapper);
    el.messagesList.appendChild(agentRow);
  });

  if (wasNearBottom) scrollToBottom();
}

export function createExecutionCard(rawTurn, rawProject) {
  const turn = rawTurn && typeof rawTurn === 'object' ? rawTurn : {};
  const project = rawProject && typeof rawProject === 'object' ? rawProject : {};
  const card = document.createElement('div');
  const safeStatus = ['running','queued','paused','success','failed','pending','daily_limit_reached','idle']
    .includes(turn.status) ? turn.status : 'idle';
  card.className = `agent-message-container status-${safeStatus}`;
  card.id = `card-${turn.id}`;

  const isRunning = turn.status === 'running';
  const isQueued = turn.status === 'queued';
  const isPaused = turn.status === 'paused';
  const isDailyLimit = turn.status === 'daily_limit_reached';
  const isSuccess = turn.status === 'success';
  const isFailed = turn.status === 'failed';

  const elapsedSec = Number.isFinite(turn.durationMs) && turn.durationMs > 0
    ? (turn.durationMs / 1000).toFixed(1)
    : (Number.isFinite(turn.startedAt) ? Math.max(0, (Date.now() - turn.startedAt) / 1000).toFixed(1) : '');
  const durationStr = elapsedSec ? `${elapsedSec}s` : '';

  // Minimal Thinking Pill (Manus / Claude style)
  let thinkingHtml = '';
  if (isRunning || isSuccess || isPaused || (Array.isArray(turn.steps) && turn.steps.length > 0)) {
    const timerText = isRunning ? `Thinking · ${elapsedSec || '0.0'}s` : `Thought for ${durationStr || '0.0s'}`;
    const thoughtList = generateThoughtStream(turn);
    let thoughtsItemsHtml = '';

    thoughtList.forEach((t, i) => {
      const isLastActive = isRunning && i === thoughtList.length - 1;
      thoughtsItemsHtml += `
        <div class="thought-item ${isLastActive ? 'active' : (t.isDone ? 'completed' : '')}">
          <span class="thought-icon" aria-hidden="true">${isLastActive ? '●' : (t.isDone ? '✓' : '○')}</span>
          <div class="thought-content">
            <div class="thought-stage-label ${isLastActive ? 'active' : ''}">${escapeHtml(t.stage)}</div>
            <div class="thought-text">
              ${escapeHtml(t.text)}
              ${isLastActive ? '<span class="thought-typing-cursor"></span>' : ''}
            </div>
          </div>
        </div>
      `;
    });

    const isUserCollapsed = (window._userCollapsedTurns && window._userCollapsedTurns[turn.id] !== undefined)
      ? window._userCollapsedTurns[turn.id]
      : (!isRunning);

    thinkingHtml = `
      <div class="thinking-process-card ${isRunning ? 'is-running' : ''} ${isUserCollapsed ? 'collapsed' : ''}" id="thinking-card-${escapeHtml(turn.id)}">
        <button type="button" class="thinking-process-header" aria-expanded="${isUserCollapsed ? 'false' : 'true'}" aria-label="Toggle thinking steps">
          <svg class="thinking-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
            <polyline points="9 18 15 12 9 6"></polyline>
          </svg>
          <span class="thinking-status-dot ${isRunning ? 'is-live' : ''}" aria-hidden="true"></span><span id="thinking-timer-${escapeHtml(turn.id)}">${timerText}</span>
        </button>
        <div class="thinking-process-body" id="thinking-body-${escapeHtml(turn.id)}">
          ${thoughtsItemsHtml}
        </div>
      </div>
    `;
  }

  // Final Response Section (Clean flow without heavy outer box)
  let finalResponseHtml = '';
  if (typeof turn.output === 'string' && turn.output) {
    const hasGeneratedCode = turn.output.includes('```');
    let extraActionsHtml = '';
    
    if (hasGeneratedCode) {
      const ghToken = getGitHubToken();
      const ghLabel = ghToken ? 'Push to GitHub' : 'Connect GitHub';
      extraActionsHtml = `
        <button type="button" class="agent-mini-btn push-github-btn" data-project-id="${escapeHtml(project.id)}" data-turn-id="${escapeHtml(turn.id)}">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
            <path fill-rule="evenodd" clip-rule="evenodd" d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0112 6.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0022 12.017C22 6.484 17.522 2 12 2z"/>
          </svg>
          <span>${ghLabel}</span>
        </button>
      `;
    }

    finalResponseHtml = `
      <div class="agent-final-response">
        ${formatMarkdownOutput(turn.output, project.id, turn.id)}
      </div>
      <div class="agent-action-bar">
        <button type="button" class="agent-mini-btn copy-output-btn" aria-label="Copy response">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
          </svg>
          <span>Copy</span>
        </button>
        ${extraActionsHtml}
      </div>
    `;
  } else if (isFailed || isDailyLimit) {
    finalResponseHtml = `
      <div class="agent-final-response agent-error-card ${isDailyLimit ? 'is-limit' : ''}" role="alert">
        <div class="agent-error-title">${isDailyLimit ? 'Daily limit reached' : 'Something went wrong'}</div>
        <div class="agent-error-text">${escapeHtml(turn.error || 'The task could not finish.')}</div>
        <div class="agent-error-actions">
          <button type="button" class="retry-task-btn" data-project-id="${escapeHtml(project.id)}" data-turn-id="${escapeHtml(turn.id)}">Retry</button>
        </div>
      </div>
    `;
  }

  const stopBtnHtml = isRunning
    ? `<button type="button" class="btn-cancel-task" data-project-id="${escapeHtml(project.id)}" data-turn-id="${escapeHtml(turn.id)}" aria-label="Stop this task">Stop</button>`
    : '';

  const statusLineHtml = isQueued
    ? `<div class="exec-status-line is-queued" role="status"><span class="exec-status-dot" aria-hidden="true"></span>Queued — starts when the current task finishes</div>`
    : isPaused
      ? `<div class="exec-status-line is-paused" role="status"><span class="exec-status-dot" aria-hidden="true"></span><span id="exec-status-text-${escapeHtml(turn.id)}">Paused — will retry automatically</span></div>`
      : '';

  card.innerHTML = `
    <div class="agent-message-body">
      <div class="agent-exec-toolbar">
        ${thinkingHtml}
        ${stopBtnHtml}
      </div>
      ${statusLineHtml}
      ${finalResponseHtml}
    </div>
  `;

  // Wire event listeners safely
  const thinkingHeader = card.querySelector('.thinking-process-header');
  if (thinkingHeader) {
    thinkingHeader.addEventListener('click', () => {
      const processCard = thinkingHeader.closest('.thinking-process-card');
      const body = card.querySelector('.thinking-process-body');
      if (!window._userCollapsedTurns) window._userCollapsedTurns = {};
      
      const isCurrentlyCollapsed = processCard ? processCard.classList.contains('collapsed') : (body ? body.style.display === 'none' : true);
      const nextCollapsed = !isCurrentlyCollapsed;
      window._userCollapsedTurns[turn.id] = nextCollapsed;

      if (processCard) {
        if (nextCollapsed) processCard.classList.add('collapsed');
        else processCard.classList.remove('collapsed');
      }
      if (body) {
        body.style.display = nextCollapsed ? 'none' : 'block';
      }
      thinkingHeader.setAttribute('aria-expanded', nextCollapsed ? 'false' : 'true');
    });
  }

  const pushGhBtn = card.querySelector('.push-github-btn');
  if (pushGhBtn) {
    pushGhBtn.addEventListener('click', () => {
      pushTaskToGitHub(project, turn);
    });
  }

  const copyBtn = card.querySelector('.copy-output-btn');
  if (copyBtn) {
    copyBtn.addEventListener('click', async () => {
      if (typeof turn.output !== 'string' || !turn.output) return;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(turn.output);
        } else {
          const ta = document.createElement('textarea');
          ta.value = turn.output;
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          document.body.removeChild(ta);
        }
        const span = copyBtn.querySelector('span');
        if (span) {
          const orig = span.textContent;
          span.textContent = 'Copied';
          setTimeout(() => { span.textContent = orig; }, 1800);
        }
      } catch (err) {
        console.warn('Copy to clipboard failed:', err);
      }
    });
  }

  card.querySelectorAll('.btn-inspect-artifact').forEach(btn => {
    btn.addEventListener('click', () => {
      openArtifactByCodeIndex(project, Number(btn.dataset.codeIdx) || 0, turn.id);
    });
  });
  card.querySelectorAll('.btn-copy-code').forEach(btn => {
    btn.addEventListener('click', async () => {
      const code = btn.closest('.dev-code-card')?.querySelector('pre code')?.textContent || '';
      try {
        await navigator.clipboard.writeText(code);
        const span = btn.querySelector('span');
        if (span) { const orig = span.textContent; span.textContent = 'Copied'; setTimeout(() => { span.textContent = orig; }, 1800); }
      } catch (e) { console.warn('Copy code failed:', e); }
    });
  });
  card.querySelectorAll('.btn-copy-apk-path').forEach(btn => {
    btn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(btn.dataset.path || '');
        const span = btn.querySelector('span');
        if (span) { const orig = span.textContent; span.textContent = 'Copied'; setTimeout(() => { span.textContent = orig; }, 1800); }
      } catch (e) { console.warn('Copy path failed:', e); }
    });
  });

  const retryTaskBtn = card.querySelector('.retry-task-btn');
  if (retryTaskBtn && retryTaskCallback) {
    retryTaskBtn.addEventListener('click', () => {
      retryTaskCallback(project.id, turn.id);
    });
  }

  const cancelTaskBtn = card.querySelector('.btn-cancel-task');
  if (cancelTaskBtn && cancelTaskCallback) {
    cancelTaskBtn.addEventListener('click', () => {
      cancelTaskCallback(project.id, turn.id);
    });
  }

  return card;
}

export function detectStepRole(step) {
  if (!step) return 'planner';
  if (step.function_call) {
    const name = asText(step.function_call.name).toLowerCase();
    if (name.includes('code') || name.includes('bash') || name.includes('exec') || name.includes('terminal')) return 'code';
    if (name.includes('search') || name.includes('url') || name.includes('browse') || name.includes('web')) return 'search';
    return 'code';
  }
  if (step.type === 'tool_call' || step.type === 'code_execution' || step.type === 'code_execution_call' || step.type === 'code_execution_result') return 'code';
  if (step.type === 'google_search') return 'search';
  if (step.type === 'model_output') return 'output';
  return 'planner';
}

export function getRoleLabel(role) {
  switch (role) {
    case 'code': return 'Sandbox';
    case 'search': return 'Web Search';
    case 'output': return 'Response';
    default: return 'Agent';
  }
}

export function getStepSummary(step) {
  if (!step || typeof step !== 'object') return 'Working';
  if (step.type === 'code_execution_call') {
    const lang = step.language || step.arguments?.language || 'bash';
    return `Running ${lang}`;
  }
  if (step.type === 'code_execution_result') {
    return 'Output received';
  }
  if (step.function_call) {
    return `Tool · ${step.function_call.name || 'command'}`;
  }
  if (step.type === 'model_output') {
    return 'Writing response';
  }
  if (step.type === 'code_execution') {
    return 'Running code';
  }
  return 'Working';
}

export function formatStepContent(step) {
  if (!step || typeof step !== 'object') return '';
  let content = '';
  if (step.code || step.arguments?.code) {
    content += `[Code Execution (${step.language || step.arguments?.language || 'bash'})]:\n${step.code || step.arguments?.code}\n\n`;
  }
  if (step.result || step.arguments?.result) {
    content += `[Sandbox Output]:\n${step.result || step.arguments?.result}\n\n`;
  }
  if (step.thought) {
    content += `[Thought]:\n${typeof step.thought === 'string' ? step.thought : JSON.stringify(step.thought, null, 2)}\n\n`;
  }
  if (step.function_call) {
    content += `[Tool Call]: ${step.function_call.name}\nArguments:\n${JSON.stringify(step.function_call.arguments || {}, null, 2)}\n\n`;
  }
  if (step.content) {
    if (Array.isArray(step.content)) {
      step.content.forEach(c => {
        if (c.text) content += c.text + '\n';
      });
    } else if (typeof step.content === 'string') {
      content += step.content + '\n';
    }
  }
  if (!content && step.output) {
    content = typeof step.output === 'string' ? step.output : JSON.stringify(step.output, null, 2);
  }
  if (!content && step.liveText) {
    content = step.liveText;
  }
  return content || JSON.stringify(step, null, 2);
}

export function detectApkInfo(text, steps) {
  let combined = '';
  if (typeof text === 'string') combined += text + '\n';
  if (Array.isArray(steps)) {
    steps.forEach(s => {
      if (s.output) combined += (typeof s?.output === 'string' ? s.output : JSON.stringify(s?.output ?? '')) + '\n';
      if (s?.content) combined += JSON.stringify(s.content) + '\n';
    });
  }
  if (!combined) return null;

  const apkPathMatch = combined.match(/(?:(?:path to \.apk|apk path|full path to \.apk|apk):\s*)?([a-zA-Z0-9_\-\.\/]+\/([a-zA-Z0-9_\-]+\.apk))/i)
    || combined.match(/(\/[a-zA-Z0-9_\-\.\/]+\/([a-zA-Z0-9_\-]+\.apk))/i);

  if (apkPathMatch) {
    const fullPath = apkPathMatch[1].trim();
    const filename = apkPathMatch[2] || fullPath.split('/').pop() || 'app-debug.apk';
    const sizeMatch = combined.match(/(?:file size|size):\s*([0-9\.]+\s*(?:M|MB|KB|G|GB|B)?)/i);
    const size = sizeMatch ? sizeMatch[1].trim() : ''; // unknown size stays unknown, never fabricated
    return { path: fullPath, filename, size };
  }
  return null;
}

export function formatMarkdownOutput(text, projectId, turnId) {
  if (!text) return '';
  const raw = String(text);

  const apk = detectApkInfo(raw);
  let apkBannerHtml = '';
  if (apk) {
    apkBannerHtml = `
      <div class="apk-download-card" style="margin: 14px 0; padding: 14px 16px; background: var(--success-soft, var(--bg-surface)); border: 1px solid var(--border, var(--border-subtle)); border-radius: 8px; display: flex; align-items: center; justify-content: space-between; gap: 14px; flex-wrap: wrap;">
        <div style="display: flex; align-items: center; gap: 12px; min-width: 240px;">
          <div style="width: 40px; height: 40px; border-radius: 8px; background: var(--surface, var(--bg-surface-elevated)); display: flex; align-items: center; justify-content: center; color: var(--success, var(--emerald)); flex-shrink: 0;">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M21 8l-9-5-9 5v8l9 5 9-5V8z"></path><path d="M3 8l9 5 9-5"></path><path d="M12 13v8"></path></svg>
          </div>
          <div>
            <div style="font-weight: 600; font-size: 13px; color: var(--text, var(--text-primary)); display: flex; align-items: center; gap: 8px;">
              <span>Android APK Package</span>
              ${apk.size ? `<span style="font-size: 10px; padding: 2px 6px; border-radius: 4px; background: var(--surface, var(--bg-surface-elevated)); color: var(--success, var(--emerald)); font-weight: 600;">${escapeHtml(apk.size)}</span>` : ''}
            </div>
            <div style="font-size: 11px; color: var(--text-muted, var(--text-secondary)); font-family: monospace; word-break: break-all; margin-top: 2px;">
              ${escapeHtml(apk.path)}
            </div>
          </div>
        </div>
        <div style="display: flex; gap: 8px; align-items: center;">
          <a href="/api/download-artifact?filePath=${encodeURIComponent(apk.path)}&filename=${encodeURIComponent(apk.filename)}" download="${escapeHtml(apk.filename)}" class="btn-modal-primary" style="background: var(--primary, var(--emerald)); text-decoration: none; padding: 7px 15px; font-size: 12px; border-radius: 6px; display: inline-flex; align-items: center; gap: 6px; color: #fff; font-weight: 500;">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>
            <span>Download APK</span>
          </a>
          <button type="button" class="btn-modal-secondary btn-copy-apk-path" data-path="${escapeHtml(apk.path)}" style="padding: 7px 11px; font-size: 12px; border-radius: 6px;" title="Copy file path to clipboard">
            <span>Copy Path</span>
          </button>
        </div>
      </div>
    `;
  }

  const codeBlockRegex = /(?:```|~~~)([a-zA-Z0-9_\-\.\+]*)\n?([\s\S]*?)(?:```|~~~|$)/g;
  let lastIndex = 0;
  let html = apkBannerHtml;
  let match;
  let codeIdx = 0;

  while ((match = codeBlockRegex.exec(raw)) !== null) {
    const before = raw.slice(lastIndex, match.index);
    if (before) {
      html += formatInlineMarkdown(before);
    }

    const rawLang = (match[1] || 'code').trim().toLowerCase();
    const codeContent = match[2];
    const filename = guessFilename(rawLang, codeIdx);

    html += `
      <div class="dev-code-card" data-project-id="${escapeHtml(projectId || '')}" data-code-idx="${codeIdx}">
        <div class="dev-code-header">
          <div class="dev-code-meta">
            <span class="dev-code-lang">${escapeHtml(rawLang || 'code')}</span>
            <span class="dev-code-filename">${escapeHtml(filename)}</span>
          </div>
          <div class="dev-code-actions">
            <button type="button" class="btn-inspect-artifact" title="Inspect & preview in Developer Artifacts Dock" data-project-id="${escapeHtml(projectId || '')}" data-turn-id="${escapeHtml(turnId || '')}" data-code-idx="${codeIdx}">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <rect x="3" y="3" width="18" height="18" rx="2" ry="2"></rect>
                <line x1="15" y1="3" x2="15" y2="21"></line>
              </svg>
              <span>Inspect in Dock</span>
            </button>
            <button type="button" class="btn-copy-code" title="Copy code snippet" >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
              </svg>
              <span>Copy</span>
            </button>
          </div>
        </div>
        <div class="dev-code-body">
          <pre><code>${escapeHtml(codeContent)}</code></pre>
        </div>
      </div>
    `;
    codeIdx++;
    lastIndex = codeBlockRegex.lastIndex;
    if (match[0].length === 0) break;
  }

  const remaining = raw.slice(lastIndex);
  if (remaining) {
    html += formatInlineMarkdown(remaining);
  }

  return html;
}

export function formatInlineMarkdown(str) {
  if (!str) return '';
  const inline = (line) => escapeHtml(line)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\((https:\/\/[^\s)]+)\)/g,
      '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  const out = [];
  let list = null;
  const closeList = () => { if (list) { out.push(`</${list}>`); list = null; } };
  for (const rawLine of String(str).split('\n')) {
    const line = rawLine.trimEnd();
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    const bullet = line.match(/^\s*[-*]\s+(.*)$/);
    const numbered = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (heading) {
      closeList();
      const level = Math.min(4, heading[1].length + 2);
      out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
    } else if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      closeList(); out.push('<hr>');
    } else if (bullet || numbered) {
      const tag = bullet ? 'ul' : 'ol';
      if (list !== tag) { closeList(); out.push(`<${tag}>`); list = tag; }
      out.push(`<li>${inline((bullet || numbered)[1])}</li>`);
    } else if (/^>\s?/.test(line)) {
      closeList(); out.push(`<blockquote>${inline(line.replace(/^>\s?/, ''))}</blockquote>`);
    } else if (line.trim()) {
      closeList(); out.push(`<p>${inline(line)}</p>`);
    } else {
      closeList();
    }
  }
  closeList();
  return out.join('\n');
}

export function guessFilename(lang, idx) {
  const i = idx + 1;
  switch (lang) {
    case 'python':
    case 'py':
      return idx === 0 ? 'main.py' : `module_${i}.py`;
    case 'javascript':
    case 'js':
      return idx === 0 ? 'index.js' : `script_${i}.js`;
    case 'typescript':
    case 'ts':
      return idx === 0 ? 'index.ts' : `service_${i}.ts`;
    case 'html':
    case 'htm':
      return idx === 0 ? 'index.html' : `view_${i}.html`;
    case 'css':
      return idx === 0 ? 'styles.css' : `styles_${i}.css`;
    case 'json':
      return idx === 0 ? 'data.json' : `data_${i}.json`;
    case 'sql':
      return `query_${i}.sql`;
    case 'bash':
    case 'sh':
    case 'shell':
      return idx === 0 ? 'sandbox_run.sh' : `sandbox_run_${i}.sh`;
    case 'yaml':
    case 'yml':
      return idx === 0 ? 'config.yaml' : `config_${i}.yaml`;
    case 'markdown':
    case 'md':
      return idx === 0 ? 'README.md' : `README_${i}.md`;
    case 'dockerfile':
      return idx === 0 ? 'Dockerfile' : `Dockerfile_${i}`;
    default:
      return `artifact_${i}.${String(lang || 'txt').replace(/[^a-zA-Z0-9]/g, '') || 'txt'}`;
  }
}

function scrollToBottom() {
  setTimeout(() => {
    if (el.chatContainer) {
      el.chatContainer.scrollTop = el.chatContainer.scrollHeight;
    }
  }, 50);
}
