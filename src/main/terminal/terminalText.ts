/**
 * terminalText — Agent 只读终端的纯文本投影叶子。
 *
 * 提供两组无副作用能力：
 * 1. `TerminalAnsiProjector`：跨 chunk 的 ANSI/VT 状态机，剥离控制序列保留普通文本，
 *    屏幕覆写语义（退格/擦除/备用屏等）按 append-only 降级并标记 degraded。
 * 2. `TerminalTextBuffer`：有界 append-only 条目环 + `{incarnation, entrySeq,
 *    projectedCharOffset}` 不透明游标；裁剪与分页不劈 UTF-16 代理对。
 */

export const TERMINAL_TEXT_DEFAULT_BUDGET_CHARS = 262_144;
export const TERMINAL_TEXT_MAX_CSI_BUFFER = 256;

export interface TerminalCursor {
  incarnation: number;
  entrySeq: number;
  projectedCharOffset: number;
}

export function canonicalizeTerminalCursor(cursor: TerminalCursor): TerminalCursor {
  const { incarnation, entrySeq, projectedCharOffset } = cursor;
  const valid =
    Number.isSafeInteger(incarnation) &&
    incarnation >= 1 &&
    Number.isSafeInteger(entrySeq) &&
    entrySeq >= 1 &&
    Number.isSafeInteger(projectedCharOffset) &&
    projectedCharOffset >= 0;
  if (!valid) throw new TypeError('invalid terminal cursor');
  return { incarnation, entrySeq, projectedCharOffset };
}

export function encodeTerminalCursor(cursor: TerminalCursor): string {
  const c = canonicalizeTerminalCursor(cursor);
  return `tc1:${c.incarnation}:${c.entrySeq}:${c.projectedCharOffset}`;
}

