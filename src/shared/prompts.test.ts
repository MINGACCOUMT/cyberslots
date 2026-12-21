import { describe, expect, it } from 'vitest';

import {
  MAX_PROMPT_TITLE_CHARS,
  PROMPT_EXPORT_FORMAT,
  PROMPT_SCHEMA_VERSION,
  buildPromptExportBundle,
  buildStarterPrompts,
  collectPromptTags,
  extractPromptErrorCode,
  filterAndSortPrompts,
  formatPromptInsertion,
  formatPromptSnippet,
  insertPromptText,
  mergeImportedPrompts,
  normalizePromptTags,
  parseTagInput,
  samePromptTags,
  sanitizePromptItem,
  sanitizePromptList,
  validatePromptInput,
  type PromptItem,
} from './prompts';

function makePrompt(overrides: Partial<PromptItem> & Pick<PromptItem, 'id' | 'title' | 'content'>): PromptItem {
  return {
    tags: [],
    pinned: false,
    usageCount: 0,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

describe('prompts shared rules', () => {
  it('normalizes tags case-insensitively and parses mixed commas/newlines', () => {
    expect(normalizePromptTags(['  Review ', 'review', '', 'Debug', 'DEBUG'])).toEqual(['Review', 'Debug']);
    expect(parseTagInput('评审, 测试，重构\n评审')).toEqual(['评审', '测试', '重构']);
    expect(samePromptTags(['a', 'b'], ['a', 'b'])).toBe(true);
    expect(samePromptTags(['a'], ['a', 'b'])).toBe(false);
  });

  it('validates title/content, preserves omitted optionals, normalizes standalone CR, and protects surrogate pairs', () => {
    expect(validatePromptInput({ title: '  ', content: 'hi' })).toEqual({ ok: false, error: 'empty_title' });
    expect(validatePromptInput({ title: 'ok', content: ' \r ' })).toEqual({ ok: false, error: 'empty_content' });

    // Omitted optional fields stay undefined so update can preserve previous values
    const partial = validatePromptInput({ id: 'p1', title: 'Demo', content: 'a\rb\r\nc' });
    expect(partial).toEqual({
      ok: true,
      value: { id: 'p1', title: 'Demo', content: 'a\nb\nc' },
    });

    // Emoji at boundary is never sliced into a lone high surrogate
    const emojiTitle = `${'a'.repeat(MAX_PROMPT_TITLE_CHARS - 1)}😀`;
    const checked = validatePromptInput({ title: emojiTitle, content: 'ok' });
    expect(checked.ok).toBe(true);
    if (checked.ok) {
      expect(checked.value.title.length).toBe(MAX_PROMPT_TITLE_CHARS - 1);
      expect(checked.value.title.endsWith('\ud83d')).toBe(false);
    }

    // Unpinned item drops stale sortOrder on sanitize
    const unpinned = sanitizePromptItem({ id: 'u1', title: 'T', content: 'C', pinned: false, sortOrder: 3 });
    expect(unpinned?.sortOrder).toBeUndefined();
    expect(extractPromptErrorCode(new Error('Error: max_prompts_reached'))).toBe('max_prompts_reached');
  });

  it('filters and ranks prompts by pinned order, usage, and match priority', () => {
    const items = [
      makePrompt({ id: 'a', title: 'Review PR', content: 'check code', tags: ['review'], usageCount: 2, lastUsedAt: 200 }),
      makePrompt({ id: 'b', title: 'Pinned Second', content: 'foo', pinned: true, sortOrder: 2 }),
      makePrompt({ id: 'c', title: 'Pinned First', content: 'bar review', pinned: true, sortOrder: 1 }),
      makePrompt({ id: 'd', title: 'Debug issue', content: 'inspect logs', tags: ['debug'], usageCount: 5, lastUsedAt: 500 }),
    ];

    expect(filterAndSortPrompts(items).map((x) => x.id)).toEqual(['c', 'b', 'd', 'a']);
    expect(filterAndSortPrompts(items, { tag: 'pinned' }).map((x) => x.id)).toEqual(['c', 'b']);
    expect(filterAndSortPrompts(items, { tag: 'DEBUG' }).map((x) => x.id)).toEqual(['d']);
    expect(filterAndSortPrompts(items, { query: 'review' }).map((x) => x.id)).toEqual(['a', 'c']);
    expect(collectPromptTags(items)).toEqual(['debug', 'review']);
  });

  it('formats snippets and smart insertion spacing for CJK/ASCII, newlines, and selection replace', () => {
    expect(formatPromptSnippet({ description: '  Summary  line ', content: 'first\nsecond' })).toBe('Summary line');
    expect(formatPromptSnippet({ content: '\n  First line\nSecond line' })).toBe('First line');

    expect(insertPromptText('', 0, 0, 'hello')).toEqual({ text: 'hello', caretOffset: 5 });
    expect(insertPromptText('hello', 5, 5, 'world')).toEqual({ text: 'hello world', caretOffset: 11 });
    expect(insertPromptText('请帮我', 3, 3, '检查这段代码')).toEqual({ text: '请帮我检查这段代码', caretOffset: 9 });
    // CJK <-> ASCII gets single space
    expect(insertPromptText('请帮我', 3, 3, 'review')).toEqual({ text: '请帮我 review', caretOffset: 10 });
    expect(formatPromptInsertion('check', '代码', 'this')).toBe(' this ');
    // Multiline avoids doubling leading/trailing blank lines
    expect(formatPromptInsertion('背景说明', '结尾', '\n第一点\n第二点\n')).toBe('\n第一点\n第二点\n');
    expect(insertPromptText('背景说明', 4, 4, '第一点\n第二点')).toEqual({
      text: '背景说明\n\n第一点\n第二点',
      caretOffset: '背景说明\n\n第一点\n第二点'.length,
    });
    expect(insertPromptText('alpha beta gamma', 6, 10, 'DELTA')).toEqual({
      text: 'alpha DELTA gamma',
      caretOffset: 11,
    });
  });

  it('rejects empty, malformed, wrong-format, and future-version replace imports without wiping data', () => {
    const existing = [makePrompt({ id: 'p1', title: 'Keep', content: 'body1', pinned: true, sortOrder: 2 })];

    for (const bad of [[], {}, null, 'hello', { items: [] }, { items: 'nope' }]) {
      const res = mergeImportedPrompts(existing, bad, 'replace', 9000);
      expect(res.ok).toBe(false);
      expect(res.persisted).toBe(false);
      expect(res.items.map((x) => x.id)).toEqual(['p1']);
    }

    const wrongFmt = mergeImportedPrompts(existing, { format: 'other-app', version: 1, items: [existing[0]] }, 'replace');
    expect(wrongFmt).toMatchObject({ ok: false, persisted: false, error: 'invalid_bundle' });

    const futureVer = mergeImportedPrompts(
      existing,
      { format: PROMPT_EXPORT_FORMAT, version: PROMPT_SCHEMA_VERSION + 1, items: [existing[0]] },
      'replace',
    );
    expect(futureVer).toMatchObject({ ok: false, persisted: false, error: 'unsupported_version' });
  });

  it('merges imported bundles with deduplication, collision protection, and sortOrder preservation', () => {
    const existing = [
      makePrompt({ id: 'p1', title: 'One', content: 'body1', pinned: true, sortOrder: 5, usageCount: 4 }),
      makePrompt({ id: 'p2', title: 'Two', content: 'body2' }),
    ];
    const bundle = buildPromptExportBundle([
      makePrompt({ id: 'p1', title: 'One', content: 'body1', pinned: true }), // unchanged (sortOrder omitted -> preserved)
      makePrompt({ id: 'p_dup', title: 'One', content: 'body1' }), // same sig -> skip
      makePrompt({ id: 'p3', title: 'Three', content: 'body3', tags: ['work'] }), // new -> add
    ]);
    const merged = mergeImportedPrompts(existing, bundle, 'merge', 9000);
    expect(merged.ok).toBe(true);
    expect(merged.persisted).toBe(true);
    expect(merged.added).toBe(1);
    expect(merged.updated).toBe(0);
    expect(merged.skipped).toBe(2);
    expect(merged.items.map((x) => x.id)).toEqual(['p1', 'p2', 'p3']);

    // Same-id update colliding with p2's (title, content) must be skipped
    const collide = mergeImportedPrompts(existing, [{ id: 'p1', title: 'Two', content: 'body2' }], 'merge', 9999);
    expect(collide.updated).toBe(0);
    expect(collide.skipped).toBe(1);
    expect(collide.persisted).toBe(false);

    // Same-id valid update preserves usageCount and sortOrder when omitted
    const updated = mergeImportedPrompts(
      existing,
      [{ id: 'p1', title: 'One+', content: 'body1+', pinned: true }],
      'merge',
      9999,
    );
    expect(updated.updated).toBe(1);
    expect(updated.items[0]?.usageCount).toBe(4);
    expect(updated.items[0]?.sortOrder).toBe(5);

    // Replace with valid payload succeeds
    const replaced = mergeImportedPrompts(existing, [{ id: 'x', title: 'Fresh', content: 'new' }], 'replace', 9999);
    expect(replaced.ok).toBe(true);
    expect(replaced.persisted).toBe(true);
    expect(replaced.items.map((x) => x.id)).toEqual(['x']);
    expect(sanitizePromptList([{ id: '', title: 'bad', content: 'x' }])).toEqual([]);
  });

  it('provides idempotent zh and en starter prompts with deterministic ids', () => {
    const zh = buildStarterPrompts('zh');
    const en = buildStarterPrompts('en');
    expect(zh).toHaveLength(4);
    expect(en).toHaveLength(4);
    expect(new Set(zh.map((x) => x.id)).size).toBe(4);
    const twice = mergeImportedPrompts(zh, zh, 'merge');
    expect(twice.added).toBe(0);
    expect(twice.updated).toBe(0);
    expect(twice.persisted).toBe(false);
  });
});
