/**
 * rpcPromptRoutes — 手机端自定义提示词（全局快捷插入）RPC 路由切片。
 *
 * 全部动作收口经 `host.apps.prompts`，与桌面 IPC 共享同一份 `prompts.json` 存储。
 */

import { extractPromptErrorCode, MAX_PROMPT_REMOTE_FILE_BYTES, type PromptSaveInput } from '@shared/prompts';
import type { PromptAppService } from '../app/promptApp';
import { RemoteError } from './deviceRegistry';
import { defineRpcRoutes, type RpcRouteTable } from './rpcRoutes';
import { str } from './rpcShared';

export interface RpcPromptHost {
  apps: { prompts: PromptAppService };
}

function rethrowMapped(err: unknown): never {
  if (err instanceof RemoteError) throw err;
  const code = extractPromptErrorCode(err);
  if (code === 'empty_title' || code === 'empty_content') {
    throw new RemoteError(-32602, code);
  }
  if (code) {
    throw new RemoteError(-32000, code);
  }
  throw err;
}

export function createPromptRoutes(getHost: () => RpcPromptHost): RpcRouteTable {
  return defineRpcRoutes({
    'prompts.list': () => {
      try {
        return { items: getHost().apps.prompts.list() };
      } catch (err) {
        rethrowMapped(err);
      }
    },
    'prompts.save': (params) => {
      const input: PromptSaveInput = {
        ...(typeof params.id === 'string' && params.id.trim() ? { id: params.id.trim() } : {}),
        title: typeof params.title === 'string' ? params.title : '',
        content: typeof params.content === 'string' ? params.content : '',
      };
      if (params.description !== undefined) {
        if (typeof params.description !== 'string') throw new RemoteError(-32602, 'invalid_params: description');
        input.description = params.description;
      }
      if (params.tags !== undefined) {
        if (!Array.isArray(params.tags)) throw new RemoteError(-32602, 'invalid_params: tags');
        input.tags = params.tags.filter((x): x is string => typeof x === 'string');
      }
      if (params.pinned !== undefined) {
        if (typeof params.pinned !== 'boolean') throw new RemoteError(-32602, 'invalid_params: pinned');
        input.pinned = params.pinned;
      }
      try {
        const prompts = getHost().apps.prompts;
        const item = prompts.save(input);
        return { item, items: prompts.list() };
      } catch (err) {
        rethrowMapped(err);
      }
    },
    'prompts.delete': (params) => {
      const id = str(params.id, 'id', 128);
      try {
        const prompts = getHost().apps.prompts;
        const ok = prompts.delete(id);
        return { ok, items: prompts.list() };
      } catch (err) {
        rethrowMapped(err);
      }
    },
    'prompts.togglePin': (params) => {
      const id = str(params.id, 'id', 128);
      try {
        const prompts = getHost().apps.prompts;
        const item = prompts.togglePin(id);
        return { item, items: prompts.list() };
      } catch (err) {
        rethrowMapped(err);
      }
    },
    'prompts.reorderPinned': (params) => {
      if (!Array.isArray(params.ids) || params.ids.length > 500) {
        throw new RemoteError(-32602, 'invalid_params: ids');
      }
      const ids = params.ids.map((id, index) => str(id, `ids[${index}]`, 128));
      try {
        return { items: getHost().apps.prompts.reorderPinned(ids) };
      } catch (err) {
        rethrowMapped(err);
      }
    },
    'prompts.duplicate': (params) => {
      const id = str(params.id, 'id', 128);
      if (params.suffix !== undefined && typeof params.suffix !== 'string') {
        throw new RemoteError(-32602, 'invalid_params: suffix');
      }
      try {
        const prompts = getHost().apps.prompts;
        const item = prompts.duplicate(id, params.suffix);
        return { item, items: prompts.list() };
      } catch (err) {
        rethrowMapped(err);
      }
    },
    'prompts.import': (params) => {
      if (params.mode !== 'merge' && params.mode !== 'replace') {
        throw new RemoteError(-32602, 'invalid_params: mode');
      }
      try {
        return getHost().apps.prompts.importBundle(params.raw, params.mode);
      } catch (err) {
        rethrowMapped(err);
      }
    },
    'prompts.export': () => {
      try {
        const bundle = getHost().apps.prompts.exportBundle();
        if (Buffer.byteLength(JSON.stringify(bundle), 'utf8') > MAX_PROMPT_REMOTE_FILE_BYTES) {
          throw new RemoteError(-32000, 'file_too_large');
        }
        return bundle;
      } catch (err) {
        rethrowMapped(err);
      }
    },
    'prompts.importStarters': (params) => {
      const locale = params.locale === 'en' ? 'en' : 'zh';
      try {
        const result = getHost().apps.prompts.importStarters(locale);
        return result;
      } catch (err) {
        rethrowMapped(err);
      }
    },
    'prompts.recordUse': (params) => {
      const id = str(params.id, 'id', 128);
      try {
        const item = getHost().apps.prompts.recordUse(id);
        return { ok: item !== null };
      } catch (err) {
        rethrowMapped(err);
      }
    },
  });
}
