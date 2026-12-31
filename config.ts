import dotenv from 'dotenv';

// Never let a stray .env file override real deployment configuration.
if (process.env.NODE_ENV !== 'production') {
  dotenv.config();
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 3000;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`PORT must be an integer between 1 and 65535 (got ${JSON.stringify(raw)})`);
  }
  return port;
}

function httpsEndpoint(name: string, raw: string | undefined, fallback: string): string {
  const value = (raw ?? '').trim() || fallback;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid https URL`);
  }
  if (url.protocol !== 'https:') {
    throw new Error(`${name} must use https (API keys are sent to this endpoint)`);
  }
  // Keys belong in headers, never in a configured URL query string.
  url.searchParams.delete('key');
  return url.toString().replace(/\/$/, '');
}

export const PORT = parsePort(process.env.PORT);
export const API_ENDPOINT = httpsEndpoint(
  'GEMINI_API_ENDPOINT',
  process.env.GEMINI_API_ENDPOINT,
  'https://generativelanguage.googleapis.com/v1beta/interactions',
);
export const ENV_ENDPOINT = httpsEndpoint(
  'GEMINI_ENV_ENDPOINT',
  process.env.GEMINI_ENV_ENDPOINT,
  'https://generativelanguage.googleapis.com/v1beta/environments',
);
// render.yaml sets ANTIGRAVITY_AGENT; honour it instead of a hardcoded engine.
export const DEFAULT_ENGINE =
  (process.env.ANTIGRAVITY_AGENT ?? process.env.ENGINE ?? '').trim() ||
  'antigravity-preview-05-2026';
export const ENGINE_NAME = `Antigravity Agent (${DEFAULT_ENGINE})`;
