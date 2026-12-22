import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WebDownloadState } from '@shared/webBrowser';
import { WebAgentDownloadReader } from './downloadAgent';
import { WebDownloadStore, type DownloadRecord } from './downloadStore';
import { WebDownloadHost } from './webDownloadHost';
import type { WebGroup, WebTab } from './webBrowserTypes';

const electronTest = vi.hoisted(() => ({ downloadsPath: '' }));

vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => electronTest.downloadsPath) },
  shell: {
    openPath: vi.fn(async () => ''),
    showItemInFolder: vi.fn(),
  },
}));

vi.mock('../log/logger', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

let workspace = '';
let downloadsPath = '';
let downloadRoot = '';

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'cs-agent-download-'));
  downloadsPath = join(workspace, 'Downloads');
  downloadRoot = join(downloadsPath, 'CyberSlots');
  electronTest.downloadsPath = downloadsPath;
  await mkdir(downloadRoot, { recursive: true });
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
});

function readerFor(store: WebDownloadStore): WebAgentDownloadReader {
  return new WebAgentDownloadReader({
    store,
    downloadDir: () => downloadRoot,
    resolveGroupSessionId: (sessionId) => sessionId.startsWith('child-') ? 'host' : sessionId,
  });
}

function seed(
  store: WebDownloadStore,
  opts: {
    name: string;
    savePath: string;
    receivedBytes: number;
    groupSessionId?: string;
    agentOwnerSessionId?: string;
    state?: WebDownloadState;
    url?: string;
  },
): DownloadRecord {
  const rec = store.add({
    sessionId: opts.groupSessionId ?? 'host',
    filename: opts.name,
    host: 'example.com',
    url: opts.url ?? `https://example.com/${opts.name}`,
    savePath: opts.savePath,
    totalBytes: opts.receivedBytes,
    wcId: 42,
    startedAt: 1000,
    ...(opts.agentOwnerSessionId ? { agentOwnerSessionId: opts.agentOwnerSessionId } : {}),
  });
  store.patch(rec.id, { receivedBytes: opts.receivedBytes });
  const state = opts.state ?? 'completed';
  if (state === 'completed' || state === 'cancelled' || state === 'interrupted') {
    store.finish(rec.id, state, 2000);
  } else if (state === 'paused') {
    store.patch(rec.id, { state });
  }
  return store.get(rec.id)!;
}

class FakeDownloadItem extends EventEmitter {
  savePath = '';
  receivedBytes = 0;

  constructor(private readonly filename: string, private readonly url: string) {
    super();
  }

  getFilename(): string { return this.filename; }
  getURL(): string { return this.url; }
  getTotalBytes(): number { return this.receivedBytes; }
  getReceivedBytes(): number { return this.receivedBytes; }
  setSavePath(path: string): void { this.savePath = path; }
  getState(): string { return 'progressing'; }
  isPaused(): boolean { return false; }
  canResume(): boolean { return false; }
}

function downloadHostFixture(): {
  host: WebDownloadHost;
  item: FakeDownloadItem;
  wc: Electron.WebContents;
} {
  const wc = { id: 42, isDestroyed: () => false } as Electron.WebContents;
  const tab = {
    id: 'tab-child-a',
    owner: 'agent',
    sessionId: 'child-a',
    recording: false,
    recordPaused: false,
    recordSignals: [],
    view: { webContents: wc },
  } as unknown as WebTab;
  const group = {
    sessionId: 'host',
    tabs: [tab],
    popupGuests: new Set(),
    popup: null,
  } as unknown as WebGroup;
  const host = new WebDownloadHost({
    groups: new Map([['host', group]]),
    activeTab: () => tab,
    send: () => undefined,
    pushState: () => undefined,
    findTabByWc: (id) => id === wc.id ? { g: group, tab } : null,
    resolveGroupSessionId: (sessionId) => sessionId.startsWith('child-') ? 'host' : sessionId,
  });
  return {
    host,
    item: new FakeDownloadItem(
      'report.txt',
      'https://alice:pw@example.com/report.txt?token=supersecret&ok=1#private',
    ),
    wc,
  };
}