export function parseTerminalCursor(raw: string): TerminalCursor | undefined {
  if (typeof raw !== 'string') return undefined;
  const match = /^tc1:(0|[1-9]\d*):(0|[1-9]\d*):(0|[1-9]\d*)$/.exec(raw);
  if (!match) return undefined;
  const incarnation = Number(match[1]);
  const entrySeq = Number(match[2]);
  const projectedCharOffset = Number(match[3]);
  if (
    !Number.isSafeInteger(incarnation) ||
    incarnation < 1 ||
    !Number.isSafeInteger(entrySeq) ||
    entrySeq < 1 ||
    !Number.isSafeInteger(projectedCharOffset)
  ) {
    return undefined;
  }
  return { incarnation, entrySeq, projectedCharOffset };
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

type AnsiState = 'ground' | 'escape' | 'escapeIntermediate' | 'csi' | 'osc' | 'string';

/**
 * 消费任意分片 ANSI/VT 的状态机。不模拟 xterm 屏幕：SGR/OSC/CSI 等控制序列被剥离，
 * 普通文本原样保留；CRLF 与 bare CR 都投影为单个 `\n` 以保留进度历史。
 */
export class TerminalAnsiProjector {
  private state: AnsiState = 'ground';
  private csiBuffer = '';
  private csiOverflow = false;
  private escIntermediate = 0;
  private stringEscPending = false;
  private pendingHighSurrogate = '';
  private lastWasCR = false;
  private degradedFlag = false;
  private readonly maxCsiBuffer: number;

  constructor(options?: { maxCsiBuffer?: number }) {
    const raw = options?.maxCsiBuffer ?? TERMINAL_TEXT_MAX_CSI_BUFFER;
    this.maxCsiBuffer = Number.isFinite(raw) ? Math.max(16, Math.floor(raw)) : TERMINAL_TEXT_MAX_CSI_BUFFER;
  }

  get degraded(): boolean {
    return this.degradedFlag;
  }

  feed(chunk: string): string {
    if (!chunk) return '';
    const out: string[] = [];
    let i = 0;

    while (i < chunk.length) {
      const code = chunk.charCodeAt(i);
      if (this.state === 'ground') {
        if (code === 0x1b) {
          this.state = 'escape';
          i++;
          continue;
        }
        if (code === 0x9b) {
          this.beginCsi();
          i++;
          continue;
        }
        if (code === 0x9d) {
          this.enterString('osc');
          i++;
          continue;
        }
        if (code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
          this.enterString('string');
          i++;
          continue;
        }
        if (code === 0x9c) {
          i++;
          continue;
        }
        if (this.executeC0(code, out)) {
          i++;
          continue;
        }
        if (code === 0x08 || code === 0x7f) {
          this.degradedFlag = true;
          i++;
          continue;
        }
        if (code < 0x20) {
          i++;
          continue;
        }
        if (code >= 0x80 && code <= 0x9f) {
          i++;
          continue;
        }
        this.lastWasCR = false;
        let j = i + 1;
        while (j < chunk.length) {
          const c = chunk.charCodeAt(j);
          if (c < 0x20 || c === 0x7f || (c >= 0x80 && c <= 0x9f)) break;
          j++;
        }
        out.push(chunk.slice(i, j));
        i = j;
        continue;
      }

      if (this.state === 'escape') {
        if (code === 0x1b) {
          this.state = 'escape';
          i++;
          continue;
        }
        if (this.executeC0(code, out)) {
          i++;
          continue;
        }
        if (code === 0x5b) {
          this.beginCsi();
          i++;
          continue;
        }
        if (code === 0x5d) {
          this.enterString('osc');
          i++;
          continue;
        }
        if (code === 0x50 || code === 0x58 || code === 0x5e || code === 0x5f) {
          this.enterString('string');
          i++;
          continue;
        }
        if (code === 0x5c) {
          this.toGround();
          i++;
          continue;
        }
        if (code >= 0x20 && code <= 0x2f) {
          this.escIntermediate = code;
          this.state = 'escapeIntermediate';
          i++;
          continue;
        }
        if (code === 0x18 || code === 0x1a) {
          this.toGround();
          i++;
          continue;
        }
        if (code < 0x20 || code === 0x7f) {
          i++;
          continue;
        }
        this.processEscFinal(code);
        this.toGround();
        i++;
        continue;
      }

      if (this.state === 'escapeIntermediate') {
        if (code === 0x1b) {
          this.state = 'escape';
          i++;
          continue;
        }
        if (this.executeC0(code, out)) {
          i++;
          continue;
        }
        if (code === 0x18 || code === 0x1a) {
          this.toGround();
          i++;
          continue;
        }
        if (code >= 0x20 && code <= 0x2f) {
          i++;
          continue;
        }
        if (code >= 0x30 && code <= 0x7e) {
          if (this.escIntermediate === 0x23 && code === 0x38) this.degradedFlag = true;
          this.toGround();
          i++;
          continue;
        }
        if (code < 0x20 || code === 0x7f) {
          i++;
          continue;
        }
        this.toGround();
        i++;
        continue;
      }

      if (this.state === 'csi') {
        if (code === 0x1b) {
          this.state = 'escape';
          i++;
          continue;
        }
        if (code === 0x18 || code === 0x1a || code === 0x9c) {
          this.toGround();
          i++;
          continue;
        }
        if (this.executeC0(code, out)) {
          i++;
          continue;
        }
        if (code >= 0x40 && code <= 0x7e) {
          if (this.csiOverflow) {
            if (code !== 0x6d) this.degradedFlag = true;
          } else {
            this.processCsi(this.csiBuffer, code);
          }
          this.toGround();
          i++;
          continue;
        }
        if (code >= 0x20 && code <= 0x3f) {
          if (!this.csiOverflow) {
            if (this.csiBuffer.length < this.maxCsiBuffer) {
              this.csiBuffer += String.fromCharCode(code);
            } else {
              this.csiOverflow = true;
              this.csiBuffer = '';
            }
          }
          i++;
          continue;
        }
        i++;
        continue;
      }

      // osc / string (DCS / APC / PM / SOS)
      if (this.stringEscPending) {
        if (code === 0x5c) {
          this.toGround();
          i++;
          continue;
        }
        this.stringEscPending = false;
        this.state = 'escape';
        continue;
      }
      if (code === 0x18 || code === 0x1a) {
        this.toGround();
        i++;
        continue;
      }
      if (code === 0x1b) {
        this.stringEscPending = true;
        i++;
        continue;
      }
      if (this.state === 'osc' && code === 0x07) {
        this.toGround();
        i++;
        continue;
      }
      if (code === 0x9c) {
        this.toGround();
        i++;
        continue;
      }
      i++;
    }

    let text = out.join('');
    if (this.pendingHighSurrogate) {
      if (text.length > 0) {
        text = this.pendingHighSurrogate + text;
        this.pendingHighSurrogate = '';
      }
    }
    if (text.length > 0) {
      const last = text.charCodeAt(text.length - 1);
      if (isHighSurrogate(last)) {
        this.pendingHighSurrogate = text.slice(-1);
        text = text.slice(0, -1);
      }
    }
    return text;
  }

  /** 取回被扣住的尾部高代理（退出/结束流时调用）。 */
  flush(): string {
    const pending = this.pendingHighSurrogate;
    this.pendingHighSurrogate = '';
    return pending;
  }

  private beginCsi(): void {
    this.state = 'csi';
    this.csiBuffer = '';
    this.csiOverflow = false;
  }

  private enterString(kind: 'osc' | 'string'): void {
    this.state = kind;
    this.stringEscPending = false;
  }

  private toGround(): void {
    this.state = 'ground';
    this.csiBuffer = '';
    this.csiOverflow = false;
    this.stringEscPending = false;
    this.escIntermediate = 0;
  }

  /** VT C0 执行：CR/LF/TAB 在任一控制序列状态下都原地执行且不改变状态。 */
  private executeC0(code: number, out: string[]): boolean {
    if (code === 0x0d) {
      out.push('\n');
      this.lastWasCR = true;
      return true;
    }
    if (code === 0x0a) {
      if (!this.lastWasCR) out.push('\n');
      this.lastWasCR = false;
      return true;
    }
    if (code === 0x09) {
      this.lastWasCR = false;
      out.push('\t');
      return true;
    }
    return false;
  }

  private processEscFinal(code: number): void {
    if (
      code === 0x37 || // 7 save cursor
      code === 0x38 || // 8 restore cursor
      code === 0x44 || // D index
      code === 0x45 || // E next line
      code === 0x4d || // M reverse index
      code === 0x63 // c RIS
    ) {
      this.degradedFlag = true;
    }
  }

  private processCsi(buffer: string, finalCode: number): void {
    const final = String.fromCharCode(finalCode);
    if (final === 'm') return;

    if (final === 'h' || final === 'l') {
      if (buffer.startsWith('?')) {
        for (const token of buffer.slice(1).split(';')) {
          const parameter = token.split(':')[0] ?? '';
          if (
            parameter === '1049' ||
            parameter === '1047' ||
            parameter === '1048' ||
            parameter === '47'
          ) {
            this.degradedFlag = true;
            break;
          }
        }
      }
      return;
    }

    const DEGRADING_CSI_FINALS = 'ABCDEFGHJKLMPSTXZ@`abdefrsu';
    if (DEGRADING_CSI_FINALS.includes(final)) this.degradedFlag = true;
  }
}

interface InternalEntry {
  seq: number;
  text: string;
  startOffset: number;
}

export type TerminalTextReadErrorCode = 'INVALID_CURSOR' | 'CURSOR_OUT_OF_RANGE' | 'INCARNATION_MISMATCH';

export interface TerminalTextReadBody {
  text: string;
  nextCursor: TerminalCursor;
  truncated: boolean;
  overflow: boolean;
}

export type TerminalTextReadOutcome =
  | ({ ok: true } & TerminalTextReadBody)
  | { ok: false; code: TerminalTextReadErrorCode; error: string };

export function normalizeBudget(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.floor(value));
}

