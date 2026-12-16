import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

const capturedAdapterArgs: unknown[][] = [];

vi.mock('../dsh/DshAdapter', () => ({
  DshAdapter: class FakeDshAdapter {
    constructor(...args: unknown[]) {
      capturedAdapterArgs.push(args);
    }
  },
}));

import type { AppSettings } from '@shared/types';
import { makeTestSessionMeta } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
import { DSH_PLUGIN } from './dsh.plugin';
import type { EngineHostRefs } from './types';

const dirs: string[] = [];

afterEach(() => {
  capturedAdapterArgs.length = 0;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('DSH_PLUGIN.createAdapter', () => {
  it('ensure 携带 presetPatchDir，与 host/catalog 共用同一输入形状', async () => {
    const userDataDir = mkdtempSync(join(tmpdir(), 'cs-dsh-plugin-'));
    dirs.push(userDataDir);
    const ensure = vi.fn(async () => ({ origin: 'http://127.0.0.1:1', gen: 1 }));
    const settings = {
      dshCliPath: '/opt/dsh/bin',
      dshSourceDir: '/src/dsh',
    } as AppSettings;
    const hosts = {
      dshHost: { ensure },
      dshCatalog: {},
    } as unknown as EngineHostRefs;
    const builtinMcp = {
      active: [],
      hintFlags: { browser: false, computer: false, agents: false },
      acpMcpServers: [],
      ompHostMcpServers: [],
      codexConfigArgs: [],
      logDegraded: vi.fn(),
      prewarm: () => {},
    };

    await DSH_PLUGIN.createAdapter({
      meta: makeTestSessionMeta('sess-dsh-plugin', 'dsh'),
      settings,
      userDataDir,
      sink: () => {},
      hosts,
      quietResumeFallback: false,
      extraRoots: [],
      readOnly: false,
      builtinMcp,
      mcpEntries: [],
      subagentDefs: [],
    });

    expect(ensure).toHaveBeenCalledWith({
      cliPath: '/opt/dsh/bin',
      sourceDir: '/src/dsh',
      presetPatchDir: join(userDataDir, 'dsh'),
    });
    expect(capturedAdapterArgs).toHaveLength(1);
  });
});
