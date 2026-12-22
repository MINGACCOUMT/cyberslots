import { describe, expect, it } from 'vitest';

import {
  canonicalizeTerminalCursor,
  encodeTerminalCursor,
  normalizeBudget,
  parseTerminalCursor,
  TerminalAnsiProjector,
  TerminalTextBuffer,
} from './terminalText';

function feedAll(chunks: string[]): { projector: TerminalAnsiProjector; text: string } {
  const projector = new TerminalAnsiProjector();
  let text = '';
  for (const chunk of chunks) text += projector.feed(chunk);
  return { projector, text };
}

describe('TerminalAnsiProjector', () => {
  it('strips CSI/SGR across chunk boundaries while preserving text and not degrading', () => {
    const { projector, text } = feedAll(['a\x1b[3', '2mred', '\x1b[0m!']);
    expect(text).toBe('ared!');
    expect(projector.degraded).toBe(false);
  });

  it('strips OSC payloads terminated by BEL and ST across chunks', () => {
    const { projector, text } = feedAll([
      'x\x1b]0;ti',
      'tle\x07y',
      '\x1b]8;;http://e',
      'x\x1b',
      '\\link\x1b]8;;\x1b\\z',
    ]);
    expect(text).toBe('xylinkz');
    expect(projector.degraded).toBe(false);
  });

  it('strips DCS/APC/PM/SOS until ST only (BEL inside DCS does not terminate)', () => {
    const { text } = feedAll([
      'a\x1bPq#0;2;0;0;0',
      '\x1b\\b',
      '\x1b_apc\x1b\\c',
      '\x1b^pm\x1b\\d',
      '\x1bXsos\x1b\\e',
      'f\x1bPabc\x07def\x1b\\g',
    ]);
    expect(text).toBe('abcdefg');
  });

  it('exits OSC/DCS/APC/PM/SOS on ESC+non-backslash and reprocesses the byte in escape', () => {
    const osc = new TerminalAnsiProjector();
    expect(osc.feed('\x1b]0;title\x1b[0mhello')).toBe('hello');
    expect(osc.feed('world')).toBe('world');

    const representatives: Array<[string, string]> = [
      ['\x1bPpayload', 'dcs'],
      ['\x1b_payload', 'apc'],
      ['\x1b^payload', 'pm'],
      ['\x1bXpayload', 'sos'],
    ];
    for (const [prefix, text] of representatives) {
      const project = new TerminalAnsiProjector();
      expect(project.feed(`${prefix}\x1b[32m${text}`), JSON.stringify(prefix)).toBe(text);
    }

    const st = new TerminalAnsiProjector();
    expect(st.feed('\x1b]0;title\x1b\\ready')).toBe('ready');
  });

  it('executes CR/LF/TAB C0 inside escape, intermediate, and CSI states per VT', () => {
    const esc = new TerminalAnsiProjector();
    expect(esc.feed('a\x1b\nb')).toBe('a\n');
    expect(esc.feed('c')).toBe('c');

    const csi = new TerminalAnsiProjector();
    expect(csi.feed('a\x1b[31\nmb')).toBe('a\nb');
    expect(csi.degraded).toBe(false);

    const csiCrlf = new TerminalAnsiProjector();
    expect(csiCrlf.feed('a\x1b[31\r\nmb')).toBe('a\nb');

    const intermediate = new TerminalAnsiProjector();
    expect(intermediate.feed('a\x1b(\tBhello')).toBe('a\thello');

    const splitCrLf = new TerminalAnsiProjector();
    expect(splitCrLf.feed('a\r')).toBe('a\n');
    expect(splitCrLf.feed('\x1b\n')).toBe('');
    expect(splitCrLf.feed('\n')).toBe('\n');

    expect(new TerminalAnsiProjector().feed('\x1b\x18a')).toBe('a');
    expect(new TerminalAnsiProjector().feed('\x1b(\x1ax')).toBe('x');
    expect(new TerminalAnsiProjector().feed('\x1b[31\x1ab')).toBe('b');
  });

  it('strips common ESC sequences; save/restore cursor and full-screen families degrade', () => {
    const plain = feedAll(['\x1b(B\x1b=hello\x1b>']);
    expect(plain.text).toBe('hello');
    expect(plain.projector.degraded).toBe(false);

    const degraded = feedAll(['\x1b7text\x1b8']);
    expect(degraded.text).toBe('text');
    expect(degraded.projector.degraded).toBe(true);
  });

  it('projects CRLF as one newline across chunks, bare CR as newline, and preserves tabs', () => {
    const { projector, text } = feedAll(['a\r', '\nb', '\rc', '\t']);
    expect(text).toBe('a\nb\nc\t');
    expect(projector.degraded).toBe(false);

    expect(new TerminalAnsiProjector().feed('10%\r20%\r')).toBe('10%\n20%\n');
  });

  it('keeps pending CR across CSI and OSC control sequences before LF', () => {
    const csi = new TerminalAnsiProjector();
    expect(csi.feed('a\r')).toBe('a\n');
    expect(csi.feed('\x1b[0m\nb')).toBe('b');
    expect(csi.degraded).toBe(false);

    const splitCsi = new TerminalAnsiProjector();
    expect(splitCsi.feed('a\r\x1b[')).toBe('a\n');
    expect(splitCsi.feed('0m')).toBe('');
    expect(splitCsi.feed('\nb')).toBe('b');

    const osc = new TerminalAnsiProjector();
    expect(osc.feed('a\r')).toBe('a\n');
    expect(osc.feed('\x1b]0;title\x07\nb')).toBe('b');

    const oscSt = new TerminalAnsiProjector();
    expect(oscSt.feed('x\r\x1b]2;t\x1b')).toBe('x\n');
    expect(oscSt.feed('\\\ny')).toBe('y');

    const progress = new TerminalAnsiProjector();
    expect(progress.feed('a\rX\nb')).toBe('a\nX\nb');
    const tabbed = new TerminalAnsiProjector();
    expect(tabbed.feed('a\r\t\nb')).toBe('a\n\t\nb');
  });

  it('preserves CJK and emoji, holding a split surrogate pair across chunks', () => {
    expect(new TerminalAnsiProjector().feed('中文🙂')).toBe('中文🙂');

    const split = new TerminalAnsiProjector();
    expect(split.feed('a\ud83d')).toBe('a');
    expect(split.feed('\ude00b')).toBe('😀b');

    const heldThroughAnsi = new TerminalAnsiProjector();
    expect(heldThroughAnsi.feed('x\ud83d\x1b[0m')).toBe('x');
    expect(heldThroughAnsi.feed('\ude00')).toBe('😀');
  });

  it('degrades backspace, DEL, erase, cursor movement, and alt-screen/TUI sequences', () => {
    const bs = new TerminalAnsiProjector();
    expect(bs.feed('abc\b\bXY')).toBe('abcXY');
    expect(bs.degraded).toBe(true);

    const del = new TerminalAnsiProjector();
    expect(del.feed('a\x7fb')).toBe('ab');
    expect(del.degraded).toBe(true);

    for (const sequence of [
      '\x1b[2J',
      '\x1b[K',
      '\x1b[1;1H',
      '\x1b[?1049h',
      '\x1b[?47h',
      '\x1b[?1049l',
      '\x1b#8',
    ]) {
      const p = new TerminalAnsiProjector();
      expect(p.feed(sequence + 'text')).toBe('text');
      expect(p.degraded, JSON.stringify(sequence)).toBe(true);
    }
  });

  it('bounds long unterminated CSI and OSC/string sequences without buffering their payloads', () => {
    const csi = new TerminalAnsiProjector({ maxCsiBuffer: 32 });
    expect(csi.feed('\x1b[' + '1;'.repeat(10_000) + 'H')).toBe('');
    expect(csi.degraded).toBe(true);
    expect(csi.feed('ok')).toBe('ok');

    const osc = new TerminalAnsiProjector();
    expect(osc.feed('\x1b]0;' + 'x'.repeat(200_000))).toBe('');
    expect(osc.feed('still-inside')).toBe('');
    expect(osc.feed('\x1b\\tail')).toBe('tail');

    const dcs = new TerminalAnsiProjector();
    expect(dcs.feed('\x1bP' + 'y'.repeat(100_000) + '\x1b\\done')).toBe('done');
  });

  it('marks degraded when overflowing CSI receives a non-SGR final byte', () => {
    const overflow = new TerminalAnsiProjector({ maxCsiBuffer: 16 });
    expect(overflow.feed('\x1b[' + '1;'.repeat(20) + 'H')).toBe('');
    expect(overflow.degraded).toBe(true);

    const sgr = new TerminalAnsiProjector({ maxCsiBuffer: 16 });
    expect(sgr.feed('\x1b[' + '1;'.repeat(20) + 'm')).toBe('');
    expect(sgr.degraded).toBe(false);
  });
});

