import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { UnifiedMessage } from '@shared/types';

import { readOmpCompaction, readPiCompaction } from '../compactionReaders';
import { piSessionsDir } from '../pi/resolvePi';
import {
  PI_DEFAULT_TOOL_NAMES,
  PI_MAX_IMAGES,
  encodePiTranscript,
  materializePiTranscript,
  piNativeCodec,
  piToolCall,
} from './piCodec';
import { uuidv7At, uuidv7Timestamp } from './piJsonlShared';

const dirs: string[] = [];

function makeDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'cs-pi-codec-'));
  dirs.push(d);
  return d;
}

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII=',
  'base64',
);

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('piNativeCodec：接口契约与 JSONL v3 编码', () => {
  it('声明文件级能力与 resumeTargetFromPath=true（恢复目标为落盘绝对路径）', () => {
    expect(piNativeCodec.engine).toBe('pi');
    expect(piNativeCodec.resumeTargetFromPath).toBe(true);
    expect(typeof piNativeCodec.encode).toBe('function');
    expect(typeof piNativeCodec.materialize).toBe('function');
    expect(piNativeCodec.inject).toBeUndefined();
    expect(piNativeCodec.capability.images).toBe(true);
    expect(piNativeCodec.capability.toolTurns).toBe(true);
    expect(piNativeCodec.capability.note).toContain('pi-sessions');
  });

  it('编码合法 v3 JSONL 链：首行 session 头、内联 base64 图片、默认活跃工具、子代理降级注记与 custom_message', () => {
    const dir = makeDir();
    const imgPath = join(dir, 'shot.png');
    writeFileSync(imgPath, PNG_1X1);

    const now = 1_760_000_000_000;
    const sid = uuidv7At(now);
    const messages: UnifiedMessage[] = [
      {
        kind: 'user',
        id: 'u1',
        turnId: 1,
        text: '请看这张截图并修 bug',
        attachments: [imgPath],
        createdAt: now,
      },
      { kind: 'thinking', id: 'th1', turnId: 1, text: '内部思考不应入产物', streaming: false, createdAt: now + 1 },
      {
        kind: 'tool_call',
        id: 'tc1',
        turnId: 1,
        toolCallId: 'raw-1',
        title: 'src/app.ts',
        toolKind: 'read',
        locations: ['src/app.ts'],
        status: 'completed',
        content: { text: 'const x = 1;' },
        createdAt: now + 2,
      },
      {
        kind: 'tool_call',
        id: 'tc2',
        turnId: 1,
        toolCallId: 'raw-2',
        title: 'src/app.ts',
        toolKind: 'edit',
        locations: ['src/app.ts'],
        status: 'completed',
        content: { diff: { path: 'src/app.ts', oldText: 'const x = 1;', newText: 'const x = 2;' }, text: 'updated' },
        createdAt: now + 3,
      },
      {
        kind: 'tool_call',
        id: 'tc3',
        turnId: 1,
        toolCallId: 'raw-3',
        title: 'findTarget',
        toolKind: 'search',
        locations: ['src'],
        status: 'completed',
        content: { text: 'src/app.ts:1' },
        createdAt: now + 4,
      },
      {
        kind: 'tool_call',
        id: 'tc-sub',
        turnId: 1,
        toolCallId: 'raw-sub',
        title: '代码核查子代理',
        toolKind: 'task',
        status: 'completed',
        content: {
          taskPrompt: '核查所有调用点',
          text: '核查结论：共 3 处',
          subagent: { agentType: 'explore' },
        },
        createdAt: now + 5,
      },
      {
        kind: 'plan',
        id: 'p1',
        turnId: 1,
        entries: [{ content: '完成修复', status: 'completed' }],
        createdAt: now + 6,
      },
      { kind: 'text', id: 'a1', turnId: 1, text: '已修好。', streaming: false, createdAt: now + 7 },
      { kind: 'turn_end', id: 'te1', turnId: 1, stopReason: 'end_turn', createdAt: now + 8 },
      { kind: 'system', id: 'sys1', turnId: -1, text: 'UI 提示', createdAt: now + 9 },
    ];

    const { artifact, stats } = encodePiTranscript(messages, {
      sessionId: sid,
      cwd: '/repo/demo',
      model: 'wb/g:deepseek-flash',
      userDataDir: dir,
      now,
    });

    expect(stats.turns).toBe(1);
    expect(stats.toolCalls).toBe(4);
    expect(stats.images).toBe(1);
    expect(stats.imagesSkipped).toBe(0);
    expect(stats.skipped).toEqual({ thinking: 1, turnEnd: 1, system: 1 });
    expect(stats.extra).toMatchObject({ imageMode: 'inline-base64', imageBudget: PI_MAX_IMAGES, subagentCards: 1 });

    const rows = artifact.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(rows[0]).toMatchObject({ type: 'session', version: 3, id: sid, cwd: '/repo/demo' });
    // 不写 system / model_change / thinking_level_change
    expect(rows.some((r) => r.type === 'model_change' || r.type === 'thinking_level_change')).toBe(false);
    expect(
      rows.some(
        (r) => r.type === 'message' && (r.message as Record<string, unknown>)?.role === 'system',
      ),
    ).toBe(false);

    // 验证 parentId 链完整且所有行 id 唯一
    let expectedParent: string | null = null;
    const seenIds = new Set<string>();
    for (const r of rows.slice(1)) {
      expect(r.parentId).toBe(expectedParent);
      expect(typeof r.id).toBe('string');
      expect((r.id as string).length).toBe(8);
      expect(seenIds.has(r.id as string)).toBe(false);
      seenIds.add(r.id as string);
      expectedParent = r.id as string;
    }

    // 验证内联 base64 图片块
    const userMsg = (rows[1]!.message as { content: Array<Record<string, unknown>> }).content;
    const imgBlock = userMsg.find((b) => b.type === 'image');
    expect(imgBlock).toEqual({
      type: 'image',
      data: PNG_1X1.toString('base64'),
      mimeType: 'image/png',
    });

    // 所有 toolCall 的工具名必须严格属于 Pi 默认活跃四件套（绝不伪造 task / grep）
    const toolCalls = rows
      .filter((r) => r.type === 'message')
      .flatMap((r) => {
        const msg = r.message as { role?: string; content?: Array<Record<string, unknown>> };
        return msg.role === 'assistant' ? (msg.content ?? []).filter((c) => c.type === 'toolCall') : [];
      });
    expect(toolCalls).toHaveLength(4);
    for (const tc of toolCalls) {
      expect(PI_DEFAULT_TOOL_NAMES).toContain(tc.name);
    }
    expect(toolCalls[1]).toMatchObject({
      name: 'bash',
      arguments: { command: 'git diff -- "src/app.ts"' },
    });
    // diff 变更正文唯一落在配对的 toolResult 中，不再重复写入 edit 入参
    const editResult = rows
      .filter((r) => r.type === 'message')
      .map((r) => r.message as { role?: string; toolName?: string; content?: Array<{ text?: string }> })
      .find((m) => m.role === 'toolResult' && m.toolName === 'bash');
    expect(editResult?.content?.[0]?.text).toContain('--- a/src/app.ts');
    expect(editResult?.content?.[0]?.text).toContain('-const x = 1;');
    expect(editResult?.content?.[0]?.text).toContain('+const x = 2;');

    // 子代理降级注记与计划均走 custom_message
    const customNotes = rows.filter((r) => r.type === 'custom_message');
    expect(customNotes.length).toBe(2);
    expect(JSON.stringify(customNotes[0])).toContain('核查所有调用点');
    expect(JSON.stringify(customNotes[1])).toContain('完成修复');

    // 物化落盘到 <userDataDir>/pi-sessions/<stamp>_<uuidv7>.jsonl
    const materialized = materializePiTranscript(artifact, {
      sessionId: sid,
      cwd: '/repo/demo',
      model: 'wb/g:deepseek-flash',
      userDataDir: dir,
      now,
    });
    expect(materialized.startsWith(piSessionsDir(dir))).toBe(true);
    expect(existsSync(materialized)).toBe(true);
    expect(readFileSync(materialized, 'utf8')).toBe(artifact);
    expect(uuidv7Timestamp(sid)).toBe(now);
  });

  it('空产物、非法 UUID 或缺少 userDataDir 时 materialize 明确抛错', () => {
    const dir = makeDir();
    const sid = uuidv7At(1_760_000_000_000);
    expect(() => materializePiTranscript('', { sessionId: sid, cwd: '/tmp', model: 'wb/m', userDataDir: dir })).toThrow(
      /empty pi transcript/,
    );
    expect(() =>
      materializePiTranscript('{"type":"session"}\n', { sessionId: '../evil', cwd: '/tmp', model: 'wb/m', userDataDir: dir }),
    ).toThrow(/invalid pi session id/);
    expect(() =>
      materializePiTranscript('{"type":"session"}\n', { sessionId: sid, cwd: '/tmp', model: 'wb/m' }),
    ).toThrow(/requires userDataDir/);
  });

  it('think / compact 工具跳过；新建文件走 write、仅 patch 编辑走 bash、未知工具回落 bash', () => {
    expect(
      piToolCall({ kind: 'tool_call', id: '1', turnId: 1, toolCallId: 'c1', title: 't', toolKind: 'think', status: 'completed', createdAt: 1 }),
    ).toBeUndefined();
    expect(
      piToolCall({ kind: 'tool_call', id: '2', turnId: 1, toolCallId: 'c2', title: 'c', toolKind: 'compact', status: 'completed', createdAt: 1 }),
    ).toBeUndefined();
    expect(
      piToolCall({
        kind: 'tool_call',
        id: '2b',
        turnId: 1,
        toolCallId: 'c2b',
        title: 'src/new.ts',
        toolKind: 'edit',
        locations: ['src/new.ts'],
        status: 'completed',
        content: { diff: { path: 'src/new.ts', oldText: '', newText: 'export const n = 1;\n' } },
        createdAt: 1,
      }),
    ).toEqual({ name: 'bash', args: { command: 'git diff -- "src/new.ts"' } });
    // 仅空内容新建（content=''，零载荷膨胀）保留 write
    expect(
      piToolCall({
        kind: 'tool_call',
        id: '2b-empty',
        turnId: 1,
        toolCallId: 'c2b-empty',
        title: 'src/empty.ts',
        toolKind: 'edit',
        locations: ['src/empty.ts'],
        status: 'completed',
        content: { diff: { path: 'src/empty.ts', oldText: '', newText: '' } },
        createdAt: 1,
      }),
    ).toEqual({ name: 'write', args: { path: 'src/empty.ts', content: '' } });
    expect(
      piToolCall({
        kind: 'tool_call',
        id: '2c',
        turnId: 1,
        toolCallId: 'c2c',
        title: 'src/patched.ts',
        toolKind: 'edit',
        locations: ['src/patched.ts'],
        status: 'completed',
        content: { patch: '@@ -1 +1 @@\n-old\n+new\n' },
        createdAt: 1,
      }),
    ).toEqual({ name: 'bash', args: { command: 'git diff -- "src/patched.ts"' } });
    expect(
      piToolCall({ kind: 'tool_call', id: '3', turnId: 1, toolCallId: 'c3', title: 'custom action', toolKind: 'other', status: 'completed', createdAt: 1 }),
    ).toEqual({ name: 'bash', args: { command: 'custom action' } });
    // edit 缺 locations 或仅空串时回落 diff.path，而非误用 title（由 toolResult 唯一承载紧凑 diff）
    expect(
      piToolCall({
        kind: 'tool_call',
        id: '2d',
        turnId: 1,
        toolCallId: 'c2d',
        title: 'Update helper',
        toolKind: 'edit',
        locations: [''],
        status: 'completed',
        content: { diff: { path: 'src/helper.ts', oldText: 'a', newText: 'b' } },
        createdAt: 1,
      }),
    ).toEqual({ name: 'bash', args: { command: 'git diff -- "src/helper.ts"' } });
    // 非空 patch 搭配空 diff 时仍走 bash，不误落 write
    expect(
      piToolCall({
        kind: 'tool_call',
        id: '2e',
        turnId: 1,
        toolCallId: 'c2e',
        title: 'src/patched-empty.ts',
        toolKind: 'edit',
        locations: ['src/patched-empty.ts'],
        status: 'completed',
        content: { patch: '@@ -1 +1 @@\n-a\n+b', diff: { path: 'src/patched-empty.ts', oldText: '', newText: '' } },
        createdAt: 1,
      }),
    ).toEqual({ name: 'bash', args: { command: 'git diff -- "src/patched-empty.ts"' } });
  });

  it('readPiCompaction 沿活跃 parentId 链读取 compaction（忽略废弃分支上的旧压缩条目），readOmpCompaction 异常安全', () => {
    const dir = makeDir();
    const file = join(dir, 'pi-compact.jsonl');
    const lines = [
      JSON.stringify({ type: 'session', version: 3, id: uuidv7At(1_760_000_000_000), timestamp: '2026-12-19T00:00:00.000Z', cwd: '/repo' }),
      JSON.stringify({ type: 'message', id: '00000001', parentId: null, message: { role: 'user', content: [{ type: 'text', text: '旧问题' }] } }),
      JSON.stringify({ type: 'compaction', id: '00000002', parentId: '00000001', summary: 'Pi 原生压缩摘要正文', firstKeptEntryId: '00000003' }),
      JSON.stringify({ type: 'message', id: '00000003', parentId: '00000002', message: { role: 'user', content: [{ type: 'text', text: '压缩后继续 1' }] } }),
      JSON.stringify({ type: 'message', id: '00000004', parentId: '00000003', message: { role: 'user', content: [{ type: 'text', text: '压缩后继续 2' }] } }),
    ];
    writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');

    expect(readPiCompaction(file)).toEqual({
      summary: 'Pi 原生压缩摘要正文',
      postUserTurns: 2,
      nativeCompacted: true,
    });
    expect(readPiCompaction(join(dir, 'missing.jsonl'))).toBeUndefined();
    expect(readOmpCompaction('/nonexistent-cwd', 'not-a-session')).toBeUndefined();

    // 分支式 JSONL：00000002 为废弃分支上的压缩条目，活跃叶节点 00000005 回溯到 00000001，不应误读废弃压缩摘要
    const branched = join(dir, 'pi-branched.jsonl');
    const branchedLines = [
      JSON.stringify({ type: 'session', version: 3, id: uuidv7At(1_760_000_000_000), timestamp: '2026-12-19T00:00:00.000Z', cwd: '/repo' }),
      JSON.stringify({ type: 'message', id: '00000001', parentId: null, message: { role: 'user', content: [{ type: 'text', text: '根问题' }] } }),
      JSON.stringify({ type: 'compaction', id: '00000002', parentId: '00000001', summary: '废弃分支压缩摘要', firstKeptEntryId: '00000003' }),
      JSON.stringify({ type: 'message', id: '00000003', parentId: '00000002', message: { role: 'user', content: [{ type: 'text', text: '废弃分支消息' }] } }),
      JSON.stringify({ type: 'message', id: '00000005', parentId: '00000001', message: { role: 'user', content: [{ type: 'text', text: '活跃分支消息' }] } }),
    ];
    writeFileSync(branched, `${branchedLines.join('\n')}\n`, 'utf8');
    expect(readPiCompaction(branched)).toBeUndefined();

    // 真实 OMP 形态：含无 id 的 title 槽、尾部无 parentId 辅助条目，以及 activeLeafId 指向真实活跃分支
    const ompComplex = join(dir, 'omp-complex.jsonl');
    const ompLines = [
      JSON.stringify({ type: 'session', version: 3, id: uuidv7At(1_760_000_000_000), timestamp: '2026-12-19T00:00:00.000Z', cwd: '/repo' }),
      JSON.stringify({ type: 'title', v: 1, title: 'OMP 标题槽', updatedAt: 1, pad: '   ' }),
      JSON.stringify({ type: 'message', id: '00000001', parentId: null, message: { role: 'user', content: [{ type: 'text', text: '根' }] } }),
      JSON.stringify({ type: 'compaction', id: '00000002', parentId: '00000001', summary: '废弃分支压缩', firstKeptEntryId: '00000003' }),
      JSON.stringify({ type: 'message', id: '00000003', parentId: '00000002', message: { role: 'user', content: [{ type: 'text', text: '废弃分支' }] } }),
      JSON.stringify({ type: 'compaction', id: '00000004', parentId: '00000001', summary: '活跃分支有效压缩', firstKeptEntryId: '00000005' }),
      JSON.stringify({ type: 'message', id: '00000005', parentId: '00000004', message: { role: 'user', content: [{ type: 'text', text: '活跃分支后续提问' }] } }),
      // 延迟账单追加到废弃分支但带 activeLeafId 指向 00000005
      JSON.stringify({ type: 'custom', id: '00000006', parentId: '00000003', activeLeafId: '00000005', customType: 'late-bill' }),
      // 尾部无 parentId 辅助条目与无 id 辅助条目均不得打断或退化活跃链
      JSON.stringify({ type: 'label', id: 'aux-no-parent', label: 'note' }),
      JSON.stringify({ type: 'session_info', name: 'extra' }),
    ];
    writeFileSync(ompComplex, `${ompLines.join('\n')}\n`, 'utf8');
    expect(readPiCompaction(ompComplex)).toEqual({
      summary: '活跃分支有效压缩',
      postUserTurns: 1,
      nativeCompacted: true,
    });

    // 根分叉（两条均 parentId: null）：不得因无非空 parentId 退化回平铺数组而误读废弃根分支压缩
    const rootForked = join(dir, 'root-forked.jsonl');
    const rootForkLines = [
      JSON.stringify({ type: 'session', version: 3, id: uuidv7At(1_760_000_000_000), timestamp: '2026-12-19T00:00:00.000Z', cwd: '/repo' }),
      JSON.stringify({ type: 'compaction', id: 'r1', parentId: null, summary: '废弃根压缩' }),
      JSON.stringify({ type: 'message', id: 'r2', parentId: null, message: { role: 'user', content: [{ type: 'text', text: '新根提问' }] } }),
    ];
    writeFileSync(rootForked, `${rootForkLines.join('\n')}\n`, 'utf8');
    expect(readPiCompaction(rootForked)).toBeUndefined();
  });

  it('piToolCall：非空新建走 bash（toolResult 唯一承载 diff）、空新建映射 write、不完整 diff 回落 bash、无 locations 搜索映射 rg', () => {
    const createNoOld = piToolCall({
      kind: 'tool_call',
      id: 'w1',
      turnId: 1,
      toolCallId: 'w1',
      title: 'src/new.ts',
      toolKind: 'edit',
      status: 'completed',
      locations: ['src/new.ts'],
      content: { diff: { path: 'src/new.ts', oldText: undefined, newText: 'export const x = 1;\n' } },
      createdAt: 1,
    });
    expect(createNoOld).toEqual({
      name: 'bash',
      args: { command: 'git diff -- "src/new.ts"' },
    });

    const createEmpty = piToolCall({
      kind: 'tool_call',
      id: 'w2',
      turnId: 1,
      toolCallId: 'w2',
      title: 'src/empty.ts',
      toolKind: 'edit',
      status: 'completed',
      locations: ['src/empty.ts'],
      content: { diff: { path: 'src/empty.ts', oldText: '', newText: '' } },
      createdAt: 2,
    });
    expect(createEmpty).toEqual({
      name: 'write',
      args: { path: 'src/empty.ts', content: '' },
    });

    const incompleteDiff = piToolCall({
      kind: 'tool_call',
      id: 'w3',
      turnId: 1,
      toolCallId: 'w3',
      title: 'src/del.ts',
      toolKind: 'edit',
      status: 'completed',
      locations: ['src/del.ts'],
      content: { diff: { path: 'src/del.ts', oldText: 'deleted', newText: undefined } },
      createdAt: 3,
    });
    expect(incompleteDiff).toEqual({
      name: 'bash',
      args: { command: 'git diff -- "src/del.ts"' },
    });

    const searchNoLoc = piToolCall({
      kind: 'tool_call',
      id: 's1',
      turnId: 1,
      toolCallId: 's1',
      title: 'findTarget',
      toolKind: 'search',
      status: 'completed',
      createdAt: 4,
    });
    expect(searchNoLoc).toEqual({
      name: 'bash',
      args: { command: 'rg "findTarget"' },
    });
  });
});
