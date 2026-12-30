import { createContext, useContext, useState } from 'react';
import { Download } from 'lucide-react';

export const DownloadSession = createContext('');
type Part = { name: string; size: number; version: string; data: string };

export function WorkspaceDownload({ path, sessionId }: { path: string; sessionId?: string }) {
  const context = useContext(DownloadSession);
  const id = sessionId || context;
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState('');
  if (!id) return null;
  async function save() {
    setProgress(0);
    setError('');
    try {
      const { client } = await import('../store/remoteStore');
      const parts: BlobPart[] = [];
      let offset = 0;
      let version = '';
      for (;;) {
        const part: Part = await client.call<Part>('fs.download', { sessionId: id, path, offset, version }, 30000);
        const bytes = Uint8Array.from(atob(part.data), c => c.charCodeAt(0));
        if ((offset && version !== part.version) || (!bytes.length && offset < part.size)) throw Error();
        parts.push(bytes);
        offset += bytes.length;
        version = part.version;
        if (offset === part.size) {
          const url = URL.createObjectURL(new Blob(parts, { type: 'application/octet-stream' }));
          const link = document.createElement('a');
          link.href = url;
          link.download = part.name;
          document.body.append(link);
          link.click();
          link.remove();
          window.setTimeout(() => URL.revokeObjectURL(url), 60000);
          break;
        }
        setProgress(Math.floor(100 * offset / part.size));
      }
    } catch (e) {
      setError(String(e).includes('file_too_large') ? '文件超过 64 MB' : '下载失败，请检查文件和连接后重试');
    } finally {
      setProgress(null);
    }
  }
  return <span className="ml-1 inline-flex items-center gap-1 align-middle">
    <button type="button" title={path} disabled={progress !== null}
      className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium disabled:opacity-60"
      style={{ color: 'var(--accent)', background: 'var(--bg-active)' }}
      onClick={e => { e.preventDefault(); e.stopPropagation(); void save(); }}>
      <Download size={14} />{progress === null ? '下载' : progress + '%'}
    </button>
    {error && <small role="alert">{error}</small>}
  </span>;
}
