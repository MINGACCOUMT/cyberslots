import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { chatFolder } from './chatFolder';

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'chat-folder-test-')); });
afterEach(async () => { await rm(root, { force: true, recursive: true }); });
const file = (path: string, text = 'hello') => ({ path, data: Buffer.from(text).toString('base64') });

it('preserves nested paths over batches and binds the upload to one session', async () => {
  const start = await chatFolder(root, 'A', { files: [file('demo/src/a.ts')], final: false });
  const next = { upload: start.upload, files: [file('demo/test/a.ts', 'test')], final: true };
  await expect(chatFolder(root, 'B', next)).rejects.toThrow();
  const done = await chatFolder(root, 'A', next);
  expect(done.count).toBe(2);
  expect(await readFile(join(done.path!, 'demo/src/a.ts'), 'utf8')).toBe('hello');
  expect(await readFile(join(done.path!, 'demo/test/a.ts'), 'utf8')).toBe('test');
  await expect(chatFolder(root, 'A', next)).rejects.toThrow();
});
it.each(['../x.ts', 'dir/../x.ts', 'C:/x.ts', '/x.ts', 'd\\x.ts', '.git/config.md',
  'dir/node_modules/a.ts', 'dir/.env.local', 'dir/auth.json', 'dir/a.exe', 'dir/target/a.ts',
  'dir/con.txt', 'dir/a.txt:secret.txt'])('rejects %s', async path => {
  await expect(chatFolder(root, 'A', { files: [file(path)], final: true })).rejects.toThrow();
});
it('rejects duplicate files and secret literals', async () => {
  await expect(chatFolder(root, 'A', { files: [file('a.md'), file('a.md')], final: true })).rejects.toThrow();
  await expect(chatFolder(root, 'A', { files: [file('a.md', 'password = "sample-private"')], final: true })).rejects.toThrow();
});
