/**
 * layout-lint-entry — 离屏 Electron 几何探针（PoC-A + PoC-B）真实组件宿主入口。
 *
 * 复用仓库真实原语（DialogHeader / DialogFooter / RowIconSlot / 活动流纵轴常量 /
 * CompactionCardView）与真实桌面 Tailwind CSS 渲染 2 个代表性业务面，供 `scripts/layout-lint.cjs`
 * 注入 `scripts/lib/layoutLintCore.mjs` 按 0.5px 严容差实测并跑 `--selftest` 活 DOM 反例。
 */
import { createRoot } from 'react-dom/client';

import { CompactionCardView } from '../src/shared-ui/components/CompactionCardView';
import {
  ACTIVITY_RAIL_AXIS_CLASS,
  ACTIVITY_TEXT_AXIS_PL,
  RowIconSlot,
} from '../src/shared-ui/components/RowIconSlot';
import { DialogFooter, DialogHeader } from '../src/renderer/src/components/DialogFrame';

const COMPACT_LABELS = {
  failed: '压缩失败',
  notCompacted: '未压缩',
  compacting: '正在压缩上下文…',
  autoCompacted: '自动压缩了上下文',
  compacted: '已压缩上下文',
  tokensSaved: '节省',
};

function LayoutLintHarness(): JSX.Element {
  return (
    <div className="mx-auto flex w-[920px] flex-col gap-6 p-6 text-ink">
      {/* ── PoC-A：工作区顶栏 + 右侧 Rail 内容轴（A3）+ 活动流 22px 纵轴（A4）+ 树 24px 步长 ── */}
      <section data-testid="poc-a-workspace" className="overflow-hidden rounded-2xl border border-line bg-bg">
        <div className="flex w-full items-stretch">
          {/* 模拟 FileTree 顶栏（契约 832：h-10 items-end + h-8 items-center） */}
          <div className="w-[240px] shrink-0 border-r border-line/60">
            <div data-file-tree-header="" className="flex h-10 min-w-0 shrink-0 items-end px-2">
              <div
                data-testid="poc-file-tree-row"
                data-file-tree-header-row=""
                data-topbar-group="workspace-row"
                className="flex h-8 w-full min-w-0 items-center gap-1"
              >
                <button type="button" className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-ink-soft">
                  ◂
                </button>
                <span className="min-w-0 flex-1 truncate text-[12px] font-medium">cyberslots</span>
              </div>
            </div>
          </div>

          {/* 模拟 EditorTabBar 顶栏（契约 832：h-10 items-end + h-8 items-center） */}
          <div className="min-w-0 flex-1 border-r border-line/60">
            <div data-editor-tab-bar="" className="flex h-10 min-w-0 shrink-0 items-end bg-bg px-2">
              <div
                data-testid="poc-tab-leading"
                data-tab-bar-leading=""
                data-topbar-group="workspace-row"
                className="mr-0.5 flex h-8 shrink-0 items-center"
              >
                <button type="button" className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-ink-soft">
                  ▸
                </button>
              </div>
              <div className="flex h-8 flex-1 items-center px-2 text-[12px] text-ink-soft">DialogFrame.tsx</div>
              <div
                data-testid="poc-tab-trailing"
                data-tab-bar-trailing=""
                data-topbar-group="workspace-row"
                className="ml-0.5 flex h-8 shrink-0 items-center"
              >
                <button type="button" className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-ink-soft">
                  ▾
                </button>
              </div>
            </div>
          </div>

          {/* 模拟右侧 Rail 分割线下方首个按钮（py-2 + h-8，中心同落 y=24） */}
          <div className="flex w-12 shrink-0 flex-col items-center py-2">
            <button
              type="button"
              data-testid="poc-rail-first"
              data-topbar-group="workspace-row"
              className="flex h-8 w-8 items-center justify-center rounded-lg text-ink"
            >
              ▤
            </button>
          </div>
        </div>

        {/* 活动流纵轴与真实 CompactionCardView（A4：RowIconSlot 14px + gap-2 = 22px） */}
        <div className="space-y-3 p-4">
          <div>
            <div className="flex items-center gap-2 text-[12px]">
              <RowIconSlot>
                <span className="h-2.5 w-2.5 rounded-full bg-accent" />
              </RowIconSlot>
              <span data-testid="poc-activity-title" data-align-group="activity-text" data-align-base="">
                已读取 3 个文件
              </span>
            </div>
            <div
              data-testid="poc-activity-detail-wrap"
              className={`${ACTIVITY_TEXT_AXIS_PL} mt-1 text-[11.5px] text-ink-faint`}
            >
              <span data-testid="poc-activity-detail" data-align-group="activity-text">
                DialogFrame.tsx · RowIconSlot.tsx · ui-guard.mjs
              </span>
            </div>
            <div className={`${ACTIVITY_RAIL_AXIS_CLASS} mt-1 border-line text-[11.5px] text-ink-soft`}>
              <span data-testid="poc-activity-rail-text" data-align-group="activity-text">
                导轨内正文左缘同样严格落 22px
              </span>
            </div>
          </div>

          <CompactionCardView
            title="Compacted 120k → 38k (68%)"
            status="completed"
            labels={COMPACT_LABELS}
            spinner={<span />}
            wrapMetrics={false}
          />

          {/* 树形 24px 步长缩进组（A4 + data-align-step） */}
          <div className="space-y-1">
            <div className="flex items-center px-2">
              <span
                data-testid="poc-tree-root"
                data-align-group="sidebar-tree"
                data-align-step="24"
                data-align-base=""
                className="inline-flex h-[18px] w-[15px] items-center justify-center text-[11px]"
              >
                ●
              </span>
              <span className="ml-2 text-[12px]">主会话</span>
            </div>
            <div className="flex items-center px-2" style={{ marginLeft: 24 }}>
              <span
                data-testid="poc-tree-child"
                data-align-group="sidebar-tree"
                className="inline-flex h-[18px] w-[15px] items-center justify-center text-[11px]"
              >
                ●
              </span>
              <span className="ml-2 text-[12px]">子分支会话</span>
            </div>
          </div>
        </div>
      </section>

      {/* ── PoC-B：桌面模态弹窗静/动分流（D3）+ 对称居中头行（A6/A5 光学偏移）+ card-sweep 防叠线（D4） ── */}
      <section data-testid="poc-b-dialogs" className="grid grid-cols-2 gap-6">
        {/* 静态确认弹窗：DialogHeader / DialogFooter 默认无硬线 */}
        <div
          role="dialog"
          data-testid="poc-static-dialog"
          data-surface-role="dialog"
          className="flex flex-col overflow-hidden rounded-modal border border-line bg-bg shadow-lg"
        >
          <DialogHeader className="justify-between px-5 pb-1 pt-4">
            <span data-testid="poc-static-hdr" className="text-sm font-semibold">
              静态确认弹窗
            </span>
            <button type="button" className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint">
              ×
            </button>
          </DialogHeader>
          <div className="px-5 py-3 text-[13px] text-ink-soft">靠留白与正文衔接，顶栏底栏均无硬线。</div>
          <DialogFooter className="justify-end gap-2 px-5 pb-4 pt-1">
            <button type="button" className="rounded-lg px-3 py-1.5 text-[12.5px] text-ink-soft">
              取消
            </button>
            <button type="button" className="rounded-lg bg-accent px-3.5 py-1.5 text-[12.5px] font-medium text-white">
              确认
            </button>
          </DialogFooter>
        </div>

        {/* 滚动列表弹窗：显式 scrollDivider 合法放行 */}
        <div
          role="dialog"
          data-testid="poc-scroll-dialog"
          data-surface-role="dialog"
          className="flex flex-col overflow-hidden rounded-modal border border-line bg-bg shadow-lg"
        >
          <DialogHeader scrollDivider dividerClassName="border-line/50" className="justify-between px-4 py-3">
            <span className="text-sm font-semibold">可滚动列表弹窗</span>
            <button type="button" className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint">
              ×
            </button>
          </DialogHeader>
          <div className="h-24 overflow-y-auto px-4 py-2 text-[12.5px] text-ink-soft">
            <div>条目 1</div>
            <div>条目 2</div>
            <div>条目 3</div>
          </div>
          <DialogFooter scrollDivider dividerClassName="border-line/40" className="justify-between bg-bg-panel/40 px-4 py-2 text-[11px] text-ink-faint">
            <span>共 3 项</span>
            <span>Esc 关闭</span>
          </DialogFooter>
        </div>

        {/* 对称三列居中头行（A6 + data-optical-offset） */}
        <div data-surface-role="card" className="rounded-2xl border border-line bg-bg p-2">
          <div
            data-testid="poc-sym-header"
            data-symmetric-header=""
            className="grid grid-cols-[minmax(0,1fr)_minmax(0,auto)_minmax(0,1fr)] items-center gap-2 px-2 pb-1"
          >
            <button
              type="button"
              className="flex h-6 min-w-0 items-center justify-self-start gap-0.5 rounded-lg px-1.5 text-[11px] font-medium leading-6 text-ink-soft"
            >
              <span data-optical-offset="y:+1px:chevron-glyph" className="relative top-px shrink-0">
                ‹
              </span>
              <span className="truncate">返回列表</span>
            </button>
            <span
              data-testid="poc-sym-title"
              data-center-title=""
              className="min-w-0 truncate text-center text-[12px] font-semibold leading-6 text-ink"
            >
              切换账号
            </span>
            <button
              type="button"
              className="flex h-6 w-6 shrink-0 items-center justify-center justify-self-end rounded-md text-ink-faint"
            >
              ↻
            </button>
          </div>
          <div data-testid="poc-clean-exempt-target" className="px-2 py-2 text-[12px] text-ink-soft">
            左右 1fr 对称槽位，标题严格居中。
          </div>
        </div>

        {/* .card-sweep 进行态任务卡（D4：紧邻进行态行无 border-t） */}
        <div data-surface-role="card" className="overflow-hidden rounded-2xl border border-line bg-bg">
          <div
            data-testid="poc-sweep-head"
            className="card-sweep flex w-full items-center gap-2 px-3 py-2 text-[12.5px] font-medium"
          >
            <span>子代理执行中</span>
          </div>
          <div
            data-testid="poc-sweep-progress"
            className="flex items-center bg-bg-panel px-3 py-1.5 font-mono text-[11.5px] text-ink-faint"
          >
            正在运行类型检查…
          </div>
        </div>
      </section>
    </div>
  );
}

const host = document.getElementById('root');
if (host) createRoot(host).render(<LayoutLintHarness />);
