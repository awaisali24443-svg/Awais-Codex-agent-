import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

const DATA_DIR = path.join(process.cwd(), 'data');
const BUDGET_FILE = path.join(DATA_DIR, 'call-budget.json');
const MAX_COUNT = 1_000_000;

function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
}

// UTC day boundary: stable regardless of host timezone / DST (C-24).
function getTodayDateString(): string {
  return new Date().toISOString().slice(0, 10);
}

function validCount(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_COUNT
    ? value
    : 0;
}

export interface CallBudgetRecord {
  date: string;
  whatsappCount: number;
  websiteCount: number;
  totalCount: number;
}

export function getServerCallBudget(): CallBudgetRecord {
  const today = getTodayDateString();
  try {
    const raw = fs.readFileSync(BUDGET_FILE, 'utf-8');
    const data: unknown = JSON.parse(raw);
    if (data && typeof data === 'object' && (data as { date?: unknown }).date === today) {
      const d = data as Record<string, unknown>;
      const whatsappCount = validCount(d.whatsappCount);
      const websiteCount = validCount(d.websiteCount);
      return { date: today, whatsappCount, websiteCount, totalCount: whatsappCount + websiteCount };
    }
  } catch (err: any) {
    if (err?.code !== 'ENOENT') {
      // Corrupt budget file: preserve it for inspection instead of silently
      // resetting the counter to zero on the next write.
      console.error('[Call Budget] Unreadable budget file, preserving copy:', err?.message ?? err);
      try { fs.renameSync(BUDGET_FILE, `${BUDGET_FILE}.corrupt-${Date.now()}`); } catch { /* ignore */ }
    }
  }
  return { date: today, whatsappCount: 0, websiteCount: 0, totalCount: 0 };
}

/** Pre-flight check so callers can refuse before spending (C-3/C-11). */
export function isServerCallBudgetExceeded(limit: number): boolean {
  if (!Number.isFinite(limit) || limit <= 0) return true;
  return getServerCallBudget().totalCount >= limit;
}

export function incrementServerCallBudget(source: 'whatsapp' | 'website'): CallBudgetRecord {
  const today = getTodayDateString();
  // Synchronous read-modify-write: no await between read and write, so no
  // intra-process interleaving; the write itself is atomic via rename.
  const current = getServerCallBudget();
  if (source === 'whatsapp') current.whatsappCount = Math.min(MAX_COUNT, current.whatsappCount + 1);
  else current.websiteCount = Math.min(MAX_COUNT, current.websiteCount + 1);
  current.totalCount = current.whatsappCount + current.websiteCount;
  const tmp = `${BUDGET_FILE}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  try {
    ensureDataDir();
    fs.writeFileSync(tmp, JSON.stringify({
      date: today,
      whatsappCount: current.whatsappCount,
      websiteCount: current.websiteCount,
    }, null, 2), { encoding: 'utf-8', mode: 0o600 });
    fs.renameSync(tmp, BUDGET_FILE);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    console.error('[Call Budget] Error writing file:', err);
  }
  return current;
}
