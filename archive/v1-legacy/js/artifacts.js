// ==========================================
// DEVELOPER ARTIFACTS DOCK, LIGHTBOX & DOWNLOADS
// ==========================================

import { state, el, escapeHtml, normalizeProject } from './state.js';
import { detectStepRole, getRoleLabel, guessFilename, detectApkInfo } from './execution-cards.js';

const TARGET_ENGINE = 'antigravity-preview-05-2026';
let showToastCallback = null;

export function setArtifactsHandlers(handlers) {
  if (handlers.showToast) showToastCallback = handlers.showToast;
}

export function extractArtifactsFromProject(project) {
  if (!project) return [];
  normalizeProject(project);
  const artifacts = [];
  const codeBlockRegex = /```([a-zA-Z0-9_\-\.\+]*)\n?([\s\S]*?)```/g;

  const turns = Array.isArray(project.messages) && project.messages.length > 0
    ? project.messages
    : [{
        id: `turn_${project.id}`,
        output: project.output,
        steps: project.steps
      }];

  const usedNames = new Set();
  const uniqueName = (name) => {
    let candidate = name; let n = 2;
    while (usedNames.has(candidate)) {
      const dot = name.lastIndexOf('.');
      candidate = dot > 0 ? `${name.slice(0, dot)}_${n}${name.slice(dot)}` : `${name}_${n}`;
      n++;
    }
    usedNames.add(candidate);
    return candidate;
  };
  turns.forEach((rawTurn, tIdx) => {
    const turn = rawTurn && typeof rawTurn === 'object' ? rawTurn : {};
    const turnId = turn.id == null ? `turn_${tIdx}` : String(turn.id);
    // Check for APK in turn
    const apk = detectApkInfo(turn.output, turn.steps);
    if (apk) {
      const alreadyHas = artifacts.some(a => a.type === 'apk' && a.apkPath === apk.path);
      if (!alreadyHas) {
        artifacts.push({
          id: `art_apk_${turnId}`,
          name: uniqueName(String(apk.filename || 'app-debug.apk')),
          lang: 'apk',
          code: `Android APK\n\nFile: ${apk.filename}\nPath: ${apk.path}\n${apk.size ? `Size: ${apk.size}\n` : ''}Architecture: universal\nStatus: Ready to install\n\nUse the Download button above to save this APK.`,
          type: 'apk',
          previewable: false,
          source: `Turn ${tIdx + 1} Build Output`,
          apkPath: apk.path,
          apkSize: apk.size
        });
      }
    }

    // 1. Extract from output
    if (typeof turn.output === 'string' && turn.output) {
      let match;
      let idx = 0;
      while ((match = codeBlockRegex.exec(turn.output)) !== null) {
        const rawLang = (match[1] || 'code').trim().toLowerCase();
        const code = match[2].trim();
        const filename = uniqueName(guessFilename(rawLang, idx));
        const isPreviewable = ['html', 'svg', 'htm'].includes(rawLang);
        artifacts.push({
          id: `art_out_${turnId}_${idx}`,
          name: filename,
          lang: rawLang || 'code',
          code: code,
          type: rawLang,
          previewable: isPreviewable,
          source: `Turn ${tIdx + 1} Code`
        });
        idx++;
      }
    }

    // 2. Extract from steps
    if (Array.isArray(turn.steps)) {
      turn.steps.forEach((step, sIdx) => {
        if (step && typeof step === 'object' && step.function_call && typeof step.function_call.arguments === 'object' && step.function_call.arguments) {
          const args = step.function_call.arguments;
          const rawCode = [args.code, args.command, args.script].find(v => typeof v === 'string' && v.trim());
          if (rawCode) {
            const code = rawCode.trim();
            const lang = (typeof args.language === 'string' && args.language) || (args.command ? 'bash' : 'python');
            const fname = uniqueName(`${String(step.function_call.name || 'sandbox').replace(/[^a-zA-Z0-9_-]/g, '_')}_turn${tIdx + 1}_step${sIdx + 1}.${lang === 'bash' ? 'sh' : 'py'}`);
            artifacts.push({
              id: `art_step_${turnId}_${sIdx}`,
              name: fname,
              lang: lang,
              code: code,
              type: lang,
              previewable: false,
              source: `Turn ${tIdx + 1} Step ${sIdx + 1}`
            });
          }
        }
      });
    }
  });

  // 3. Fallback: if no code fences, provide README/markdown artifact from latest turn
  if (artifacts.length === 0) {
    const lastTurn = turns[turns.length - 1];
    if (lastTurn && typeof lastTurn.output === 'string' && lastTurn.output) {
      artifacts.push({
        id: `art_sol_${lastTurn.id ?? 'last'}`,
        name: 'solution.md',
        lang: 'markdown',
        code: lastTurn.output,
        type: 'markdown',
        previewable: false,
        source: 'Synthesized Solution'
      });
    }
  }

  return artifacts;
}

