import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  cleanArboristPackageArtifacts,
  cleanupNpmPackageBackup,
  createNpmPackageBackup,
  hasBrokenNpmInstallState,
  NpmPrefixWaitCancelledError,
  resetNpmPrefixLocks,
  restoreNpmPackageBackup,
  withNpmPrefixLock,
} from './cliUpdateNpmBackup';

let tempRoot: string;

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'cs-npm-backup-'));
  resetNpmPrefixLocks();
});

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

function platformPackageRoot(prefix: string, pkgName: string): string {
  const segs = pkgName.split('/');
  return process.platform === 'win32'
    ? join(prefix, 'node_modules', ...segs)
    : join(prefix, 'lib', 'node_modules', ...segs);
}

function platformBinPath(prefix: string, binName: string): string {
  return process.platform === 'win32' ? join(prefix, `${binName}.cmd`) : join(prefix, 'bin', binName);
}

describe('withNpmPrefixLock · 同 prefix 串行化与不同 prefix 并发', () => {
  it('相同 prefix 的多个任务严格按 FIFO 串行执行', async () => {
    const prefix = join(tempRoot, 'global-prefix');
    const trace: string[] = [];
    let active = 0;
    let maxActive = 0;

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    const p1 = withNpmPrefixLock(prefix, {}, async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      trace.push('t1-start');
      await firstGate;
      trace.push('t1-end');
      active -= 1;
      return 1;
    });

    const p2 = withNpmPrefixLock(prefix, {}, async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      trace.push('t2-run');
      active -= 1;
      return 2;
    });

    const p3 = withNpmPrefixLock(prefix, {}, async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      trace.push('t3-run');
      active -= 1;
      return 3;
    });

    await new Promise((r) => setTimeout(r, 15));
    expect(trace).toEqual(['t1-start']);
    releaseFirst();

    expect(await Promise.all([p1, p2, p3])).toEqual([1, 2, 3]);
    expect(maxActive).toBe(1);
    expect(trace).toEqual(['t1-start', 't1-end', 't2-run', 't3-run']);
  });

  it('不同 prefix 允许并发执行且互不阻塞', async () => {
    const pA = join(tempRoot, 'prefix-a');
    const pB = join(tempRoot, 'prefix-b');
    let concurrent = 0;
    let peak = 0;
    let releaseBoth!: () => void;
    const barrier = new Promise<void>((r) => {
      releaseBoth = r;
    });

    const a = withNpmPrefixLock(pA, {}, async () => {
      concurrent += 1;
      peak = Math.max(peak, concurrent);
      await barrier;
      concurrent -= 1;
    });
    const b = withNpmPrefixLock(pB, {}, async () => {
      concurrent += 1;
      peak = Math.max(peak, concurrent);
      await barrier;
      concurrent -= 1;
    });

    await new Promise((r) => setTimeout(r, 15));
    expect(peak).toBe(2);
    releaseBoth();
    await Promise.all([a, b]);
  });

  it('排队等待锁期间取消会立刻退出等待，不阻塞前置任务与后续排队者', async () => {
    const prefix = join(tempRoot, 'cancel-prefix');
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    const t1 = withNpmPrefixLock(prefix, {}, async () => {
      await firstGate;
      return 't1';
    });

    let cancelT2: (() => void) | undefined;
    let t2Ran = false;
    const t2 = withNpmPrefixLock(
      prefix,
      { onWaitRegister: (fn) => (cancelT2 = fn) },
      async () => {
        t2Ran = true;
        return 't2';
      },
    );

    const t3 = withNpmPrefixLock(prefix, {}, async () => 't3');

    await new Promise((r) => setTimeout(r, 10));
    expect(cancelT2).toBeTypeOf('function');
    cancelT2!();

    await expect(t2).rejects.toBeInstanceOf(NpmPrefixWaitCancelledError);
    expect(t2Ran).toBe(false);

    releaseFirst();
    expect(await t1).toBe('t1');
    expect(await t3).toBe('t3');
  });

  it('前一个任务抛错也能释放锁让后续任务正常执行', async () => {
    const prefix = join(tempRoot, 'err-prefix');
    const p1 = withNpmPrefixLock(prefix, {}, async () => {
      throw new Error('boom');
    });
    const p2 = withNpmPrefixLock(prefix, {}, async () => 'recovered');

    await expect(p1).rejects.toThrow('boom');
    expect(await p2).toBe('recovered');
  });
});