describe('WebDownloadHost Agent 归属接线', () => {
  it('派生 agent 页签完成后可投影并流式校验，UI 快照口径不变', async () => {
    const { host, item, wc } = downloadHostFixture();
    host.trackDownload(item as unknown as Electron.DownloadItem, wc);
    const payload = Buffer.from('downloaded payload\n');
    await writeFile(item.savePath, payload);
    item.receivedBytes = payload.length;
    item.emit('updated');
    item.emit('done', {}, 'completed');

    const snapshot = await host.agentDownloadSnapshot('child-a');
    expect(snapshot).toHaveLength(1);
    const projected = snapshot[0]!;
    expect(projected).toMatchObject({
      name: 'report.txt',
      state: 'completed',
      receivedBytes: payload.length,
      totalBytes: payload.length,
      landed: true,
      sizeBytes: payload.length,
      sizeMatch: true,
      host: 'example.com',
    });
    expect(projected.redactedUrl).toContain('token=***');
    expect(projected.redactedUrl).toContain('ok=1');
    expect(projected.redactedUrl).not.toContain('supersecret');
    expect(projected.redactedUrl).not.toContain('alice');
    expect(projected.redactedUrl).not.toContain('private');
    for (const key of ['savePath', 'wcId', 'agentOwnerSessionId']) {
      expect(projected).not.toHaveProperty(key);
    }

    await expect(host.agentDownloadVerify('child-a', projected.id)).resolves.toEqual({
      ok: true,
      id: projected.id,
      sizeBytes: payload.length,
      sha256: createHash('sha256').update(payload).digest('hex'),
      sizeMatch: true,
    });
    await expect(host.agentDownloadSnapshot('child-b')).resolves.toEqual([]);
    await expect(host.agentDownloadSnapshot('host')).resolves.toEqual([]);

    // 契约 197 的既有 UI 投影仍按宿主组列记录，字段形态也未混入 Agent 内部归属。
    const ui = host.downloadSnapshot('host');
    expect(ui).toHaveLength(1);
    expect(ui[0]).toMatchObject({ id: projected.id, filename: 'report.txt', state: 'completed' });
    expect(ui[0]).not.toHaveProperty('agentOwnerSessionId');
    host.clearAll();
  });
});

describe('WebAgentDownloadReader 落盘校验', () => {
  it('完成文件被替换且大小不符时返回实际大小与 hash，并标 sizeMatch=false', async () => {
    const store = new WebDownloadStore();
    const file = join(downloadRoot, 'replace.bin');
    await writeFile(file, 'old');
    const rec = seed(store, {
      name: 'replace.bin', savePath: file, receivedBytes: 3, agentOwnerSessionId: 'child-a',
    });
    const replacement = Buffer.from('replacement-with-new-length');
    await writeFile(file, replacement);
    const reader = readerFor(store);

    await expect(reader.snapshot('child-a')).resolves.toMatchObject([{
      id: rec.id, landed: true, sizeBytes: replacement.length, sizeMatch: false,
    }]);
    await expect(reader.verify('child-a', rec.id)).resolves.toEqual({
      ok: true,
      id: rec.id,
      sizeBytes: replacement.length,
      sha256: createHash('sha256').update(replacement).digest('hex'),
      sizeMatch: false,
    });
  });

  it('拒绝根外路径与根内 symlink 逃逸，不返回外部文件大小或 hash', async () => {
    const store = new WebDownloadStore();
    const outside = join(workspace, 'outside.txt');
    await writeFile(outside, 'outside-secret');
    const direct = seed(store, {
      name: 'direct.txt', savePath: outside, receivedBytes: 14, agentOwnerSessionId: 'child-a',
    });
    const link = join(downloadRoot, 'escape.txt');
    await symlink(outside, link, 'file');
    const viaLink = seed(store, {
      name: 'escape.txt', savePath: link, receivedBytes: 14, agentOwnerSessionId: 'child-a',
    });
    const reader = readerFor(store);

    const snapshot = await reader.snapshot('child-a');
    expect(snapshot).toHaveLength(2);
    for (const item of snapshot) {
      expect(item.landed).toBe(false);
      expect(item).not.toHaveProperty('sizeBytes');
      expect(item).not.toHaveProperty('sizeMatch');
    }
    for (const id of [direct.id, viaLink.id]) {
      const result = await reader.verify('child-a', id);
      expect(result).toMatchObject({ ok: false, id, reason: 'outside-download-root' });
      expect(result).not.toHaveProperty('sha256');
    }
  });

  it('缺失文件与目录均明确拒绝；根内 symlink 即使不逃逸也不是普通文件', async () => {
    const store = new WebDownloadStore();
    const missing = seed(store, {
      name: 'missing.txt', savePath: join(downloadRoot, 'missing.txt'), receivedBytes: 0,
      agentOwnerSessionId: 'child-a',
    });
    const directory = seed(store, {
      name: 'folder', savePath: downloadRoot, receivedBytes: 0, agentOwnerSessionId: 'child-a',
    });
    const target = join(downloadRoot, 'target.txt');
    await writeFile(target, 'ok');
    const link = join(downloadRoot, 'inside-link.txt');
    await symlink(target, link, 'file');
    const insideLink = seed(store, {
      name: 'inside-link.txt', savePath: link, receivedBytes: 2, agentOwnerSessionId: 'child-a',
    });
    const reader = readerFor(store);

    await expect(reader.verify('child-a', missing.id)).resolves.toMatchObject({
      ok: false, reason: 'missing-file',
    });
    await expect(reader.verify('child-a', directory.id)).resolves.toMatchObject({
      ok: false, reason: 'not-regular-file',
    });
    await expect(reader.verify('child-a', insideLink.id)).resolves.toMatchObject({
      ok: false, reason: 'not-regular-file',
    });
  });

  it.each<WebDownloadState>(['progressing', 'paused', 'cancelled', 'interrupted'])(
    '%s 明确不可校验，不为部分文件造 hash',
    async (state) => {
      const store = new WebDownloadStore();
      const file = join(downloadRoot, `${state}.part`);
      await writeFile(file, 'partial');
      const rec = seed(store, {
        name: `${state}.part`, savePath: file, receivedBytes: 7,
        agentOwnerSessionId: 'child-a', state,
      });
      const reader = readerFor(store);

      await expect(reader.snapshot('child-a')).resolves.toMatchObject([{
        id: rec.id, state, landed: false,
      }]);
      const result = await reader.verify('child-a', rec.id);
      expect(result).toMatchObject({ ok: false, reason: 'not-completed', state });
      expect(result).not.toHaveProperty('sha256');
    },
  );
});