// Clean, quiet empty state shared by the artifacts panel.
function emptyStateHtml(title, hint = '') {
  return `
    <div role="status" style="padding: 28px 20px; text-align: center;">
      <div style="font-size: 13px; font-weight: 600; color: var(--text, var(--text-main));">${escapeHtml(title)}</div>
      ${hint ? `<div style="margin-top: 4px; font-size: 12px; line-height: 1.5; color: var(--text-muted);">${escapeHtml(hint)}</div>` : ''}
    </div>`;
}

export function updateArtifactsDockForProject(project) {
  if (!el.artifactsDock) return;
  if (!project) {
    if (el.artifactsBadge) el.artifactsBadge.textContent = '0';
    if (el.artifactsCountPill) el.artifactsCountPill.textContent = '0 files';
    if (el.artifactsFileList) {
      el.artifactsFileList.innerHTML = emptyStateHtml('No task selected', 'Choose a task to see its files here.');
    }
    if (el.artifactLineNumbers) el.artifactLineNumbers.innerHTML = '<span>1</span>';
    if (el.artifactCodeDisplay) el.artifactCodeDisplay.textContent = '// No code selected';
    if (el.artifactLogsDisplay) el.artifactLogsDisplay.textContent = 'No logs yet.';
    return;
  }

  const artifacts = extractArtifactsFromProject(project);
  project._artifacts = artifacts;

  if (el.artifactsBadge) el.artifactsBadge.textContent = String(artifacts.length);
  if (el.sidebarArtifactsBadge) el.sidebarArtifactsBadge.textContent = String(artifacts.length);
  if (el.artifactsCountPill) el.artifactsCountPill.textContent = `${artifacts.length} file${artifacts.length === 1 ? '' : 's'}`;

  if (el.artifactsFileList) {
    el.artifactsFileList.innerHTML = '';
    if (artifacts.length === 0) {
      el.artifactsFileList.innerHTML = emptyStateHtml('No files yet', 'Files from this task will appear here.');
    } else {
      if (!state.activeArtifactId || !artifacts.some(a => a.id === state.activeArtifactId)) {
        state.activeArtifactId = artifacts[0].id;
      }

      artifacts.forEach(art => {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = `artifact-file-chip ${art.id === state.activeArtifactId ? 'active' : ''}`;
        chip.title = art.name;
        chip.setAttribute('aria-pressed', String(art.id === state.activeArtifactId));
        chip.innerHTML = `
          <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" style="flex: none; opacity: .65;">
            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
            <polyline points="14 2 14 8 20 8"></polyline>
          </svg>
          <span style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(art.name)}</span>
          <span aria-hidden="true" style="flex: none; font-size: 10px; letter-spacing: .04em; text-transform: uppercase; color: var(--text-faint, var(--text-subtle));">${escapeHtml(art.lang || '')}</span>
        `;
        chip.addEventListener('click', () => {
          state.activeArtifactId = art.id;
          renderArtifactView(project, art);
          updateArtifactChipsActive();
        });
        el.artifactsFileList.appendChild(chip);
      });
    }
  }

  const activeArt = artifacts.find(a => a.id === state.activeArtifactId) || artifacts[0];
  renderArtifactView(project, activeArt);
  renderSandboxLogs(project);
}

export function updateArtifactChipsActive() {
  if (!el.artifactsFileList) return;
  const chips = el.artifactsFileList.querySelectorAll('.artifact-file-chip');
  const project = state.projects.find(p => p.id === state.activeSessionId) || state.activeTask;
  if (!project || !project._artifacts) return;
  chips.forEach((chip, idx) => {
    const art = project._artifacts[idx];
    const isActive = Boolean(art && art.id === state.activeArtifactId);
    chip.classList.toggle('active', isActive);
    chip.setAttribute('aria-pressed', String(isActive));
  });
}

