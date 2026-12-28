import { folderLimits as max, folderPathAllowed, looksSensitive } from '@shared/chatFolder';
import { client } from '../store/remoteStore';

export type Entry = { path: string; file: File };

async function walk(entry: FileSystemEntry, prefix: string, out: Entry[]) {
  const path = prefix + entry.name;
  if (entry.isFile) {
    const file = await new Promise<File>((ok, fail) => (entry as FileSystemFileEntry).file(ok, fail));
    out.push({ path, file });
    if (out.length > 50000) throw Error('Too many files');
  } else if (entry.isDirectory) {
    if (!folderPathAllowed(path + '/check.txt')) return;
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((ok, fail) => reader.readEntries(ok, fail));
      if (!batch.length) break;
      for (const child of batch) await walk(child, path + '/', out);
    }
  }
}

// Browser drag stores expire at the first await. Capture every handle synchronously.
export function readTransfer(dt: DataTransfer) {
  const items = Array.from(dt.items ?? []).filter(x => x.kind === 'file');
  const entries = items.map(x => x.webkitGetAsEntry?.());
  const files = items.map(x => x.getAsFile());
  const plain = Array.from(dt.files ?? []);
  if (!entries.some(entry => entry?.isDirectory)) {
    return { files: plain.length ? plain : files.filter((v): v is File => !!v) };
  }
  return { folder: async () => {
    const out: Entry[] = [];
    for (const [i, entry] of entries.entries()) {
      const file = files[i];
      if (entry) await walk(entry, '', out);
      else if (file) out.push({ file, path: file.name });
    }
    return out;
  } };
}

function base64(data: Uint8Array) {
  let text = '';
  for (let i = 0; i < data.length; i += 16384) text += String.fromCharCode(...data.subarray(i, i + 16384));
  return btoa(text);
}

export async function uploadFolder(sessionId: string, entries: Entry[], zh: boolean, progress: (s: string) => void) {
  const list = entries.filter(e => folderPathAllowed(e.path) && e.file.size <= max.single);
  if (!list.length) throw Error(zh ? '没有可上传的文件，请检查格式和大小' : 'No eligible files');
  const bytes = list.reduce((n, x) => n + x.file.size, 0);
  if (list.length > max.count || bytes > max.bytes) throw Error(zh ? '请分批上传，每次最多 2 万个文件、128 MB' : 'Limit: 20,000 files / 128 MB');
  const size = (bytes / 1048576).toFixed(1) + ' MB';
  const name = list[0]!.path.split('/')[0];
  if (!window.confirm(zh ? '将 ' + name + ' 等文件上传到会话附件区？\n' + list.length + ' 个候选文件 · ' + size +
    '\n自动跳过依赖、构建目录和常见密钥。请先确认没有其他敏感信息。' :
    'Upload ' + list.length + ' files (' + size + ') to session storage? Check for private data first.')) return;
  let upload: string | undefined;
  let files: { path: string; data: string }[] = [];
  let batchBytes = 0;
  let sent = 0;
  async function flush(final: boolean) {
    const reply: { upload?: string; path?: string; count?: number } = await client.call('session.chatFolder', {
      sessionId, upload, files, final,
    }, 90000);
    sent += files.length;
    files = [];
    batchBytes = 0;
    upload = reply.upload;
    if (!final && !upload) throw Error('Upload unavailable');
    return reply;
  }
  for (const [i, item] of list.entries()) {
    if (i % 20 === 0) progress((zh ? '正在上传 ' : 'Uploading ') + (i + 1) + ' / ' + list.length);
    const raw = new Uint8Array(await item.file.arrayBuffer());
    if (looksSensitive(new TextDecoder().decode(raw))) continue;
    if (files.length && (batchBytes + raw.length > 3 * 1024 * 1024 || files.length === max.batch)) await flush(false);
    files.push({ path: item.path, data: base64(raw) });
    batchBytes += raw.length;
  }
  if (!files.length) throw Error(zh ? '文件均已被安全过滤' : 'All files filtered');
  const result = await flush(true);
  if (!result.path || result.count !== sent) throw Error('Incomplete upload');
  return { path: result.path, sent, skipped: entries.length - sent };
}
