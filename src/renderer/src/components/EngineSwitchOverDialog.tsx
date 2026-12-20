/**
 * EngineSwitchOverDialog — 「历史超出目标窗口」决策框（桌面）。
 *
 * 触发：切引擎前 store 先做纯测量预检（chatStore.beginEngineSwitch →
 * sessionEngineSwitchPlan）。预检判为 tier==='over'（全量装不下）时置
 * engineSwitchOver，由本框渲染。此刻**尚未创建任何会话、未写盘** ——
 * 「拒绝」发生在一切副作用之前。
 *
 * 出口（都是用户亲手选的，不是我们替他选的）：
 *  - 取消：原会话分毫未动（切换根本没发生）；
 *  - 正文全留：全部轮次的提问/回答与每条工具调用的标题都带过去，只把**较早的
 *    工具输出正文**按目标可用窗口从新往旧回填（子代理/任务卡结论不受裁剪）。
 *  这是**唯一**的有损档 —— 2026-09-27 用户口径：「各位置一律能无损则无损、不够则
 *  最大可能保留信息」，原先的「仅带最近 N 轮」（整轮丢弃正文）已随之删除。
 *
 * 刻意**不做**「仍然全量切」按钮：那个选项物理上不存在。全量种子已经超出
 * 目标窗口，切过去的第一条请求就必然超窗被拒（主进程硬闸门另有兜底，但摆一个
 * 注定失败的按钮只会让用户以为还有无损出路）。想真无损只能换窗口更大的模型。
 *
 * **窗口未知**（引擎未上报窗口时会落到这一支）：keep-prose 的预算分母正是窗口，
 * 没有分母就不可用 → 本框此时只给「取消」，并说明真实出路（换窗口更大的引擎/模型）。
 *
 * 文案里**不写**「先压缩本会话再切」：种子是从 IR 消息日志全量重建的，压缩只改
 * 引擎侧会话文件、不改 IR 历史 —— 压缩对交接量毫无作用，那条建议曾把用户支去
 * 做一件不会改变结果的事。框里的数字全部取自主进程预检（`keepProseFit`），与
 * 真正生成种子的是同一个函数、同一个预算，框里说保留多少条、切完就是多少条。
 */

import { useRef } from 'react';
import { CircleAlert } from 'lucide-react';

import { useT } from '../i18n';
import { useChatStore } from '../store/chatStore';
import DialogFrame from './DialogFrame';