describe('createNpmPackageBackup / restoreNpmPackageBackup · 半拆包与缺失 shim 原子恢复', () => {
  it('模拟 Arborist reify 中断后遗留 .dsh-* 临时目录 + 半拆目录 + shim 丢失 → 完整无网离线恢复', async () => {
    const prefix = join(tempRoot, 'npm-global');
    const pkgName = '@deepseek-ai/dsh';
    const pkgRoot = platformPackageRoot(prefix, pkgName);
    mkdirSync(join(pkgRoot, 'lib'), { recursive: true });
    mkdirSync(join(pkgRoot, 'src'), { recursive: true });
    mkdirSync(join(pkgRoot, 'docs'), { recursive: true });
    mkdirSync(join(pkgRoot, 'node_modules', 'dep-a'), { recursive: true });
    writeFileSync(
      join(pkgRoot, 'package.json'),
      JSON.stringify({ name: pkgName, version: '0.2.2-rc.5', bin: { dsh: './lib/cli.js' } }),
    );
    writeFileSync(join(pkgRoot, 'lib', 'cli.js'), '#!/usr/bin/env node\nconsole.log("0.2.2-rc.5");\n');
    writeFileSync(join(pkgRoot, 'src', 'index.ts'), 'export const v = "0.2.2-rc.5";\n');
    writeFileSync(join(pkgRoot, 'docs', 'readme.md'), '# DSH\n');
    writeFileSync(join(pkgRoot, 'node_modules', 'dep-a', 'index.js'), 'module.exports = 1;\n');

    const mainShim = platformBinPath(prefix, 'dsh');
    mkdirSync(dirname(mainShim), { recursive: true });
    if (process.platform === 'win32') {
      writeFileSync(mainShim, '@ECHO off\r\nnode "%~dp0\\node_modules\\@deepseek-ai\\dsh\\lib\\cli.js" %*\r\n');
      writeFileSync(join(prefix, 'dsh.ps1'), '& node "$basedir/node_modules/@deepseek-ai/dsh/lib/cli.js" $args\n');
    } else {
      symlinkSync('../lib/node_modules/@deepseek-ai/dsh/lib/cli.js', mainShim);
    }

    // 同时放一个超过 24h 的陈旧备份目录验证顺带裁剪
    const staleDir = join(prefix, '.cyberslots-cli-backups', 'stale-old-backup');
    mkdirSync(staleDir, { recursive: true });
    const oldTime = new Date(Date.now() - 48 * 3600_000);
    utimesSync(staleDir, oldTime, oldTime);

    const backup = await createNpmPackageBackup({
      prefix,
      package: pkgName,
      from: '0.2.2-rc.5',
      command: mainShim,
    });
    expect(backup).toBeTruthy();
    expect(existsSync(staleDir)).toBe(false);
    expect(await hasBrokenNpmInstallState(backup!)).toBe(false);

    // 破坏安装目录，精确还原日志现场：
    //   - package.json / lib / src 被挪进 .dsh-a1B2c3D4
    //   - 包目录只剩 docs 与 node_modules 以及脏碎片
    //   - bin shim 被删除，只剩 .dsh-zZ123456 临时占位
    const retiredDir = join(dirname(pkgRoot), '.dsh-a1B2c3D4');
    mkdirSync(retiredDir, { recursive: true });
    writeFileSync(join(retiredDir, 'package.json'), '{"name":"@deepseek-ai/dsh","version":"0.2.2-rc.5"}');
    rmSync(join(pkgRoot, 'package.json'));
    rmSync(join(pkgRoot, 'lib'), { recursive: true, force: true });
    rmSync(join(pkgRoot, 'src'), { recursive: true, force: true });
    writeFileSync(join(pkgRoot, 'docs', 'leftover-broken.txt'), 'broken');
    rmSync(mainShim, { force: true });
    if (process.platform === 'win32') {
      rmSync(join(prefix, 'dsh.ps1'), { force: true });
      writeFileSync(join(prefix, '.dsh.cmd-zZ123456'), 'stale shim');
    } else {
      writeFileSync(join(prefix, 'bin', '.dsh-zZ123456'), 'stale shim');
    }

    expect(await hasBrokenNpmInstallState(backup!)).toBe(true);

    // 执行离线原子恢复
    await restoreNpmPackageBackup(backup!, '0.2.2-rc.5');

    // Arborist 临时残留全部消失
    expect(existsSync(retiredDir)).toBe(false);
    expect(
      existsSync(process.platform === 'win32' ? join(prefix, '.dsh.cmd-zZ123456') : join(prefix, 'bin', '.dsh-zZ123456')),
    ).toBe(false);

    // 包目录完整恢复且不含半拆污染文件
    expect(JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')).version).toBe('0.2.2-rc.5');
    expect(readFileSync(join(pkgRoot, 'lib', 'cli.js'), 'utf8')).toContain('0.2.2-rc.5');
    expect(existsSync(join(pkgRoot, 'src', 'index.ts'))).toBe(true);
    expect(existsSync(join(pkgRoot, 'docs', 'leftover-broken.txt'))).toBe(false);

    // bin shim 完整恢复
    if (process.platform === 'win32') {
      expect(existsSync(mainShim)).toBe(true);
      expect(existsSync(join(prefix, 'dsh.ps1'))).toBe(true);
    } else {
      expect(lstatSync(mainShim).isSymbolicLink()).toBe(true);
      expect(readlinkSync(mainShim)).toBe('../lib/node_modules/@deepseek-ai/dsh/lib/cli.js');
    }
    expect(await hasBrokenNpmInstallState(backup!)).toBe(false);

    await cleanupNpmPackageBackup(backup);
    expect(existsSync(backup!.backupDir)).toBe(false);
  });

  it('非软链脚本 bin shim 恢复后保留文件内容与可执行权限位', async () => {
    const prefix = join(tempRoot, 'script-shim-prefix');
    const pkgName = 'codex-cli';
    const pkgRoot = platformPackageRoot(prefix, pkgName);
    mkdirSync(pkgRoot, { recursive: true });
    writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({ name: pkgName, version: '1.0.0', bin: 'index.js' }));
    writeFileSync(join(pkgRoot, 'index.js'), 'console.log(1)\n');

    const shim = platformBinPath(prefix, pkgName);
    mkdirSync(dirname(shim), { recursive: true });
    writeFileSync(shim, '#!/bin/sh\necho codex-1.0.0\n');
    if (process.platform !== 'win32') chmodSync(shim, 0o755);

    const backup = await createNpmPackageBackup({ prefix, package: pkgName, from: '1.0.0' });
    expect(backup).toBeTruthy();

    rmSync(shim, { force: true });
    rmSync(pkgRoot, { recursive: true, force: true });
    await restoreNpmPackageBackup(backup!, '1.0.0');

    expect(readFileSync(shim, 'utf8')).toContain('codex-1.0.0');
    if (process.platform !== 'win32') {
      expect(statSync(shim).mode & 0o111).not.toBe(0);
    }
    await cleanupNpmPackageBackup(backup);
  });

  it('期望版本与备份不符时拒绝悄然声称成功恢复', async () => {
    const prefix = join(tempRoot, 'mismatch-prefix');
    const pkgName = '@scope/tool';
    const pkgRoot = platformPackageRoot(prefix, pkgName);
    mkdirSync(pkgRoot, { recursive: true });
    writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({ name: pkgName, version: '0.1.0' }));

    const backup = await createNpmPackageBackup({ prefix, package: pkgName, from: '0.1.0' });
    expect(backup).toBeTruthy();
    await expect(restoreNpmPackageBackup(backup!, '9.9.9')).rejects.toThrow(/mismatch/);
    await cleanupNpmPackageBackup(backup);
  });

  it('cleanArboristPackageArtifacts 能清理残留 .pkg-* 但保留完整有效包', async () => {
    const prefix = join(tempRoot, 'cleanup-prefix');
    const pkgName = '@deepseek-ai/dsh';
    const pkgRoot = platformPackageRoot(prefix, pkgName);
    mkdirSync(pkgRoot, { recursive: true });
    writeFileSync(join(pkgRoot, 'package.json'), '{"name":"@deepseek-ai/dsh","version":"0.2.2"}');
    const orphan = join(dirname(pkgRoot), '.dsh-1234abcd');
    mkdirSync(orphan, { recursive: true });
    // 不应误删无关隐藏目录
    const unrelated = join(dirname(pkgRoot), '.keep-me');
    mkdirSync(unrelated, { recursive: true });

    const count = await cleanArboristPackageArtifacts({
      prefix,
      packageName: pkgName,
      includeBrokenPackageRoot: true,
    });
    expect(count).toBeGreaterThanOrEqual(1);
    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(unrelated)).toBe(true);
    expect(existsSync(join(pkgRoot, 'package.json'))).toBe(true);
  });
});
