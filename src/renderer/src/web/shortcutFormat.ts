/**
 * shortcutFormat — 平台修饰键文案替换与浏览器放大快捷键判断（纯函数，无 store / DOM 依赖）。
 *
 * 从 `shortcuts.ts` 拆出，使共享浏览器复核组件进入 popup 工作台时不把 `chatStore` /
 * `airspaceStore` 等桌面主窗依赖打入弹出窗闭环。
 */

export const isMacPlatform = (): boolean =>
  typeof window !== 'undefined' && window.cyberslots?.platform === 'darwin';

/** Replace Windows modifier labels (`Ctrl+Shift+` / `Ctrl+` / `Alt+`) with macOS glyphs (`⌘` / `⌥` / `⇧`). */
export function formatShortcutText(text: string, isMac = isMacPlatform()): string {
  if (!isMac) return text;
  return text
    .replace(/Ctrl\+Shift\+(?=[A-Za-z0-9](?![A-Za-z0-9]))/g, '⌘⇧')
    .replace(/Ctrl\+Shift\+/g, '⌘⇧+')
    .replace(/Alt\+(?=[A-Za-z0-9](?![A-Za-z0-9]))/g, '⌥')
    .replace(/Alt\+/g, '⌥+')
    .replace(/Ctrl\+(?=[A-Za-z0-9](?![A-Za-z0-9]))/g, '⌘')
    .replace(/Ctrl\+/g, '⌘+');
}

/** Built-in browser expanded-open modifier: Ctrl+Shift on all platforms, plus Cmd+Shift on macOS. */
export function isExpandLinkModifiers(
  mods: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey?: boolean },
  isMac = isMacPlatform(),
): boolean {
  if (!mods.shiftKey || mods.altKey) return false;
  if (mods.ctrlKey && !mods.metaKey) return true;
  return isMac && mods.metaKey && !mods.ctrlKey;
}
