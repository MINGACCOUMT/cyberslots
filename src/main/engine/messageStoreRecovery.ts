/**
 * messageStoreRecovery — 会话快照与 journal 的共享只读恢复核、启动事实扫描与磁盘戳辅助。
 *
 * 供 `MessageStore.buildLoadedState` 与异步非驻留冷读（`readMessagesColdAsync`）共用同一份
 * 严格重放 + 损坏留证 + reconcile 逻辑，杜绝平行实现导致语义分叉。
 * 本模块仅使用 fs/promises 与 createReadStream（零同步 fs 调用）。
 */

import { createReadStream } from 'node:fs';
import { appendFile, open, readFile, stat } from 'node:fs/promises';

import type { SessionMessagesTailResult } from '@shared/ipc';
import { applyOps, applyOpsTolerant, type MessageOp } from '@shared/messageOps';
import { sliceRecentTurns } from '@shared/turnSlice';
import type { UnifiedMessage } from '@shared/types';

import { log } from '../log/logger';
import { retainCorruptCopy } from '../util/atomicFile';
import {
  normalizeKeepTurns,
  scanTailMessagesFromSnapshotText,
  snapshotPrefixMayHaveApprovalAsync,
  TAIL_DIRECT_READ_BYTES,
  TAIL_READ_WINDOWS,
} from './messageTailReader';
import { projectMessagesForDesktop } from './transcriptSidecar';

export interface MessageStartupFacts {
  hasHistory: boolean;
  maxTurnId: number;
  message?: UnifiedMessage;
  degraded?: boolean;
}

export type MessageLoadReconcile = (messages: UnifiedMessage[], sessionId: string) => UnifiedMessage[];

export interface RawSnapshotAndJournal {
  snapRaw: string | undefined;
  jrnRaw: string | undefined;
  snapReadErr: unknown;
  jrnReadErr: unknown;
  snapMtimeMs: number;
  latestMtimeMs: number;
  snapStamp: string | undefined;
  jrnStamp: string | undefined;
}

export interface RecoveryResult {
  messages: UnifiedMessage[];
  snapshotBytes: number;
  journalBytes: number;
  snapshotCorrupt: boolean;
  replayedJournal: boolean;
  reconciled: boolean;
  badTail: boolean;
}

const TAIL_SCAN_MAX_BYTES = 4 * 1024 * 1024;
const TAIL_SCAN_MAX_MESSAGES = 256;
const MAX_TAIL_JOURNAL_REPLAY_BYTES = 1 * 1024 * 1024;
const STREAMING_COLD_READ_THRESHOLD_BYTES = 10 * 1024 * 1024;
const STREAMING_CHUNK_BYTES = 256 * 1024;

function isJsonWs(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

/** 合并快照与非空 journal 的最新磁盘 mtime（任一文件发生非 ENOENT stat 异常时返 Date.now() 防错误跳过）。 */
export function latestMtimeFromStats(
  snap: { mtimeMs: number; size: number } | null | undefined,
  jrn: { mtimeMs: number; size: number } | null | undefined,
): number | undefined {
  if (snap === undefined || jrn === undefined) return Date.now();
  const snapMs = snap ? snap.mtimeMs : 0;
  const jrnMs = jrn && jrn.size > 0 ? jrn.mtimeMs : 0;
  const latest = Math.max(snapMs, jrnMs);
  return latest > 0 ? latest : undefined;
}

/** 合并快照与非空 journal 的冷态完整磁盘内容戳（与 `readMessagesStampAsync` 严格同口径）。 */
export function diskFullStampFromStats(
  snap: { mtimeMs: number; size: number } | null | undefined,
  jrn: { mtimeMs: number; size: number } | null | undefined,
): string | undefined {
  if (snap === undefined || jrn === undefined) return undefined;
  const snapStamp = snap === null ? '0' : `m${Math.floor(snap.mtimeMs)}:${snap.size}`;
  const jrnStamp = jrn === null || jrn.size === 0 ? '0' : `m${Math.floor(jrn.mtimeMs)}:${jrn.size}`;
  return jrnStamp === '0' ? snapStamp : `${snapStamp}|${jrnStamp}`;
}

/** Windows 下 journal 追加的瞬时占用错误（杀软/索引器持句柄）：退避重试。 */
const APPEND_RETRY_DELAYS_MS = [60, 180, 450, 1000];

export async function appendJournalFileWithRetry(file: string, lines: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await appendFile(file, lines, 'utf8');
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const retriable =
        process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY');
      if (!retriable || attempt >= APPEND_RETRY_DELAYS_MS.length) throw err;
      await new Promise<void>((resolve) => setTimeout(resolve, APPEND_RETRY_DELAYS_MS[attempt]!));
    }
  }
}

