import type { Terminal } from '@xterm/xterm';
import { WebLinksAddon } from '@xterm/addon-web-links';

export function createTerminalKeyHandler(term: Pick<Terminal, 'hasSelection'>): (event: KeyboardEvent) => boolean {
  return event => {
    if (!event.ctrlKey || event.altKey || event.metaKey) return true;
    const key = event.key.toLowerCase();
    // Let the browser fire xterm's built-in copy/paste handlers. With no selection,
    // Ctrl+C falls through to xterm and remains the standard terminal interrupt.
    return key !== 'v' && !(key === 'c' && term.hasSelection());
  };
}

export function handleTerminalLink(term: Pick<Terminal, 'hasSelection'>, event: MouseEvent, uri: string): void {
  if (event.button !== 0 || term.hasSelection() || !/^https?:\/\//i.test(uri)) return;
  window.open(uri, '_blank', 'noopener,noreferrer');
}

export function enableTerminalInteractions(term: Terminal): void {
  term.attachCustomKeyEventHandler(createTerminalKeyHandler(term));
  term.loadAddon(new WebLinksAddon((event, uri) => handleTerminalLink(term, event, uri)));
}
