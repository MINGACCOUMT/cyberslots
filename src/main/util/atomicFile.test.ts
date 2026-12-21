import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { writeJsonArrayStringsAtomic } from './atomicFile';

const dirs: string[] = [];
const mkDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'atomic-stream-'));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('writeJsonArrayStringsAtomic', () => {
  it('writes empty arrays with exact UTF-8 byte count', async () => {
    const file = join(mkDir(), 'empty.json');
    const res = await writeJsonArrayStringsAtomic(file, []);
    expect(readFileSync(file, 'utf8')).toBe('[]');
    expect(res.bytes).toBe(2);
  });

  it('streams multi-byte UTF-8 and surrogate-pair emoji across 64 KiB boundaries intact', async () => {
    const file = join(mkDir(), 'utf8.json');
    const items = Array.from({ length: 120 }, (_, i) =>
      JSON.stringify({
        id: `m-${i}`,
        text: `${'你好🚀世界😀'.repeat(120)}-${i}`,
      }),
    );
    const largeItem = JSON.stringify({ id: 'big', text: '汉😀'.repeat(25_000) });
    items.push(largeItem);

    const res = await writeJsonArrayStringsAtomic(file, items);
    const raw = readFileSync(file, 'utf8');
    expect(res.bytes).toBe(Buffer.byteLength(raw, 'utf8'));
    const parsed = JSON.parse(raw) as Array<{ id: string; text: string }>;
    expect(parsed).toHaveLength(items.length);
    expect(parsed[parsed.length - 1]!.id).toBe('big');
    expect(parsed[parsed.length - 1]!.text).toBe('汉😀'.repeat(25_000));
    expect(readdirSync(join(file, '..'))).toEqual(['utf8.json']);
  });

  it('cleans up temp files and preserves existing target when rename fails', async () => {
    const dir = mkDir();
    const targetDir = join(dir, 'already-a-dir.json');
    mkdirSync(targetDir);
    writeFileSync(join(dir, 'keep.json'), '["old"]', 'utf8');
    // 目标路径为非空目录（rename 阶段在落盘之后必然失败）：必须清干净 tmp 文件且不破坏目录或其他文件
    writeFileSync(join(targetDir, 'sentinel'), 'stay', 'utf8');
    await expect(writeJsonArrayStringsAtomic(targetDir, ['{"a":1}'])).rejects.toThrow();
    expect(readFileSync(join(targetDir, 'sentinel'), 'utf8')).toBe('stay');
    expect(readFileSync(join(dir, 'keep.json'), 'utf8')).toBe('["old"]');
    expect(readdirSync(dir).filter((name) => name.includes('.tmp-'))).toEqual([]);
  });
});