function normalizeMaxChars(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.max(1, Math.floor(value));
}

function findTailStartOffset(text: string, tailLines: number): number {
  if (text.length === 0) return 0;
  let newlineCount = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 0x0a) newlineCount++;
  }
  const endsWithNewline = text.charCodeAt(text.length - 1) === 0x0a;
  const lineCount = newlineCount + (endsWithNewline ? 0 : 1);
  if (lineCount <= tailLines) return 0;
  const skip = lineCount - tailLines;
  let seen = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 0x0a) {
      seen++;
      if (seen === skip) return i + 1;
    }
  }
  return 0;
}

/**
 * 有界 append-only 投影环。游标坐标是 `{incarnation, entrySeq, projectedCharOffset}`，
 * 其中 offset 是条目原始文本内的 UTF-16 code unit 偏移（前缀裁剪后仍沿用原坐标）。
 */
export class TerminalTextBuffer {
  readonly incarnation: number;
  private readonly maxCharsLimit: number;
  private entries: InternalEntry[] = [];
  private head = 0;
  private nextEntrySeq = 1;
  private retained = 0;
  private degradedFlag = false;
  private historyAvailableFlag: boolean;

  constructor(
    incarnation: number,
    options?: { maxChars?: number; historyAvailable?: boolean; degraded?: boolean },
  ) {
    if (!Number.isSafeInteger(incarnation) || incarnation < 1) throw new TypeError('invalid incarnation');
    this.incarnation = incarnation;
    this.maxCharsLimit = normalizeBudget(options?.maxChars, TERMINAL_TEXT_DEFAULT_BUDGET_CHARS);
    this.historyAvailableFlag = options?.historyAvailable ?? true;
    this.degradedFlag = options?.degraded ?? false;
  }

