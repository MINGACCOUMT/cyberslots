import { describe, expect, it } from 'vitest';
import { matchWebReloadShortcut } from './webBrowser';

describe('matchWebReloadShortcut', () => {
  it('F5 匹配常规刷新；Ctrl/Cmd/Shift+F5 匹配清缓存硬刷新', () => {
    expect(matchWebReloadShortcut({ key: 'F5' })).toEqual({ hard: false });
    expect(matchWebReloadShortcut({ key: 'f5' })).toEqual({ hard: false });
    expect(matchWebReloadShortcut({ key: 'F5', shiftKey: true })).toEqual({ hard: true });
    expect(matchWebReloadShortcut({ key: 'F5', ctrlKey: true })).toEqual({ hard: true });
    expect(matchWebReloadShortcut({ key: 'F5', metaKey: true })).toEqual({ hard: true });
    expect(matchWebReloadShortcut({ key: 'F5', ctrlKey: true, shiftKey: true })).toEqual({ hard: true });
  });

  it('Ctrl+R / Cmd+R 匹配常规刷新；叠加 Shift 匹配硬刷新', () => {
    expect(matchWebReloadShortcut({ key: 'r', ctrlKey: true })).toEqual({ hard: false });
    expect(matchWebReloadShortcut({ key: 'R', ctrlKey: true })).toEqual({ hard: false });
    expect(matchWebReloadShortcut({ key: 'r', metaKey: true })).toEqual({ hard: false });
    expect(matchWebReloadShortcut({ key: 'r', ctrlKey: true, shiftKey: true })).toEqual({ hard: true });
    expect(matchWebReloadShortcut({ key: 'R', metaKey: true, shiftKey: true })).toEqual({ hard: true });
  });

  it('裸 r、Alt 修饰与 IME 合成态一律忽略', () => {
    expect(matchWebReloadShortcut({ key: 'r' })).toBeNull();
    expect(matchWebReloadShortcut({ key: 'r', shiftKey: true })).toBeNull();
    expect(matchWebReloadShortcut({ key: 'F5', altKey: true })).toBeNull();
    expect(matchWebReloadShortcut({ key: 'r', ctrlKey: true, altKey: true })).toBeNull();
    expect(matchWebReloadShortcut({ key: 'F5', isComposing: true })).toBeNull();
    expect(matchWebReloadShortcut({ key: 'r', ctrlKey: true, isComposing: true })).toBeNull();
    expect(matchWebReloadShortcut({ key: 'F2' })).toBeNull();
  });
});
