import { REMOTE_TERMINAL_PREFIX } from '../terminal/terminalAgentTypes';

export const TERMINAL_FLUSH_MS = 150;

export interface RemoteTerminalBuffer {
  sessionId: string;
  terminalId?: string;
  chunks: string[];
  timer?: NodeJS.Timeout;
}

export interface RemoteTerminalDataPayload {
  sessionId: string;
  terminalId?: string;
  data: string;
}

export interface RemoteTerminalLifecycleHost {
  readonly attachedTerminals: Map<string, string>;
  readonly terminalBuffers: Map<string, RemoteTerminalBuffer>;
  readonly isDisposed: () => boolean;
  readonly isEnabled: () => boolean;
  readonly anyConnected: () => boolean;
  readonly sessionExists: (sessionId: string) => boolean;
  readonly disposeTerminal: (terminalId: string) => void;
  readonly pushTerminalData: (payload: RemoteTerminalDataPayload) => void;
}

function clearSessionTerminalState(host: RemoteTerminalLifecycleHost, sessionId: string): void {
  for (const [terminalId, sid] of [...host.attachedTerminals]) {
    if (sid === sessionId) host.attachedTerminals.delete(terminalId);
  }
  for (const [key, buf] of [...host.terminalBuffers]) {
    if (buf.sessionId !== sessionId) continue;
    if (buf.timer) clearTimeout(buf.timer);
    host.terminalBuffers.delete(key);
  }
}

export function ingestRemoteTerminalData(host: RemoteTerminalLifecycleHost, id: string, data: string): void {
  if (host.isDisposed()) return;
  let sessionId: string;
  let terminalId: string | undefined;
  if (id.startsWith(REMOTE_TERMINAL_PREFIX)) {
    sessionId = id.slice(REMOTE_TERMINAL_PREFIX.length);
  } else {
    const attached = host.attachedTerminals.get(id);
    if (!attached) return;
    sessionId = attached;
    terminalId = id;
  }
  if (!host.sessionExists(sessionId)) {
    clearSessionTerminalState(host, sessionId);
    if (!terminalId) host.disposeTerminal(id);
    return;
  }
  if (!host.isEnabled() || !host.anyConnected()) return;
  let buf = host.terminalBuffers.get(id);
  if (!buf) {
    buf = { sessionId, ...(terminalId ? { terminalId } : {}), chunks: [] };
    host.terminalBuffers.set(id, buf);
  }
  buf.chunks.push(data);
  if (buf.timer) return;
  buf.timer = setTimeout(() => {
    const cur = host.terminalBuffers.get(id);
    if (!cur) return;
    host.terminalBuffers.delete(id);
    if (cur.chunks.length > 0 && host.sessionExists(cur.sessionId)) {
      host.pushTerminalData({
        sessionId: cur.sessionId,
        ...(cur.terminalId ? { terminalId: cur.terminalId } : {}),
        data: cur.chunks.join(''),
      });
    }
  }, TERMINAL_FLUSH_MS);
}

export function clearRemoteTerminalBuffers(host: RemoteTerminalLifecycleHost): void {
  for (const buf of host.terminalBuffers.values()) {
    if (buf.timer) clearTimeout(buf.timer);
  }
  host.terminalBuffers.clear();
}

export function handleRemoteSessionDeleted(host: RemoteTerminalLifecycleHost, sessionId: string): void {
  if (!sessionId) return;
  clearSessionTerminalState(host, sessionId);
}
