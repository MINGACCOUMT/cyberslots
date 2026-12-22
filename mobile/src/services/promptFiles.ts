import {
  MAX_PROMPT_REMOTE_FILE_BYTES,
  type PromptExportBundle,
} from '@shared/prompts';

async function readFileText(file: File): Promise<string> {
  if (typeof file.text === 'function') return file.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error('file_read_failed'));
    reader.readAsText(file);
  });
}

export async function readPromptImportFile(file: File): Promise<unknown> {
  if (file.size > MAX_PROMPT_REMOTE_FILE_BYTES) throw new Error('file_too_large');
  try {
    return JSON.parse(await readFileText(file)) as unknown;
  } catch {
    throw new Error('invalid_bundle');
  }
}

function exportDateStamp(now: Date): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function downloadPromptExportBundle(bundle: PromptExportBundle, now = new Date()): string {
  const filename = `cyberslots-prompts-${exportDateStamp(now)}.json`;
  const blob = new Blob([`${JSON.stringify(bundle, null, 2)}\n`], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
  return filename;
}
