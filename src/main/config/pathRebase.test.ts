/**
 * pathRebase 单测 —— 数据目录迁移后的持久化数据路径改写纯函数。
 * 全部纯数据断言（不碰磁盘、不 mock electron）；Windows 分隔符/大小写
 * 语义用显式值覆盖。
 */

import { describe, expect, it } from 'vitest';

import type { UnifiedMessage } from '@shared/types';
import {
  rebasePath,
  rebaseCronTasks,
  rebaseMessages,
  rebaseOutbox,
  rebasePiSessionHeaderCwd,
  rebaseRaces,
  rebaseSessionMetas,
} from './pathRebase';

const OLD = 'C:\\Users\\u\\AppData\\Roaming\\CyberSlots';
const NEW = 'D:\\data\\cyberslots';

describe('rebasePath', () => {
  it('前缀命中改写（含大小写不敏感与正反斜杠混用）', () => {
    expect(rebasePath(`${OLD}\\pasted\\a.png`, OLD, NEW)).toBe(`${NEW}\\pasted\\a.png`);
    expect(rebasePath(`c:\\users\\U\\appdata\\roaming\\cyberslots\\pasted\\a.png`, OLD, NEW)).toBe(
      `${NEW}\\pasted\\a.png`,
    );
    expect(rebasePath('C:/Users/u/AppData/Roaming/CyberSlots/pasted/a.png', OLD, NEW)).toBe(
      `${NEW}\\pasted/a.png`,
    );
  });

  it('非前缀路径原样；边界不误吞兄弟目录', () => {
    expect(rebasePath('C:\\Users\\u\\AppData\\Roaming\\CyberSlots2\\x.png', OLD, NEW)).toBe(
      'C:\\Users\\u\\AppData\\Roaming\\CyberSlots2\\x.png',
    );
    expect(rebasePath('D:\\work\\a.png', OLD, NEW)).toBe('D:\\work\\a.png');
    expect(rebasePath(OLD, OLD, NEW)).toBe(NEW);
  });

  it('POSIX/macOS 路径使用正斜杠拼接，保留大小写敏感并拦截兄弟目录', () => {
    const macOld = '/Users/alice/Library/Application Support/CyberSlots';
    const macNew = '/Volumes/Work/CyberSlotsData';
    expect(rebasePath(`${macOld}/pasted/a.png`, macOld, macNew)).toBe(`${macNew}/pasted/a.png`);
    expect(rebasePath(`${macOld}/scratch/s1`, macOld, macNew)).toBe(`${macNew}/scratch/s1`);
    expect(rebasePath(`${macOld}2/pasted/a.png`, macOld, macNew)).toBe(`${macOld}2/pasted/a.png`);
    expect(rebasePath('/Users/Alice/Library/Application Support/CyberSlots/pasted/a.png', macOld, macNew)).toBe(
      '/Users/Alice/Library/Application Support/CyberSlots/pasted/a.png',
    );
  });

  it('大小写不敏感卷与 NFC/NFD 路径也改写，敏感卷不做错误折叠', () => {
    const macOld = '/Users/alice/Library/Application Support/CyberSlots';
    const macNew = '/Volumes/Work/CyberSlotsData';
    const caseAlias = '/Users/Alice/Library/Application Support/cyberslots/pasted/a.png';
    expect(rebasePath(caseAlias, macOld, macNew, { caseInsensitive: true })).toBe(`${macNew}/pasted/a.png`);
    expect(rebasePath(caseAlias, macOld, macNew, { caseInsensitive: false })).toBe(caseAlias);
    const decomposedOld = '/Users/alice/Cafe\u0301';
    expect(rebasePath('/Users/alice/Café/pasted/a.png', decomposedOld, macNew, { caseInsensitive: true })).toBe(
      `${macNew}/pasted/a.png`,
    );
    expect(rebasePath('/Users/alice/Cafe\u0301/pasted/a.png', '/Users/alice/Café', macNew, { caseInsensitive: true })).toBe(
      `${macNew}/pasted/a.png`,
    );
  });

  it('空输入原样', () => {
    expect(rebasePath('', OLD, NEW)).toBe('');
    expect(rebasePath('x', '', NEW)).toBe('x');
  });
});

