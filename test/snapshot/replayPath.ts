/**
 * Snapshot replay path normalization helper (pure, cross-platform).
 *
 * Collapses temporary `cwd` / `sessionDir` roots into `<cwd>` / `<sessionDir>`
 * and normalizes separators to `/`, so Windows (`C:\Users\...\Temp\...`) and
 * POSIX (`/tmp/...`) snapshots digest identically across `title`, `locations`,
 * and `diff.path`.
 *
 * Hardening:
 * - Rejects empty/whitespace-only roots (fail-closed).
 * - Matches longest root first in a single left-to-right pass (handles nested roots).
 * - Matches Windows roots (drive-letter / UNC) case-insensitively while keeping POSIX case-sensitive.
 * - Enforces path boundary checks so `/tmp/work` never mangles `/tmp/workspace/a.ts` or `/tmp/work-2`.
 */
export interface ReplayPathRoots {
  cwd: string;
  sessionDir: string;
}

const PREV_PATH_CHAR_RE = /[A-Za-z0-9_./-]/u;
const NEXT_PATH_CHAR_RE = /[A-Za-z0-9_.-]/u;

function normalizeRootToken(raw: string, label: string): string {
  const posix = raw.split('\\').join('/');
  if (!posix.trim()) {
    throw new Error(`normalizeReplayPath: ${label} root must not be empty`);
  }
  // Strip trailing slashes unless the root is `/` or a drive root like `C:/`.
  if (posix.length > 1 && !/^[a-zA-Z]:\/$/u.test(posix)) {
    return posix.replace(/\/+$/u, '');
  }
  return posix;
}

export function normalizeReplayPath(value: string, roots: ReplayPathRoots): string {
  const input = value.split('\\').join('/');
  const inputLower = input.toLowerCase();
  const entries = [
    { token: normalizeRootToken(roots.cwd, 'cwd'), placeholder: '<cwd>' },
    { token: normalizeRootToken(roots.sessionDir, 'sessionDir'), placeholder: '<sessionDir>' },
  ]
    .map((entry) => {
      const caseInsensitive = /^[a-zA-Z]:\//u.test(entry.token) || entry.token.startsWith('//');
      return {
        ...entry,
        needle: caseInsensitive ? entry.token.toLowerCase() : entry.token,
        haystack: caseInsensitive ? inputLower : input,
      };
    })
    .sort((a, b) => b.token.length - a.token.length);

  let out = '';
  let i = 0;
  while (i < input.length) {
    let matched: (typeof entries)[number] | undefined;
    const prev = i > 0 ? input[i - 1] : undefined;
    if (prev === undefined || !PREV_PATH_CHAR_RE.test(prev)) {
      for (const entry of entries) {
        if (!entry.haystack.startsWith(entry.needle, i)) continue;
        const afterIdx = i + entry.token.length;
        const next = afterIdx < input.length ? input[afterIdx] : undefined;
        if (next === undefined || !NEXT_PATH_CHAR_RE.test(next)) {
          matched = entry;
          break;
        }
      }
    }
    if (matched) {
      out += matched.placeholder;
      i += matched.token.length;
    } else {
      out += input[i];
      i += 1;
    }
  }
  return out;
}
