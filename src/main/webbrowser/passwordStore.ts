/**
 * passwordStore — 内置浏览器密码管理器（V2）主进程半边。
 *
 * 链路：web view preload 捕获登录表单（webPasswordCapture）→ 本模块查库
 * （同 origin+username 同密码 = 静默刷新 lastUsed；否则挂起 pending 并推送
 * webPasswordSaveAsk 给渲染层确认框）→ 渲染层答复（webPasswordSaveAnswer）
 * 落库 / 进黑名单 / 丢弃。自动填充反向：preload 查 webPasswordFill →
 * 本模块取该 origin lastUsed 最新条目解密回传。
 *
 * 安全红线（全模块最高约束）：
 *  - 密码明文只在 ① 捕获上报入口 ② 确认保存后的加密前 ③ 填充回传 三处
 *    短暂存在；永不进日志（本文件任何 log 调用不得携带密码/username 之外
 *    更不得携带密码本体）、永不进调试捕获/批注附件、永不经任何 agent
 *    消息通道（agent 侧没有任何读取凭据的 IPC）。
 *  - 落盘只存 safeStorage.encryptString 后的 base64（webPasswords.json）；
 *    safeStorage.isEncryptionAvailable() 为假时整功能禁用（available=false，
 *    设置页展示不可用说明），捕获/填充全部短路。
 *  - 凭据按 origin 全局（Chrome 风格），不随 partition 分桶。
 */

import { app, safeStorage } from 'electron';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { IPC } from '@shared/ipc';
import type { WebPasswordCapture, WebPasswordEntry, WebPasswordSaveAsk, WebPasswordSaveDecision, WebPasswordSaveResult, WebPasswordSnapshot } from '@shared/webBrowser';
import { log } from '../log/logger';
import { reportPersistError, writeJsonAtomicSync } from '../util/atomicFile';
import { readJsonFile } from '../util/jsonFile';

/** 落盘条目：encPassword = safeStorage.encryptString(明文) 的 base64。 */
interface StoredEntry {
  id: string;
  origin: string;
  username: string;
  encPassword: string;
  lastUsed: number;
  useCount: number;
}

interface StoreFile {
  entries: StoredEntry[];
  /** 「永不保存此站」黑名单（origin 级；不再弹保存确认，已存凭据仍可填充）。 */
  blacklist: string[];
}

/** 挂起中的保存确认（密码明文只活在这里，答复/超时即清）。 */
interface PendingSave {
  requestId: string;
  origin: string;
  username: string;
  password: string;
  sessionId?: string;
  timer: ReturnType<typeof setTimeout>;
}

/** 确认框挂起超时（用户不理会 = 丢弃，明文不留内存）。 */
const PENDING_TTL_MS = 5 * 60 * 1000;