export function renderArtifactView(project, artifact) {
  if (!artifact) {
    if (el.artifactFilenamePill) el.artifactFilenamePill.textContent = 'No file';
    if (el.artifactLangPill) el.artifactLangPill.textContent = '—';
    if (el.artifactStatsPill) el.artifactStatsPill.textContent = '0 lines';
    if (el.artifactLineNumbers) el.artifactLineNumbers.innerHTML = '<span>1</span>';
    if (el.artifactCodeDisplay) el.artifactCodeDisplay.textContent = '// Nothing selected yet';
    if (el.artifactPreviewFrame) { el.artifactPreviewFrame.style.display = 'none'; el.artifactPreviewFrame.removeAttribute('srcdoc'); }
    if (el.artifactPreviewPlaceholder) el.artifactPreviewPlaceholder.style.display = 'flex';
    return;
  }

  const code = typeof artifact.code === 'string' ? artifact.code : String(artifact.code ?? '');
  if (el.artifactFilenamePill) el.artifactFilenamePill.textContent = String(artifact.name || 'file');
  if (el.artifactLangPill) el.artifactLangPill.textContent = String(artifact.lang || 'code');

  const lines = code.split('\n');
  if (el.artifactStatsPill) {
    const kb = code.length / 1024;
    const size = kb >= 1 ? `${kb.toFixed(1)} KB` : `${code.length} B`;
    el.artifactStatsPill.textContent = `${lines.length} line${lines.length === 1 ? '' : 's'} · ${size}`;
  }

  if (el.artifactLineNumbers) {
    el.artifactLineNumbers.innerHTML = lines.map((_, i) => `<span>${i + 1}</span>`).join('');
  }
  if (el.artifactCodeDisplay) {
    el.artifactCodeDisplay.textContent = code;
  }

  // Preview frame
  if (el.artifactPreviewFrame && el.artifactPreviewPlaceholder) {
    if (artifact.previewable) {
      // Untrusted model HTML: scripts only, opaque origin. NEVER add
      // allow-same-origin here — combined with allow-scripts it lets the
      // preview remove its own sandbox and read parent localStorage.
      el.artifactPreviewFrame.setAttribute('sandbox', 'allow-scripts');
      el.artifactPreviewFrame.setAttribute('referrerpolicy', 'no-referrer');
      el.artifactPreviewFrame.title = 'Artifact preview';
      el.artifactPreviewFrame.style.display = 'block';
      el.artifactPreviewPlaceholder.style.display = 'none';
      el.artifactPreviewFrame.srcdoc = code;
    } else {
      el.artifactPreviewFrame.style.display = 'none';
      el.artifactPreviewFrame.removeAttribute('srcdoc');
      el.artifactPreviewPlaceholder.style.display = 'flex';
    }
  }
}

export function renderSandboxLogs(project) {
  if (!el.artifactLogsDisplay) return;
  if (!project) {
    el.artifactLogsDisplay.textContent = 'No logs yet.';
    return;
  }

  let logText = '';
  logText += `Awais Codex — run log\n`;
  logText += `Task: ${project.id}\n`;
  const started = new Date(project.startedAt || Date.now());
  logText += `Started: ${(Number.isNaN(started.getTime()) ? new Date() : started).toISOString()}\n`;
  logText += `Engine: ${TARGET_ENGINE} · Linux x86_64 sandbox\n`;
  logText += `Status: ${project.status || 'unknown'}\n`;
  if (project.durationMs) {
    logText += `Elapsed: ${(project.durationMs / 1000).toFixed(2)}s\n`;
  }
  logText += `\n`;

  const logSteps = Array.isArray(project.steps) && project.steps.length > 0
    ? project.steps
    : (Array.isArray(project.messages) ? project.messages.flatMap(m => (Array.isArray(m?.steps) ? m.steps : [])) : []);
  if (logSteps.length > 0) {
    logSteps.forEach((s, idx) => {
      logText += `Step ${idx + 1} · ${detectStepRole(s)}\n`;
      if (s.thought) {
        logText += `Thought: ${typeof s.thought === 'string' ? s.thought : JSON.stringify(s.thought)}\n`;
      }
      if (s.function_call) {
        logText += `Tool Name: ${s.function_call.name}\n`;
        logText += `Arguments: ${JSON.stringify(s.function_call.arguments || {}, null, 2)}\n`;
      }
      if (s.output) {
        logText += `Output:\n${typeof s.output === 'string' ? s.output : JSON.stringify(s.output, null, 2)}\n`;
      }
      logText += `\n`;
    });
  } else {
    logText += `Running in the background…\n`;
  }

  if (project.output || (Array.isArray(project.messages) && project.messages.some(m => m?.output))) {
    logText += `\nDone — files and response are ready.\n`;
  }
  el.artifactLogsDisplay.textContent = logText;
}