describe('WebAgentDownloadReader 会话隔离', () => {
  it('派生 xagent 只按 ownerSessionId 隔离，父会话与其他 owner 均不可见', async () => {
    const store = new WebDownloadStore();
    const mineFile = join(downloadRoot, 'mine.txt');
    const otherFile = join(downloadRoot, 'other.txt');
    const parentFile = join(downloadRoot, 'parent.txt');
    await Promise.all([writeFile(mineFile, 'mine'), writeFile(otherFile, 'other'), writeFile(parentFile, 'parent')]);
    const mine = seed(store, {
      name: 'mine.txt', savePath: mineFile, receivedBytes: 4, agentOwnerSessionId: 'child-a',
    });
    const other = seed(store, {
      name: 'other.txt', savePath: otherFile, receivedBytes: 5, agentOwnerSessionId: 'child-b',
    });
    seed(store, {
      name: 'parent.txt', savePath: parentFile, receivedBytes: 6, agentOwnerSessionId: 'host',
    });
    const reader = readerFor(store);

    await expect(reader.snapshot('child-a')).resolves.toMatchObject([{ id: mine.id }]);
    await expect(reader.snapshot('child-b')).resolves.toMatchObject([{ id: other.id }]);
    await expect(reader.verify('child-a', other.id)).resolves.toMatchObject({
      ok: false, reason: 'not-found',
    });
    const parentItems = await reader.snapshot('host');
    expect(parentItems.map((item) => item.id)).not.toContain(mine.id);
    expect(parentItems.map((item) => item.id)).not.toContain(other.id);
  });

  it('共享 user 页与其他宿主会话的下载不可见，跨会话 id 同形拒绝', async () => {
    const store = new WebDownloadStore();
    const user = seed(store, {
      name: 'user.txt', savePath: join(downloadRoot, 'user.txt'), receivedBytes: 0,
      groupSessionId: 'host', // 无 agentOwnerSessionId：user 页签绝不靠 sessionId 猜测归属。
    });
    const otherGroup = seed(store, {
      name: 'other-group.txt', savePath: join(downloadRoot, 'other-group.txt'), receivedBytes: 0,
      groupSessionId: 'other-host', agentOwnerSessionId: 'child-a',
    });
    const reader = readerFor(store);

    await expect(reader.snapshot('child-a')).resolves.toEqual([]);
    for (const id of [user.id, otherGroup.id, 'dl-unknown']) {
      const result = await reader.verify('child-a', id);
      expect(result).toMatchObject({ ok: false, id, reason: 'not-found' });
      expect(result).not.toHaveProperty('sha256');
    }
  });
});
