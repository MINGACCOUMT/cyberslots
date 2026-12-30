import { attachmentKindFor, MOBILE_DOCUMENT_SINGLE_MAX_BYTES } from './mobileAttachmentPolicy';

export const folderLimits = { count: 20000, bytes: 128 * 1024 * 1024, single: MOBILE_DOCUMENT_SINGLE_MAX_BYTES, batch: 256 };
const blocked = /^(?:\.git|\.svn|\.hg|\.ssh|\.aws|\.venv|\.gradle|\.cache|\.next|\.idea|\.vscode|\.codex|\.claude|\.npmrc|\.netrc|\.env.*|node_modules|__pycache__|venv|build|dist|target|install|log|coverage|id_rsa.*|id_ed25519.*|(?:credentials?|secrets?|auth|tokens?|service[-_]account)(?:\..*)?|(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?)$/i;

export function folderPathAllowed(path: string) {
  const parts = path.split('/');
  if (path.length > 900 || parts.length > 48 || parts.some(p => !p || p.length > 200 ||
    /[\x00-\x1f\\:*?"<>|\x7f]|[. ]$/.test(p) || blocked.test(p))) return false;
  const name = parts[parts.length - 1]!;
  return !/\.(?:env|log|cmd|bat|ps1|key|pem|pfx|p12|bak)$/i.test(name) &&
    (attachmentKindFor('', name) !== null || /^(?:Dockerfile(?:\.[\w-]+)?|Makefile|LICENSE|README|\.gitignore|[\w. -]+\.(?:vue|svelte|cmake|msg|srv|xacro|urdf|cu|proto|rst|repos|gradle|properties|toml|sql|css|scss|dart|swift|tsx?))$/i.test(name));
}

export function looksSensitive(text: string) {
  return /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----|(?:gh[pousr]_|github_pat_|sk-)[a-zA-Z0-9_-]{20,}|AKIA[A-Z0-9]{16}|(?:password|passwd|api[_-]?key|secret|access[_-]?token|auth[_-]?token)["']?\s*[:=]\s*["']?[^\s"'{}#$<>;,]{5,}/i.test(text);
}
