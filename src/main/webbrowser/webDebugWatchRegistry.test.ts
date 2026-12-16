// @vitest-environment node
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { WebDebugWatchRegistry } from './webDebugWatchRegistry';

class FakeSender extends EventEmitter {
  constructor(readonly id: number) {
    super();
  }
}

describe('WebDebugWatchRegistry', () => {
  it('refcounts per watcherId so disabling one watcher keeps stream active for remaining watchers', () => {
    const reg = new WebDebugWatchRegistry();

    expect(reg.update('s1', true, 10)).toBe(true);
    expect(reg.update('s1', true, 20)).toBe(true);
    expect(reg.hasWatchers('s1')).toBe(true);

    // First watcher turns off -> second watcher still needs debug watch
    expect(reg.update('s1', false, 10)).toBe(true);
    expect(reg.hasWatchers('s1')).toBe(true);

    // Last watcher turns off -> watch drops to false
    expect(reg.update('s1', false, 20)).toBe(false);
    expect(reg.hasWatchers('s1')).toBe(false);
  });

  it('auto-releases orphaned leases on sender destroyed/render-process-gone only when last watcher exits', () => {
    const reg = new WebDebugWatchRegistry();
    const s1Wc = new FakeSender(101);
    const s2Wc = new FakeSender(202);
    const onEmpty = vi.fn();

    reg.update('s1', true, 101, s1Wc as unknown as Electron.WebContents, onEmpty);
    reg.update('s1', true, 202, s2Wc as unknown as Electron.WebContents, onEmpty);

    // Popup 101 dies while 202 still active -> s1 NOT emptied
    s1Wc.emit('destroyed');
    expect(reg.hasWatchers('s1')).toBe(true);
    expect(onEmpty).not.toHaveBeenCalled();

    // Main/remaining 202 crashes -> s1 empties & triggers cleanup callback
    s2Wc.emit('render-process-gone');
    expect(reg.hasWatchers('s1')).toBe(false);
    expect(onEmpty).toHaveBeenCalledTimes(1);
    expect(onEmpty).toHaveBeenCalledWith('s1');
  });

  it('clearSession removes all active watchers immediately', () => {
    const reg = new WebDebugWatchRegistry();
    reg.update('s1', true, 1);
    reg.update('s1', true, 2);
    reg.clearSession('s1');
    expect(reg.hasWatchers('s1')).toBe(false);
  });

  it('releases all watcherIds across multiple sessions on sender reload without leaking changed watcherId', () => {
    const reg = new WebDebugWatchRegistry();
    const wc = new FakeSender(10);
    const onEmpty = vi.fn();

    reg.update('s1', true, 1001, wc as unknown as Electron.WebContents, onEmpty);
    reg.update('s2', true, 1002, wc as unknown as Electron.WebContents, onEmpty);
    expect(reg.hasWatchers('s1')).toBe(true);
    expect(reg.hasWatchers('s2')).toBe(true);

    // Main-frame reload clears all leased watcherIds on that sender
    wc.emit('did-start-navigation', {}, 'http://localhost/popup.html', false, true);
    expect(reg.hasWatchers('s1')).toBe(false);
    expect(reg.hasWatchers('s2')).toBe(false);
    expect(onEmpty).toHaveBeenCalledWith('s1');
    expect(onEmpty).toHaveBeenCalledWith('s2');
  });
});