export function switchArtifactTab(tab) {
  state.activeArtifactTab = tab;
  if (el.artifactTabCode) { el.artifactTabCode.classList.toggle('active', tab === 'code'); el.artifactTabCode.setAttribute('aria-selected', String(tab === 'code')); }
  if (el.artifactTabPreview) { el.artifactTabPreview.classList.toggle('active', tab === 'preview'); el.artifactTabPreview.setAttribute('aria-selected', String(tab === 'preview')); }
  if (el.artifactTabLogs) { el.artifactTabLogs.classList.toggle('active', tab === 'logs'); el.artifactTabLogs.setAttribute('aria-selected', String(tab === 'logs')); }

  if (el.artifactCodeView) el.artifactCodeView.style.display = tab === 'code' ? 'flex' : 'none';
  if (el.artifactPreviewView) el.artifactPreviewView.style.display = tab === 'preview' ? 'flex' : 'none';
  if (el.artifactLogsView) el.artifactLogsView.style.display = tab === 'logs' ? 'flex' : 'none';
}

export function openArtifactsDock() {
  state.artifactsDockOpen = true;
  if (el.artifactsDock) el.artifactsDock.classList.remove('collapsed');
  if (el.sidebarNavArtifacts) el.sidebarNavArtifacts.classList.add('active');
  if (el.sidebarNavChat) el.sidebarNavChat.classList.remove('active');
}

export function closeArtifactsDock() {
  state.artifactsDockOpen = false;
  state.splitMode = false;
  if (el.artifactsDock) el.artifactsDock.classList.add('collapsed');
  if (el.sidebarNavArtifacts) el.sidebarNavArtifacts.classList.remove('active');
  if (el.sidebarNavChat) el.sidebarNavChat.classList.add('active');
  updateSplitUI();
}

export function toggleArtifactsDock() {
  if (el.artifactsDock) {
    if (el.artifactsDock.classList.contains('collapsed')) {
      openArtifactsDock();
    } else {
      closeArtifactsDock();
    }
  }
}

export function toggleSplitMode() {
  state.splitMode = !state.splitMode;
  if (state.splitMode) {
    openArtifactsDock();
  } else {
    closeArtifactsDock();
  }
  updateSplitUI();
}

export function updateSplitUI() {
  document.querySelector('.workspace-layout')?.classList.toggle('split-mode', Boolean(state.splitMode));
  if (el.sidebarNavSplit) {
    el.sidebarNavSplit.classList.toggle('active', state.splitMode);
    el.sidebarNavSplit.setAttribute('aria-pressed', String(Boolean(state.splitMode)));
  }
  if (el.toggleSplitBtn && el.toggleSplitBtn !== el.sidebarNavSplit) {
    el.toggleSplitBtn.setAttribute('aria-pressed', String(Boolean(state.splitMode)));
  }
  if (el.sidebarSplitText) {
    el.sidebarSplitText.textContent = state.splitMode ? 'Close split view' : 'Split view';
  }
  if (el.splitBtnText) {
    el.splitBtnText.textContent = state.splitMode ? 'Close split' : 'Split view';
  }
}

export function openArtifactByCodeIndex(project, codeIdx, turnId) {
  if (!project) return;
  const artifacts = extractArtifactsFromProject(project);
  project._artifacts = artifacts;
  const idx = Number(codeIdx) || 0;
  // codeIdx counts code fences in one turn's output; APK/step artifacts are
  // prepended by the extractor, so match the exact turn artifact first.
  const target = (turnId != null && artifacts.find(a => a.id === `art_out_${turnId}_${idx}`))
    || artifacts.filter(a => String(a.id).startsWith('art_out_'))[idx]
    || artifacts[0];
  if (target) state.activeArtifactId = target.id;
  openArtifactsDock();
  switchArtifactTab('code');
  updateArtifactsDockForProject(project);
}

export function openLightbox(url, caption) {
  if (!el.imageLightboxModal || !el.lightboxImg) return;
  if (typeof url !== 'string' || !/^(data:image\/|blob:|https:\/\/)/i.test(url)) return;
  el.lightboxImg.src = url;
  el.lightboxImg.alt = caption || 'Preview image';
  if (el.lightboxCaption) el.lightboxCaption.textContent = caption || '';
  el.imageLightboxModal.style.display = 'flex';
}

export function closeLightbox() {
  if (!el.imageLightboxModal) return;
  el.imageLightboxModal.style.display = 'none';
  if (el.lightboxImg) el.lightboxImg.removeAttribute('src');
}

export function openDownloadModal() {
  if (!el.downloadArtifactsModal) return;
  renderDownloadModal();
  el.downloadArtifactsModal.style.display = 'flex';
  el.downloadArtifactsModal.classList.add('open');
}

