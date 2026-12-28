import { afterEach, expect, it, vi } from 'vitest';
import { readTransfer, uploadFolder } from './chatFolder';
const call = vi.hoisted(() => vi.fn());
vi.mock('../store/remoteStore', () => ({ client: { call } }));
afterEach(() => { vi.unstubAllGlobals(); call.mockReset(); });

it('keeps paths, filters sensitive content before transmission and confirms final count', async () => {
  vi.stubGlobal('window', { confirm: () => true });
  const file = (path: string, text = 'hello') => ({ path, file: { size: text.length,
    arrayBuffer: async () => new TextEncoder().encode(text).buffer } as File });
  const entries = Array.from({ length: 257 }, (_, i) => file('project/dir/' + i + '.ts'));
  entries.push(file('project/.env'), file('project/build/x.ts'), file('project/config.yaml', 'password: secret-123'));
  call.mockResolvedValueOnce({ upload: 'test' }).mockResolvedValueOnce({ path: '/uploads/xyz', count: 257 });
  const result = await uploadFolder('session', entries, false, vi.fn());
  expect(result).toEqual({ path: '/uploads/xyz', sent: 257, skipped: 3 });
  expect(call.mock.calls[1]?.[1]).toMatchObject({ sessionId: 'session', upload: 'test', final: true,
    files: [{ path: 'project/dir/256.ts', data: 'aGVsbG8=' }] });
  expect(call.mock.calls[0]?.[1].files).toHaveLength(256);
});
it('drains multiple directory reader batches and retains the common root', async () => {
  const child = (name: string) => ({ name, isFile: true, file: (cb: (f: object) => void) => cb({name}) });
  const pages = [[child('one.txt')], [child('two.txt')], []];
  const folder = { name: 'demo', isDirectory: true, createReader: () => ({ readEntries: (cb: (items: unknown) => void) => cb(pages.shift()) }) };
  const transfer = readTransfer({ items: [{ kind: 'file', getAsFile: () => null, webkitGetAsEntry: () => folder }] } as unknown as DataTransfer);
  expect((await transfer.folder!()).map(x => x.path)).toEqual(['demo/one.txt', 'demo/two.txt']);
});
