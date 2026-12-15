import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RaceGroup } from '@shared/race';
import {
  RACES_FILE_VERSION,
  RaceRepository,
  normalizeLoadedRoles,
  parseRacesFile,
  reconcileLoaded,
  reconcileLoadedAudits,
} from './RaceRepository';

vi.mock('../log/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const cfg = { engine: 'omp', modelId: 'm' };
function race(over: Partial<RaceGroup> & { stage: RaceGroup['stage'] }): RaceGroup {
  return {
    id: 'r1',
    prompt: 'p',
    cwd: '',
    roles: { racerA: cfg, racerB: cfg, judge: cfg, builder: cfg, auditor: cfg },
    sessions: {},
    annotations: [],
    finalPlanVersion: 0,
    parentSessionId: 'host',
    ...over,
  } as unknown as RaceGroup;
}
const ALIVE = new Set(['host']);

describe('parseRacesFile', () => {
  it('裸数组 = v0；信封 = 其声明版本', () => {
    expect(parseRacesFile([{ id: 'a' }])).toMatchObject({ ok: true, version: 0 });
    expect(parseRacesFile({ schemaVersion: 1, races: [] })).toMatchObject({ ok: true, version: 1, races: [] });
  });

  it('版本高于本程序支持 / 形态非法：拒绝', () => {
    expect(parseRacesFile({ schemaVersion: RACES_FILE_VERSION + 1, races: [] }).ok).toBe(false);
    expect(parseRacesFile({ schemaVersion: 1 }).ok).toBe(false);
    expect(parseRacesFile('x').ok).toBe(false);
    expect(parseRacesFile(null).ok).toBe(false);
  });
});

describe('reconcileLoaded（载入期对账）', () => {
  it('已 done 原样保留', () => {
    const g = race({ stage: 'done', outcome: 'delivered', delivered: true });
    expect(reconcileLoaded([g], ALIVE)[0]).toBe(g);
  });

  it('宿主已删或无宿主：收敛为 aborted 终态且 delivered=false（与 finish() 同一派生）', () => {
    for (const parentSessionId of ['gone', undefined]) {
      const [r] = reconcileLoaded([race({ stage: 'building', parentSessionId })], ALIVE);
      expect(r).toMatchObject({ stage: 'done', outcome: 'aborted', delivered: false });
    }
  });

  it('工作阶段被打断：标 interrupted', () => {
    for (const stage of ['planning', 'rebuttal', 'building', 'auditing', 'repairing'] as const) {
      expect(reconcileLoaded([race({ stage })], ALIVE)[0]?.interrupted).toBe(true);
    }
  });

  it('judging 纯等待用户：不是打断（等采纳 / 已出方案等批注定稿 / finalPlanVersion=0 空批注 / 双批注已收敛 revisionPending=false）', () => {
    expect(reconcileLoaded([race({ stage: 'judging' })], ALIVE)[0]?.interrupted).toBe(false);
    const planned = race({ stage: 'judging', adopt: { strategy: 'adoptA' }, finalPlan: '方案', finalPlanVersion: 1, annotations: [] });
    expect(reconcileLoaded([planned], ALIVE)[0]?.interrupted).toBe(false);
    const versionZero = race({ stage: 'judging', adopt: { strategy: 'adoptA' }, finalPlan: '方案', finalPlanVersion: 0, annotations: [] });
    expect(reconcileLoaded([versionZero], ALIVE)[0]?.interrupted).toBe(false);
    const settledDouble = race({
      stage: 'judging',
      adopt: { strategy: 'adoptA' },
      finalPlan: '方案 v2',
      finalPlanVersion: 2,
      annotations: ['批注1', '批注2'],
      revisionPending: false,
    });
    expect(reconcileLoaded([settledDouble], ALIVE)[0]?.interrupted).toBe(false);
  });

  it('judging 但裁判在出方案（已采纳未出方案）/ 批注已提交待修订：按打断恢复', () => {
    const fusing = race({ stage: 'judging', adopt: { strategy: 'adoptA' } });
    expect(reconcileLoaded([fusing], ALIVE)[0]?.interrupted).toBe(true);
    const revising = race({ stage: 'judging', adopt: { strategy: 'adoptA' }, finalPlan: '方案', finalPlanVersion: 1, annotations: ['改'] });
    expect(reconcileLoaded([revising], ALIVE)[0]?.interrupted).toBe(true);
    const explicitPending = race({
      stage: 'judging',
      adopt: { strategy: 'adoptA' },
      finalPlan: '方案 v2',
      finalPlanVersion: 2,
      annotations: ['改'],
      revisionPending: true,
    });
    expect(reconcileLoaded([explicitPending], ALIVE)[0]?.interrupted).toBe(true);
  });

  it('AI 初审在飞（未收场无推荐未采纳）：评审链已随进程死，按打断恢复；designate / off / 已收场不算', () => {
    const inflight = (preJudgeMode: RaceGroup['preJudgeMode'], extra: Partial<RaceGroup> = {}) =>
      reconcileLoaded([race({ stage: 'judging', preJudgeMode, ...extra })], ALIVE)[0]?.interrupted;
    expect(inflight('auto')).toBe(true);
    expect(inflight('designate')).toBe(false);
    expect(inflight('off')).toBe(false);
    expect(inflight('auto', { preJudgeSettled: true })).toBe(false);
  });
});

describe('normalizeLoadedRoles', () => {
  const fallback = () => 'codex' as const;

  it('退役 omp-rpc → omp；其余字段保留', () => {
    const r = normalizeLoadedRoles({ ...race({ stage: 'planning' }).roles, builder: { engine: 'omp-rpc', modelId: 'x', effort: 'high' } } as never, fallback);
    expect(r.changed).toBe(true);
    expect(r.roles.builder).toEqual({ engine: 'omp', modelId: 'x', effort: 'high' });
  });

  it('未知 / 非字符串引擎：回落到该角色默认引擎', () => {
    const r = normalizeLoadedRoles({ judge: { engine: 'nope', modelId: 'j' }, auditor: { engine: 7, modelId: 'a' } } as never, fallback);
    expect(r.roles.judge?.engine).toBe('codex');
    expect(r.roles.auditor?.engine).toBe('codex');
  });

  it('全部合法：不改动且保持同一引用（不触发无谓落盘）', () => {
    const roles = race({ stage: 'planning' }).roles;
    const r = normalizeLoadedRoles(roles, fallback);
    expect(r.changed).toBe(false);
    expect(r.roles).toBe(roles);
  });
});

describe('RaceRepository（真实文件）', () => {
  let dir: string;
  let file: string;
  const mk = () => new RaceRepository(() => file, () => 'codex');
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'race-repo-'));
    file = join(dir, 'races.json');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('旧裸数组：读出后要求回写；save 升级为 v1 信封；再读无需回写', () => {
    writeFileSync(file, JSON.stringify([race({ stage: 'done', outcome: 'delivered', delivered: true })]));
    const first = mk().load(ALIVE);
    expect(first.groups).toHaveLength(1);
    expect(first.needsWrite).toBe(true);

    mk().save(first.groups);
    const onDisk = JSON.parse(readFileSync(file, 'utf8')) as { schemaVersion: number; races: unknown[] };
    expect(onDisk.schemaVersion).toBe(RACES_FILE_VERSION);
    expect(onDisk.races).toHaveLength(1);

    const second = mk().load(ALIVE);
    expect(second.needsWrite).toBe(false);
    expect(second.groups[0]?.id).toBe('r1');
  });

  it('更高版本文件：拒绝加载，且 save 不会把它冲掉（旧程序不覆盖新数据）', () => {
    const newer = JSON.stringify({ schemaVersion: RACES_FILE_VERSION + 1, races: [{ id: 'future' }], extra: 'keep' });
    writeFileSync(file, newer);
    const repo = mk();
    expect(repo.load(ALIVE).groups).toEqual([]);
    repo.save([race({ stage: 'planning' })]);
    expect(readFileSync(file, 'utf8')).toBe(newer);
  });

  it('文件不存在：空起步、无需回写；损坏文件：空起步不抛', () => {
    expect(mk().load(ALIVE)).toEqual({ groups: [], needsWrite: false });
    writeFileSync(file, '{not json');
    const corrupted = mk();
    expect(corrupted.load(ALIVE)).toEqual({ groups: [], needsWrite: false, loadError: true });
    corrupted.save([race({ stage: 'planning' })]);
    expect(readFileSync(file, 'utf8')).toBe('{not json');
  });

  it('载入期引擎归一要求回写', () => {
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, races: [{ ...race({ stage: 'done' }), roles: { builder: { engine: 'omp-rpc', modelId: 'x' } } }] }));
    const r = mk().load(ALIVE);
    expect(r.needsWrite).toBe(true);
    expect(r.groups[0]?.roles.builder?.engine).toBe('omp');
  });

  it('载入期自动纠偏历史审计与修复台账（含 outcome/done/重复父标题/在途续跑标记），写回前留 .bak 备份且防畸形数据', () => {
    const body = [
      '### 必须修复的问题',
      ...Array.from({ length: 10 }, (_, i) => [
        `${i + 1}. **顶层问题 ${i + 1}**：核心原因说明。`,
        `   - 子项细节 ${i + 1}-a：具体文件位置。`,
        `   - 子项细节 ${i + 1}-b：修复要求。`,
      ]).flat(),
    ].join('\n');
    const legacyFlat20 = body
      .split('\n')
      .slice(1)
      .map((l) => l.trim().replace(/^(?:\d+\.\s+|-\s+)/, ''))
      .slice(0, 20);
    const staleAudit = { passed: false, issues: legacyFlat20, body };
    const dupBody = [
      '### 必须修复的问题',
      '1. **缺少测试**：',
      '   - `a.ts` 缺少空值用例。',
      '2. **缺少测试**：',
      '   - `b.ts` 缺少重试用例。',
    ].join('\n');
    const dupLegacy = ['`a.ts` 缺少空值用例。', '`b.ts` 缺少重试用例。'];
    const rawDisk = JSON.stringify({
      schemaVersion: RACES_FILE_VERSION,
      races: [
        {
          ...race({ id: 'r-open', stage: 'repairing', repairRound: 2 }),
          audit: staleAudit,
          repairHistory: [
            { round: 1, trigger: staleAudit, outcome: staleAudit, startedAt: 50, endedAt: 80, builderStartedFor: 'b1' },
            { round: 2, trigger: staleAudit, startedAt: 100, builderStartedFor: 'b1' },
          ],
        },
        {
          ...race({ id: 'r-done-dup', stage: 'done' }),
          audit: { passed: false, issues: dupLegacy, body: dupBody },
        },
      ],
    });
    writeFileSync(file, rawDisk);

    const repo = mk();
    const first = repo.load(ALIVE);
    expect(first.needsWrite).toBe(true);
    expect(first.groups[0]?.audit?.issues).toHaveLength(10);
    expect(first.groups[0]?.audit?.issues[9]).toContain('顶层问题 10');
    expect(first.groups[0]?.repairHistory?.[0]?.trigger.issues).toHaveLength(10);
    expect(first.groups[0]?.repairHistory?.[0]?.outcome?.issues).toHaveLength(10);
    // 已结束轮次不标续跑补发；仍在途且 builderStartedFor 已落位的轮次标 triggerReconciledPending
    expect(first.groups[0]?.repairHistory?.[0]?.triggerReconciledPending).toBeUndefined();
    expect(first.groups[0]?.repairHistory?.[1]?.triggerReconciledPending).toBe(true);
    // 已完赛场次 + 重复父标题不同子项正确保留两条
    expect(first.groups[1]?.audit?.issues).toEqual([
      '**缺少测试**：`a.ts` 缺少空值用例。',
      '**缺少测试**：`b.ts` 缺少重试用例。',
    ]);

    repo.save(first.groups);
    // 覆盖前已生成可恢复备份
    const backupFile = `${file}.v${RACES_FILE_VERSION}.bak`;
    expect(existsSync(backupFile)).toBe(true);
    expect(readFileSync(backupFile, 'utf8')).toBe(rawDisk);

    const second = mk().load(ALIVE);
    expect(second.needsWrite).toBe(false);
    expect(reconcileLoadedAudits(second.groups[0]!).changed).toBe(false);
    expect(reconcileLoadedAudits(second.groups[0]!).group).toBe(second.groups[0]);
    // 二次加载不丢失待消费的 triggerReconciledPending
    expect(second.groups[0]?.repairHistory?.[1]?.triggerReconciledPending).toBe(true);

    // 畸形记录（非数组 issues / 缺 trigger / 非字符串 body）不得抛错导致整份 races.json 进入 readOnly
    writeFileSync(
      file,
      JSON.stringify({
        schemaVersion: RACES_FILE_VERSION,
        races: [
          {
            ...race({ id: 'r-malformed', stage: 'done' }),
            audit: { passed: false, issues: 'corrupted' as unknown as string[], body },
            repairHistory: [{ round: 1, startedAt: 1 } as unknown as NonNullable<RaceGroup['repairHistory']>[number]],
          },
          {
            ...race({ id: 'r-bad-body-num', stage: 'done' }),
            audit: { passed: false, issues: ['数字正文'], body: 123 as unknown as string },
          },
          {
            ...race({ id: 'r-bad-body-obj', stage: 'done' }),
            audit: { passed: false, issues: ['对象正文'], body: { bad: 1 } as unknown as string },
          },
          {
            ...race({ id: 'r-bad-body-arr', stage: 'done' }),
            audit: { passed: false, issues: ['数组正文'], body: ['bad'] as unknown as string },
          },
          {
            ...race({ id: 'r-custom', stage: 'done' }),
            audit: { passed: false, issues: ['手工自定义条目'], body },
          },
        ],
      }),
    );
    const malformedRepo = mk();
    const malformedRes = malformedRepo.load(ALIVE);
    expect(malformedRes.loadError).toBeUndefined();
    expect(malformedRes.needsWrite).toBe(true);
    expect(malformedRes.groups).toHaveLength(5);
    expect(malformedRes.groups[1]?.audit?.body).toBeUndefined();
    expect(malformedRes.groups[2]?.audit?.body).toBeUndefined();
    expect(malformedRes.groups[3]?.audit?.body).toBeUndefined();
    expect(malformedRes.groups[4]?.audit?.issues).toEqual(['手工自定义条目']);
    // 清理后二次加载幂等
    malformedRepo.save(malformedRes.groups);
    const malformedRes2 = mk().load(ALIVE);
    expect(malformedRes2.loadError).toBeUndefined();
    expect(malformedRes2.needsWrite).toBe(false);
  });
});
