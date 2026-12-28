import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { folderLimits as max, folderPathAllowed, looksSensitive } from '@shared/chatFolder';

const batch = z.object({
  upload: z.string().uuid().optional(),
  final: z.boolean(),
  files: z.array(z.object({ path: z.string().max(900), data: z.string().max(12 * 1024 * 1024) })).min(1).max(max.batch),
});
type State = { session: string; dir: string; count: number; bytes: number; busy: boolean; timer: NodeJS.Timeout };
const folderTransfers = new Map<string, State>();
async function discard(id: string) {
  const state = folderTransfers.get(id);
  if (!state || state.busy) return;
  folderTransfers.delete(id);
  clearTimeout(state.timer);
  await rm(state.dir, { recursive: true, force: true }).catch(() => undefined);
}

// Only the host chooses storage paths. Never write into the project or execute uploads.
export async function chatFolder(root: string, session: string, params: Record<string, unknown>) {
  if (!/^[\w-]{1,128}$/.test(session)) throw Error('Invalid session');
  const req = batch.parse(params);
  const id = req.upload ?? randomUUID();
  if (!req.upload) {
    if (folderTransfers.size >= 8) throw Error('Upload busy');
    const parent = join(root, session);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    const dir = await mkdtemp(join(parent, 'folder-'));
    const timer = setTimeout(() => void discard(id), 180000).unref();
    folderTransfers.set(id, { session, dir, count: 0, bytes: 0, busy: false, timer });
  }
  const state = folderTransfers.get(id);
  if (!state || state.session !== session || state.busy) throw Error('Invalid upload');
  state.busy = true;
  try {
    for (const file of req.files) {
      if (!folderPathAllowed(file.path) || ++state.count > max.count) throw Error('Invalid file');
      const data = Buffer.from(file.data, 'base64');
      if (data.length > max.single || (state.bytes += data.length) > max.bytes ||
          data.toString('base64') !== file.data || looksSensitive(data.toString('utf8'))) throw Error('Rejected content');
      const target = join(state.dir, file.path);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, data, { flag: 'wx', mode: 0o600 });
    }
    if (req.final) {
      clearTimeout(state.timer);
      folderTransfers.delete(id);
      return { path: state.dir, count: state.count };
    }
    state.timer.refresh();
    return { upload: id };
  } catch {
    state.busy = false;
    await discard(id);
    throw Error('Folder upload failed');
  } finally { state.busy = false; }
}
