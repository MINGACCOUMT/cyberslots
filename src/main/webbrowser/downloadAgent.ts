/**
 * 内置浏览器下载的 Agent 只读投影与落盘校验。
 *
 * 不持有第二份下载状态：归属、进度与终态全部读 WebDownloadStore。绝对路径只在
 * 本模块内部用于 lstat/realpath/open，公开结果只含脱敏 URL、主机名与文件摘要。
 */
import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import type { WebDownloadState } from '@shared/webBrowser';
import { redactUrlForTool } from '../util/urlRedact';
import type { DownloadRecord, WebDownloadStore } from './downloadStore';

export interface AgentDownloadSnapshotItem {
  id: string;
  name: string;
  state: WebDownloadState;
  receivedBytes: number;
  totalBytes: number;
  startedAt: number;
  endedAt?: number;
  /** completed 且当前落盘目标是根目录内的普通文件。 */
  landed: boolean;
  sizeBytes?: number;
  /** 仅 completed 且安全落盘时给出：实际大小是否等于完成记录 receivedBytes。 */
  sizeMatch?: boolean;
  redactedUrl: string;
  host: string;
}

export type AgentDownloadVerifyFailureReason =
  | 'not-found'
  | 'not-completed'
  | 'missing-file'
  | 'not-regular-file'
  | 'outside-download-root'
  | 'file-changed'
  | 'read-failed';

export type AgentDownloadVerifyResult =
  | {
      ok: true;
      id: string;
      sizeBytes: number;
      sha256: string;
      sizeMatch: boolean;
    }
  | {
      ok: false;
      id: string;
      reason: AgentDownloadVerifyFailureReason;
      state?: WebDownloadState;
    };

interface AgentDownloadReaderEnv {
  store: WebDownloadStore;
  resolveGroupSessionId: (sessionId: string) => string;
  downloadDir: () => string;
}

type FileInspection =
  | { ok: true; realPath: string; stat: Stats }
  | { ok: false; reason: 'missing-file' | 'not-regular-file' | 'outside-download-root' };

const READ_ONLY_NOFOLLOW = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);

function isInsideRoot(rootReal: string, targetReal: string): boolean {
  const rel = relative(rootReal, targetReal);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function inspectRegularFile(savePath: string, downloadRoot: string): Promise<FileInspection> {
  let rootReal: string;
  let targetReal: string;
  try {
    rootReal = await realpath(downloadRoot);
    targetReal = await realpath(savePath);
  } catch {
    return { ok: false, reason: 'missing-file' };
  }
  // 先解析再 lstat：指向根外的 symlink 明确归路径逃逸，根内 symlink 仍因非普通文件拒绝。
  if (!isInsideRoot(rootReal, targetReal)) return { ok: false, reason: 'outside-download-root' };
  try {
    const stat = await lstat(savePath);
    if (!stat.isFile()) return { ok: false, reason: 'not-regular-file' };
    return { ok: true, realPath: targetReal, stat };
  } catch {
    return { ok: false, reason: 'missing-file' };
  }
}

function sameIdentity(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

export class WebAgentDownloadReader {
  constructor(private readonly env: AgentDownloadReaderEnv) {}

  private ownedRecord(ownerSessionId: string, id: string): DownloadRecord | undefined {
    const rec = this.env.store.get(id);
    if (!rec || rec.agentOwnerSessionId !== ownerSessionId) return undefined;
    if (rec.sessionId !== this.env.resolveGroupSessionId(ownerSessionId)) return undefined;
    return rec;
  }

  private ownedRecords(ownerSessionId: string): DownloadRecord[] {
    const groupSessionId = this.env.resolveGroupSessionId(ownerSessionId);
    return this.env.store
      .list(groupSessionId)
      .filter((rec) => rec.agentOwnerSessionId === ownerSessionId);
  }

  async snapshot(ownerSessionId: string): Promise<AgentDownloadSnapshotItem[]> {
    return Promise.all(this.ownedRecords(ownerSessionId).map(async (rec): Promise<AgentDownloadSnapshotItem> => {
      const base = {
        id: rec.id,
        name: rec.filename,
        state: rec.state,
        receivedBytes: rec.receivedBytes,
        totalBytes: rec.totalBytes,
        startedAt: rec.startedAt,
        ...(rec.endedAt !== undefined ? { endedAt: rec.endedAt } : {}),
        redactedUrl: redactUrlForTool(rec.url),
        host: rec.host,
      };
      // 在途、取消与中断都不可视为已落盘；即使留有部分文件也不采大小、不暗示可校验。
      if (rec.state !== 'completed') return { ...base, landed: false };
      const inspected = await inspectRegularFile(rec.savePath, this.env.downloadDir());
      if (!inspected.ok) return { ...base, landed: false };
      return {
        ...base,
        landed: true,
        sizeBytes: inspected.stat.size,
        sizeMatch: inspected.stat.size === rec.receivedBytes,
      };
    }));
  }

  async verify(ownerSessionId: string, id: string): Promise<AgentDownloadVerifyResult> {
    const rec = this.ownedRecord(ownerSessionId, id);
    // 未知 id 与其他会话/用户页签的 id 同形拒绝，避免把下载记录存在性变成跨会话探针。
    if (!rec) return { ok: false, id, reason: 'not-found' };
    if (rec.state !== 'completed') {
      return { ok: false, id, reason: 'not-completed', state: rec.state };
    }
    const inspected = await inspectRegularFile(rec.savePath, this.env.downloadDir());
    if (!inspected.ok) return { ok: false, id, reason: inspected.reason };

    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      // realpath/lstat 到 open 之间可能换文件：O_NOFOLLOW + fstat 身份复核后再从同一 fd 流式读。
      handle = await open(inspected.realPath, READ_ONLY_NOFOLLOW);
      const before = await handle.stat();
      if (!before.isFile()) return { ok: false, id, reason: 'not-regular-file' };
      if (!sameIdentity(before, inspected.stat)) return { ok: false, id, reason: 'file-changed' };

      const hash = createHash('sha256');
      let sizeBytes = 0;
      const stream = handle.createReadStream({ autoClose: false });
      for await (const chunk of stream) {
        const bytes = chunk as Buffer;
        sizeBytes += bytes.length;
        hash.update(bytes);
      }
      const after = await handle.stat();
      if (
        sizeBytes !== before.size
        || after.size !== before.size
        || after.mtimeMs !== before.mtimeMs
        || after.ctimeMs !== before.ctimeMs
      ) {
        return { ok: false, id, reason: 'file-changed' };
      }
      return {
        ok: true,
        id,
        sizeBytes,
        sha256: hash.digest('hex'),
        sizeMatch: sizeBytes === rec.receivedBytes,
      };
    } catch {
      return { ok: false, id, reason: 'read-failed' };
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }
}