export class WebPasswordStore {
  private cache: StoreFile | null = null;
  private pending: PendingSave | null = null;
  private writeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private opts: {
      /** 主窗推送通道（WebBrowserService.send 透传）。 */
      send: (channel: string, payload: unknown) => void;
      /** 宿主精确路由发送器（传入后负责 Dock/弹出窗分流及双端清屏）。 */
      sendAsk?: (ask: WebPasswordSaveAsk | null, sessionId?: string) => void;
      /** 功能总开关（settings.browser.passwordManager）。 */
      enabled: () => boolean;
    },
  ) {}

  /** safeStorage 不可用（Linux 无 keyring 等）= 整功能禁用。 */
  available(): boolean {
    try {
      return safeStorage.isEncryptionAvailable();
    } catch {
      return false;
    }
  }

  private file(): string {
    return join(app.getPath('userData'), 'webPasswords.json');
  }

  private load(): StoreFile {
    if (this.cache) return this.cache;
    const data: StoreFile = { entries: [], blacklist: [] };
    // 文件损坏不致命：空库起步；损坏留证（.corrupt-<时间戳>）由 readJsonFile 负责，
    // 不再依赖「原文件留盘不删，用户可手动抢救」这种人肉兜底。
    const raw = readJsonFile(this.file(), 'web.password') as Partial<StoreFile> | undefined;
    if (raw && Array.isArray(raw.entries)) {
      data.entries = raw.entries.filter(
        (e): e is StoredEntry =>
          !!e && typeof e.id === 'string' && typeof e.origin === 'string' &&
          typeof e.username === 'string' && typeof e.encPassword === 'string' &&
          typeof e.lastUsed === 'number' && typeof e.useCount === 'number',
      );
    }
    if (raw && Array.isArray(raw.blacklist)) {
      data.blacklist = raw.blacklist.filter((o): o is string => typeof o === 'string' && !!o);
    }
    this.cache = data;
    return data;
  }

  private writeNow(): boolean {
    if (this.writeTimer) {
      clearTimeout(this.writeTimer);
      this.writeTimer = null;
    }
    try {
      mkdirSync(app.getPath('userData'), { recursive: true });
      writeJsonAtomicSync(this.file(), this.cache ?? { entries: [], blacklist: [] });
      return true;
    } catch (err) {
      reportPersistError('web.password', this.file(), err);
      return false;
    }
  }

  private flushWrite(): void {
    if (!this.writeTimer) return;
    this.writeNow();
  }

  /** 防抖落盘（与 urlPool 同款：短时间密集捕获/填充合并写）。 */
  private persist(): void {
    if (this.writeTimer) clearTimeout(this.writeTimer);
    this.writeTimer = setTimeout(() => {
      this.flushWrite();
    }, 800);
  }

  private decrypt(entry: StoredEntry): string | null {
    try {
      return safeStorage.decryptString(Buffer.from(entry.encPassword, 'base64'));
    } catch {
      return null; // 条目损坏/换机解密失败：按无凭据处理
    }
  }

  private emitAsk(ask: WebPasswordSaveAsk | null, sessionId?: string): void {
    if (this.opts.sendAsk) this.opts.sendAsk(ask, sessionId);
    else if (ask !== null) this.opts.send(IPC.webPasswordSaveAsk, ask);
  }

  /** 丢弃挂起中的确认（新捕获顶替 / 答复 / 超时 / cancelForSession 共用）。 */
  private dropPending(notifyClear = false): void {
    const prev = this.pending;
    if (prev) clearTimeout(prev.timer);
    this.pending = null;
    if (notifyClear && prev) this.emitAsk(null, prev.sessionId);
  }

  /** 查询待决保存请求归属的 sessionId（供 IPC 发送方身份鉴权；空串/不匹配一概拒绝）。 */
  pendingSessionId(requestId?: string): string | undefined {
    const p = this.pending;
    if (!p || !requestId || p.requestId !== requestId) return undefined;
    return p.sessionId;
  }

  /** 会话组销毁或关闭时清理该会话挂起的明文保存请求并清屏。 */
  cancelForSession(sessionId: string): void {
    if (this.pending?.sessionId === sessionId) this.dropPending(true);
  }

  /** 弹出/回嵌迁移同一 requestId 的待决保存提示（密码明文留在主进程，零拷贝重派到新宿主）。 */
  migrateSession(sessionId: string): void {
    const p = this.pending;
    if (!p || p.sessionId !== sessionId) return;
    const ask: WebPasswordSaveAsk = {
      requestId: p.requestId,
      origin: p.origin,
      username: p.username,
      sessionId,
    };
    this.emitAsk(ask, sessionId);
  }

  // ---------- 捕获（web view preload 上报） ----------

  /**
   * 页面登录行为捕获。同 origin+username 且密码相同 = 静默刷新 lastUsed 不打扰；
   * 黑名单站点 / 开关关闭 / safeStorage 不可用 = 直接丢弃；其余挂起确认框。
   */
  capture(raw: WebPasswordCapture, sessionId?: string): void {
    if (!this.opts.enabled() || !this.available()) return;
    const origin = String(raw?.origin ?? '');
    const username = String(raw?.username ?? '');
    const password = String(raw?.password ?? '');
    if (!/^https?:\/\//.test(origin) || !password) return;
    const data = this.load();
    if (data.blacklist.includes(origin)) return;
    const existing = data.entries.find((e) => e.origin === origin && e.username === username);
    if (existing && this.decrypt(existing) === password) {
      // 静默更新（同凭据重复登录 = 又一次使用）
      existing.lastUsed = Date.now();
      existing.useCount += 1;
      this.persist();
      return;
    }
    // 新捕获顶替旧挂起（用户注意力已在新登录上；旧明文即刻丢弃并清除旧框）
    this.dropPending(true);
    const requestId = `pw-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    this.pending = {
      requestId, origin, username, password, sessionId,
      timer: setTimeout(() => this.dropPending(true), PENDING_TTL_MS),
    };
    const ask: WebPasswordSaveAsk = {
      requestId, origin, username,
      ...(sessionId ? { sessionId } : {}),
    };
    this.emitAsk(ask, sessionId);
    // 红线：日志只带 origin，绝不带 username/password
    log.info('web.password', 'save confirmation asked', { origin });
  }

  /** 渲染层答复：save = 加密落库；never = origin 进黑名单；cancel = 丢弃（先校验+加密+落盘再清挂起，失败透传结构化错误）。 */
  answer(requestId: string, decision: WebPasswordSaveDecision): WebPasswordSaveResult {
    const p = this.pending;
    if (!p || p.requestId !== requestId) return { ok: false, error: 'missing' };
    if (decision === 'cancel') {
      this.dropPending(true);
      return { ok: true };
    }
    if (!this.opts.enabled()) {
      this.dropPending(true);
      return { ok: false, error: 'disabled' };
    }
    const data = this.load();
    if (decision === 'never') {
      const existed = data.blacklist.includes(p.origin);
      if (!existed) data.blacklist.push(p.origin);
      if (!this.writeNow()) {
        if (!existed) data.blacklist = data.blacklist.filter((o) => o !== p.origin);
        return { ok: false, error: 'persist-failed' };
      }
      this.dropPending(true);
      log.info('web.password', 'origin blacklisted', { origin: p.origin });
      return { ok: true };
    }
    if (decision !== 'save') return { ok: false, error: 'missing' };
    if (!this.available()) {
      this.dropPending(true);
      return { ok: false, error: 'unavailable' };
    }
    let encPassword: string;
    try {
      encPassword = safeStorage.encryptString(p.password).toString('base64');
    } catch (err) {
      log.warn('web.password', 'encryptString failed, pending retained', { origin: p.origin }, err);
      return { ok: false, error: 'encrypt-failed' };
    }
    const prevEntries = data.entries.map((e) => ({ ...e }));
    const existing = data.entries.find((e) => e.origin === p.origin && e.username === p.username);
    if (existing) {
      // 同 origin+username 改密码：覆盖更新
      existing.encPassword = encPassword;
      existing.lastUsed = Date.now();
      existing.useCount += 1;
    } else {
      data.entries.push({
        id: `pw-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        origin: p.origin,
        username: p.username,
        encPassword,
        lastUsed: Date.now(),
        useCount: 1,
      });
    }
    if (!this.writeNow()) {
      data.entries = prevEntries;
      return { ok: false, error: 'persist-failed' };
    }
    this.dropPending(true);
    log.info('web.password', 'entry saved', { origin: p.origin });
    return { ok: true };
  }

  // ---------- 自动填充（web view preload 查询） ----------

  /** 取该 origin lastUsed 最新凭据解密回传（填充即计一次使用）。无/不可用/失败 = null。 */
  fill(origin: string): { username: string; password: string } | null {
    if (!this.opts.enabled() || !this.available()) return null;
    const data = this.load();
    const candidates = data.entries
      .filter((e) => e.origin === origin)
      .sort((a, b) => b.lastUsed - a.lastUsed);
    for (const entry of candidates) {
      const password = this.decrypt(entry);
      if (password === null) continue; // 解密失败条目跳过，试次新的
      entry.lastUsed = Date.now();
      entry.useCount += 1;
      this.persist();
      return { username: entry.username, password };
    }
    return null;
  }

  // ---------- 设置页管理（渲染层只见 origin/username，不见密码） ----------

  snapshot(): WebPasswordSnapshot {
    const data = this.load();
    const entries: WebPasswordEntry[] = data.entries
      .map((e) => ({ id: e.id, origin: e.origin, username: e.username, lastUsed: e.lastUsed, useCount: e.useCount }))
      .sort((a, b) => b.lastUsed - a.lastUsed);
    return { available: this.available(), entries, blacklist: [...data.blacklist] };
  }

  remove(id: string): WebPasswordSnapshot {
    const data = this.load();
    data.entries = data.entries.filter((e) => e.id !== id);
    this.persist();
    return this.snapshot();
  }

  clearAll(): WebPasswordSnapshot {
    const data = this.load();
    data.entries = [];
    this.persist();
    log.info('web.password', 'all entries cleared');
    return this.snapshot();
  }

  blacklistRemove(origin: string): WebPasswordSnapshot {
    const data = this.load();
    data.blacklist = data.blacklist.filter((o) => o !== origin);
    this.persist();
    return this.snapshot();
  }

  dispose(): void {
    this.dropPending();
    this.flushWrite();
  }
}
