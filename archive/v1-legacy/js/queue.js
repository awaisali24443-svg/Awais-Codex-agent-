// ==========================================
// AUTOMATED QUEUING, DISPATCH & AUTO-RETRY ENGINE
// ==========================================

import { state, el, saveProjects, normalizeProject, escapeHtml } from './state.js';
import { classifyAntigravityError } from './api.js';
import { startLiveTimer, stopLiveTimer, generateThoughtStream } from './thinking-panel.js';
import { renderConversation, detectStepRole, getRoleLabel } from './execution-cards.js';
import { renderHistoryList, updateAgentStatusHeader, updateQueueBadge, showWelcomeHero } from './sidebar.js';
import { updateArtifactsDockForProject } from './artifacts.js';
import { incrementCallCount } from './call-budget.js';

let openSettingsCallback = null;
let showToastCallback = null;
let autoRetryTimer = null;
// Run-generation guard (A-C3): every execution gets a fresh runId. Cancel,
// finish, fail, pause and polling closures capture their runId; once a newer
// run (or a cancel) supersedes it, stale handlers become no-ops instead of
// clobbering the new activeTask or advancing the queue a second time.
let runGeneration = 0;
let activeController = null;
let pollTimeout = null;
let pollContext = null;
let streamRenderTimer = null;

function isCurrentRun(runId, turnId) {
  return !!state.activeTask && state.activeTask.runId === runId && state.activeTask.turnId === turnId;
}

function stopPolling() {
  if (pollTimeout) { clearTimeout(pollTimeout); pollTimeout = null; }
  if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
  pollContext = null;
}

function clearStreamRenderTimer() {
  if (streamRenderTimer) { clearTimeout(streamRenderTimer); streamRenderTimer = null; }
}

// Coalesce full conversation re-renders during streaming (A-H13): at most
// one render per 150ms, and only while the run that scheduled it is current.
function scheduleStreamRender(project, runId, turnId) {
  if (streamRenderTimer) return;
  streamRenderTimer = setTimeout(() => {
    streamRenderTimer = null;
    if (!isCurrentRun(runId, turnId)) return;
    if (state.activeSessionId === project.id) {
      renderConversation(project);
      updateArtifactsDockForProject(project);
    }
  }, 150);
}

function validPollRateMs() {
  const rate = Number(state.pollRateMs);
  return Number.isFinite(rate) ? Math.min(60000, Math.max(1000, rate)) : 4000;
}

export function refreshPollRate() {
  if (pollContext && isCurrentRun(pollContext.runId, pollContext.turn.id)) {
    startPolling(pollContext.project, pollContext.turn, pollContext.interactionId, pollContext.runId);
  }
}

export function setQueueHandlers(handlers) {
  if (handlers.openSettings) openSettingsCallback = handlers.openSettings;
  if (handlers.showToast) showToastCallback = handlers.showToast;
}

export function handlePromptSubmission() {
  if (!el.chatInput) return;
  const text = el.chatInput.value.trim();
  const hasFiles = state.attachedFiles.length > 0;
  if (!text && !hasFiles) return;

  const promptText = text || (hasFiles ? 'Please analyze and process the attached file(s) in your remote sandbox environment.' : '');
  const attached = [...state.attachedFiles];

  el.chatInput.value = '';
  el.chatInput.style.height = 'auto';
  state.attachedFiles = [];
  // Clear attachment chips too, not just the backing array (A-M4).
  if (el.attachmentPreviews) {
    el.attachmentPreviews.innerHTML = '';
    el.attachmentPreviews.style.display = 'none';
  }
  if (el.attachFileBtn) el.attachFileBtn.style.color = 'var(--text-muted)';

  let project = null;
  if (state.activeSessionId) {
    project = state.projects.find(p => p.id === state.activeSessionId);
  }

  if (!project) {
    project = {
      id: 'conv_' + Math.random().toString(36).substring(2, 9) + Date.now().toString(36),
      title: promptText.slice(0, 36) + (promptText.length > 36 ? '...' : ''),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      status: 'running',
      messages: []
    };
    state.projects.unshift(project);
    state.activeSessionId = project.id;
  }

  normalizeProject(project);

  const turn = {
    id: 'turn_' + Math.random().toString(36).substring(2, 9) + Date.now().toString(36),
    prompt: promptText,
    files: attached,
    status: 'queued',
    createdAt: Date.now(),
    startedAt: Date.now(),
    durationMs: null,
    steps: [],
    output: null,
    error: null,
    currentSubAgent: null,
    interactionId: null
  };

  project.messages.push(turn);
  project.status = 'running';
  project.updatedAt = Date.now();
  saveProjects();

  showWelcomeHero(false);
  if (el.activeSessionTitle) el.activeSessionTitle.textContent = project.title || 'Conversation';
  updateArtifactsDockForProject(project);
  renderConversation(project);
  renderHistoryList(el.searchHistoryInput ? el.searchHistoryInput.value : '');

  if (state.activeTask) {
    state.taskQueue.push({ projectId: project.id, turnId: turn.id });
    updateQueueBadge();
    renderConversation(project);
  } else {
    executeTurn(project.id, turn.id);
  }
}

