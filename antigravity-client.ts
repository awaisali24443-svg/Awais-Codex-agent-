import { Request } from 'express';
import { ENV_ENDPOINT } from './config.js';

export function getApiKey(req: Request): string {
  // Header may arrive as an array; only a single bounded string is a key.
  const customKey = req?.headers?.['x-gemini-api-key'];
  if (typeof customKey === 'string' && customKey.trim() && customKey.trim().length <= 512) {
    return customKey.trim();
  }
  return (process.env.GEMINI_API_KEY ?? '').trim();
}

/** Strip any ?key= a caller put in the URL: keys travel in headers only (C-10). */
function stripKeyParam(url: string): string {
  try {
    const u = new URL(url);
    u.searchParams.delete('key');
    return u.toString();
  } catch {
    return url;
  }
}

export async function cleanupOldEnvironments(apiKey: string, maxToKeep = 2): Promise<number> {
  if (!apiKey || typeof apiKey !== 'string') return 0;
  const keep = Number.isFinite(maxToKeep) ? Math.max(1, Math.floor(maxToKeep)) : 2;
  try {
    const listRes = await fetch(ENV_ENDPOINT, {
      headers: { 'x-goog-api-key': apiKey },
      signal: AbortSignal.timeout(15_000),
    });
    if (!listRes.ok) { await listRes.body?.cancel().catch(() => {}); return 0; }
    const data: any = await listRes.json().catch(() => ({}));
    const envs = (Array.isArray(data?.environments) ? data.environments : [])
      .filter((e: any) => e && typeof e.id === 'string' && /^[A-Za-z0-9._-]{1,200}$/.test(e.id));
    if (envs.length <= keep) return 0;
    envs.sort((a: any, b: any) => new Date(a.created || 0).getTime() - new Date(b.created || 0).getTime());
    // Bound one cleanup pass so a huge listing cannot trigger mass deletion.
    const toDelete = envs.slice(0, Math.min(envs.length - keep, 20));
    let deletedCount = 0;
    await Promise.all(toDelete.map(async (env: any) => {
      try {
        const delRes = await fetch(`${ENV_ENDPOINT}/${encodeURIComponent(env.id)}`, {
          method: 'DELETE',
          headers: { 'x-goog-api-key': apiKey },
          signal: AbortSignal.timeout(15_000),
        });
        await delRes.body?.cancel().catch(() => {});
        if (delRes.ok) deletedCount++;
      } catch { /* ignore */ }
    }));
    return deletedCount;
  } catch (err) {
    console.warn('Environment cleanup error:', (err as Error)?.message ?? err);
    return 0;
  }
}

export function extractOutputTextFromSteps(steps: any[]): string {
  if (!Array.isArray(steps)) return '';
  let extracted = '';
  for (const s of steps) {
    if (!s || typeof s !== 'object') continue;
    if (s.type === 'model_output' && s.content) {
      if (Array.isArray(s.content)) {
        for (const c of s.content) {
          if (typeof c === 'string') extracted += c;
          else if (c && typeof c.text === 'string') extracted += c.text;
        }
      } else if (typeof s.content === 'string') {
        extracted += s.content;
      } else if (s.content && typeof s.content.text === 'string') {
        extracted += s.content.text;
      }
    } else if (s.type === 'model_output' && typeof s.text === 'string') {
      extracted += s.text;
    }
  }
  return extracted;
}

export async function callAntigravityWithRetry(
  payload: any,
  apiKey: string,
  postUrl: string,
  signal?: AbortSignal
): Promise<Response> {
  const url = stripKeyParam(postUrl);
  const send = (body: unknown) => fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify(body),
    signal,
  });
  // Never mutate the caller's payload on a retry path.
  const base = (payload && typeof payload === 'object') ? { ...payload } : payload;
  let response = await send(base);
  const targetEnv = base?.environment;

  // Only a stale-environment error justifies dropping context and retrying in
  // a fresh sandbox; a generic 400/404 must surface, not duplicate side
  // effects and spend (C-16).
  if (!response.ok && targetEnv && targetEnv !== 'remote' && (response.status === 400 || response.status === 404)) {
    const errData: any = await response.clone().json().catch(() => ({}));
    const msg = String(errData?.error?.message ?? '').toLowerCase();
    if (msg.includes('environment')) {
      console.warn(`Environment unavailable (${response.status}). Retrying with fresh remote sandbox...`);
      await response.body?.cancel().catch(() => {});
      const retry = { ...base, environment: 'remote' };
      delete retry.previous_interaction_id;
      response = await send(retry);
    }
  }

  // Storage-quota 429 only (not any 429 mentioning "environment"): free a
  // bounded number of old sandboxes, keep at least 2, back off, retry once.
  if (!response.ok && response.status === 429) {
    const errData: any = await response.clone().json().catch(() => ({}));
    const msg = String(errData?.error?.message ?? '').toLowerCase();
    if (msg.includes('storage quota')) {
      console.warn('Environment storage quota exceeded. Auto-cleaning old environments...');
      await response.body?.cancel().catch(() => {});
      await cleanupOldEnvironments(apiKey, 2);
      await new Promise(r => setTimeout(r, 1000));
      const retry = { ...base, environment: 'remote' };
      delete retry.previous_interaction_id;
      response = await send(retry);
    }
  }

  return response;
}

