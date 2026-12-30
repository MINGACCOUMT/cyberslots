/** @vitest-environment jsdom */
import { describe, expect, it, vi } from 'vitest';
import { createTerminalKeyHandler, handleTerminalLink } from './terminalInteractions';

describe('terminal interactions', () => {
  it('keeps copy/paste in the browser and preserves Ctrl+C terminal interrupts', () => {
    let selected = false;
    const handle = createTerminalKeyHandler({ hasSelection: () => selected } as never);
    const key = (name: string) => ({
      key: name, ctrlKey: true, shiftKey: false, altKey: false, metaKey: false,
    }) as KeyboardEvent;

    expect(handle(key('v'))).toBe(false);
    expect(handle(key('c'))).toBe(true);
    selected = true;
    expect(handle(key('c'))).toBe(false);
    expect(handle({ ...key('v'), altKey: true })).toBe(true);
  });

  it('opens clicked HTTP links only when there is no active selection', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    let selected = false;
    const term = { hasSelection: () => selected } as never;
    const click = { button: 0 } as MouseEvent;

    handleTerminalLink(term, click, 'https://accounts.google.com/auth');
    expect(open).toHaveBeenCalledOnce();
    handleTerminalLink(term, click, 'file:///etc/passwd');
    handleTerminalLink(term, { button: 1 } as MouseEvent, 'https://example.com');
    selected = true;
    handleTerminalLink(term, click, 'https://example.com');
    expect(open).toHaveBeenCalledOnce();
    open.mockRestore();
  });
});