export function closeDownloadModal() {
  if (!el.downloadArtifactsModal) return;
  el.downloadArtifactsModal.style.display = 'none';
  el.downloadArtifactsModal.classList.remove('open');
}

export function renderDownloadModal() {
  if (!el.modalApkItemsList) return;
  el.modalApkItemsList.innerHTML = '';

  const detectedApks = [];
  const seenPaths = new Set();
  const consider = (apk, projectName) => {
    if (apk && apk.path && !seenPaths.has(apk.path)) {
      seenPaths.add(apk.path);
      detectedApks.push({ ...apk, projectName });
    }
  };
  (Array.isArray(state.projects) ? state.projects : []).forEach(p => {
    if (!p || typeof p !== 'object') return;
    const name = String(p.title || p.prompt || 'Build Task');
    consider(detectApkInfo(p.output, p.steps), name);
    (Array.isArray(p.messages) ? p.messages : []).forEach(m => {
      if (m && typeof m === 'object') consider(detectApkInfo(m.output, m.steps), name);
    });
  });

  if (detectedApks.length === 0) {
    el.modalApkItemsList.innerHTML = emptyStateHtml('No APK builds found', 'Build an Android app in a task and its APK will appear here.');
  }

  detectedApks.forEach(item => {
    const card = document.createElement('div');
    card.className = 'download-item';
    card.style.cssText = 'padding: 14px 16px; background: var(--surface, var(--bg-surface)); border: 1px solid var(--border, var(--border-subtle)); border-radius: 12px; display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; margin-bottom: 8px;';
    card.innerHTML = `
      <div style="display: flex; align-items: flex-start; gap: 12px; min-width: 220px; flex: 1;">
        <span aria-hidden="true" style="flex: none; width: 36px; height: 36px; display: grid; place-items: center; border-radius: 10px; background: var(--accent-soft, var(--accent-subtle)); color: var(--accent);">
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8l-9-5-9 5v8l9 5 9-5V8z"></path><path d="M3 8l9 5 9-5"></path><path d="M12 13v8"></path></svg>
        </span>
        <div style="min-width: 0;">
          <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
            <span style="font-weight: 600; font-size: 13px; color: var(--text, var(--text-main));">${escapeHtml(item.filename)}</span>
            ${item.size ? `<span style="font-size: 11px; padding: 1px 7px; border-radius: 999px; background: var(--surface-hover, var(--bg-surface-hover)); color: var(--text-muted); font-variant-numeric: tabular-nums;">${escapeHtml(item.size)}</span>` : ''}
          </div>
          <div style="font-size: 11px; color: var(--text-faint, var(--text-subtle)); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; word-break: break-all; margin-top: 3px;">
            ${escapeHtml(item.path)}
          </div>
        </div>
      </div>
      <div style="display: flex; gap: 8px; align-items: center; flex: none;">
        <a href="/api/download-artifact?filePath=${encodeURIComponent(item.path)}&filename=${encodeURIComponent(item.filename)}" download="${escapeHtml(item.filename)}" class="btn-modal-primary" style="text-decoration: none; display: inline-flex; align-items: center; gap: 6px;">
          <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>
          <span>Download</span>
        </a>
        <button type="button" class="btn-modal-secondary btn-copy-apk-path" title="Copy path" aria-label="Copy path for ${escapeHtml(item.filename)}">
          <span>Copy path</span>
        </button>
      </div>
    `;
    card.querySelector('.btn-copy-apk-path')?.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(item.path);
        if (showToastCallback) showToastCallback('Path copied.', 'info');
      } catch (e) {
        if (showToastCallback) showToastCallback('Could not copy path.', 'error');
      }
    });
    el.modalApkItemsList.appendChild(card);
  });
}

export function downloadCustomArtifact() {
  const path = (el.customDownloadPath ? el.customDownloadPath.value : '').trim();
  if (!path) {
    if (showToastCallback) showToastCallback('Enter a file path first.', 'error');
    return;
  }
  const filename = path.split('/').pop() || 'artifact.bin';
  const downloadUrl = `/api/download-artifact?filePath=${encodeURIComponent(path)}&filename=${encodeURIComponent(filename)}`;
  window.location.href = downloadUrl;
  if (showToastCallback) showToastCallback(`Preparing ${filename}…`, 'info');
}

export function downloadWorkspaceArchive() {
  const downloadUrl = `/api/download-artifact?filePath=/workspace&filename=workspace-snapshot.tar`;
  window.location.href = downloadUrl;
  if (showToastCallback) showToastCallback('Preparing workspace archive…', 'info');
}
