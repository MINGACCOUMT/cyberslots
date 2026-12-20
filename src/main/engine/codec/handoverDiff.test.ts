import { structuredPatch } from 'diff';
import { describe, expect, it } from 'vitest';

import type { UnifiedMessage } from '@shared/types';

import { HANDOVER_DIFF_CONTEXT, synthesizeHandoverDiff } from './handoverDiff';

type ToolCallMsg = Extract<UnifiedMessage, { kind: 'tool_call' }>;

const editMsg = (content?: ToolCallMsg['content'], extra?: Partial<ToolCallMsg>): ToolCallMsg => ({
  kind: 'tool_call',
  id: 'e1',
  turnId: 1,
  toolCallId: 'tc-edit',
  title: 'Update file',
  toolKind: 'edit',
  locations: ['src/demo.ts'],
  status: 'completed',
  createdAt: 0,
  ...(content ? { content } : {}),
  ...extra,
});

describe('synthesizeHandoverDiff', () => {
  it('无 diff、仅原始 patch、或前后相同 → 返回 undefined', () => {
    expect(synthesizeHandoverDiff(editMsg())).toBeUndefined();
    expect(synthesizeHandoverDiff(editMsg({ text: 'ok' }))).toBeUndefined();
    expect(
      synthesizeHandoverDiff(
        editMsg({
          patch: '@@ -1 +1 @@\n-old\n+new',
          diff: { path: 'src/demo.ts', oldText: 'old', newText: 'new' },
        }),
      ),
    ).toBeUndefined();
    expect(
      synthesizeHandoverDiff(editMsg({ diff: { path: 'src/demo.ts', oldText: 'same\n', newText: 'same\n' } })),
    ).toBeUndefined();
    expect(
      synthesizeHandoverDiff(editMsg({ diff: { path: 'src/demo.ts', newText: '' } })),
    ).toBeUndefined();
    expect(synthesizeHandoverDiff(editMsg({ diff: { path: 'src/demo.ts' } }))).toBeUndefined();
    expect(
      synthesizeHandoverDiff(editMsg({ diff: { path: 'src/demo.ts', oldText: '' } })),
    ).toBeUndefined();
    // 纯空白 patch 应视作无有效原始 patch，继续由 diff 派生
    expect(
      synthesizeHandoverDiff(
        editMsg({ patch: '   ', diff: { path: 'src/demo.ts', oldText: 'a\n', newText: 'b\n' } }),
      ),
    ).toContain('+b');
  });

  it('3,500 行大文件单行修改 → 收敛为紧凑 hunk 且行号与全量 structuredPatch 一致', () => {
    const lines = Array.from({ length: 3_500 }, (_, i) => `export const line_${i} = ${i};\n`);
    const oldText = lines.join('');
    const next = [...lines];
    next[1_750] = 'export const line_1750 = 99999;\n';
    const newText = next.join('');

    const out = synthesizeHandoverDiff(editMsg({ diff: { path: 'src/big.ts', oldText, newText } }));
    expect(out).toBeDefined();
    expect(out!).toContain('由结构化前后快照合成的 unified diff');
    expect(out!).toContain('--- a/src/big.ts');
    expect(out!).toContain('+++ b/src/big.ts');
    expect(out!.length).toBeLessThan(1_000);

    const ref = structuredPatch('a/src/big.ts', 'b/src/big.ts', oldText, newText, undefined, undefined, {
      context: HANDOVER_DIFF_CONTEXT,
    });
    const refHunk = ref.hunks[0]!;
    expect(out!).toContain(`@@ -${refHunk.oldStart},${refHunk.oldLines} +${refHunk.newStart},${refHunk.newLines} @@`);
    expect(out!).toContain('-export const line_1750 = 1750;');
    expect(out!).toContain('+export const line_1750 = 99999;');
  });

  it('多 hunk、首尾修改、单侧新增与单侧删除均正确标注头与行号', () => {
    const lines = Array.from({ length: 40 }, (_, i) => `l${i + 1}\n`);
    const oldText = lines.join('');
    const multi = [...lines];
    multi[0] = 'L1\n';
    multi[39] = 'L40\n';
    const outMulti = synthesizeHandoverDiff(editMsg({ diff: { path: 'src/m.ts', oldText, newText: multi.join('') } }))!;
    expect(outMulti).toContain('@@ -1,4 +1,4 @@');
    expect(outMulti).toContain('@@ -37,4 +37,4 @@');

    const added = synthesizeHandoverDiff(editMsg({ diff: { path: 'src/new.ts', newText: 'export const a = 1;\n' } }))!;
    expect(added).toContain('--- /dev/null');
    expect(added).toContain('+++ b/src/new.ts');
    expect(added).toContain('@@ -0,0 +1,1 @@');
    expect(added).toContain('+export const a = 1;');

    const deleted = synthesizeHandoverDiff(editMsg({ diff: { path: 'src/old.ts', oldText: 'gone\n' } }))!;
    expect(deleted).toContain('--- a/src/old.ts');
    expect(deleted).toContain('+++ /dev/null');
    expect(deleted).toContain('@@ -1,1 +0,0 @@');
    expect(deleted).toContain('-gone');
  });

  it('保留 BOM、CRLF 与无尾换行差异（与全量 structuredPatch 一致）', () => {
    const bomOld = '\uFEFFa\r\nb\r\nc';
    const bomNew = '\uFEFFa\r\nB\r\nc';
    const out = synthesizeHandoverDiff(editMsg({ diff: { path: 'src/win.ts', oldText: bomOld, newText: bomNew } }))!;
    expect(out).toContain('No newline at end of file');
    expect(out).toContain('-b');
    expect(out).toContain('+B');

    const eofOut = synthesizeHandoverDiff(editMsg({ diff: { path: 'src/eof.ts', oldText: 'x\n', newText: 'x' } }))!;
    expect(eofOut).toContain('No newline at end of file');
  });

  it('超大整篇重写与 300KB 单行改写均触发有界摘录（不阻塞事件循环且不产生孤立空增删行）', () => {
    const start = Date.now();
    const hugeOld = Array.from({ length: 2_200 }, (_, i) => `old_unique_row_${i}_${'x'.repeat(50)}\n`).join('');
    const hugeNew = Array.from({ length: 2_200 }, (_, i) => `new_unique_row_${i}_${'y'.repeat(50)}\n`).join('');
    const out = synthesizeHandoverDiff(editMsg({ diff: { path: 'src/huge.ts', oldText: hugeOld, newText: hugeNew } }))!;
    expect(Date.now() - start).toBeLessThan(500);
    expect(out).toContain('差异过大，已按摘录收敛');
    expect(out).toMatch(/@@ -\d+,\d+ \+\d+,\d+ @@/);
    expect(out.split('\n').some((l) => l === '-' || l === '+')).toBe(false);
    expect(out.length).toBeLessThan(12_000);

    // 单行 300KB minified 文件绕过行数阈值时仍须受输出上限约束
    const singleOld = `const a="${'x'.repeat(300_000)}";`;
    const singleNew = `const a="${'y'.repeat(300_000)}";`;
    const singleOut = synthesizeHandoverDiff(
      editMsg({ diff: { path: 'dist/bundle.js', oldText: singleOld, newText: singleNew } }),
    )!;
    expect(singleOut).toContain('差异过大，已按摘录收敛');
    expect(singleOut.length).toBeLessThan(12_000);
  });
});
