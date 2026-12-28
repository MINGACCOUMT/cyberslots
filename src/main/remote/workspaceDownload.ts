import { open, realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, relative } from 'node:path';

export async function readDownloadChunk(root: string, target: string, offset: unknown, version: unknown) {
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) throw Error('invalid_offset');
  const [base, file] = await Promise.all([realpath(root), realpath(target)]);
  for (const rel of [relative(root, target), relative(base, file)]) {
    if (!rel || isAbsolute(rel) || rel.split(/[\\/]/).some(s =>
      /^(?:\.\.|\.git|\.ssh|\.aws|\.env(?:\..*)?|\.npmrc|\.netrc|id_rsa|id_ed25519|.*\.(?:key|pem|p12))$/i.test(s))) throw Error('invalid_path');
  }
  const before = await stat(file);
  if (!before.isFile()) throw Error('invalid_file');
  const handle = await open(file, 'r');
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.dev !== before.dev || st.ino !== before.ino) throw Error('file_changed');
    if (st.size > 64 * 1024 * 1024) throw Error('file_too_large');
    const tag = [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join('-');
    if (offset > st.size || (offset && tag !== version)) throw Error('file_changed');
    const buf = Buffer.alloc(Math.min(384 * 1024, st.size - offset));
    const { bytesRead } = await handle.read(buf, 0, buf.length, offset);
    if (bytesRead !== buf.length || (await handle.stat()).ctimeMs !== st.ctimeMs) throw Error('file_changed');
    return { name: basename(target), size: st.size, version: tag, data: buf.toString('base64') };
  } finally {
    await handle.close();
  }
}