export interface FlushableSessionLike {
  rev: number;
  chain: Promise<void>;
  snapInFlight: boolean;
  pendingLines: readonly string[];
}

export function collectFlushPassChains<T extends FlushableSessionLike>(
  states: Iterable<T>,
  pendingEvict: Iterable<T>,
  dirtyDrainPromise: Promise<void> | null,
  settledChains: WeakSet<Promise<void>>,
): {
  captured: Map<T, Promise<void>>;
  chainEntries: Array<{ st?: T; revAtCapture?: number; promise: Promise<void> }>;
} {
  const captured = new Map<T, Promise<void>>();
  const chainEntries: Array<{ st?: T; revAtCapture?: number; promise: Promise<void> }> = [];
  for (const list of [states, pendingEvict]) {
    for (const st of list) {
      captured.set(st, st.chain);
      if (!settledChains.has(st.chain)) {
        chainEntries.push({ st, revAtCapture: st.rev, promise: st.chain });
      }
    }
  }
  if (dirtyDrainPromise && !settledChains.has(dirtyDrainPromise)) {
    chainEntries.push({ promise: dirtyDrainPromise });
  }
  return { captured, chainEntries };
}

export function isAnyStateBusyForFlush<T extends FlushableSessionLike>(
  states: Iterable<T>,
  captured: ReadonlyMap<T, Promise<void>>,
  failedStateRev: ReadonlyMap<T, number>,
): boolean {
  for (const st of states) {
    if (st.snapInFlight || captured.get(st) !== st.chain) return true;
    if (st.pendingLines.length > 0 && failedStateRev.get(st) !== st.rev) return true;
  }
  return false;
}

/**
 * 面向超大快照（>10 MiB）的流式数组解析器：逐块（256 KiB）扫描顶层 JSON 对象，
 * 避免 `readFile` 把整个 50+ MiB 快照作为单块字符串驻留 V8 堆。
 * 语法异常或非数组时严格返回 `snapshotCorrupt: true`，与 `JSON.parse` 语义一致。
 */