describe('rebaseMessages', () => {
  const oldImg = `${OLD}\\pasted\\a.png`;
  const newImg = `${NEW}\\pasted\\a.png`;

  it('user 消息 attachments + text 魔法贴标记同步改写', () => {
    const msgs: UnifiedMessage[] = [
      {
        kind: 'user',
        id: 'm1',
        turnId: 1,
        createdAt: 1,
        text: `看一下这张图 a.png(${oldImg})`,
        attachments: [oldImg],
      },
      { kind: 'thinking', id: 'm2', turnId: 1, text: 'x', streaming: false, createdAt: 1 },
    ];
    const r = rebaseMessages(msgs, OLD, NEW);
    expect(r.changed).toBe(true);
    const u = r.msgs[0] as Extract<UnifiedMessage, { kind: 'user' }>;
    expect(u.attachments).toEqual([newImg]);
    expect(u.text).toBe(`看一下这张图 a.png(${newImg})`);
    // 未命中消息原引用不动。
    expect(r.msgs[1]).toBe(msgs[1]);
  });

  it('外部路径附件不动（changed=false 返回原引用）', () => {
    const msgs: UnifiedMessage[] = [
      { kind: 'user', id: 'm1', turnId: 1, createdAt: 1, text: 'D:\\work\\b.png', attachments: ['D:\\work\\b.png'] },
    ];
    const r = rebaseMessages(msgs, OLD, NEW);
    expect(r.changed).toBe(false);
    expect(r.msgs).toBe(msgs);
  });

  it('selections 三型：CodeSelection.path / TerminalSelection.cwd 改写，Annotation 原样', () => {
    const msg = {
      kind: 'user',
      id: 'm1',
      turnId: 1,
      createdAt: 1,
      text: '',
      selections: [
        { id: 's1', path: `${OLD}\\scratch\\x\\f.ts`, fileName: 'f.ts', startLine: 1, endLine: 2, text: '' },
        { id: 's2', termId: 't1', cwd: `${OLD}\\scratch\\x`, text: '' },
        { id: 's3', kind: 'annotation', instruction: '', box: { x: 0, y: 0, width: 1, height: 1 } },
      ],
    } as unknown as UnifiedMessage;
    const msgs: UnifiedMessage[] = [msg];
    const r = rebaseMessages(msgs, OLD, NEW);
    expect(r.changed).toBe(true);
    const u = r.msgs[0] as unknown as { selections: Array<{ path?: string; cwd?: string; kind?: string }> };
    expect(u.selections[0]!.path).toBe(`${NEW}\\scratch\\x\\f.ts`);
    expect(u.selections[1]!.cwd).toBe(`${NEW}\\scratch\\x`);
    expect(u.selections[2]).toEqual((msg as unknown as { selections: unknown[] }).selections[2]);
  });

  it('非数组输入原样返回 changed=false', () => {
    const r = rebaseMessages('garbage', OLD, NEW);
    expect(r.changed).toBe(false);
    expect(r.msgs).toBe('garbage');
  });
});