export interface ConsumeStreamOptions {
  onEvent?: (eventType: string, eventData: any) => void;
  onStepProgress?: (step: any, delta: any) => void;
}

export async function consumeAntigravityStream(
  upstreamRes: Response,
  options?: ConsumeStreamOptions
): Promise<{
  finalOutputText: string;
  completedInteractionId: string;
  generatedArtifacts: string[];
  stepsCount: number;
  lastMilestone: string;
}> {
  if (!upstreamRes.body) {
    throw new Error('No data stream received from engine');
  }

  const reader = upstreamRes.body.getReader();
  const decoder = new TextDecoder();
  let sseBuffer = '';
  let finalOutputText = '';
  let completedInteractionId = '';
  const generatedArtifacts: string[] = [];
  let stepsCount = 0;
  let lastMilestone = '';
  let sawFinalText = false;
  let parseErrors = 0;
  const MAX_BUFFER = 1024 * 1024;
  const MAX_TEXT = 2 * 1024 * 1024;

  try {
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    sseBuffer += decoder.decode(value, { stream: true });
    if (sseBuffer.length > MAX_BUFFER) throw new Error('Engine stream exceeded buffer limit');

    const blocks = sseBuffer.split(/\r?\n\r?\n/);
    sseBuffer = blocks.pop() || '';

    for (const block of blocks) {
      if (!block.trim() || block.startsWith(':')) continue;

      const lines = block.split(/\r?\n/);
      let parsedEventType = '';
      const dataLines: string[] = [];

      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith('event:')) {
          parsedEventType = trimmed.slice(6).trim();
        } else if (trimmed.startsWith('data:')) {
          dataLines.push(trimmed.slice(5).trim());
        }
      }

      const dataStr = dataLines.join('\n');
      if (!dataStr || dataStr === '[DONE]') continue;

      try {
        const eventData = JSON.parse(dataStr);
        if (!eventData || typeof eventData !== 'object') continue;
        const eventType = String(parsedEventType || eventData.event_type || eventData.type || '').replace(/[\r\n]/g, '').slice(0, 128);
        const step = (eventData.step && typeof eventData.step === 'object') ? eventData.step : {};
        const delta = (eventData.delta && typeof eventData.delta === 'object') ? eventData.delta : {};
        const inter = (eventData.interaction && typeof eventData.interaction === 'object') ? eventData.interaction : {};

        try { options?.onEvent?.(eventType, eventData); } catch { /* callback must not kill the stream */ }

        if (typeof inter.id === 'string') {
          completedInteractionId = inter.id;
        }

        if (typeof step.summary === 'string' && step.summary) {
          stepsCount++;
          lastMilestone = step.summary;
        } else if (step.tool_calls?.[0]?.name) {
          stepsCount++;
          const toolName = step.tool_calls[0].name;
          if (toolName === 'create_file' || toolName === 'edit_file') {
            lastMilestone = 'Generating code and assets...';
          } else if (toolName === 'run_command') {
            lastMilestone = 'Executing commands & compiling build...';
          } else {
            lastMilestone = `Executing sub-task (${toolName})...`;
          }
        }

        try { options?.onStepProgress?.(step, delta); } catch { /* ignore */ }

        if (step.tool_calls) {
          for (const call of step.tool_calls) {
            const argTarget = call?.arguments?.TargetFile || call?.arguments?.path || '';
            if (typeof argTarget === 'string' && argTarget.length <= 1024 && generatedArtifacts.length < 100 &&
                (argTarget.endsWith('.apk') || argTarget.endsWith('.zip') || argTarget.endsWith('.tar'))) {
              if (!generatedArtifacts.includes(argTarget)) {
                generatedArtifacts.push(argTarget);
              }
            }
          }
        }

        if (typeof inter.output_text === 'string' && inter.output_text) {
          finalOutputText = inter.output_text.slice(0, MAX_TEXT);
          sawFinalText = true;
        } else if (Array.isArray(inter.steps)) {
          const extracted = extractOutputTextFromSteps(inter.steps);
          if (extracted) { finalOutputText = extracted.slice(0, MAX_TEXT); sawFinalText = true; }
        }

        // Deltas duplicate the final text; append only until a final arrives (C-21).
        if (!sawFinalText && typeof delta.text === 'string' && delta.text) {
          finalOutputText = (finalOutputText + delta.text).slice(0, MAX_TEXT);
        }
      } catch (err) {
        if (err instanceof Error && err.message.includes('buffer limit')) throw err;
        if (++parseErrors === 1) console.warn('Engine stream: ignoring malformed event');
      }
    }
  }
  } finally {
    try { await reader.cancel(); } catch { /* ignore */ }
    reader.releaseLock();
  }

  return {
    finalOutputText,
    completedInteractionId,
    generatedArtifacts,
    stepsCount,
    lastMilestone
  };
}