describe('terminal cursor helpers', () => {
  it('round-trips opaque encoding and rejects malformed cursors', () => {
    const cursor = { incarnation: 4, entrySeq: 9, projectedCharOffset: 12 };
    const encoded = encodeTerminalCursor(cursor);
    expect(parseTerminalCursor(encoded)).toEqual(cursor);

    expect(parseTerminalCursor('')).toBeUndefined();
    expect(parseTerminalCursor('tc1:4:9')).toBeUndefined();
    expect(parseTerminalCursor('tc1:4:9:-1')).toBeUndefined();
    expect(parseTerminalCursor('tc1:04:9:1')).toBeUndefined();
    expect(parseTerminalCursor('tc1:4:9:1:2')).toBeUndefined();
    expect(parseTerminalCursor('tc1:99999999999999999999:9:1')).toBeUndefined();
    expect(parseTerminalCursor('tc1:0:1:0')).toBeUndefined();
    expect(parseTerminalCursor('tc1:1:0:0')).toBeUndefined();
  });

  it('requires positive incarnation/entrySeq and canonicalizes cursor coordinates', () => {
    const cursor = { incarnation: 1, entrySeq: 1, projectedCharOffset: 0 };
    expect(canonicalizeTerminalCursor(cursor)).toEqual(cursor);
    expect(encodeTerminalCursor({ incarnation: 2, entrySeq: 1, projectedCharOffset: 5 })).toBe(
      'tc1:2:1:5',
    );
    expect(() =>
      canonicalizeTerminalCursor({ incarnation: 0, entrySeq: 1, projectedCharOffset: 0 }),
    ).toThrow(TypeError);
    expect(() =>
      canonicalizeTerminalCursor({ incarnation: 1, entrySeq: 0, projectedCharOffset: 0 }),
    ).toThrow(TypeError);
    expect(() =>
      canonicalizeTerminalCursor({ incarnation: 1, entrySeq: -1, projectedCharOffset: 0 }),
    ).toThrow(TypeError);
    expect(() =>
      canonicalizeTerminalCursor({ incarnation: 1, entrySeq: 1, projectedCharOffset: -1 }),
    ).toThrow(TypeError);
    expect(() => new TerminalTextBuffer(0)).toThrow(TypeError);
  });

  it('normalizes budget options consistently', () => {
    expect(normalizeBudget(undefined, 10)).toBe(10);
    expect(normalizeBudget(Number.NaN, 10)).toBe(10);
    expect(normalizeBudget(0, 10)).toBe(1);
    expect(normalizeBudget(5.9, 10)).toBe(5);
  });
});