describe('rebaseSessionMetas', () => {
  it('scratch cwd / workspaceRoots 改写，普通项目 cwd 不动', () => {
    const metas = [
      { id: 's1', cwd: `${OLD}\\scratch\\abc` },
      { id: 's2', cwd: 'D:\\work\\proj', workspaceRoots: ['D:\\work\\proj'] },
      { id: 's3', cwd: 'D:\\p', workspaceRoots: ['D:\\p', `${OLD}\\scratch\\s3`] },
    ];
    const r = rebaseSessionMetas(metas, OLD, NEW);
    expect(r.changed).toBe(true);
    expect(r.metas[0]!.cwd).toBe(`${NEW}\\scratch\\abc`);
    expect(r.metas[1]).toBe(metas[1]);
    expect(r.metas[2]!.workspaceRoots).toEqual(['D:\\p', `${NEW}\\scratch\\s3`]);
  });

  it('worktree.entries[].path（userData 检出）改写；sourceRepo/repoRoot 不动', () => {
    const metas = [
      {
        id: 's1',
        cwd: `${OLD}\\worktrees\\a1b2c3d4\\cs-0906-x4k2`,
        worktree: {
          branch: 'cs/0906-x4k2',
          entries: [
            {
              sourceRepo: 'D:\\work\\proj',
              repoRoot: 'D:\\work\\proj',
              branch: 'cs/0906-x4k2',
              path: `${OLD}\\worktrees\\a1b2c3d4\\cs-0906-x4k2`,
              managed: true,
              baseCommit: 'deadbeef',
            },
          ],
        },
      },
    ];
    const r = rebaseSessionMetas(metas, OLD, NEW);
    expect(r.changed).toBe(true);
    const e = r.metas[0]!.worktree!.entries[0]!;
    expect(e.path).toBe(`${NEW}\\worktrees\\a1b2c3d4\\cs-0906-x4k2`);
    expect(e.repoRoot).toBe('D:\\work\\proj');
    expect(e.sourceRepo).toBe('D:\\work\\proj');
  });

  it('Pi 的 userData 下绝对路径 engineSessionId 随迁移改写；UUID 型 engineSessionId 不动', () => {
    const metas = [
      { id: 'pi-1', cwd: 'D:\\work\\proj', engineSessionId: `${OLD}\\pi-sessions\\2026-12-19_abc.jsonl` },
      { id: 'cl-1', cwd: 'D:\\work\\proj', engineSessionId: '019c1234-5678-7abc-8def-0123456789ab' },
    ];
    const r = rebaseSessionMetas(metas, OLD, NEW);
    expect(r.changed).toBe(true);
    expect(r.metas[0]!.engineSessionId).toBe(`${NEW}\\pi-sessions\\2026-12-19_abc.jsonl`);
    expect(r.metas[1]).toBe(metas[1]);
  });
});

describe('rebaseCronTasks / rebaseRaces', () => {
  it('attachments 命中改写；无附件原引用返回', () => {
    const tasks = [
      { id: 't1', name: 'a', prompt: 'x', attachments: [`${OLD}\\cron-attachments\\t1\\a.png`] },
      { id: 't2', name: 'b', prompt: 'y' },
    ];
    const r = rebaseCronTasks(tasks, OLD, NEW);
    expect(r.changed).toBe(true);
    expect(r.tasks[0]!.attachments).toEqual([`${NEW}\\cron-attachments\\t1\\a.png`]);

    const groups = [{ id: 'g1', attachments: [`${OLD}\\pasted\\b.png`] }, { id: 'g2' }];
    const rg = rebaseRaces(groups, OLD, NEW);
    expect(rg.changed).toBe(true);
    expect(rg.groups[0]!.attachments).toEqual([`${NEW}\\pasted\\b.png`]);
    expect(rg.groups[1]).toBe(groups[1]);
  });
});

describe('rebaseOutbox', () => {
  it('排队消息 attachments/selections 改写；未命中队列原引用', () => {
    const outbox = {
      s1: [{ id: 'q1', text: 'x', attachments: [`${OLD}\\pasted\\c.png`] }],
      s2: [{ id: 'q2', text: 'y' }],
    };
    const r = rebaseOutbox(outbox, OLD, NEW);
    expect(r.changed).toBe(true);
    expect(r.outbox.s1![0]!.attachments).toEqual([`${NEW}\\pasted\\c.png`]);
    expect(r.outbox.s2).toBe(outbox.s2);
  });

  it('非对象输入原样返回', () => {
    expect(rebaseOutbox(null, OLD, NEW).changed).toBe(false);
    expect(rebaseOutbox('x', OLD, NEW).outbox).toBe('x');
  });
});

describe('POSIX 含反斜杠兄弟路径防护', () => {
  it('POSIX 路径里允许含反斜杠文件名，不得被当成 Windows 分隔符误匹配/改写', () => {
    expect(rebasePath('/Users/alice/data\\foo/bar.png', '/Users/alice/data', '/Volumes/New')).toBe(
      '/Users/alice/data\\foo/bar.png',
    );
    expect(rebasePath('/Users/alice/data/sub\\file.png', '/Users/alice/data', '/Volumes/New')).toBe(
      '/Volumes/New/sub\\file.png',
    );
  });
});

