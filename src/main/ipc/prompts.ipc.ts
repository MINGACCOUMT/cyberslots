/**
 * Prompts IPC domain registration (D12 compliant: delegates solely to `apps.prompts`).
 */

import { BrowserWindow, dialog, shell } from 'electron';
import { existsSync, promises as fsp } from 'node:fs';
import { dirname } from 'node:path';

import { IPC } from '@shared/ipc';
import { MAX_PROMPT_FILE_BYTES, type PromptImportMode, type PromptSaveInput } from '@shared/prompts';
import { writeJsonAtomicSync } from '../util/atomicFile';
import { handleIpc as handle } from '../util/ipcHandle';
import type { IpcRegisterContext } from './types';

let dialogInFlight = false;

function parentWindowFor(sender: Electron.WebContents): BrowserWindow | undefined {
  return BrowserWindow.fromWebContents(sender) ?? BrowserWindow.getFocusedWindow() ?? undefined;
}

export function registerPromptsIpc({ apps }: IpcRegisterContext): void {
  handle(IPC.promptsList, () => apps.prompts.list());
  handle(IPC.promptsSave, (_e, input: PromptSaveInput) => {
    if (!input || typeof input !== 'object') throw new Error('empty_title');
    return apps.prompts.save(input);
  });
  handle(IPC.promptsDelete, (_e, id: string) => {
    if (typeof id !== 'string' || !id.trim()) return false;
    return apps.prompts.delete(id);
  });
  handle(IPC.promptsTogglePin, (_e, id: string) => {
    if (typeof id !== 'string' || !id.trim()) return null;
    return apps.prompts.togglePin(id);
  });
  handle(IPC.promptsReorderPinned, (_e, ids: string[]) =>
    apps.prompts.reorderPinned(Array.isArray(ids) ? ids : []),
  );
  handle(IPC.promptsDuplicate, (_e, id: string) => {
    if (typeof id !== 'string' || !id.trim()) return null;
    return apps.prompts.duplicate(id);
  });
  handle(IPC.promptsRecordUse, (_e, id: string) => {
    if (typeof id !== 'string' || !id.trim()) return;
    apps.prompts.recordUse(id);
  });
  handle(IPC.promptsImport, (_e, raw: unknown, mode: PromptImportMode) =>
    apps.prompts.importBundle(raw, mode === 'replace' ? 'replace' : 'merge'),
  );
  handle(IPC.promptsImportStarters, (_e, locale: 'zh' | 'en') =>
    apps.prompts.importStarters(locale === 'en' ? 'en' : 'zh'),
  );
  handle(IPC.promptsInfo, () => ({ filePath: apps.prompts.getFilePath() }));
  handle(IPC.promptsRevealFile, async () => {
    const filePath = apps.prompts.getFilePath();
    if (!filePath) return false;
    if (existsSync(filePath)) {
      shell.showItemInFolder(filePath);
      return true;
    }
    const dir = dirname(filePath);
    if (existsSync(dir)) {
      const err = await shell.openPath(dir);
      return !err;
    }
    return false;
  });
  handle(IPC.promptsImportFile, async (e, mode: PromptImportMode) => {
    if (dialogInFlight) return { canceled: true };
    dialogInFlight = true;
    try {
      const win = parentWindowFor(e.sender);
      const opts: Electron.OpenDialogOptions = {
        properties: ['openFile'],
        filters: [{ name: 'JSON', extensions: ['json'] }],
      };
      const picked = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
      if (picked.canceled || !picked.filePaths[0]) return { canceled: true };
      const file = picked.filePaths[0];
      const st = await fsp.stat(file);
      if (st.size > MAX_PROMPT_FILE_BYTES) {
        return { canceled: false, error: 'file_too_large' };
      }
      const raw = (await fsp.readFile(file, 'utf8')).replace(/^\uFEFF/, '');
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return { canceled: false, error: 'invalid_bundle' };
      }
      const result = apps.prompts.importBundle(parsed, mode === 'replace' ? 'replace' : 'merge');
      if (!result.ok) {
        return { canceled: false, result, error: result.error ?? 'invalid_bundle' };
      }
      return { canceled: false, result };
    } catch (err) {
      return { canceled: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      dialogInFlight = false;
    }
  });
  handle(IPC.promptsExportFile, async (e) => {
    if (dialogInFlight) return { canceled: true };
    dialogInFlight = true;
    try {
      const bundle = apps.prompts.exportBundle();
      const win = parentWindowFor(e.sender);
      const opts: Electron.SaveDialogOptions = {
        defaultPath: 'cyberslots-prompts.json',
        filters: [{ name: 'JSON', extensions: ['json'] }],
      };
      const picked = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
      if (picked.canceled || !picked.filePath) return { canceled: true };
      writeJsonAtomicSync(picked.filePath, bundle);
      return { canceled: false, count: bundle.items.length, path: picked.filePath };
    } catch (err) {
      return { canceled: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      dialogInFlight = false;
    }
  });
}