  get maxChars(): number {
    return this.maxCharsLimit;
  }

  get retainedChars(): number {
    return this.retained;
  }

  get entryCount(): number {
    return this.entries.length - this.head;
  }

  get degraded(): boolean {
    return this.degradedFlag;
  }

  get historyAvailable(): boolean {
    return this.historyAvailableFlag;
  }

  get totalCursor(): TerminalCursor {
    return { incarnation: this.incarnation, entrySeq: this.nextEntrySeq, projectedCharOffset: 0 };
  }

  get oldestCursor(): TerminalCursor {
    const first = this.entries[this.head];
    if (!first) return this.totalCursor;
    return {
      incarnation: this.incarnation,
      entrySeq: first.seq,
      projectedCharOffset: first.startOffset,
    };
  }

  markDegraded(): void {
    this.degradedFlag = true;
  }

  append(text: string): void {
    if (!text) return;
    this.entries.push({ seq: this.nextEntrySeq++, text, startOffset: 0 });
    this.retained += text.length;
    if (this.retained > this.maxCharsLimit) this.trimToBudget();
  }

  clearRetained(): void {
    this.entries = [];
    this.head = 0;
    this.retained = 0;
    this.historyAvailableFlag = false;
  }

  static carryOver(
    source: TerminalTextBuffer,
    incarnation: number,
    options?: { maxChars?: number },
  ): TerminalTextBuffer {
    const buffer = new TerminalTextBuffer(incarnation, {
      maxChars: options?.maxChars ?? source.maxCharsLimit,
      historyAvailable: source.historyAvailableFlag,
      degraded: source.degradedFlag,
    });
    for (let i = source.head; i < source.entries.length; i++) {
      const entry = source.entries[i];
      if (!entry) continue;
      buffer.append(entry.text);
    }
    return buffer;
  }

  readAfter(cursor: TerminalCursor, maxChars: number): TerminalTextReadOutcome {
    if (cursor.incarnation !== this.incarnation) {
      return { ok: false, code: 'INCARNATION_MISMATCH', error: 'cursor belongs to another incarnation' };
    }
    if (
      !Number.isSafeInteger(cursor.entrySeq) ||
      cursor.entrySeq < 1 ||
      !Number.isSafeInteger(cursor.projectedCharOffset) ||
      cursor.projectedCharOffset < 0
    ) {
      return { ok: false, code: 'INVALID_CURSOR', error: 'invalid cursor coordinates' };
    }
    const start = this.resolveStart(cursor);
    if (!start.ok) return start;
    const slice = this.collectFrom(start.entryIndex, start.localOffset, normalizeMaxChars(maxChars));
    return {
      ok: true,
      text: slice.text,
      nextCursor: slice.nextCursor,
      truncated: slice.truncated,
      overflow: start.overflow,
    };
  }

