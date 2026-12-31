// ==========================================
// THINKING PANEL & LIVE TIMER
// ==========================================

import { state, escapeHtml } from './state.js';

let liveTimerInterval = null;
let lastThoughtsSignature = '';

export function startLiveTimer(turn) {
  if (!turn || typeof turn !== 'object') return;
  lastThoughtsSignature = '';
  if (liveTimerInterval) clearInterval(liveTimerInterval);
  liveTimerInterval = setInterval(() => {
    if (!state.activeTask || state.activeTask.turnId !== turn.id || (turn.status !== 'running' && turn.status !== 'paused' && turn.status !== 'reconnecting')) {
      clearInterval(liveTimerInterval);
      liveTimerInterval = null;
      return;
    }

    if (turn.status === 'paused') {
      const statusTextEl = document.getElementById(`exec-status-text-${turn.id}`);
      if (statusTextEl) {
        // pausedUntil is set by the queue when a real retry time exists;
        // never fake a countdown that never reaches a retry.
        statusTextEl.textContent = Number.isFinite(turn.pausedUntil)
          ? (turn.pausedUntil > Date.now()
            ? `Rate limit — retrying in ${Math.max(1, Math.ceil((turn.pausedUntil - Date.now()) / 1000))}s`
            : 'Rate limit — retrying now')
          : 'Paused — will retry automatically';
      }
      return;
    }

    const startedAt = Number.isFinite(turn.startedAt) ? turn.startedAt : Date.now();
    const elapsedSec = Math.max(0, (Date.now() - startedAt) / 1000).toFixed(1);

    const timerPill = document.getElementById(`thinking-timer-${turn.id}`);
    if (timerPill) {
      timerPill.textContent = `Thinking · ${elapsedSec}s`;
    }


    // Live progressive step updates during execution
    const streamBody = document.getElementById(`thinking-body-${turn.id}`);
    if (streamBody) {
      const thoughts = generateThoughtStream(turn);
      const isRunning = turn.status === 'running';
      const newHtml = thoughts.map((t, i) => {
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
      const signature = `${turn.id}:${turn.status}:${thoughts.length}:${thoughts.map(t => `${t.stage}\u0001${t.text}\u0001${t.isDone}`).join('\u0002')}`;
      if (signature !== lastThoughtsSignature) {
        lastThoughtsSignature = signature;
        streamBody.innerHTML = newHtml;
      }
    }
  }, 250);
}

export function stopLiveTimer() {
  if (liveTimerInterval) {
    clearInterval(liveTimerInterval);
    liveTimerInterval = null;
  }
}

const asText = (v) => (typeof v === 'string' ? v : (v == null ? '' : String(v)));

export function generateThoughtStream(turn) {
  const thoughts = [];
  if (!turn || typeof turn !== 'object') return thoughts;
  const isRunning = turn.status === 'running';

  // 1. Real thoughts streamed directly from Antigravity thought events
  if (Array.isArray(turn.thoughts) && turn.thoughts.length > 0) {
    turn.thoughts.forEach((t, idx) => {
      const isThoughtActive = isRunning && idx === turn.thoughts.length - 1;
      const stageName = typeof t?.summary === 'string' && t.summary ? t.summary : (turn.thoughts.length > 1 ? `Reasoning ${idx + 1}` : 'Reasoning');
      thoughts.push({
        stage: stageName,
        icon: '•',
        text: asText(t?.text || t?.summary || ''),
        isDone: !isThoughtActive
      });
    });
  }

  // 2. Real steps from Antigravity live stream or execution
  if (Array.isArray(turn.steps) && turn.steps.length > 0) {
    turn.steps.forEach((rawStep, idx) => {
      const step = rawStep && typeof rawStep === 'object' ? rawStep : {};
      const isStepRunning = isRunning && (step.status === 'running' || idx === turn.steps.length - 1);
      let stage = 'Working';
      let icon = '•';
      let text = '';

      if (step.type === 'model_output' || step.type === 'text' || step.type === 'output' || step.type === 'response') {
        return; // Exclude final model response text from thinking panel (Part 1 fix)
      } else if (step.type === 'code_execution_call' || step.type === 'code_execution') {
        const lang = asText(step.language || step.arguments?.language || 'bash');
        stage = `Running ${lang}`;
        icon = '•';
        text = asText(step.code || step.arguments?.code || step.liveText || 'Running command…');
      } else if (step.type === 'code_execution_result') {
        stage = 'Output';
        icon = '•';
        text = asText(step.result || step.arguments?.result || step.liveText || 'Done.').trim();
      } else if (step.type === 'google_search' || step.type === 'google_search_call') {
        stage = 'Web search';
        icon = '•';
        text = asText(step.query || step.arguments?.query || step.liveText || 'Searching the web…');
      } else if (step.type === 'thought' || step.thought) {
        stage = 'Thinking';
        icon = '•';
        text = typeof step.thought === 'string' ? step.thought : (step.thought_summary || JSON.stringify(step.thought || ''));
      } else if (step.function_call) {
        const name = step.function_call.name || 'tool';
        stage = `Tool · ${name}`;
        icon = '•';
        const argsStr = JSON.stringify(step.function_call.arguments || {});
        text = `Tool "${name}": ${argsStr.slice(0, 160)}`;
      } else {
        stage = `Step ${idx + 1}`;
        icon = '•';
        text = asText(step.liveText || step.output || step.type || 'tool_call');
      }

      thoughts.push({
        stage: stage,
        icon: icon,
        text: text.slice(0, 320) + (text.length > 320 ? '...' : ''),
        isDone: !isStepRunning
      });
    });
  }

  // 3. If running and no real thought or step has arrived yet, show ONLY one neutral "Connecting..." status
  if (thoughts.length === 0 && isRunning) {
    thoughts.push({
      stage: 'Connecting',
      icon: '•',
      text: 'Connecting to the sandbox…',
      isDone: false
    });
  }

  return thoughts;
}
