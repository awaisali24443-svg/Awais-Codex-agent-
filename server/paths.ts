/**
 * Where does this code think it is?
 *
 * This one file exists because getting it wrong broke production twice in the
 * same way. `import.meta.url` is the obvious way to find your own directory and
 * it is the wrong one here: the server is bundled to CommonJS for production,
 * where `import.meta.url` is undefined. Worse, the candidates were built
 * eagerly, so `new URL(import.meta.url)` threw before the list was ever
 * examined — discarding a perfectly good path sitting in position one.
 *
 * None of it showed up under `tsx`, because tsx runs the TypeScript directly
 * and `import.meta.url` is perfectly valid there. That is the whole lesson:
 * when the development command and the production command take different
 * paths, only one of them is ever being tested.
 *
 * So: no `import.meta`, every probe defensive, and both layouts always checked.
 *
 * Order matters too. `process.cwd()` used to be probed first, so launching
 * from a directory that happened to contain a stray `web/` or
 * `server/migrations/` silently served the wrong UI or ran the wrong
 * migrations. Locations relative to the code itself (the bundle directory,
 * then the entry script's directory) are now tried first and the working
 * directory is only a last resort, for layouts where neither of the former
 * can see the assets.
 */
import fs from 'node:fs';
import path from 'node:path';

// Present in the bundled CommonJS output, absent under tsx. Declared so the
// probe below type-checks in an ES module.
declare const __dirname: string | undefined;

/**
 * Directories that might contain what we are looking for, most trustworthy
 * first: next to the bundled code, next to the entry script, and only then
 * the process working directory (which whoever launched us controls).
 */
export function moduleDirs(): string[] {
  return probeDirs().map(({ dir }) => dir);
}

interface ProbeDir {
  dir: string;
  /**
   * Also probe this directory's parent. True for directories derived from
   * the code's own location (`dist/` and `server/` both sit one level below
   * the assets); false for the working directory, whose parent nobody chose
   * as a place to load a UI or migrations from.
   */
  includeParent: boolean;
}

function probeDirs(): ProbeDir[] {
  const probes: ProbeDir[] = [];

  const push = (dir: string | undefined, includeParent: boolean): void => {
    if (!dir || dir.includes('\0')) return;
    const resolved = path.resolve(dir);
    // First occurrence wins, so a cwd that coincides with a code-relative
    // directory keeps the more trusted treatment.
    if (!probes.some((probe) => probe.dir === resolved)) {
      probes.push({ dir: resolved, includeParent });
    }
  };

  // Bundled CommonJS: the directory holding dist/server.cjs.
  if (typeof __dirname === 'string' && __dirname) push(__dirname, true);

  // tsx / plain node: the directory holding the entry script
  // (server/main.ts in dev, dist/server.cjs in production).
  const script = process.argv[1];
  if (script && !script.startsWith('-')) {
    push(path.dirname(path.resolve(script)), true);
  }

  // Last resort only — see the header. cwd() itself can throw if the
  // directory we were launched from has since been deleted.
  try {
    push(process.cwd(), false);
  } catch {
    // No working directory is simply one fewer place to look.
  }

  return probes;
}

/**
 * A relative path we are willing to probe: non-empty, not absolute (POSIX,
 * Windows drive, or UNC), and with no `..` segment on either separator, so
 * joining it under a candidate base can never climb out of that base. The
 * one deliberate step up — from `dist/` to the repo root — is added by
 * findDir itself, not smuggled in through the argument.
 */
function isSafeRelative(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) return false;
  if (path.isAbsolute(value) || /^[a-zA-Z]:[\\/]/.test(value) || value.startsWith('\\\\')) {
    return false;
  }
  return !value.split(/[\\/]/).includes('..');
}

/** True when `candidate` is `base` itself or lives underneath it. */
function isWithin(base: string, candidate: string): boolean {
  const rel = path.relative(base, candidate);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

/**
 * Find a directory by trying each candidate location.
 *
 * @param relatives paths to try under each module directory, e.g. `web` or
 *                  `server/migrations`. Absolute paths and `..` segments are
 *                  rejected: callers name a place relative to the code, they
 *                  do not get to point the server at an arbitrary directory.
 * @param marker    a file that must exist inside it, to avoid matching an empty
 *                  directory of the same name. Must likewise stay inside the
 *                  candidate — a marker symlink pointing elsewhere does not
 *                  count.
 * @returns the canonical (symlink-resolved) directory, or null. A candidate
 *          that exists but is a file is never returned.
 */
export function findDir(relatives: string[], marker?: string): string | null {
  const tried: string[] = [];
  const safeRelatives = (Array.isArray(relatives) ? relatives : []).filter(isSafeRelative);
  const safeMarker = marker === undefined ? undefined : isSafeRelative(marker) ? marker : null;

  if (safeRelatives.length > 0 && safeMarker !== null) {
    const seen = new Set<string>();

    for (const { dir, includeParent } of probeDirs()) {
      for (const relative of safeRelatives) {
        // Both `dist/../web` and `dist/web` are plausible, so for
        // code-relative directories check the parent too.
        for (const base of includeParent ? [dir, path.dirname(dir)] : [dir]) {
          const candidate = path.resolve(base, relative);
          if (seen.has(candidate)) continue;
          seen.add(candidate);
          tried.push(candidate);
          try {
            // Belt and braces: isSafeRelative already forbids escaping, but
            // assert containment anyway so a future edit cannot reopen it.
            if (!isWithin(base, candidate)) continue;
            if (!fs.statSync(candidate).isDirectory()) continue;

            const realCandidate = fs.realpathSync(candidate);

            if (safeMarker !== undefined) {
              const markerPath = path.resolve(candidate, safeMarker);
              if (!isWithin(candidate, markerPath)) continue;
              if (!fs.statSync(markerPath).isFile()) continue;
              // A marker that is a symlink out of the candidate proves
              // nothing about the candidate's contents.
              if (!isWithin(realCandidate, fs.realpathSync(markerPath))) continue;
            }

            return realCandidate;
          } catch {
            // A candidate we cannot stat is simply not the one.
          }
        }
      }
    }
  }

  const rejected = [
    ...(Array.isArray(relatives) ? relatives : []).filter((r) => !isSafeRelative(r)),
    ...(safeMarker === null ? [marker] : []),
  ];
  console.warn(
    `[paths] nothing found for ${safeRelatives.join(' | ') || '(no safe relative path)'}.` +
      (rejected.length > 0 ? ` Rejected unsafe path(s): ${rejected.join(' | ')}.` : '') +
      (tried.length > 0 ? ` Looked in:\n  ${tried.join('\n  ')}` : ''),
  );
  return null;
}