  readTail(tailLines: number, maxChars: number): TerminalTextReadBody {
    const count = this.entryCount;
    if (count === 0) {
      return { text: '', nextCursor: this.totalCursor, truncated: false, overflow: false };
    }
    const parts: string[] = [];
    for (let i = this.head; i < this.entries.length; i++) {
      const entry = this.entries[i];
      if (entry) parts.push(entry.text);
    }
    const full = parts.join('');
    const lines = Number.isFinite(tailLines) ? Math.max(1, Math.floor(tailLines)) : 1;
    const startChar = findTailStartOffset(full, lines);
    let remaining = startChar;
    let index = 0;
    let localOffset = 0;
    while (index < count) {
      const entry = this.entries[this.head + index];
      if (!entry) break;
      if (remaining < entry.text.length) {
        localOffset = remaining;
        break;
      }
      remaining -= entry.text.length;
      index++;
    }
    if (index >= count) {
      return { text: '', nextCursor: this.totalCursor, truncated: false, overflow: false };
    }
    const slice = this.collectFrom(index, localOffset, normalizeMaxChars(maxChars));
    return {
      text: slice.text,
      nextCursor: slice.nextCursor,
      truncated: slice.truncated,
      overflow: false,
    };
  }

  private trimToBudget(): void {
    while (this.retained > this.maxCharsLimit) {
      this.compactIfNeeded();
      const oldest = this.entries[this.head];
      if (!oldest) {
        this.entries = [];
        this.head = 0;
        this.retained = 0;
        break;
      }
      let cut = Math.min(this.retained - this.maxCharsLimit, oldest.text.length);
      if (cut <= 0) break;
      if (
        cut < oldest.text.length &&
        isHighSurrogate(oldest.text.charCodeAt(cut - 1)) &&
        isLowSurrogate(oldest.text.charCodeAt(cut))
      ) {
        cut += 1;
      }
      if (cut >= oldest.text.length) {
        this.retained -= oldest.text.length;
        this.head++;
        this.historyAvailableFlag = false;
        continue;
      }
      oldest.startOffset += cut;
      oldest.text = oldest.text.slice(cut);
      this.retained -= cut;
      this.historyAvailableFlag = false;
    }
    this.compactIfNeeded();
  }

  private compactIfNeeded(): void {
    if (this.head <= 0) return;
    if (this.head >= this.entries.length) {
      this.entries = [];
      this.head = 0;
      return;
    }
    if (this.head >= 64 && this.head * 2 >= this.entries.length) {
      this.entries = this.entries.slice(this.head);
      this.head = 0;
    }
  }

