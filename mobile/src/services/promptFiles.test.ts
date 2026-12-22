// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  MAX_PROMPT_REMOTE_FILE_BYTES,
  PROMPT_EXPORT_FORMAT,
  PROMPT_SCHEMA_VERSION,
} from '@shared/prompts';
import { downloadPromptExportBundle, readPromptImportFile } from './promptFiles';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('promptFiles', () => {
  it('reads valid JSON and rejects malformed or oversized files', async () => {
    await expect(readPromptImportFile(new File(['{"items":[]}'], 'prompts.json'))).resolves.toEqual({ items: [] });
    await expect(readPromptImportFile(new File(['{} broken'], 'prompts.json'))).rejects.toThrow('invalid_bundle');

    const text = vi.fn(async () => '{}');
    const oversized = { size: MAX_PROMPT_REMOTE_FILE_BYTES + 1, text } as unknown as File;
    await expect(readPromptImportFile(oversized)).rejects.toThrow('file_too_large');
    expect(text).not.toHaveBeenCalled();
  });

  it('downloads a dated JSON bundle and revokes its object URL', () => {
    vi.useFakeTimers();
    const createObjectURL = vi.fn(() => 'blob:prompt-export');
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    const filename = downloadPromptExportBundle({
      format: PROMPT_EXPORT_FORMAT,
      version: PROMPT_SCHEMA_VERSION,
      exportedAt: 100,
      items: [],
    }, new Date(2026, 11, 22));

    expect(filename).toBe('cyberslots-prompts-2026-12-22.json');
    expect(click).toHaveBeenCalledTimes(1);
    expect(createObjectURL).toHaveBeenCalledWith(expect.objectContaining({ type: 'application/json' }));
    vi.runAllTimers();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:prompt-export');
  });
});