describe('Pi 会话迁移：engineSessionCwd / forkPendingFromId / JSONL 首行 cwd 联动', () => {
  it('rebaseSessionMetas 仅对白名单内已验证的 Pi 会话同步改写 engineSessionCwd；失败 Pi 与非 Pi 引擎一律保持旧 cwd 阻断', () => {
    const metas = [
      {
        id: 'pi-ok',
        engine: 'pi',
        cwd: `${OLD}\\scratch-chats\\pi-ok`,
        engineSessionCwd: `${OLD}\\scratch-chats\\pi-ok`,
        engineSessionId: `${OLD}\\pi-sessions\\ok.jsonl`,
        forkPendingFromId: `${OLD}\\pi-sessions\\parent.jsonl`,
      },
      {
        id: 'pi-hdr-failed',
        engine: 'pi',
        cwd: `${OLD}\\scratch-chats\\pi-fail`,
        engineSessionId: `${OLD}\\pi-sessions\\fail.jsonl`,
      },
      {
        id: 'dsh-ext',
        engine: 'dsh',
        cwd: `${OLD}\\scratch-chats\\dsh-ext`,
        engineSessionCwd: `${OLD}\\scratch-chats\\dsh-ext`,
        engineSessionId: '00000000-0000-4000-8000-000000000002',
      },
    ];
    const r = rebaseSessionMetas(metas, OLD, NEW, {
      verifiedPiSessionFiles: new Set([`${NEW}/pi-sessions/ok.jsonl`]),
    });
    expect(r.changed).toBe(true);
    expect(r.metas[0]!.cwd).toBe(`${NEW}\\scratch-chats\\pi-ok`);
    expect(r.metas[0]!.engineSessionCwd).toBe(`${NEW}\\scratch-chats\\pi-ok`);
    expect(r.metas[0]!.engineSessionId).toBe(`${NEW}\\pi-sessions\\ok.jsonl`);
    expect(r.metas[0]!.forkPendingFromId).toBe(`${NEW}\\pi-sessions\\parent.jsonl`);
    // 首行改写失败（未入白名单）且原无 engineSessionCwd：锚定旧 cwd，确保 cwdBoundResumeBlocked 阻断误在旧目录恢复
    expect(r.metas[1]!.cwd).toBe(`${NEW}\\scratch-chats\\pi-fail`);
    expect(r.metas[1]!.engineSessionCwd).toBe(`${OLD}\\scratch-chats\\pi-fail`);
    // 非 Pi 外部存储引擎（dsh/omp/opencode/antigravity）：内部 cwd 未随迁改写，engineSessionCwd 必须留在旧根
    expect(r.metas[2]!.cwd).toBe(`${NEW}\\scratch-chats\\dsh-ext`);
    expect(r.metas[2]!.engineSessionCwd).toBe(`${OLD}\\scratch-chats\\dsh-ext`);
  });

  it('rebasePiSessionHeaderCwd 仅改写首行 session.cwd 并原样保留后续行与 CRLF；损坏/非 session 首行标 validHeader=false', () => {
    const body = '{"type":"message","id":"a1","parentId":null}\r\n';
    const raw = `${JSON.stringify({ type: 'session', version: 3, id: 's1', cwd: `${OLD}\\scratch-chats\\s1` })}\r\n${body}`;
    const r = rebasePiSessionHeaderCwd(raw, OLD, NEW);
    expect(r.changed).toBe(true);
    expect(r.validHeader).toBe(true);
    const [first, ...rest] = r.content.split('\r\n');
    expect((JSON.parse(first!) as { cwd: string }).cwd).toBe(`${NEW}\\scratch-chats\\s1`);
    expect(rest.join('\r\n')).toBe(body);

    // 外部仓库 cwd 不命中 oldRoot → validHeader=true 且不改动
    const external = `${JSON.stringify({ type: 'session', version: 3, id: 's2', cwd: 'E:\\external\\repo' })}\n`;
    expect(rebasePiSessionHeaderCwd(external, OLD, NEW)).toEqual({ changed: false, content: external, validHeader: true });

    // 损坏 / 空 / 非 session 首行 → validHeader=false
    expect(rebasePiSessionHeaderCwd('', OLD, NEW)).toEqual({ changed: false, content: '', validHeader: false });
    expect(rebasePiSessionHeaderCwd('{bad-json\n', OLD, NEW)).toEqual({ changed: false, content: '{bad-json\n', validHeader: false });
    expect(rebasePiSessionHeaderCwd('{"type":"message","cwd":"x"}\n', OLD, NEW)).toEqual({
      changed: false,
      content: '{"type":"message","cwd":"x"}\n',
      validHeader: false,
    });
  });
});