export async function executeTurn(projectId, turnId, options = {}) {
  const project = state.projects.find(p => p.id === projectId);
  if (!project) {
    if (!state.activeTask) processNextInQueue();
    return;
  }
  normalizeProject(project);

  const turn = project.messages.find(m => m.id === turnId);
  if (!turn) {
    if (!state.activeTask) processNextInQueue();
    return;
  }

  // Re-entry guard (A-M2/A-C3): never run two turns at once. The only
  // same-turn restarts allowed are a quota-paused retry and an explicit
  // internal forceRestart (polling 404 fallback).
  if (state.activeTask) {
    const sameTurn = state.activeTask.turnId === turn.id && state.activeTask.projectId === project.id;
    const pausedRetry = sameTurn && state.activeTask.paused;
    if (!pausedRetry && !(sameTurn && options.forceRestart)) {
      if (!sameTurn && !state.taskQueue.some(item => item && typeof item === 'object' && item.projectId === project.id && item.turnId === turn.id)) {
        state.taskQueue.push({ projectId: project.id, turnId: turn.id });
        updateQueueBadge();
      }
      return;
    }
  }

  if (autoRetryTimer) {
    clearTimeout(autoRetryTimer);
    autoRetryTimer = null;
  }
  stopPolling();
  clearStreamRenderTimer();

  const runId = ++runGeneration;
  const controller = new AbortController();
  activeController = controller;
  state.abortController = controller;
  state.activeTask = { projectId: project.id, turnId: turn.id, runId };
  turn.status = 'running';
  turn.pausedUntil = null;
  turn.startedAt = Date.now();
  turn.engine = state.selectedEngine || 'antigravity-preview-05-2026';
  turn.currentSubAgent = 'Connecting to sandbox…';
  project.status = 'running';
  saveProjects();

  startLiveTimer(turn);
  updateAgentStatusHeader(true);
  updateQueueBadge();
  if (state.activeSessionId === project.id) renderConversation(project);
  renderHistoryList(el.searchHistoryInput ? el.searchHistoryInput.value : '');

  let sseReader = null;
  try {
    // Env-key race (A-M6): if the /api/health check is still in flight,
    // wait for it (bounded) before declaring the key missing. The active
    // slot is already claimed above, so queue ordering is preserved.
    if (!state.apiKey && !state.hasEnvKey && state.envKeyCheck && !state.envKeyChecked) {
      await Promise.race([
        Promise.resolve(state.envKeyCheck).catch(() => {}),
        new Promise(resolve => setTimeout(resolve, 5000))
      ]);
      if (!isCurrentRun(runId, turn.id)) return;
    }
    if (!state.apiKey && !state.hasEnvKey) {
      if (openSettingsCallback) openSettingsCallback();
      failTurn(project, turn, 'API key missing. Add your Google AI Studio key in Settings.', runId);
      return;
    }

    let previousInteractionId = null;
    let environmentId = project.environmentId || null;
    for (const prevTurn of project.messages) {
      if (prevTurn.id !== turn.id) {
        if (prevTurn.interactionId) previousInteractionId = prevTurn.interactionId;
        if (prevTurn.environmentId) environmentId = prevTurn.environmentId;
      }
    }

    // Extract prior completed conversation turns for continuous session memory
    const history = (project.messages || [])
      .filter(m => m.id !== turn.id && (m.status === 'completed' || m.status === 'success') && m.prompt)
      .slice(-8)
      .map(m => ({
        prompt: m.prompt,
        output: m.output || (m.steps && m.steps.length > 0 ? 'Action completed' : '')
      }));

    const payload = {
      prompt: turn.prompt,
      files: turn.files || [],
      engine: state.selectedEngine || 'antigravity-preview-05-2026',
      autoFallback: state.autoFallback !== false,
      previousInteractionId: previousInteractionId,
      environmentId: environmentId,
      history: history
    };

    const headers = { 'Content-Type': 'application/json' };
    if (state.apiKey) headers['x-gemini-api-key'] = state.apiKey;

    turn.steps = [];
    turn.thoughts = [];
    turn.output = '';

    incrementCallCount();

    const response = await fetch('/api/stream-task', {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    if (!isCurrentRun(runId, turn.id)) return;

    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      if (!isCurrentRun(runId, turn.id)) return;
      const classified = classifyAntigravityError(errData.error || errData, response.status);

      if (classified.type === 'quota_exceeded') {
        pauseTurnForQuota(project, turn, 60000, runId);
        return;
      }

      if (classified.type === 'daily_quota_exhausted') {
        failTurn(project, turn, classified.message, runId);
        return;
      }

      if (turn.interactionId) {
        console.log(`Stream error (HTTP ${response.status}), reconnecting via polling for interaction ${turn.interactionId}...`);
        startPolling(project, turn, turn.interactionId, runId);
        return;
      }

      // Fallback to /api/execute-task if stream fails to initiate
      console.log(`Stream error (HTTP ${response.status}), falling back to /api/execute-task runner...`);
      return executeTurnViaBackendTask(project, turn, payload, headers, runId);
    }

    if (!response.body) {
      failTurn(project, turn, 'The model stream did not start. Please retry.', runId);
      return;
    }

    const reader = response.body.getReader();
    sseReader = reader;
    const decoder = new TextDecoder();
    let sseBuffer = '';
    let streamCompleted = false;

    while (!streamCompleted) {
      const { done, value } = await reader.read();
      if (!isCurrentRun(runId, turn.id)) return;
      if (done) break;
      sseBuffer += decoder.decode(value, { stream: true });

      const blocks = sseBuffer.split(/\r?\n\r?\n/);
      sseBuffer = blocks.pop() || '';

      for (const block of blocks) {
        if (!block.trim() || block.startsWith(':')) continue;

        const lines = block.split(/\r?\n/);
        let rawHeaderType = '';
        const dataLines = [];

        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed.startsWith('event:')) {
            rawHeaderType = trimmed.slice(6).trim();
          } else if (trimmed.startsWith('data:')) {
            dataLines.push(trimmed.slice(5).trim());
          }
        }

        const dataStr = dataLines.join('\n');
        if (!dataStr) continue;

        if (rawHeaderType === 'error') {
          let errObj = {};
          try { errObj = JSON.parse(dataStr); } catch (_) { errObj = { message: dataStr }; }
          const classified = classifyAntigravityError(errObj);
          if (classified.type === 'quota_exceeded') {
            pauseTurnForQuota(project, turn, 60000, runId);
            return;
          }
          if (classified.type === 'daily_quota_exhausted') {
            failTurn(project, turn, classified.message, runId);
            return;
          }
          if (turn.interactionId) {
            console.log(`SSE error event received, reconnecting via polling for interaction ${turn.interactionId}...`);
            startPolling(project, turn, turn.interactionId, runId);
            return;
          }
          failTurn(project, turn, classified.message, runId);
          return;
        }

        if (rawHeaderType === 'done' || dataStr === '[DONE]') {
          streamCompleted = true;
          break;
        }

        let eventData;
        try { eventData = JSON.parse(dataStr); } catch (_) { continue; }

        const delta = eventData.delta || {};
        const step = eventData.step || {};
        let eventType = (rawHeaderType || eventData.event_type || eventData.type || '').toLowerCase();

        const isThoughtEvent = eventType === 'thought' || delta.type === 'thought' || step.type === 'thought' ||
          Boolean(delta.thought_summary) || Boolean(delta.thought) || Boolean(step.summary && step.type === 'thought');

        if (isThoughtEvent) {
          eventType = 'thought';
        } else if (!eventType) {
          if (eventData.interaction?.status === 'completed' || eventData.interaction?.status === 'success') {
            eventType = 'interaction.completed';
          } else if (eventData.interaction?.id) {
            eventType = 'interaction.created';
          } else if (delta.type || delta.text || delta.arguments || delta.result) {
            eventType = 'step.delta';
          } else if (step.type || step.id) {
            eventType = 'step.start';
          }
        }

        if (eventType === 'interaction.created') {
          const inter = eventData.interaction || eventData;
          if (inter.id) turn.interactionId = inter.id;
          if (inter.environment_id) {
            turn.environmentId = inter.environment_id;
            project.environmentId = inter.environment_id;
          }
          turn.currentSubAgent = 'Sandbox connected';
          saveProjects();
          if (state.activeSessionId === project.id) renderConversation(project);
        } else if (eventType === 'thought') {
          let thoughtText = '';
          if (typeof delta === 'string') thoughtText = delta;
          else if (delta.thought) thoughtText = typeof delta.thought === 'string' ? delta.thought : JSON.stringify(delta.thought);
          else if (delta.thought_summary) thoughtText = delta.thought_summary;
          else if (delta.text) thoughtText = delta.text;
          else if (delta.content) {
            thoughtText = typeof delta.content === 'string' ? delta.content : (delta.content.text || '');
          } else if (step.summary) {
            if (Array.isArray(step.summary)) {
              thoughtText = step.summary.map(s => typeof s === 'string' ? s : (s.text || '')).join('');
            } else if (typeof step.summary === 'string') {
              thoughtText = step.summary;
            }
          }

          const thoughtSummary = delta.thought_summary || (typeof step.summary === 'string' ? step.summary : '');

          if (thoughtText || thoughtSummary) {
            if (!turn.thoughts) turn.thoughts = [];
            if (turn.thoughts.length === 0 || (thoughtSummary && turn.thoughts[turn.thoughts.length - 1].summary !== thoughtSummary)) {
              turn.thoughts.push({
                summary: thoughtSummary,
                text: thoughtText,
                timestamp: Date.now()
              });
            } else {
              const lastThought = turn.thoughts[turn.thoughts.length - 1];
              lastThought.text = (lastThought.text || '') + thoughtText;
            }
          }
          turn.currentSubAgent = thoughtSummary ? `Thinking · ${thoughtSummary}` : 'Thinking…';
          saveProjects();
          if (state.activeSessionId === project.id) {
            const streamBody = document.getElementById(`thinking-body-${turn.id}`);
            if (streamBody) {
              const thoughts = generateThoughtStream(turn);
              const isRunning = turn.status === 'running';
              streamBody.innerHTML = thoughts.map((t, i) => {
                const isLastActive = isRunning && i === thoughts.length - 1;
                return `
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
              }).join('');
            }
          }
        } else if (eventType === 'step.start') {
          const stepObj = eventData.step || {};
          const stepIndex = eventData.index !== undefined ? eventData.index : turn.steps.length;
          turn.steps[stepIndex] = {
            index: stepIndex,
            type: stepObj.type || 'model_output',
            id: stepObj.id || `step-${stepIndex}`,
            status: 'running',
            startedAt: Date.now(),
            arguments: stepObj.arguments || {},
            content: stepObj.content || [],
            liveText: ''
          };
          const roleLabel = getRoleLabel(detectStepRole(stepObj));
          turn.currentSubAgent = `${roleLabel} · working…`;
          saveProjects();
          if (state.activeSessionId === project.id) {
            renderConversation(project);
            updateArtifactsDockForProject(project);
          }
        } else if (eventType === 'step.delta') {
          const stepIndex = eventData.index !== undefined ? eventData.index : (turn.steps.length > 0 ? turn.steps.length - 1 : 0);
          if (!turn.steps[stepIndex]) {
            turn.steps[stepIndex] = {
              index: stepIndex,
              type: eventData.delta?.type || 'model_output',
              status: 'running',
              liveText: '',
              arguments: {}
            };
          }
          const activeStep = turn.steps[stepIndex];
          const deltaObj = eventData.delta || {};

          if (deltaObj.type === 'code_execution_call') {
            activeStep.type = 'code_execution_call';
            if (deltaObj.arguments?.code) {
              activeStep.code = (activeStep.code || '') + deltaObj.arguments.code;
              activeStep.liveText = activeStep.code;
            }
            if (deltaObj.arguments?.language) activeStep.language = deltaObj.arguments.language;
            turn.currentSubAgent = `Running ${activeStep.language || 'bash'}…`;
          } else if (deltaObj.type === 'code_execution_result') {
            activeStep.type = 'code_execution_result';
            if (deltaObj.result) {
              activeStep.result = (activeStep.result || '') + deltaObj.result;
              activeStep.liveText = activeStep.result;
            }
          } else if (deltaObj.type === 'thought' || deltaObj.type === 'thought_summary' || deltaObj.thought_summary || deltaObj.thought || (deltaObj.content && deltaObj.type !== 'text')) {
            let thText = '';
            if (typeof deltaObj.thought === 'string') thText = deltaObj.thought;
            else if (typeof deltaObj.thought_summary === 'string') thText = deltaObj.thought_summary;
            else if (deltaObj.content && typeof deltaObj.content === 'object') {
              thText = deltaObj.content.text || '';
            } else if (typeof deltaObj.content === 'string') {
              thText = deltaObj.content;
            }
            if (thText) {
              if (!turn.thoughts) turn.thoughts = [];
              if (turn.thoughts.length === 0) {
                turn.thoughts.push({ summary: deltaObj.thought_summary || '', text: thText, timestamp: Date.now() });
              } else {
                turn.thoughts[turn.thoughts.length - 1].text += thText;
              }
              turn.currentSubAgent = deltaObj.thought_summary ? `Thinking · ${deltaObj.thought_summary}` : 'Thinking…';
            }
          } else if (deltaObj.type === 'text' || deltaObj.text || (deltaObj.content && deltaObj.type === 'text')) {
            const textDelta = deltaObj.text || (deltaObj.content && typeof deltaObj.content === 'object' ? deltaObj.content.text : '') || (typeof deltaObj.content === 'string' ? deltaObj.content : '');
            activeStep.liveText = (activeStep.liveText || '') + textDelta;
            turn.output = (turn.output || '') + textDelta;
            turn.currentSubAgent = 'Writing response…';
          }

          scheduleStreamRender(project, runId, turn.id);
        } else if (eventType === 'step.stop') {
          const stepIndex = eventData.index !== undefined ? eventData.index : (turn.steps.length - 1);
          if (turn.steps[stepIndex]) {
            turn.steps[stepIndex].status = 'completed';
            turn.steps[stepIndex].completedAt = Date.now();
          }
          saveProjects();
          if (state.activeSessionId === project.id) {
            renderConversation(project);
          }
        } else if (eventType === 'interaction.completed') {
          const finalInter = eventData.interaction || {};
          if (finalInter.id) turn.interactionId = finalInter.id;
          if (finalInter.environment_id) {
            turn.environmentId = finalInter.environment_id;
            project.environmentId = finalInter.environment_id;
          }
          if (Array.isArray(finalInter.steps)) {
            turn.steps = finalInter.steps;
          }
          if (!turn.output && finalInter.output_text) {
            turn.output = finalInter.output_text;
          }
          finishTurn(project, turn, finalInter, runId);
          return;
        }
      }
    }

    if (!isCurrentRun(runId, turn.id)) return;
    if (turn.status === 'running' || turn.status === 'reconnecting') {
      if (turn.interactionId && !streamCompleted) {
        console.log(`Stream ended silently without completion event, reconnecting via polling for interaction ${turn.interactionId}...`);
        turn.status = 'reconnecting';
        saveProjects();
        if (state.activeSessionId === project.id) renderConversation(project);
        startPolling(project, turn, turn.interactionId, runId);
        return;
      }
      finishTurn(project, turn, { steps: turn.steps, output_text: turn.output }, runId);
    }

  } catch (err) {
    // A cancelled/superseded run must not touch the new active task (A-C3);
    // cancelTask already marked it and advanced the queue exactly once.
    if (!isCurrentRun(runId, turn.id)) return;
    if (err.name === 'AbortError') {
      failTurn(project, turn, 'Task cancelled', runId);
    } else {
      const classified = classifyAntigravityError(err);
      if (classified.type === 'quota_exceeded') {
        pauseTurnForQuota(project, turn, 60000, runId);
      } else if (classified.type === 'daily_quota_exhausted') {
        failTurn(project, turn, classified.message, runId);
      } else if (turn.interactionId) {
        console.log(`Stream catch error, reconnecting via polling for interaction ${turn.interactionId}...`, err);
        startPolling(project, turn, turn.interactionId, runId);
      } else {
        failTurn(project, turn, classified.message, runId);
      }
    }
  } finally {
    if (sseReader) {
      try { sseReader.cancel().catch(() => {}); } catch (_) {}
      sseReader = null;
    }
  }
}

export function pauseTurnForQuota(project, turn, retryAfterMs = 60000, runId) {
  if (!isCurrentRun(runId, turn.id)) return;
  stopPolling();
  clearStreamRenderTimer();
  if (autoRetryTimer) { clearTimeout(autoRetryTimer); autoRetryTimer = null; }

  const waitMs = Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? retryAfterMs : 60000;
  turn.status = 'paused';
  turn.pausedUntil = Date.now() + waitMs;
  turn.error = `Rate limit reached. Retrying in ${Math.round(waitMs / 1000)}s.`;
  project.status = 'paused';
  state.activeTask = { projectId: project.id, turnId: turn.id, runId, paused: true };
  saveProjects();

  updateAgentStatusHeader(false);
  if (state.activeSessionId === project.id) {
    renderConversation(project);
    updateArtifactsDockForProject(project);
  }
  renderHistoryList(el.searchHistoryInput ? el.searchHistoryInput.value : '');
  // Keep the live timer running so the quota countdown actually counts (A-M1).
  startLiveTimer(turn);

  if (showToastCallback) {
    showToastCallback(`Rate limit reached — retrying in ${Math.round(waitMs / 1000)}s`, 'info');
  }

  // Schedule auto-retry without advancing queue or discarding task. The
  // captured runId makes a cancelled/superseded pause a no-op (A-M2).
  autoRetryTimer = setTimeout(() => {
    autoRetryTimer = null;
    if (isCurrentRun(runId, turn.id) && state.activeTask.paused) {
      executeTurn(project.id, turn.id);
    }
  }, waitMs);
}

export function startPolling(project, turn, interactionId, runId) {
  if (!isCurrentRun(runId, turn.id)) return;
  // Clear any prior poller first: no leaked/overlapping intervals (A-H7).
  stopPolling();
  pollContext = { project, turn, interactionId, runId };
  const controller = activeController;
  let inFlight = false;

  const checkStatus = async () => {
    if (inFlight) return;
    if (!isCurrentRun(runId, turn.id)) { stopPolling(); return; }
    inFlight = true;
    const headers = {};
    if (state.apiKey) headers['x-gemini-api-key'] = state.apiKey;

    try {
      const res = await fetch(`/api/poll-task/${encodeURIComponent(interactionId)}`, {
        headers,
        signal: controller ? controller.signal : undefined
      });
      if (!isCurrentRun(runId, turn.id)) return;

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        if (!isCurrentRun(runId, turn.id)) return;
        const classified = classifyAntigravityError(errData.error || errData, res.status);
        stopPolling();
        if (res.status === 404) {
          console.warn(`Interaction ${interactionId} returned 404. Falling back to fresh execution POST...`);
          delete turn.interactionId;
          executeTurn(project.id, turn.id, { forceRestart: true });
          return;
        }
        if (classified.type === 'quota_exceeded') {
          pauseTurnForQuota(project, turn, 60000, runId);
        } else {
          failTurn(project, turn, classified.message, runId);
        }
        return;
      }

      const data = await res.json().catch(() => null);
      if (!data || !isCurrentRun(runId, turn.id)) return;
      const status = (typeof data.status === 'string' ? data.status : '').toLowerCase();

      if (Array.isArray(data.steps) && data.steps.length > 0) {
        turn.steps = data.steps;
        const latest = data.steps[data.steps.length - 1];
        const role = detectStepRole(latest);
        turn.currentSubAgent = `${getRoleLabel(role)} · working…`;
      }
      if (data.environment_id) {
        turn.environmentId = data.environment_id;
        project.environmentId = data.environment_id;
      }
      if (data.output_text) {
        turn.output = data.output_text;
      }

      saveProjects();
      if (state.activeSessionId === project.id) {
        renderConversation(project);
        updateArtifactsDockForProject(project);
      }

      if (status === 'completed' || status === 'success') {
        finishTurn(project, turn, data, runId);
      } else if (status === 'failed' || status === 'cancelled') {
        const errObj = data.error || {};
        const classified = classifyAntigravityError(errObj);
        if (classified.type === 'quota_exceeded') {
          pauseTurnForQuota(project, turn, 60000, runId);
        } else {
          failTurn(project, turn, classified.message, runId);
        }
      }
    } catch (e) {
      if (e.name !== 'AbortError' && isCurrentRun(runId, turn.id)) {
        console.warn('Poll error:', e);
      }
    } finally {
      inFlight = false;
    }
  };

  pollTimeout = setTimeout(() => { pollTimeout = null; checkStatus(); }, 1500);
  state.pollTimer = setInterval(checkStatus, validPollRateMs());
}

export async function executeTurnViaBackendTask(project, turn, payload, headers, runId) {
  if (!isCurrentRun(runId, turn.id)) return;
  const controller = activeController;
  try {
    turn.currentSubAgent = 'Running task…';
    saveProjects();
    if (state.activeSessionId === project.id) renderConversation(project);

    const execRes = await fetch('/api/execute-task', {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller ? controller.signal : undefined
    });
    if (!isCurrentRun(runId, turn.id)) return;

    if (!execRes.ok) {
      const errData = await execRes.json().catch(() => ({}));
      if (!isCurrentRun(runId, turn.id)) return;
      const classified = classifyAntigravityError(errData.error || errData, execRes.status);
      failTurn(project, turn, classified.message, runId);
      return;
    }

    const execData = await execRes.json();
    if (!isCurrentRun(runId, turn.id)) return;
    if (execData.id) {
      turn.interactionId = execData.id;
      if (execData.environment_id) {
        turn.environmentId = execData.environment_id;
        project.environmentId = execData.environment_id;
      }
      if (Array.isArray(execData.steps) && execData.steps.length > 0) {
        turn.steps = execData.steps;
      }
      if (execData.output_text) {
        turn.output = execData.output_text;
      }
      if (execData.status === 'completed' || execData.status === 'success') {
        finishTurn(project, turn, execData, runId);
        return;
      }
      startPolling(project, turn, execData.id, runId);
    } else {
      finishTurn(project, turn, execData, runId);
    }
  } catch (err) {
    if (!isCurrentRun(runId, turn.id)) return;
    const classified = classifyAntigravityError(err);
    failTurn(project, turn, classified.message, runId);
  }
}

function releaseRun(runId, turnId) {
  stopPolling();
  clearStreamRenderTimer();
  if (autoRetryTimer) { clearTimeout(autoRetryTimer); autoRetryTimer = null; }
  stopLiveTimer();
  if (isCurrentRun(runId, turnId)) state.activeTask = null;
  if (activeController && state.abortController === activeController) state.abortController = null;
  activeController = null;
}

export function finishTurn(project, turn, resultData, runId) {
  if (!isCurrentRun(runId, turn.id)) return;
  const data = resultData && typeof resultData === 'object' ? resultData : {};
  releaseRun(runId, turn.id);

  turn.status = 'success';
  turn.pausedUntil = null;
  turn.completedAt = Date.now();
  turn.durationMs = turn.startedAt ? (Date.now() - turn.startedAt) : 0;
  turn.steps = data.steps || turn.steps || [];

  let output = '';
  if (Array.isArray(data.steps)) {
    for (const s of data.steps) {
      if (s && s.type === 'model_output') {
        if (Array.isArray(s.content)) {
          for (const c of s.content) {
            if (typeof c === 'string') output += c;
            else if (c && c.text) output += c.text;
          }
        } else if (typeof s.content === 'string') {
          output += s.content;
        } else if (s.text) {
          output += s.text;
        }
      }
    }
  }
  if (!output && data.output_text) {
    output = data.output_text;
  }
  turn.output = output || turn.output || 'Task completed.';

  const hasRunningTurns = project.messages.some(m => m.status === 'running' || m.status === 'queued');
  project.status = hasRunningTurns ? 'running' : 'success';
  project.updatedAt = Date.now();
  saveProjects();

  updateAgentStatusHeader(false);
  updateQueueBadge();
  if (state.activeSessionId === project.id) {
    renderConversation(project);
    updateArtifactsDockForProject(project);
  }
  renderHistoryList(el.searchHistoryInput ? el.searchHistoryInput.value : '');

  // Push reply to WhatsApp gateway if this is a WhatsApp project turn from Web UI.
  // No hardcoded fallback secret (A-C2): user-provided secret or server session only.
  if (project.isWhatsApp || project.source === "whatsapp" || (project.id && String(project.id).startsWith("wa_"))) {
    if (turn.source !== "whatsapp") {
      const cleanPhone = String(project.sender || project.id || "").replace(/[^0-9]/g, "");
      let secret = '';
      try { secret = (localStorage.getItem("awais_whatsapp_admin_secret") || "").trim(); } catch (_) {}
      const headers = { "Content-Type": "application/json" };
      if (secret) {
        headers["Authorization"] = `Bearer ${secret}`;
        headers["x-whatsapp-admin-secret"] = secret;
      }
      fetch("/api/whatsapp/send-reply", {
        method: "POST",
        headers,
        credentials: 'same-origin',
        body: JSON.stringify({
          conversationId: project.id,
          senderPhone: cleanPhone,
          message: turn.output || turn.prompt
        })
      }).then(res => {
        if (!res.ok) console.warn(`[WhatsApp Sync] Reply dispatch rejected (HTTP ${res.status}).`);
      }).catch(err => {
        console.warn("[WhatsApp Sync] Could not dispatch reply to WhatsApp endpoint:", err);
      });
    }
  }

  processNextInQueue();
}

export function failTurn(project, turn, errorMsg, runId) {
  if (!isCurrentRun(runId, turn.id)) return;
  releaseRun(runId, turn.id);

  turn.status = 'failed';
  turn.pausedUntil = null;
  turn.completedAt = Date.now();
  turn.durationMs = turn.startedAt ? (Date.now() - turn.startedAt) : 0;
  turn.error = errorMsg;

  project.status = 'failed';
  project.updatedAt = Date.now();
  saveProjects();

  updateAgentStatusHeader(false);
  updateQueueBadge();
  if (state.activeSessionId === project.id) {
    renderConversation(project);
    updateArtifactsDockForProject(project);
  }
  renderHistoryList(el.searchHistoryInput ? el.searchHistoryInput.value : '');

  processNextInQueue();
}

export function processNextInQueue() {
  if (state.activeTask) return;
  // Skip unknown/stale items instead of stalling the queue forever (A-M3).
  while (state.taskQueue.length > 0) {
    const nextItem = state.taskQueue.shift();
    updateQueueBadge();
    let project = null;
    let turn = null;
    if (nextItem && typeof nextItem === 'object' && nextItem.projectId && nextItem.turnId) {
      project = state.projects.find(p => p.id === nextItem.projectId);
      if (project) {
        normalizeProject(project);
        turn = project.messages.find(m => m.id === nextItem.turnId);
      }
    } else if (typeof nextItem === 'string') {
      project = state.projects.find(p => p.id === nextItem);
      if (project && project.messages && project.messages.length > 0) {
        turn = project.messages[project.messages.length - 1];
      }
    }
    if (project && turn) {
      executeTurn(project.id, turn.id);
      return;
    }
  }
  updateQueueBadge();
}

export function cancelTask(projectId, turnId, options = {}) {
  const project = state.projects.find(p => p.id === projectId);
  const isActive = !!state.activeTask && state.activeTask.projectId === projectId && state.activeTask.turnId === turnId;

  if (!isActive) {
    // Cancelling a queued (not running) turn just dequeues it; it must not
    // abort the unrelated running turn or advance the queue (A-C3).
    const queuedIdx = state.taskQueue.findIndex(item =>
      item && typeof item === 'object' && item.projectId === projectId && item.turnId === turnId);
    if (queuedIdx < 0) return;
    state.taskQueue.splice(queuedIdx, 1);
    if (project) {
      normalizeProject(project);
      const queuedTurn = project.messages.find(m => m.id === turnId);
      if (queuedTurn) {
        queuedTurn.status = 'failed';
        queuedTurn.error = 'Task cancelled.';
        queuedTurn.completedAt = Date.now();
      }
      saveProjects();
      if (state.activeSessionId === project.id) renderConversation(project);
    }
    updateQueueBadge();
    return;
  }

  // Invalidate the run first: when the aborted fetch/poll later rejects, its
  // handler sees a stale runId and no-ops. Cancel is the single
  // queue-advance point (A-C3).
  runGeneration++;
  const controller = activeController;
  if (autoRetryTimer) { clearTimeout(autoRetryTimer); autoRetryTimer = null; }
  stopPolling();
  clearStreamRenderTimer();
  stopLiveTimer();
  state.activeTask = null;
  if (controller && state.abortController === controller) state.abortController = null;
  activeController = null;
  if (controller) {
    try { controller.abort(); } catch (e) {}
  }

  if (project) {
    normalizeProject(project);
    const turn = project.messages.find(m => m.id === turnId);
    if (turn) {
      turn.status = 'failed';
      turn.pausedUntil = null;
      turn.error = 'Task cancelled.';
      turn.completedAt = Date.now();
      turn.durationMs = turn.startedAt ? (Date.now() - turn.startedAt) : 0;
    }
    project.status = 'failed';
    project.updatedAt = Date.now();
    saveProjects();
  }

  updateAgentStatusHeader(false);
  updateQueueBadge();

  if (project && state.activeSessionId === project.id) {
    renderConversation(project);
    updateArtifactsDockForProject(project);
  }
  renderHistoryList(el.searchHistoryInput ? el.searchHistoryInput.value : '');
  if (!options.silent && showToastCallback) showToastCallback('Task cancelled', 'info');
  processNextInQueue();
}

export function retryTask(projectId, turnId) {
  const project = state.projects.find(p => p.id === projectId);
  if (!project) return;
  normalizeProject(project);

  const turn = project.messages.find(m => m.id === turnId) || project.messages[project.messages.length - 1];
  if (!turn) return;

  const isActive = !!state.activeTask && state.activeTask.projectId === project.id && state.activeTask.turnId === turn.id;
  if (isActive && !state.activeTask.paused) return; // already running
  const alreadyQueued = state.taskQueue.some(item =>
    item && typeof item === 'object' && item.projectId === project.id && item.turnId === turn.id);
  if (alreadyQueued) {
    if (showToastCallback) showToastCallback('Already in queue', 'info');
    return;
  }

  turn.status = 'pending';
  turn.pausedUntil = null;
  turn.error = null;
  turn.output = null;
  turn.steps = [];
  project.status = 'running';
  saveProjects();

  if (state.activeSessionId === projectId) {
    renderConversation(project);
    updateArtifactsDockForProject(project);
  }
  renderHistoryList(el.searchHistoryInput ? el.searchHistoryInput.value : '');

  if (isActive && state.activeTask.paused) {
    // Manual retry during quota pause: cancel the auto-retry timer and run
    // now, exactly once (A-M2).
    if (autoRetryTimer) { clearTimeout(autoRetryTimer); autoRetryTimer = null; }
    executeTurn(project.id, turn.id);
  } else if (state.activeTask) {
    state.taskQueue.push({ projectId: project.id, turnId: turn.id });
    updateQueueBadge();
    if (showToastCallback) showToastCallback('Added to queue', 'info');
  } else {
    executeTurn(project.id, turn.id);
  }
}
