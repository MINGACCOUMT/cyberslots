import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false },
}));

import { ASK_BACK_OPTION_ID, type EngineEvent } from '@shared/types';
import { EngineSessionPipeline } from '../ir';
import { DEFAULT_OMP_FALLBACK_PROFILE } from '../plugins/omp.plugin';
import { TurnWatchdog } from '../turnWatchdog';
import { OmpApprovalMode } from './approvalMode';
import { OmpControlPlane } from './ompControlPlane';
import type { OmpFrame } from './rpcTransport';

type PermissionRequest = Extract<EngineEvent, { type: 'permission.request' }>;

function setup(opts: boolean | { unattended?: boolean; readOnly?: boolean; mode?: 'default' | 'auto' | 'yolo' } = false) {
  const unattended = typeof opts === 'boolean' ? opts : (opts.unattended ?? false);
  const readOnly = typeof opts === 'boolean' ? false : (opts.readOnly ?? false);
  const mode = typeof opts === 'boolean' ? 'default' : (opts.mode ?? 'default');
  const events: EngineEvent[] = [];
  const sent: OmpFrame[] = [];
  const planDocs: Array<{ turnId: number; text: string }> = [];
  let planExitSynced = 0;
  const requestMock = vi.fn().mockResolvedValue({ success: true });
  const pipeline = new EngineSessionPipeline({
    engine: 'omp',
    sessionId: 'cp-test',
    emit: (e) => events.push(e),
    profile: DEFAULT_OMP_FALLBACK_PROFILE,
  });
  const kernel = pipeline.turnKernel;
  const turnWatchdog = new TurnWatchdog(() => 5, () => {}, () => {});
  const approvalMode = new OmpApprovalMode(mode, {
    hasActiveTurn: () => true,
    hasSession: () => true,
    isDisposed: () => false,
    emitModes: () => {},
    pendingApprovalIds: () => [],
    approve: () => {},
    respawn: async () => mode,
    reportError: () => {},
    reportStatus: () => {},
    logError: () => {},
  });

  const cp = new OmpControlPlane({
    kernel,
    applyDecodeResult: (result) => pipeline.applyDecodeResult(result),
    questionKernel: pipeline.question,
    settleQuestionsOnTurnEnd: (opts) => pipeline.settleQuestionsOnTurnEnd(opts),
    turnWatchdog,
    approvalMode,
    getCwd: () => '/tmp/project',
    getUnattended: () => unattended,
    getReadOnly: () => readOnly,
    getHostMcpServers: () => undefined,
    getTurnId: () => 1,
    hasActiveTurn: () => true,
    getTransport: () => ({
      send: (f) => {
        sent.push(f);
      },
      request: requestMock,
      maxOutboundBytes: 64 * 1024,
    }),
    requireTransport: () => ({ request: requestMock }),
    emitError: (source, message, code) => events.push({ type: 'error', source, message, ...(code ? { code } : {}) }),
    emitQuestionRequest: (req) => events.push({ type: 'permission.request', ...req, isQuestion: true }),
    emitPlanDocument: (turnId, text) => {
      planDocs.push({ turnId, text });
    },
    onPlanApprovalSettled: () => {
      planExitSynced += 1;
    },
  });

  return { cp, events, sent, requestMock, pipeline, planDocs, getPlanExitSynced: () => planExitSynced };
}

const cards = (events: EngineEvent[]): PermissionRequest[] =>
  events.filter((e): e is PermissionRequest => e.type === 'permission.request');

const awaitingCount = (events: EngineEvent[]): number =>
  events.filter((e) => e.type === 'session.status' && e.status === 'awaiting').length;

const resolvedIds = (events: EngineEvent[]): string[] =>
  events.filter((e) => e.type === 'permission.resolved').map((e) => e.requestId);

