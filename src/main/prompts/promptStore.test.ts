import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PromptStore } from './promptStore';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(os.tmpdir(), 'cs-prompts-'));
  dirs.push(dir);
  return dir;
}

function tempFile(): string {
  return join(tempDir(), 'prompts.json');
}

afterEach(() => {
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe('PromptStore', () => {
  it('supports CRUD, partial updates, pin ordering, duplicate, throttled recordUse, and persistence', () => {
    const file = tempFile();
    const onChanged = vi.fn();
    const store = new PromptStore(() => file, { onChanged });

    expect(store.list()).toEqual([]);

    const a = store.save({ title: 'Review', content: 'check bugs', tags: ['review'], description: 'keep me', pinned: true });
    const b = store.save({ title: 'Test', content: 'write tests', pinned: true });
    const c = store.save({ title: 'Explain', content: 'explain flow', pinned: true });
    expect(onChanged).toHaveBeenCalledTimes(3);

    // Partial update omitting description/tags/pinned preserves existing values
    const patched = store.save({ id: a.id, title: 'Review+', content: 'check bugs+' });
    expect(patched.description).toBe('keep me');
    expect(patched.tags).toEqual(['review']);
    expect(patched.pinned).toBe(true);

    // Explicit empty description / false pinned clears them
    const cleared = store.save({ id: a.id, title: 'Review+', content: 'check bugs+', description: '', pinned: false });
    expect(cleared.description).toBeUndefined();
    expect(cleared.pinned).toBe(false);

    // Saving an unknown id throws prompt_not_found instead of resurrecting deleted items
    expect(() => store.save({ id: 'prm_deleted', title: 'Ghost', content: 'boo' })).toThrow('prompt_not_found');

    // Pin reorder & no-op skip
    const reordered = store.reorderPinned([b.id, c.id]);
    expect(reordered.find((x) => x.id === b.id)?.sortOrder).toBe(0);
    expect(reordered.find((x) => x.id === c.id)?.sortOrder).toBe(1);
    const countBeforeNoop = onChanged.mock.calls.length;
    store.reorderPinned([b.id, c.id]);
    expect(onChanged).toHaveBeenCalledTimes(countBeforeNoop);

    // Duplicate resets pin/usageCount and supports explicit suffix
    const dup = store.duplicate(a.id, ' (Copy)');
    expect(dup).not.toBeNull();
    expect(dup?.title).toBe('Review+ (Copy)');
    expect(dup?.pinned).toBe(false);
    expect(dup?.usageCount).toBe(0);

    // recordUse updates memory immediately, skips onChanged broadcast, and flushes cleanly
    const countBeforeUse = onChanged.mock.calls.length;
    const used = store.recordUse(a.id);
    expect(used?.usageCount).toBe(1);
    expect(onChanged).toHaveBeenCalledTimes(countBeforeUse);
    store.flush();

    const raw = JSON.parse(readFileSync(file, 'utf8')) as { schemaVersion: number; items: unknown[] };
    expect(raw.schemaVersion).toBe(1);
    const reloaded = new PromptStore(() => file);
    expect(reloaded.list().find((x) => x.id === a.id)?.usageCount).toBe(1);

    expect(store.delete(dup!.id)).toBe(true);
    expect(store.delete('missing')).toBe(false);
  });

  it('refuses corrupt and future-version files without silent overwrite', () => {
    const corruptFile = tempFile();
    writeFileSync(corruptFile, '{broken-json', 'utf8');
    const corruptStore = new PromptStore(() => corruptFile);
    expect(() => corruptStore.list()).toThrow('corrupt_file');
    expect(() => corruptStore.save({ title: 'Overwrite?', content: 'nope' })).toThrow('corrupt_file');
    expect(readdirSync(join(corruptFile, '..')).some((f) => f.startsWith('prompts.json.corrupt-'))).toBe(true);

    const futureFile = tempFile();
    writeFileSync(futureFile, JSON.stringify({ schemaVersion: 99, items: [] }), 'utf8');
    const futureStore = new PromptStore(() => futureFile);
    expect(() => futureStore.list()).toThrow('unsupported_version');
    expect(() => futureStore.save({ title: 'Overwrite?', content: 'nope' })).toThrow('unsupported_version');
    expect(readdirSync(join(futureFile, '..')).some((f) => f.startsWith('prompts.json.corrupt-'))).toBe(false);
  });

  it('does not leave ghost in-memory state when persist fails', () => {
    const dir = tempDir();
    // Make the target file path an existing directory so renameSync fails consistently
    const fileAsDir = join(dir, 'prompts.json');
    const store = new PromptStore(() => fileAsDir);
    expect(store.list()).toEqual([]);
    mkdirSync(fileAsDir);

    expect(() => store.save({ title: 'Will fail', content: 'body' })).toThrow();
    // Because ensureLoaded was already cached as empty, list() must still be empty (no ghost item)
    expect(store.list()).toEqual([]);
  });

  it('guards replace import against empty/invalid bundles and backs up before valid replace', () => {
    const file = tempFile();
    const store = new PromptStore(() => file);
    store.save({ title: 'Keep me', content: 'important' });

    for (const bad of [[], {}, null, [{ id: '', title: '', content: '' }]]) {
      const res = store.importBundle(bad, 'replace');
      expect(res.ok).toBe(false);
      expect(res.persisted).toBe(false);
      expect(res.items.map((x) => x.title)).toEqual(['Keep me']);
      expect(store.list()).toHaveLength(1);
    }

    const ok = store.importBundle([{ id: 'new_1', title: 'Fresh', content: 'new body' }], 'replace');
    expect(ok.ok).toBe(true);
    expect(ok.persisted).toBe(true);
    expect(store.list().map((x) => x.id)).toEqual(['new_1']);
    expect(readdirSync(join(file, '..')).some((f) => f.startsWith('prompts.json.bak-'))).toBe(true);

    // importStarters is idempotent on repeat calls
    const s1 = store.importStarters('zh');
    expect(s1.added).toBe(4);
    const s2 = store.importStarters('zh');
    expect(s2.added).toBe(0);
    expect(s2.persisted).toBe(false);
  });
});
