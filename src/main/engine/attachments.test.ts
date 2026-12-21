import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { inlineImageDataUrlAsync, readInlineImageAsync } from './attachments';

const dir = mkdtempSync(join(tmpdir(), 'cs-attach-'));
const pngPath = join(dir, 'sample.png');
const txtPath = join(dir, 'note.txt');
writeFileSync(pngPath, Buffer.from([137, 80, 78, 71]));
writeFileSync(txtPath, 'hello');

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('attachments async inline image helpers', () => {
  it('异步读取图片并返回匹配的 base64 data URL', async () => {
    const img = await readInlineImageAsync(pngPath);
    expect(img).toEqual({
      mediaType: 'image/png',
      data: Buffer.from([137, 80, 78, 71]).toString('base64'),
    });
    const url = await inlineImageDataUrlAsync(pngPath);
    expect(url).toBe(`data:image/png;base64,${img!.data}`);
  });

  it('非图片或不存在文件返回 undefined', async () => {
    expect(await readInlineImageAsync(txtPath)).toBeUndefined();
    expect(await inlineImageDataUrlAsync(join(dir, 'missing.png'))).toBeUndefined();
  });
});