describe('OmpControlPlane', () => {
  it('routes approval requests and answers by exact option value', () => {
    const { cp, events, sent } = setup();
    cp.onExtensionUiRequest({
      type: 'extension_ui_request',
      id: 'ui-1',
      method: 'select',
      title: 'Allow tool: bash ls',
      options: ['Approve', 'Deny'],
    });
    expect(events.some((e) => e.type === 'permission.request' && !e.isQuestion && e.requestId === 'ui-1')).toBe(true);
    cp.answerPermission('ui-1', 'Approve', 'ok', 'ok');
    expect(sent).toContainEqual({ type: 'extension_ui_response', id: 'ui-1', value: 'Approve' });
  });

  it('collects rich ask answers and rejects URI requests explicitly', () => {
    const { cp, events, sent } = setup();
    cp.onExtensionUiRequest({
      type: 'extension_ui_request',
      id: 'ask-1',
      method: 'ask',
      questions: [{ id: 'q1', question: 'Pick?', options: [{ label: 'A' }, { label: 'B' }] }],
    });
    expect(events.some((e) => e.type === 'permission.request' && e.isQuestion && e.requestId === 'ask-1#0')).toBe(true);
    cp.answerPermission('ask-1#0', 'A', undefined, undefined);
    expect(sent).toContainEqual({
      type: 'extension_ui_response',
      id: 'ask-1',
      answers: [{ id: 'q1', selectedOptions: ['A'] }],
    });

    cp.onHostUriRequest({ type: 'host_uri_request', id: 'uri-1', operation: 'read', url: 'foo://bar' });
    expect(sent).toContainEqual({
      type: 'host_uri_result',
      id: 'uri-1',
      isError: true,
      error: 'Cyberslots publishes no URI schemes',
    });
  });

  it('K6 单账：提问只记进注入的 pipeline.question（不另建第二本账）', () => {
    const { cp, events, pipeline } = setup();
    cp.onExtensionUiRequest({
      type: 'extension_ui_request',
      id: 'sel-ledger',
      method: 'select',
      title: 'Pick one',
      options: ['A', 'B'],
    });
    expect(cards(events)).toHaveLength(1);
    expect(pipeline.question.pendingIds()).toEqual(['sel-ledger']);
    // 私有账本若仍存在，pipeline 会看不到这张卡。
    expect(pipeline.question.getQuestion('sel-ledger')?.status).toBe('pending');
  });

  it('reopen 三态：__back__ 重出的 ask/form 卡带 reopen=true，普通开卡不带该键', () => {
    const { cp, events } = setup();
    cp.onExtensionUiRequest({
      type: 'extension_ui_request',
      id: 'ask-back',
      method: 'ask',
      questions: [
        { id: 'a', question: 'A?', options: [{ label: 'x' }, { label: 'y' }] },
        { id: 'b', question: 'B?', options: [{ label: 'z' }, { label: 'w' }] },
      ],
    });
    expect(cards(events)[0]).not.toHaveProperty('reopen');
    cp.answerPermission('ask-back#0', 'x');
    expect(cards(events)[1]).not.toHaveProperty('reopen');

    cp.answerPermission('ask-back#1', ASK_BACK_OPTION_ID);
    const back = cards(events)[2]!;
    expect(back.requestId).toBe('ask-back#0');
    expect(back.reopen).toBe(true);

    cp.answerPermission('ask-back#0', 'y');
    const forward = cards(events)[3]!;
    expect(forward.requestId).toBe('ask-back#1');
    expect(forward.reopen).toBe(true);

    cp.onExtensionUiRequest({
      type: 'extension_ui_request',
      id: 'form-back',
      method: 'form',
      html: `<form>
        <fieldset><legend>Color</legend><label><input type="radio" name="color" value="red" checked> red</label></fieldset>
        <fieldset><legend>Size</legend><label><input type="radio" name="size" value="small" checked> small</label></fieldset>
      </form>`,
    });
    const formFirst = cards(events)[4]!;
    expect(formFirst.requestId).toBe('form-back#0');
    expect(formFirst).not.toHaveProperty('reopen');
    cp.answerPermission('form-back#0', 'red');
    expect(cards(events)[5]!.requestId).toBe('form-back#1');
    cp.answerPermission('form-back#1', ASK_BACK_OPTION_ID);
    const formBack = cards(events)[6]!;
    expect(formBack.requestId).toBe('form-back#0');
    expect(formBack.reopen).toBe(true);
  });

  it('已 settled duplicate：同一单值/表单帧重放不再出卡、不再切 awaiting', () => {
    const { cp, events, pipeline } = setup();
    const formFrame: OmpFrame = {
      type: 'extension_ui_request',
      id: 'form-dup',
      method: 'form',
      html: '<form><fieldset><legend>Mode</legend><label><input type="radio" name="mode" value="a"> A</label></fieldset></form>',
    };
    cp.onExtensionUiRequest(formFrame);
    cp.answerPermission('form-dup#0', 'a');
    expect(cards(events)).toHaveLength(1);
    expect(pipeline.question.getQuestion('form-dup#0')?.status).toBe('settled');
    const awaitingBefore = awaitingCount(events);
    const eventCountBefore = events.length;

    cp.onExtensionUiRequest(formFrame);
    expect(cards(events)).toHaveLength(1);
    expect(events.length).toBe(eventCountBefore);
    expect(awaitingCount(events)).toBe(awaitingBefore);

    const selectFrame: OmpFrame = {
      type: 'extension_ui_request',
      id: 'sel-dup',
      method: 'select',
      title: 'Pick one',
      options: ['A', 'B'],
    };
    cp.onExtensionUiRequest(selectFrame);
    cp.answerPermission('sel-dup', 'A');
    expect(cards(events)).toHaveLength(2);
    const awaitingAfterSelect = awaitingCount(events);
    const selectCountBefore = events.length;

    cp.onExtensionUiRequest(selectFrame);
    expect(cards(events)).toHaveLength(2);
    expect(events.length).toBe(selectCountBefore);
    expect(awaitingCount(events)).toBe(awaitingAfterSelect);
    expect(pipeline.question.getQuestion('sel-dup')?.status).toBe('settled');
  });

  it('回合末/取消收口：K6 统一结算，本地 pendingSingles / flow 镜像同步清空', () => {
    const { cp, events, sent, pipeline } = setup();
    cp.onExtensionUiRequest({
      type: 'extension_ui_request',
      id: 'ask-settle',
      method: 'ask',
      questions: [
        { id: 'a', question: 'A?', options: [{ label: 'x' }] },
        { id: 'b', question: 'B?', options: [{ label: 'z' }] },
      ],
    });
    expect(pipeline.question.pendingIds()).toEqual(['ask-settle#0']);

    cp.settleOpenQuestions('turn-end');
    expect(pipeline.question.pendingCount()).toBe(0);
    expect(resolvedIds(events)).toContain('ask-settle#0');

    // 本地镜像已清：旧 id 的作答不再产生任何出站帧。
    const sentBefore = sent.length;
    cp.answerPermission('ask-settle#0', 'x');
    expect(sent.length).toBe(sentBefore);

    // 再次收口是幂等的（无新事件）。
    const eventCountBefore = events.length;
    cp.settleOpenQuestions('turn-end');
    expect(events.length).toBe(eventCountBefore);

    // cancel 路径同样走 pipeline/K6：单值卡被结清，且引擎收到 cancelled 回执。
    cp.onExtensionUiRequest({
      type: 'extension_ui_request',
      id: 'sel-withdraw',
      method: 'select',
      title: 'Pick one',
      options: ['A', 'B', 'Other (type your own)'],
    });
    expect(pipeline.question.pendingIds()).toEqual(['sel-withdraw']);
    cp.withdrawPendingInputs('cancel');
    expect(pipeline.question.pendingCount()).toBe(0);
    expect(resolvedIds(events)).toContain('sel-withdraw');
    expect(sent).toContainEqual({ type: 'extension_ui_response', id: 'sel-withdraw', cancelled: true });
  });

  it('<booldeck> 表单：按卡出卡（是/否/跳过、支持回退），提交布尔 data 并省略跳过项', () => {
    const { cp, events, sent, pipeline } = setup();
    cp.onExtensionUiRequest({
      type: 'extension_ui_request',
      id: 'deck-1',
      method: 'form',
      html: `<form>
        <input type="hidden" name="trace" value="t1">
        <booldeck yes="Approve step" no="Reject step">
          <card name="first"><p>Keep change A?</p></card>
          <card name="second" yes="Yes" no="No"><p>Keep change B?</p></card>
        </booldeck>
      </form>`,
    });

    expect(cards(events)).toHaveLength(1);
    const firstCard = cards(events)[0]!;
    expect(firstCard.requestId).toBe('deck-1#0');
    expect(firstCard.allowFreeText).toBe(false);
    expect(firstCard.options.map((o) => o.optionId)).toEqual(['true', 'false', 'skip']);
    expect(firstCard.options[0]!.name).toBe('Approve step');
    expect(firstCard.options[1]!.name).toBe('Reject step');

    cp.answerPermission('deck-1#0', 'true');
    const secondCard = cards(events)[1]!;
    expect(secondCard.requestId).toBe('deck-1#1');
    expect(secondCard.canBack).toBe(true);

    // 跳过第二张卡 → omitted from data；第一张卡按布尔 true 提交
    cp.answerPermission('deck-1#1', 'skip');
    expect(pipeline.question.pendingCount()).toBe(0);
    expect(sent).toContainEqual({
      type: 'extension_ui_response',
      id: 'deck-1',
      data: { trace: 't1', first: true },
    });
  });

  it('<booldeck> 卡片取消整单 → 回 { cancelled: true }', () => {
    const { cp, sent } = setup();
    cp.onExtensionUiRequest({
      type: 'extension_ui_request',
      id: 'deck-cancel',
      method: 'form',
      html: `<form><booldeck><card name="a"><p>Proceed?</p></card></booldeck></form>`,
    });
    cp.answerPermission('deck-cancel#0', undefined);
    expect(sent).toContainEqual({ type: 'extension_ui_response', id: 'deck-cancel', cancelled: true });
  });

  it('select 带 approval:true 时即使选项非标准 Approve/Deny 也按审批卡建卡并支持自动批准回落', () => {
    const interactive = setup(false);
    interactive.cp.onExtensionUiRequest({
      type: 'extension_ui_request',
      id: 'sel-app-1',
      method: 'select',
      title: 'Allow extension action?',
      options: ['Grant once', 'Reject'],
      approval: true,
    });
    expect(cards(interactive.events)).toMatchObject([
      { requestId: 'sel-app-1', isQuestion: false, title: '需要授权' },
    ]);
    interactive.cp.answerPermission('sel-app-1', 'Grant once');
    expect(interactive.sent).toContainEqual({
      type: 'extension_ui_response',
      id: 'sel-app-1',
      value: 'Grant once',
    });

    const unattended = setup(true);
    unattended.cp.onExtensionUiRequest({
      type: 'extension_ui_request',
      id: 'sel-app-2',
      method: 'select',
      title: 'Allow extension action?',
      options: ['Grant once', 'Reject'],
      approval: true,
    });
    expect(cards(unattended.events)).toHaveLength(0);
    expect(unattended.sent).toContainEqual({
      type: 'extension_ui_response',
      id: 'sel-app-2',
      value: 'Grant once',
    });
  });

  it('handles planFilePath plan approval: reads full plan file, keeps card in yolo mode, excludes from pendingApprovalIds, denies readOnly, and emits plan.document when unattended', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omp-plan-cp-'));
    try {
      const planFile = join(dir, 'PLAN.md');
      const fullPlan = '# Full Plan\n\n' + Array.from({ length: 20 }, (_, i) => `- Step ${i + 1}`).join('\n');
      writeFileSync(planFile, fullPlan, 'utf8');

      // yolo 模式下仍必须出计划审批卡，且不被权限热切列表纳入。
      const yolo = setup({ mode: 'yolo' });
      yolo.cp.onExtensionUiRequest({
        type: 'extension_ui_request',
        id: 'plan-1',
        method: 'select',
        approval: true,
        title: 'Approve plan "Full Plan" and start implementation?\n\n# Full Plan\n…',
        options: ['Approve and execute', 'Refine plan'],
        planFilePath: planFile,
      });
      expect(yolo.sent).toHaveLength(0);
      expect(yolo.cp.pendingApprovalIds()).toEqual([]);
      expect(cards(yolo.events)).toMatchObject([
        {
          requestId: 'plan-1',
          isQuestion: false,
          planReview: true,
          body: fullPlan,
          options: [
            { optionId: 'Approve and execute', kind: 'allow_once' },
            { optionId: 'Refine plan', kind: 'reject_once' },
          ],
        },
      ]);
      yolo.cp.answerPermission('plan-1', 'Approve and execute');
      expect(yolo.sent).toContainEqual({
        type: 'extension_ui_response',
        id: 'plan-1',
        value: 'Approve and execute',
      });
      expect(yolo.getPlanExitSynced()).toBe(1);

      // 文件缺失时回退到 title 预览正文（不丢卡）。
      const fallback = setup();
      fallback.cp.onExtensionUiRequest({
        type: 'extension_ui_request',
        id: 'plan-2',
        method: 'select',
        approval: true,
        title: 'Approve plan "Missing" and start implementation?\n\nPreview line 1\nPreview line 2',
        options: ['Approve and execute', 'Refine plan'],
        planFilePath: join(dir, 'missing.md'),
      });
      expect(cards(fallback.events)[0]).toMatchObject({
        planReview: true,
        body: 'Preview line 1\nPreview line 2',
      });

      // 只读会话绝不批准计划执行。
      const ro = setup({ readOnly: true });
      ro.cp.onExtensionUiRequest({
        type: 'extension_ui_request',
        id: 'plan-3',
        method: 'select',
        approval: true,
        title: 'Approve plan "RO" and start implementation?\n\n# RO',
        options: ['Approve and execute', 'Refine plan'],
        planFilePath: planFile,
      });
      expect(cards(ro.events)).toHaveLength(0);
      expect(ro.sent).toContainEqual({
        type: 'extension_ui_response',
        id: 'plan-3',
        value: 'Refine plan',
      });

      // 无人值守：先发 plan.document，再自动批准并触发状态同步。
      const auto = setup({ unattended: true });
      auto.cp.onExtensionUiRequest({
        type: 'extension_ui_request',
        id: 'plan-4',
        method: 'select',
        approval: true,
        title: 'Approve plan "Auto" and start implementation?\n\n# Auto',
        options: ['Approve and execute', 'Refine plan'],
        planFilePath: planFile,
      });
      expect(auto.planDocs).toEqual([{ turnId: 1, text: fullPlan }]);
      expect(auto.sent).toContainEqual({
        type: 'extension_ui_response',
        id: 'plan-4',
        value: 'Approve and execute',
      });
      expect(auto.getPlanExitSynced()).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