export default function EngineSwitchOverDialog({ sessionId }: { sessionId?: string } = {}): JSX.Element {
  const t = useT();
  const pending = useChatStore((s) => s.engineSwitchOver);
  const close = useChatStore((s) => s.closeEngineSwitchOver);
  const confirmKeepProse = useChatStore((s) => s.confirmEngineSwitchKeepProse);
  const activePending = pending && (!sessionId || pending.sessionId === sessionId) ? pending : null;
  // 离场动画期间锁存上一份同会话决策载荷（契约 242），避免清空后文字闪成「—」且按钮区塌缩。
  const lastPendingRef = useRef<typeof activePending>(null);
  if (activePending) lastPendingRef.current = activePending;
  const snapshot =
    lastPendingRef.current && (!sessionId || lastPendingRef.current.sessionId === sessionId)
      ? lastPendingRef.current
      : null;
  const shown = activePending ?? snapshot;
  const plan = shown?.plan;
  // 三个数字都直接取自主进程预检结果（renderer 不自己算，避免口径漂移）；
  // window 未知时如实显示 ——（破折号）而非编个数。estTokens 统一为内容密度校准后的
  // token 估算（原生与文本通道同口径）。
  const tokens = plan ? String(plan.estTokens) : '—';
  const seedChars = plan ? String(plan.seedChars) : '—';
  const windowTokens = plan?.window != null ? String(plan.window) : '—';
  const pct = plan?.ratio != null ? `${Math.round(plan.ratio * 100)}%` : '—';
  // 「正文全留」档的取舍。窗口未知时预算回落 40k 声明地板（主进程 keepProseFitFor
  // 仍给 fit），但**必须披露它不是目标窗口容量**；只有旧主进程/异常缺 fit 时才走
  // 「不可用」说明。
  const fit = plan?.keepProseFit;
  const fitUnavailableByWindow = !!plan && plan.tier === 'over' && plan.window == null && !fit;
  const fitTurns = plan && fit ? Math.max(0, plan.turns - fit.droppedTurns) : 0;
  const fitDiffKept = fit ? (fit.compactedDiffOutputs ?? 0) : 0;
  const fitRawKept = fit ? Math.max(0, fit.keptToolOutputs - fitDiffKept) : 0;
  const fitEstTokens = fit ? (fit.estTokens ?? fit.seedChars) : 0;
  const fitPct = fit && plan?.window ? `${Math.round((fitEstTokens / plan.window) * 100)}%` : '—';
  // 披露句子按**真实取舍**拼：一条不裁 / 裁了几条 / 紧凑 diff / 正文自身超窗 / 尾部截断 / 子代理保底。
  const fitDetail = fit
    ? [
        fit.droppedToolOutputs > 0
          ? t('engineSwitchOverKeepProseDesc', { turns: String(fitTurns), dropped: String(fit.droppedToolOutputs) })
          : fitDiffKept > 0
            ? t('engineSwitchOverKeepProseDescAllWithDiff', {
                turns: String(fitTurns),
                kept: String(fitRawKept),
                diff: String(fitDiffKept),
              })
            : t('engineSwitchOverKeepProseDescAll', { turns: String(fitTurns) }),
        fit.droppedToolOutputs > 0 && fitDiffKept > 0
          ? t('engineSwitchOverKeepProseDiffNote', { diff: String(fitDiffKept) })
          : '',
        fit.keptSubagentOutputs > 0 ? t('engineSwitchOverKeepProseSub', { sub: String(fit.keptSubagentOutputs) }) : '',
        fit.droppedTurns > 0 ? t('engineSwitchOverKeepProseOverflow', { dropped: String(fit.droppedTurns) }) : '',
        fit.truncated ? t('engineSwitchOverKeepProseTruncated') : '',
        t('engineSwitchOverKeepProseTokens', {
          tokens: String(fitEstTokens),
          chars: String(fit.seedChars),
          pct: fitPct,
        }),
        // 窗口未知：这一档的预算不是窗口推导值，而是 40k 声明地板 —— 必须说清。
        plan?.window == null
          ? t('engineSwitchOverKeepProseDeclaredBudget', { budget: String(fit.budgetChars) })
          : '',
      ]
        .filter(Boolean)
        .join(' ')
    : '';

  // 不传 onEnter：本框没有「安全默认」—— 回车静默选中有损档等于替用户做决定。
  return (
    <DialogFrame
      open={!!activePending}
      onClose={close}
      ariaLabel={t('engineSwitchOverTitle')}
      className="w-[460px] max-w-full rounded-modal border border-line bg-bg p-5 shadow-2xl"
    >
      <div className="mb-2 flex items-center gap-2 text-sm font-semibold">
        <CircleAlert size={16} className="text-err" />
        {t('engineSwitchOverTitle')}
      </div>
      <p className="mb-4 text-ui leading-6 text-ink-soft">
        {plan?.overReason === 'single-prompt-limit'
          ? t('engineSwitchOverBodyLimit', { chars: seedChars, tokens })
          : t('engineSwitchOverBody', { tokens, window: windowTokens, pct })}
      </p>
      {fit && (
        <div className="mb-4 rounded-lg border border-line bg-bg-panel p-3">
          <button
            onClick={() => {
              if (activePending) void confirmKeepProse();
            }}
            className="w-full rounded-lg bg-accent px-4 py-1.5 text-ui font-medium text-white transition hover:opacity-90"
          >
            {/* kept=0 是会真实出现的（地板本身超预算）→ 换一句读得通的文案；含紧凑 diff 时显式区分。 */}
            {fitDiffKept > 0
              ? fitRawKept > 0
                ? t('engineSwitchOverKeepProseWithDiff', { kept: String(fitRawKept), diff: String(fitDiffKept) })
                : t('engineSwitchOverKeepProseDiffOnly', { diff: String(fitDiffKept) })
              : fit.keptToolOutputs > 0
                ? t('engineSwitchOverKeepProse', { kept: String(fit.keptToolOutputs) })
                : t('engineSwitchOverKeepProseNone')}
          </button>
          <p className="mt-2 text-xs leading-5 text-ink-soft">{fitDetail}</p>
        </div>
      )}
      {!fit && fitUnavailableByWindow && (
        <p className="mb-4 rounded-lg border border-line bg-bg-panel p-3 text-xs leading-5 text-ink-soft">
          {t('engineSwitchOverKeepProseNoWindow')}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <button
          onClick={close}
          className="rounded-lg border border-line px-3.5 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover"
        >
          {t('cancel')}
        </button>
      </div>
    </DialogFrame>
  );
}