export async function readSnapshotMessagesStreamingAsync(snapFile: string): Promise<{
  messages: UnifiedMessage[];
  snapshotBytes: number;
  snapshotCorrupt: boolean;
  readErr?: unknown;
}> {
  const messages: UnifiedMessage[] = [];
  let snapshotBytes = 0;
  let state: 'start' | 'after-open' | 'after-comma' | 'in-obj' | 'after-obj' | 'done' = 'start';
  let arrayClosed = false;
  let depth = 0;
  let inString = false;
  let escaped = false;
  let objParts: string[] = [];
  let firstChunk = true;

  try {
    for await (const rawChunk of createReadStream(snapFile, {
      encoding: 'utf8',
      highWaterMark: STREAMING_CHUNK_BYTES,
    })) {
      let chunk = String(rawChunk);
      snapshotBytes += Buffer.byteLength(chunk, 'utf8');
      if (firstChunk) {
        firstChunk = false;
        if (chunk.charCodeAt(0) === 0xfeff) chunk = chunk.slice(1);
      }
      let objSliceStart = state === 'in-obj' ? 0 : -1;
      for (let i = 0; i < chunk.length; i += 1) {
        const ch = chunk[i]!;
        if (state === 'in-obj') {
          if (inString) {
            if (escaped) escaped = false;
            else if (ch === '\\') escaped = true;
            else if (ch === '"') inString = false;
            continue;
          }
          if (ch === '"') {
            inString = true;
          } else if (ch === '{') {
            depth += 1;
          } else if (ch === '}') {
            depth -= 1;
            if (depth === 0) {
              objParts.push(chunk.slice(objSliceStart, i + 1));
              const rawObj = objParts.length === 1 ? objParts[0]! : objParts.join('');
              objParts = [];
              objSliceStart = -1;
              try {
                messages.push(JSON.parse(rawObj) as UnifiedMessage);
              } catch {
                return { messages: [], snapshotBytes, snapshotCorrupt: true };
              }
              state = 'after-obj';
            }
          }
          continue;
        }

        if (isJsonWs(ch)) continue;
        if (state === 'start') {
          if (ch !== '[') return { messages: [], snapshotBytes, snapshotCorrupt: true };
          state = 'after-open';
        } else if (state === 'after-open') {
          if (ch === ']') {
            state = 'done';
            arrayClosed = true;
          } else if (ch === '{') {
            state = 'in-obj';
            depth = 1;
            inString = false;
            escaped = false;
            objParts = [];
            objSliceStart = i;
          } else {
            return { messages: [], snapshotBytes, snapshotCorrupt: true };
          }
        } else if (state === 'after-comma') {
          if (ch === '{') {
            state = 'in-obj';
            depth = 1;
            inString = false;
            escaped = false;
            objParts = [];
            objSliceStart = i;
          } else {
            // 严禁接受 JSON 尾逗号（如 `[{"id":"m1"},]`），与 JSON.parse 严格等价。
            return { messages: [], snapshotBytes, snapshotCorrupt: true };
          }
        } else if (state === 'after-obj') {
          if (ch === ',') {
            state = 'after-comma';
          } else if (ch === ']') {
            state = 'done';
            arrayClosed = true;
          } else {
            return { messages: [], snapshotBytes, snapshotCorrupt: true };
          }
        } else {
          // Trailing non-whitespace after closing `]`
          return { messages: [], snapshotBytes, snapshotCorrupt: true };
        }
      }
      if (state === 'in-obj' && objSliceStart >= 0) {
        objParts.push(chunk.slice(objSliceStart));
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { messages: [], snapshotBytes: 0, snapshotCorrupt: false };
    }
    return { messages: [], snapshotBytes, snapshotCorrupt: true, readErr: err };
  }

  if (!arrayClosed) {
    return { messages: [], snapshotBytes, snapshotCorrupt: true };
  }
  return { messages, snapshotBytes, snapshotCorrupt: false };
}

/**
 * 纯只读冷恢复核：≤10 MiB 走 `readRawSnapshotAndJournalAsync` + `replaySnapshotAndJournal`，
 * >10 MiB 自动切流式对象解析（避开整包字符串峰值）并共用同一套 journal 重放 + reconcile 逻辑。
 */
export async function readColdRecoveryAsync(opts: {
  sessionId: string;
  snapFile: string;
  jrnFile: string;
  reconcile?: MessageLoadReconcile;
}): Promise<{
  messages: UnifiedMessage[];
  snapStamp: string | undefined;
  jrnStamp: string | undefined;
  snapMtimeMs: number;
  latestMtimeMs: number;
  degraded: boolean;
}> {
  const [snapMeta, jrnMeta] = await Promise.all([
    computeFileStampAsync(opts.snapFile),
    computeFileStampAsync(opts.jrnFile, { emptyAsZero: true }),
  ]);

  if (snapMeta.size <= STREAMING_COLD_READ_THRESHOLD_BYTES) {
    const raw = await readRawSnapshotAndJournalAsync(opts.snapFile, opts.jrnFile);
    const rec = replaySnapshotAndJournal({
      sessionId: opts.sessionId,
      snapFile: opts.snapFile,
      jrnFile: opts.jrnFile,
      snapRaw: raw.snapRaw,
      jrnRaw: raw.jrnRaw,
      snapReadErr: raw.snapReadErr,
      jrnReadErr: raw.jrnReadErr,
      reconcile: opts.reconcile,
      retainEvidence: false,
    });
    return {
      messages: rec.messages,
      snapStamp: raw.snapStamp,
      jrnStamp: raw.jrnStamp,
      snapMtimeMs: raw.snapMtimeMs,
      latestMtimeMs: raw.latestMtimeMs,
      degraded: raw.snapReadErr !== undefined || raw.jrnReadErr !== undefined || rec.snapshotCorrupt || rec.badTail,
    };
  }

  const [streamed, jrnRes] = await Promise.all([
    readSnapshotMessagesStreamingAsync(opts.snapFile),
    readFile(opts.jrnFile, 'utf8').then(
      (raw) => ({ raw, err: undefined as unknown }),
      (err) => ({
        raw: undefined as string | undefined,
        err: (err as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : err,
      }),
    ),
  ]);

  let messages = streamed.messages;
  const snapshotCorrupt = streamed.snapshotCorrupt || streamed.readErr !== undefined;
  let badTail = false;
  if (jrnRes.err === undefined && jrnRes.raw !== undefined) {
    const parsed = parseJournalOps(jrnRes.raw);
    badTail = parsed.badTail;
    if (parsed.ops.length > 0) {
      if (snapshotCorrupt) {
        messages = applyOpsTolerant(messages, parsed.ops, () => 'append');
      } else {
        try {
          messages = applyOps(messages, parsed.ops);
        } catch {
          badTail = true;
        }
      }
    }
  }
  if (opts.reconcile) {
    try {
      messages = opts.reconcile(messages, opts.sessionId);
    } catch (err) {
      log.error('messageStore', 'cold load reconcile failed', { sessionId: opts.sessionId }, err);
    }
  }
  return {
    messages,
    snapStamp: snapMeta.stamp,
    jrnStamp: jrnMeta.stamp,
    snapMtimeMs: snapMeta.mtimeMs,
    latestMtimeMs: Math.max(snapMeta.mtimeMs, jrnMeta.size > 0 ? jrnMeta.mtimeMs : 0),
    degraded: snapshotCorrupt || jrnRes.err !== undefined || badTail,
  };
}

function quoteEscaped(raw: string, at: number): boolean {
  let slashes = 0;
  for (let i = at - 1; i >= 0 && raw[i] === '\\'; i--) slashes++;
  return slashes % 2 === 1;
}

export async function computeFileStampAsync(
  file: string,
  opts?: { emptyAsZero?: boolean },
): Promise<{ stamp: string | undefined; mtimeMs: number; size: number }> {
  try {
    const s = await stat(file);
    if (opts?.emptyAsZero && s.size === 0) return { stamp: '0', mtimeMs: s.mtimeMs, size: 0 };
    return { stamp: `m${Math.floor(s.mtimeMs)}:${s.size}`, mtimeMs: s.mtimeMs, size: s.size };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { stamp: '0', mtimeMs: 0, size: 0 };
    return { stamp: undefined, mtimeMs: 0, size: 0 };
  }
}

export async function readRawSnapshotAndJournalAsync(
  snapFile: string,
  jrnFile: string,
): Promise<RawSnapshotAndJournal> {
  const [snapRes, jrnRes, snapMeta, jrnMeta] = await Promise.all([
    readFile(snapFile, 'utf8').then(
      (raw) => ({ raw, err: undefined as unknown }),
      (err) => ({
        raw: undefined as string | undefined,
        err: (err as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : err,
      }),
    ),
    readFile(jrnFile, 'utf8').then(
      (raw) => ({ raw, err: undefined as unknown }),
      (err) => ({
        raw: undefined as string | undefined,
        err: (err as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : err,
      }),
    ),
    computeFileStampAsync(snapFile),
    computeFileStampAsync(jrnFile, { emptyAsZero: true }),
  ]);
  return {
    snapRaw: snapRes.raw,
    jrnRaw: jrnRes.raw,
    snapReadErr: snapRes.err,
    jrnReadErr: jrnRes.err,
    snapMtimeMs: snapMeta.mtimeMs,
    latestMtimeMs: Math.max(snapMeta.mtimeMs, jrnMeta.size > 0 ? jrnMeta.mtimeMs : 0),
    snapStamp: snapMeta.stamp,
    jrnStamp: jrnMeta.stamp,
  };
}

export function parseJournalOps(jrnRaw: string): { ops: MessageOp[]; badTail: boolean; hasLines: boolean } {
  let badTail = false;
  let hasLines = false;
  const lines = jrnRaw.split('\n');
  const ops: MessageOp[] = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    hasLines = true;
    try {
      ops.push(JSON.parse(t) as MessageOp);
    } catch {
      badTail = true;
      break;
    }
  }
  return { ops, badTail, hasLines };
}

/**
 * 唯一共享恢复纯核：解析快照 JSON → 重放 journal → 统一 reconcile。
 * `retainEvidence: false` 供纯只读冷读在需要避免副作用时跳过 `.corrupt-*` 复制；
 * 权威加载（buildLoadedState）传 `retainEvidence: true` 保持完整损坏留证语义。
 */
export function replaySnapshotAndJournal(opts: {
  sessionId: string;
  snapFile: string;
  jrnFile: string;
  snapRaw: string | undefined;
  jrnRaw: string | undefined;
  snapReadErr?: unknown;
  jrnReadErr?: unknown;
  reconcile?: MessageLoadReconcile;
  retainEvidence?: boolean;
}): RecoveryResult {
  const { sessionId, snapFile, jrnFile, snapRaw, jrnRaw, snapReadErr, jrnReadErr, reconcile } = opts;
  const retainEvidence = opts.retainEvidence !== false;
  let messages: UnifiedMessage[] = [];
  let snapshotCorrupt = false;
  let snapshotBytes = 0;

  if (snapReadErr !== undefined) {
    snapshotCorrupt = true;
    log.error('messageStore', 'snapshot corrupt, keep evidence and replay journal', { sessionId }, snapReadErr);
    if (retainEvidence) retainCorruptCopy(snapFile);
  } else if (snapRaw !== undefined) {
    try {
      snapshotBytes = Buffer.byteLength(snapRaw, 'utf8');
      const parsed = JSON.parse(snapRaw) as unknown;
      if (Array.isArray(parsed)) {
        messages = parsed as UnifiedMessage[];
      } else {
        snapshotCorrupt = true;
        log.error('messageStore', 'snapshot non-array json, keep evidence and replay journal', { sessionId });
        if (retainEvidence) retainCorruptCopy(snapFile);
      }
    } catch (err) {
      snapshotCorrupt = true;
      log.error('messageStore', 'snapshot corrupt, keep evidence and replay journal', { sessionId }, err);
      if (retainEvidence) retainCorruptCopy(snapFile);
    }
  }

  let replayedJournal = false;
  let badTail = false;
  let journalBytes = 0;
  if (jrnReadErr !== undefined) {
    log.error('messageStore', 'journal read failed', { sessionId }, jrnReadErr);
  } else if (jrnRaw !== undefined) {
    const parsed = parseJournalOps(jrnRaw);
    badTail = parsed.badTail;
    if (parsed.ops.length > 0) {
      replayedJournal = true;
      journalBytes = Buffer.byteLength(jrnRaw, 'utf8');
      if (snapshotCorrupt) {
        messages = applyOpsTolerant(messages, parsed.ops, (op) => {
          log.warn('messageStore', 'snapshot lost journal anchor; salvaging complete message', {
            sessionId,
            messageId: op.id,
            afterId: op.afterId,
          });
          return 'append';
        });
      } else {
        try {
          messages = applyOps(messages, parsed.ops);
        } catch (err) {
          badTail = true;
          log.error('messageStore', 'journal strict replay failed; keep snapshot only', { sessionId }, err);
        }
      }
    }
    if (badTail) {
      log.warn('messageStore', 'journal has corrupt tail/anchor; evidence retained', { sessionId });
      if (retainEvidence) retainCorruptCopy(jrnFile);
    }
  }

  let reconciled = false;
  if (reconcile) {
    try {
      const next = reconcile(messages, sessionId);
      if (next !== messages) {
        messages = next;
        reconciled = true;
      }
    } catch (err) {
      log.error('messageStore', 'load reconcile failed', { sessionId }, err);
    }
  }

  return { messages, snapshotBytes, journalBytes, snapshotCorrupt, replayedJournal, reconciled, badTail };
}

/** 只认对象数组；倒扫时跳过字符串内的括号，损坏或超预算一律按无候选降级。 */
export function findLastMessageInSnapshot(
  raw: string,
  accept: (message: UnifiedMessage) => boolean,
): UnifiedMessage | undefined {
  const floor = Math.max(0, raw.length - TAIL_SCAN_MAX_BYTES);
  let candidates = 0;
  let end = raw.length - 1;
  while (end >= floor && raw.charCodeAt(end) <= 32) end--;
  if (raw[end] === ']') end--;
  while (end >= floor) {
    while (end >= floor && raw.charCodeAt(end) <= 32) end--;
    if (end < floor || raw[end] === ']') return undefined;
    if (raw[end] !== '}') return undefined;
    let depth = 0;
    let inString = false;
    let start = -1;
    for (let i = end; i >= floor; i--) {
      const ch = raw[i];
      if (ch === '"' && !quoteEscaped(raw, i)) {
        inString = !inString;
        continue;
      }
      if (inString) continue;
      if (ch === '}') depth++;
      else if (ch === '{') {
        depth--;
        if (depth === 0) {
          start = i;
          break;
        }
      }
    }
    if (start < floor || ++candidates > TAIL_SCAN_MAX_MESSAGES) return undefined;
    let message: UnifiedMessage;
    try {
      message = JSON.parse(raw.slice(start, end + 1)) as UnifiedMessage;
    } catch {
      return undefined;
    }
    if (accept(message)) return message;
    end = start - 1;
    while (end >= floor && raw.charCodeAt(end) <= 32) end--;
    if (raw[end] === ',') end--;
  }
  return undefined;
}

export function factsFromMessages(
  messages: readonly UnifiedMessage[],
  accept: (message: UnifiedMessage) => boolean,
): MessageStartupFacts {
  let maxTurnId = 0;
  for (const message of messages) if (message.turnId > maxTurnId) maxTurnId = message.turnId;
  return { hasHistory: messages.length > 0, maxTurnId, message: messages.findLast(accept) };
}

export function maxTurnIdIn(text: string, current: number): number {
  let max = current;
  for (const match of text.matchAll(/"turnId"\s*:\s*(\d+)/g)) {
    const turnId = Number(match[1]);
    if (Number.isSafeInteger(turnId) && turnId <= 10_000_000 && turnId > max) max = turnId;
  }
  return max;
}

export async function scanSnapshotFacts(
  file: string,
  accept: (message: UnifiedMessage) => boolean,
): Promise<MessageStartupFacts> {
  let hasHistory = false;
  let maxTurnId = 0;
  let carry = '';
  let tailLength = 0;
  const tailChunks: string[] = [];
  try {
    for await (const chunk of createReadStream(file, { encoding: 'utf8' })) {
      const piece = String(chunk);
      if (piece.includes('{')) hasHistory = true;
      maxTurnId = maxTurnIdIn(carry + piece, maxTurnId);
      carry = piece.slice(-32);
      tailChunks.push(piece);
      tailLength += piece.length;
      while (tailLength > TAIL_SCAN_MAX_BYTES && tailChunks.length > 1) {
        tailLength -= tailChunks[0]!.length;
        tailChunks.shift();
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { hasHistory: false, maxTurnId: 0 };
    log.warn('messageStore', 'startup snapshot read failed', { file }, err);
    return { hasHistory: true, maxTurnId: 0, degraded: true };
  }
  const tail = tailChunks.join('').slice(-TAIL_SCAN_MAX_BYTES);
  return { hasHistory, maxTurnId, message: findLastMessageInSnapshot(tail, accept) };
}

export async function scanJournalFacts(
  file: string,
  accept: (message: UnifiedMessage) => boolean,
): Promise<MessageStartupFacts & { blockFallback?: boolean; removedIds?: ReadonlySet<string> }> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { hasHistory: false, maxTurnId: 0 };
    log.warn('messageStore', 'startup journal read failed', { file }, err);
    return { hasHistory: true, maxTurnId: 0, degraded: true };
  }
  const lines = raw.split('\n');
  const removedIds = new Set<string>();
  let blockFallback = false;
  let message: UnifiedMessage | undefined;
  for (let i = lines.length - 1, scanned = 0; i >= 0 && scanned < TAIL_SCAN_MAX_MESSAGES; i--, scanned++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    let op: MessageOp;
    try {
      op = JSON.parse(line) as MessageOp;
    } catch {
      break;
    }
    if (op.op === 'remove') {
      removedIds.add(op.id);
      continue;
    }
    if (op.op === 'truncate') {
      blockFallback = true;
      break;
    }
    if (op.op === 'put' && !removedIds.has(op.id) && accept(op.msg)) {
      message = op.msg;
      break;
    }
  }
  return { hasHistory: lines.some((line) => line.trim().length > 0), maxTurnId: maxTurnIdIn(raw, 0), message, blockFallback, removedIds };
}

/**
 * 检查 journal 全部操作是否可安全局部应用到原始快照尾窗 `tailMessages` 上。
 * 遇 `truncate` / 损坏尾 / 锚点落窗外一律返回 null，由调用方回退精确冷读核。
 */
export function tryReplayJournalOnTailWindow(
  tailMessages: readonly UnifiedMessage[],
  isFullStart: boolean,
  ops: readonly MessageOp[],
): UnifiedMessage[] | null {
  if (ops.length === 0) return tailMessages.slice();
  const knownIds = new Set(tailMessages.map((m) => m.id));
  for (const op of ops) {
    if (op.op === 'truncate') return null;
    if (op.op === 'remove') {
      if (!isFullStart && !knownIds.has(op.id)) return null;
      knownIds.delete(op.id);
      continue;
    }
    if (op.op === 'appendText' || op.op === 'patchTool') {
      if (!knownIds.has(op.id)) return null;
      continue;
    }
    if (op.op === 'put') {
      if (op.afterId === null) {
        if (!knownIds.has(op.id) && !isFullStart) return null;
      } else if (!knownIds.has(op.afterId)) {
        return null;
      }
      knownIds.add(op.id);
      continue;
    }
    return null;
  }
  try {
    return applyOps(tailMessages.slice(), [...ops]);
  } catch {
    return null;
  }
}

function countContentTurnsLocal(messages: readonly UnifiedMessage[]): number {
  let turns = 0;
  let hasContent = false;
  for (const m of messages) {
    if (m.kind === 'turn_end') {
      if (hasContent) {
        turns += 1;
        hasContent = false;
      }
    } else {
      hasContent = true;
    }
  }
  if (hasContent) turns += 1;
  return turns;
}

/**
 * 非空 journal 场景下的异步尾部局部读取：小 journal 且不含 truncate/损坏时，
 * 按渐进窗口（512 KiB → 3 MiB → 10 MiB）扫描快照尾段并在尾窗上局部重放 journal + reconcile，
 * 避免动辄数十 MB 的大会话仅因存在少量 journal 就退化为整文件 readFile + JSON.parse。
 * 无法安全局部重放时返回 null，由调用方回退非驻留 `readMessagesColdAsync`。
 */
export async function readRecentTurnsWithJournalAsync(
  snapFile: string,
  jrnFile: string,
  maxTurns: number,
  reconcile?: (messages: UnifiedMessage[]) => UnifiedMessage[],
): Promise<SessionMessagesTailResult | null> {
  const keepTurns = normalizeKeepTurns(maxTurns);
  let jrnRaw: string;
  try {
    const js = await stat(jrnFile);
    if (js.size > MAX_TAIL_JOURNAL_REPLAY_BYTES) return null;
    jrnRaw = await readFile(jrnFile, 'utf8');
  } catch {
    return null;
  }
  const parsedJrn = parseJournalOps(jrnRaw);
  if (parsedJrn.badTail) return null;
  if (parsedJrn.ops.some((op) => op.op === 'truncate')) return null;

  const finalize = (
    base: UnifiedMessage[],
    isFullFile: boolean,
    hasEarlierBeforeBoundary: boolean,
  ): SessionMessagesTailResult | null => {
    const replayed = tryReplayJournalOnTailWindow(base, isFullFile, parsedJrn.ops);
    if (!replayed) return null;
    const unrepairedIds = reconcile
      ? new Set(replayed.filter((m) => m.kind === 'turn_end' && !m.usageRepaired).map((m) => m.id))
      : undefined;
    const reconciled = reconcile ? reconcile(replayed) : replayed;
    if (
      !isFullFile &&
      reconcile &&
      hasEarlierBeforeBoundary &&
      (countContentTurnsLocal(reconciled) < keepTurns ||
        reconciled.some((m) => m.kind === 'turn_end' && Boolean(m.usageRepaired) && unrepairedIds!.has(m.id)))
    ) {
      return null;
    }
    const sliced = sliceRecentTurns(reconciled, keepTurns);
    if (isFullFile) {
      return {
        messages: projectMessagesForDesktop(sliced.messages),
        omittedTurns: sliced.omittedTurns,
        hasEarlier: sliced.omittedTurns > 0,
        complete: sliced.omittedCount === 0,
      };
    }
    return {
      messages: projectMessagesForDesktop(sliced.messages),
      omittedTurns: null,
      hasEarlier: hasEarlierBeforeBoundary || sliced.omittedTurns > 0,
      complete: false,
    };
  };

  let fh: Awaited<ReturnType<typeof open>>;
  try {
    fh = await open(snapFile, 'r');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return finalize([], true, false);
    return null;
  }
  try {
    const { size } = await fh.stat();
    if (size <= 0) return finalize([], true, false);
    const readRange = async (offset: number, length: number, midFile: boolean): Promise<string> => {
      const buf = Buffer.allocUnsafe(length);
      let total = 0;
      while (total < length) {
        const { bytesRead } = await fh.read(buf, total, length - total, offset + total);
        if (bytesRead <= 0) break;
        total += bytesRead;
      }
      let start = 0;
      if (midFile) {
        while (start < total && start < 4 && (buf[start]! & 0xc0) === 0x80) start += 1;
      }
      const text = buf.toString('utf8', start, total);
      return !midFile && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    };
    if (size <= TAIL_DIRECT_READ_BYTES) {
      const raw = await readRange(0, size, false);
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return null;
      }
      return Array.isArray(parsed) ? finalize(parsed as UnifiedMessage[], true, false) : null;
    }
    for (const windowBytes of TAIL_READ_WINDOWS) {
      const readLen = Math.min(size, windowBytes);
      const offset = size - readLen;
      const isFullFile = offset === 0;
      const raw = await readRange(offset, readLen, !isFullFile);
      if (isFullFile) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          return null;
        }
        return Array.isArray(parsed) ? finalize(parsed as UnifiedMessage[], true, false) : null;
      }
      const outcome = scanTailMessagesFromSnapshotText(raw, keepTurns);
      if (outcome.status === 'invalid') return null;
      if (outcome.status === 'reached-start') return finalize(outcome.messages, true, false);
      if (outcome.status === 'satisfied') {
        if (
          outcome.hasEarlierBeforeBoundary &&
          (await snapshotPrefixMayHaveApprovalAsync(fh, size, offset, raw, outcome.prefixEndCharIndex))
        ) {
          return null;
        }
        const res = finalize(outcome.messages, false, outcome.hasEarlierBeforeBoundary);
        if (res) return res;
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    await fh.close().catch(() => undefined);
  }
}

/**
 * 反向有界扫描无 journal 大快照的尾部消息（供 `session.digests` 等冷投影使用）。
 * 只有当 `isSatisfied(reversedNewestFirst)` 返回 true 或完整抵达数组开头 `[` 时才返回正序消息切片；
 * 一旦超出字节/条数硬预算或遇到格式损坏，一律返回 `null` 由调用方回退精确冷读核（绝不误报空 plan）。
 */
export async function scanSnapshotTailSatisfying(
  file: string,
  isSatisfied: (reversed: readonly UnifiedMessage[], sawUser: boolean) => boolean,
  opts?: { maxBytes?: number; maxMessages?: number },
): Promise<{ messages: UnifiedMessage[]; reachedStart: boolean } | null> {
  const maxBytes = opts?.maxBytes ?? TAIL_SCAN_MAX_BYTES;
  const maxMessages = opts?.maxMessages ?? 1024;
  let fh: Awaited<ReturnType<typeof open>>;
  try {
    fh = await open(file, 'r');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { messages: [], reachedStart: true };
    return null;
  }
  try {
    const { size } = await fh.stat();
    if (size <= 0) return { messages: [], reachedStart: true };
    const readLen = Math.min(size, maxBytes);
    const offset = size - readLen;
    const isFull = offset === 0;
    const buf = Buffer.allocUnsafe(readLen);
    let totalRead = 0;
    while (totalRead < readLen) {
      const { bytesRead } = await fh.read(buf, totalRead, readLen - totalRead, offset + totalRead);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }
    let startByte = 0;
    if (!isFull) {
      while (startByte < totalRead && startByte < 4 && (buf[startByte]! & 0xc0) === 0x80) startByte += 1;
    }
    const raw = buf.toString('utf8', startByte, totalRead);
    let end = raw.length - 1;
    while (end >= 0 && raw.charCodeAt(end) <= 32) end -= 1;
    if (end < 0 || raw[end] !== ']') return null;
    end -= 1;
    while (end >= 0 && raw.charCodeAt(end) <= 32) end -= 1;
    if (end < 0) return null;
    if (raw[end] === '[') return { messages: [], reachedStart: true };

    const reversed: UnifiedMessage[] = [];
    let sawUser = false;
    while (end >= 0 && reversed.length < maxMessages) {
      while (end >= 0 && raw.charCodeAt(end) <= 32) end -= 1;
      if (end < 0) return null;
      if (raw[end] === '[') return { messages: reversed.reverse(), reachedStart: true };
      if (raw[end] !== '}') return null;
      let depth = 0;
      let inString = false;
      let start = -1;
      for (let i = end; i >= 0; i -= 1) {
        const ch = raw[i];
        if (ch === '"' && !quoteEscaped(raw, i)) {
          inString = !inString;
          continue;
        }
        if (inString) continue;
        if (ch === '}') depth += 1;
        else if (ch === '{') {
          depth -= 1;
          if (depth === 0) {
            start = i;
            break;
          }
        }
      }
      if (start < 0) return null;
      let msg: UnifiedMessage;
      try {
        msg = JSON.parse(raw.slice(start, end + 1)) as UnifiedMessage;
      } catch {
        return null;
      }
      if (!msg || typeof msg !== 'object' || typeof msg.kind !== 'string') return null;
      reversed.push(msg);
      if (msg.kind === 'user') sawUser = true;
      if (isSatisfied(reversed, sawUser)) return { messages: reversed.reverse(), reachedStart: false };
      end = start - 1;
      while (end >= 0 && raw.charCodeAt(end) <= 32) end -= 1;
      if (end < 0) return null;
      if (raw[end] === ',') {
        end -= 1;
        continue;
      }
      if (raw[end] === '[') return { messages: reversed.reverse(), reachedStart: true };
      return null;
    }
    return null;
  } catch {
    return null;
  } finally {
    await fh.close().catch(() => undefined);
  }
}