describe('TerminalTextBuffer', () => {
  it('pages within a single entry using projectedCharOffset and reaches totalCursor cleanly', () => {
    const buf = new TerminalTextBuffer(7);
    const start = buf.totalCursor;
    expect(start).toEqual({ incarnation: 7, entrySeq: 1, projectedCharOffset: 0 });
    expect(buf.oldestCursor).toEqual(start);

    buf.append('abcdef');
    expect(buf.entryCount).toBe(1);

    const first = buf.readAfter(start, 2);
    expect(first).toMatchObject({
      ok: true,
      text: 'ab',
      truncated: true,
      overflow: false,
      nextCursor: { incarnation: 7, entrySeq: 1, projectedCharOffset: 2 },
    });
    if (!first.ok) throw new Error('unreachable');
    const second = buf.readAfter(first.nextCursor, 2);
    expect(second).toMatchObject({
      ok: true,
      text: 'cd',
      truncated: true,
      nextCursor: { incarnation: 7, entrySeq: 1, projectedCharOffset: 4 },
    });
    if (!second.ok) throw new Error('unreachable');
    const third = buf.readAfter(second.nextCursor, 2);
    expect(third).toMatchObject({
      ok: true,
      text: 'ef',
      truncated: false,
      overflow: false,
      nextCursor: buf.totalCursor,
    });
    if (!third.ok) throw new Error('unreachable');
    expect(buf.readAfter(third.nextCursor, 10)).toMatchObject({
      ok: true,
      text: '',
      truncated: false,
      overflow: false,
    });
  });

  it('moves cursors across entry boundaries and keeps pure ANSI empty output from advancing them', () => {
    const buf = new TerminalTextBuffer(2);
    buf.append('ab');
    buf.append('cd');
    const first = buf.readAfter({ incarnation: 2, entrySeq: 1, projectedCharOffset: 0 }, 2);
    expect(first).toMatchObject({
      ok: true,
      text: 'ab',
      truncated: true,
      nextCursor: { incarnation: 2, entrySeq: 2, projectedCharOffset: 0 },
    });
    if (!first.ok) throw new Error('unreachable');
    expect(buf.readAfter(first.nextCursor, 2)).toMatchObject({
      ok: true,
      text: 'cd',
      truncated: false,
      nextCursor: buf.totalCursor,
    });

    const projector = new TerminalAnsiProjector();
    const empty = projector.feed('\x1b[32m\x1b[0m');
    expect(empty).toBe('');
    const untouched = new TerminalTextBuffer(3);
    const before = untouched.totalCursor;
    untouched.append(empty);
    expect(untouched.entryCount).toBe(0);
    expect(untouched.totalCursor).toEqual(before);
    expect(untouched.oldestCursor).toEqual(before);
  });

  it('returns the last N lines, ignoring the empty string after a trailing newline', () => {
    const buf = new TerminalTextBuffer(1);
    buf.append('l1\nl2\nl3\n');
    expect(buf.readTail(1, 100).text).toBe('l3\n');
    expect(buf.readTail(2, 100).text).toBe('l2\nl3\n');
    expect(buf.readTail(10, 100).text).toBe('l1\nl2\nl3\n');

    const noTrailing = new TerminalTextBuffer(1);
    noTrailing.append('a\nb');
    expect(noTrailing.readTail(1, 100).text).toBe('b');
    expect(noTrailing.readTail(2, 100).text).toBe('a\nb');

    expect(new TerminalTextBuffer(1).readTail(80, 100)).toMatchObject({
      text: '',
      truncated: false,
      overflow: false,
    });
  });

  it('truncates tail by maxChars from the tail start so following after calls drain the rest', () => {
    const buf = new TerminalTextBuffer(1);
    buf.append('aaaa\nbbbb\n');
    const tail = buf.readTail(2, 4);
    expect(tail).toMatchObject({
      text: 'aaaa',
      truncated: true,
      overflow: false,
      nextCursor: { incarnation: 1, entrySeq: 1, projectedCharOffset: 4 },
    });
    const rest = buf.readAfter(tail.nextCursor, 100);
    expect(rest).toMatchObject({
      ok: true,
      text: '\nbbbb\n',
      truncated: false,
      overflow: false,
    });
    if (!rest.ok) throw new Error('unreachable');
    expect(rest.nextCursor).toEqual(buf.totalCursor);
  });

  it('trims entry prefixes under budget, moves oldestCursor, and flags old cursors as overflow', () => {
    const buf = new TerminalTextBuffer(3, { maxChars: 6 });
    buf.append('abcde');
    buf.append('fg');
    expect(buf.retainedChars).toBe(6);
    expect(buf.entryCount).toBe(2);
    expect(buf.oldestCursor).toEqual({ incarnation: 3, entrySeq: 1, projectedCharOffset: 1 });
    expect(buf.totalCursor).toEqual({ incarnation: 3, entrySeq: 3, projectedCharOffset: 0 });
    expect(buf.historyAvailable).toBe(false);

    const old = buf.readAfter({ incarnation: 3, entrySeq: 1, projectedCharOffset: 0 }, 100);
    expect(old).toMatchObject({ ok: true, text: 'bcdefg', overflow: true, truncated: false });
    const atOldest = buf.readAfter(buf.oldestCursor, 100);
    expect(atOldest).toMatchObject({ ok: true, text: 'bcdefg', overflow: false, truncated: false });
  });

  it('never splits surrogate pairs while trimming prefixes', () => {
    const buf = new TerminalTextBuffer(1, { maxChars: 4 });
    buf.append('😀');
    buf.append('ab');
    buf.append('c');
    expect(buf.retainedChars).toBe(3);
    expect(buf.entryCount).toBe(2);
    expect(buf.oldestCursor).toEqual({ incarnation: 1, entrySeq: 2, projectedCharOffset: 0 });
    expect(buf.totalCursor).toEqual({ incarnation: 1, entrySeq: 4, projectedCharOffset: 0 });
    expect(buf.readAfter(buf.oldestCursor, 10)).toMatchObject({
      ok: true,
      text: 'abc',
      overflow: false,
    });

    const exact = new TerminalTextBuffer(1, { maxChars: 4 });
    exact.append('a😀bc');
    expect(exact.retainedChars).toBe(4);
    expect(exact.oldestCursor).toEqual({ incarnation: 1, entrySeq: 1, projectedCharOffset: 1 });
    const retained = exact.readAfter(exact.oldestCursor, 10);
    expect(retained).toMatchObject({ ok: true, text: '😀bc', overflow: false });
  });

  it('never skips a surrogate-pair entry when maxChars ends at the previous entry boundary', () => {
    const buf = new TerminalTextBuffer(1);
    buf.append('A');
    buf.append('😀');
    const first = buf.readAfter(buf.oldestCursor, 2);
    expect(first).toMatchObject({
      ok: true,
      text: 'A',
      truncated: true,
      overflow: false,
      nextCursor: { incarnation: 1, entrySeq: 2, projectedCharOffset: 0 },
    });
    if (!first.ok) throw new Error('unreachable');
    expect(buf.readAfter(first.nextCursor, 2)).toMatchObject({
      ok: true,
      text: '😀',
      truncated: false,
      nextCursor: buf.totalCursor,
    });

    const multi = new TerminalTextBuffer(1);
    multi.append('A');
    multi.append('😀');
    multi.append('B');
    let cursor = multi.oldestCursor;
    let text = '';
    let pages = 0;
    for (;;) {
      const page = multi.readAfter(cursor, 2);
      expect(page.ok).toBe(true);
      if (!page.ok) throw new Error('unreachable');
      text += page.text;
      pages++;
      cursor = page.nextCursor;
      if (!page.truncated) break;
      expect(pages).toBeLessThan(10);
    }
    expect(text).toBe('A😀B');
    expect(pages).toBe(3);
  });

  it('rejects cursor offsets that land inside a surrogate pair without emitting a lone low surrogate', () => {
    const buf = new TerminalTextBuffer(1);
    buf.append('A😀B');
    expect(buf.readAfter({ incarnation: 1, entrySeq: 1, projectedCharOffset: 2 }, 100)).toMatchObject({
      ok: false,
      code: 'INVALID_CURSOR',
    });
    const valid = buf.readAfter({ incarnation: 1, entrySeq: 1, projectedCharOffset: 1 }, 100);
    expect(valid).toMatchObject({ ok: true, text: '😀B' });
    if (valid.ok) expect(valid.text).toBe('😀B');
  });

  it('never splits surrogate pairs while paging with maxChars (including maxChars=1)', () => {
    const buf = new TerminalTextBuffer(1);
    buf.append('A😀B');
    const first = buf.readAfter(buf.oldestCursor, 2);
    expect(first).toMatchObject({
      ok: true,
      text: 'A',
      truncated: true,
      nextCursor: { incarnation: 1, entrySeq: 1, projectedCharOffset: 1 },
    });
    if (!first.ok) throw new Error('unreachable');
    const second = buf.readAfter(first.nextCursor, 2);
    expect(second).toMatchObject({
      ok: true,
      text: '😀',
      truncated: true,
      nextCursor: { incarnation: 1, entrySeq: 1, projectedCharOffset: 3 },
    });
    if (!second.ok) throw new Error('unreachable');
    expect(buf.readAfter(second.nextCursor, 2)).toMatchObject({
      ok: true,
      text: 'B',
      truncated: false,
      nextCursor: buf.totalCursor,
    });

    const tight = new TerminalTextBuffer(1);
    tight.append('😀');
    const pair = tight.readAfter(tight.oldestCursor, 1);
    expect(pair).toMatchObject({ ok: true, text: '😀', truncated: false });
  });

  it('clears retained entries while preserving entry sequence coordinates', () => {
    const buf = new TerminalTextBuffer(5, { maxChars: 100 });
    buf.append('hello');
    buf.append('world');
    const totalBefore = buf.totalCursor;
    expect(totalBefore).toEqual({ incarnation: 5, entrySeq: 3, projectedCharOffset: 0 });

    buf.clearRetained();
    expect(buf.entryCount).toBe(0);
    expect(buf.historyAvailable).toBe(false);
    expect(buf.totalCursor).toEqual(totalBefore);
    expect(buf.oldestCursor).toEqual(totalBefore);

    expect(buf.readAfter({ incarnation: 5, entrySeq: 1, projectedCharOffset: 0 }, 10)).toMatchObject({
      ok: true,
      text: '',
      overflow: true,
      nextCursor: totalBefore,
    });

    buf.append('new');
    expect(buf.oldestCursor).toEqual({ incarnation: 5, entrySeq: 3, projectedCharOffset: 0 });
    expect(buf.readAfter({ incarnation: 5, entrySeq: 3, projectedCharOffset: 0 }, 10)).toMatchObject({
      ok: true,
      text: 'new',
      overflow: false,
    });
    expect(buf.readAfter({ incarnation: 5, entrySeq: 2, projectedCharOffset: 0 }, 10)).toMatchObject({
      ok: true,
      text: 'new',
      overflow: true,
    });
  });

  it('returns typed errors for invalid, future, and out-of-range cursors', () => {
    const buf = new TerminalTextBuffer(1);
    buf.append('abc');
    expect(buf.readAfter({ incarnation: 1, entrySeq: 2, projectedCharOffset: 0 }, 10)).toMatchObject({
      ok: true,
      text: '',
      overflow: false,
    });
    expect(buf.readAfter({ incarnation: 1, entrySeq: 3, projectedCharOffset: 0 }, 10)).toMatchObject({
      ok: false,
      code: 'CURSOR_OUT_OF_RANGE',
    });
    expect(buf.readAfter({ incarnation: 1, entrySeq: 2, projectedCharOffset: 1 }, 10)).toMatchObject({
      ok: false,
      code: 'CURSOR_OUT_OF_RANGE',
    });
    expect(buf.readAfter({ incarnation: 1, entrySeq: 1, projectedCharOffset: 4 }, 10)).toMatchObject({
      ok: false,
      code: 'CURSOR_OUT_OF_RANGE',
    });
    expect(buf.readAfter({ incarnation: 1, entrySeq: 0, projectedCharOffset: 0 }, 10)).toMatchObject({
      ok: false,
      code: 'INVALID_CURSOR',
    });
    expect(buf.readAfter({ incarnation: 2, entrySeq: 1, projectedCharOffset: 0 }, 10)).toMatchObject({
      ok: false,
      code: 'INCARNATION_MISMATCH',
    });
  });

  it('carries retained suffix into a new incarnation with reset offsets and preserved flags', () => {
    const old = new TerminalTextBuffer(1, { maxChars: 5 });
    old.append('abcde');
    old.append('f');
    old.markDegraded();
    expect(old.oldestCursor).toEqual({ incarnation: 1, entrySeq: 1, projectedCharOffset: 1 });
    expect(old.totalCursor).toEqual({ incarnation: 1, entrySeq: 3, projectedCharOffset: 0 });
    expect(old.historyAvailable).toBe(false);
    expect(old.readAfter(old.oldestCursor, 10)).toMatchObject({
      ok: true,
      text: 'bcdef',
      overflow: false,
    });

    const carried = TerminalTextBuffer.carryOver(old, 2, { maxChars: 5 });
    expect(carried.incarnation).toBe(2);
    expect(carried.degraded).toBe(true);
    expect(carried.historyAvailable).toBe(false);
    expect(carried.oldestCursor).toEqual({ incarnation: 2, entrySeq: 1, projectedCharOffset: 0 });
    expect(carried.totalCursor).toEqual({ incarnation: 2, entrySeq: 3, projectedCharOffset: 0 });
    expect(carried.readAfter(carried.oldestCursor, 10)).toMatchObject({
      ok: true,
      text: 'bcdef',
      overflow: false,
    });
  });
});