  private resolveStart(
    cursor: TerminalCursor,
  ):
    | { ok: true; entryIndex: number; localOffset: number; overflow: boolean }
    | { ok: false; code: TerminalTextReadErrorCode; error: string } {
    const count = this.entryCount;
    const seq = cursor.entrySeq;
    const offset = cursor.projectedCharOffset;
    const nextSeq = this.nextEntrySeq;

    if (count === 0) {
      if (seq < nextSeq) return { ok: true, entryIndex: 0, localOffset: 0, overflow: true };
      if (seq === nextSeq) {
        if (offset === 0) return { ok: true, entryIndex: 0, localOffset: 0, overflow: false };
        return { ok: false, code: 'CURSOR_OUT_OF_RANGE', error: 'cursor points beyond the end of output' };
      }
      return { ok: false, code: 'CURSOR_OUT_OF_RANGE', error: 'cursor points to a future entry' };
    }

    const first = this.entries[this.head];
    if (!first) {
      return { ok: false, code: 'INVALID_CURSOR', error: 'missing oldest entry' };
    }
    const oldestSeq = first.seq;
    if (seq < oldestSeq) return { ok: true, entryIndex: 0, localOffset: 0, overflow: true };
    if (seq === oldestSeq && offset < first.startOffset) {
      return { ok: true, entryIndex: 0, localOffset: 0, overflow: true };
    }
    if (seq === nextSeq) {
      if (offset === 0) return { ok: true, entryIndex: count, localOffset: 0, overflow: false };
      return { ok: false, code: 'CURSOR_OUT_OF_RANGE', error: 'cursor points beyond the end of output' };
    }
    if (seq > nextSeq) {
      return { ok: false, code: 'CURSOR_OUT_OF_RANGE', error: 'cursor points to a future entry' };
    }

    const index = seq - oldestSeq;
    if (index < 0 || index >= count) {
      return { ok: false, code: 'INVALID_CURSOR', error: 'cursor entry is not available' };
    }
    const entry = this.entries[this.head + index];
    if (!entry) {
      return { ok: false, code: 'INVALID_CURSOR', error: 'cursor entry is not available' };
    }
    const endOffset = entry.startOffset + entry.text.length;
    if (offset < entry.startOffset) {
      if (index === 0) return { ok: true, entryIndex: 0, localOffset: 0, overflow: true };
      return { ok: false, code: 'INVALID_CURSOR', error: 'cursor offset precedes entry start' };
    }
    if (offset > endOffset) {
      return { ok: false, code: 'CURSOR_OUT_OF_RANGE', error: 'cursor offset is beyond its entry' };
    }
    if (offset === endOffset) {
      const nextIndex = index + 1;
      if (nextIndex >= count) return { ok: true, entryIndex: count, localOffset: 0, overflow: false };
      return { ok: true, entryIndex: nextIndex, localOffset: 0, overflow: false };
    }
    const localOffset = offset - entry.startOffset;
    if (
      localOffset > 0 &&
      localOffset < entry.text.length &&
      isHighSurrogate(entry.text.charCodeAt(localOffset - 1)) &&
      isLowSurrogate(entry.text.charCodeAt(localOffset))
    ) {
      return { ok: false, code: 'INVALID_CURSOR', error: 'cursor offset splits a surrogate pair' };
    }
    return { ok: true, entryIndex: index, localOffset, overflow: false };
  }

  private collectFrom(
    entryIndex: number,
    localOffset: number,
    maxChars: number,
  ): { text: string; nextCursor: TerminalCursor; truncated: boolean } {
    const count = this.entryCount;
    if (entryIndex >= count) {
      return { text: '', nextCursor: this.totalCursor, truncated: false };
    }

    let out = '';
    let budget = maxChars;
    let index = entryIndex;
    let offset = localOffset;

    while (index < count) {
      if (budget <= 0) break;
      const entry = this.entries[this.head + index];
      if (!entry) break;
      if (offset >= entry.text.length) {
        index++;
        offset = 0;
        continue;
      }

      let take = Math.min(entry.text.length - offset, budget);
      const end = offset + take;
      if (end < entry.text.length) {
        if (
          isHighSurrogate(entry.text.charCodeAt(end - 1)) &&
          isLowSurrogate(entry.text.charCodeAt(end))
        ) {
          if (take === 1 && out.length === 0) {
            take = Math.min(2, entry.text.length - offset);
          } else {
            take -= 1;
          }
        }
      }
      if (take <= 0) {
        return {
          text: out,
          nextCursor: {
            incarnation: this.incarnation,
            entrySeq: entry.seq,
            projectedCharOffset: entry.startOffset + offset,
          },
          truncated: true,
        };
      }

      out += entry.text.slice(offset, offset + take);
      budget -= take;
      offset += take;

      if (offset < entry.text.length) {
        return {
          text: out,
          nextCursor: {
            incarnation: this.incarnation,
            entrySeq: entry.seq,
            projectedCharOffset: entry.startOffset + offset,
          },
          truncated: true,
        };
      }
      index++;
      offset = 0;
    }

    if (budget <= 0 && index < count) {
      const nextEntry = this.entries[this.head + index];
      if (nextEntry) {
        return {
          text: out,
          nextCursor: {
            incarnation: this.incarnation,
            entrySeq: nextEntry.seq,
            projectedCharOffset: nextEntry.startOffset,
          },
          truncated: true,
        };
      }
    }
    return { text: out, nextCursor: this.totalCursor, truncated: false };
  }
}
