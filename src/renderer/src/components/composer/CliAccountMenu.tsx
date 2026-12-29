import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronLeft, RefreshCw, Users } from 'lucide-react';
import {
  isHotCliAccountEngine,
  type CliAccountRow,
  type CliAccountsSnapshot,
  type HotCliAccountEngine,
} from '@shared/cliAccounts';
import type { SessionMeta } from '@shared/types';
import { useChatStore } from '../../store/chatStore';

const isBusy = (m?: SessionMeta) => !m || ['running', 'starting', 'awaiting'].includes(m.status);
const busyHint = '回复进行中暂不可切换账号';
const clock = (at: number) =>
  new Date(at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

const cache = new Map<HotCliAccountEngine, CliAccountsSnapshot>();
const listeners = new Set<() => void>();
let subscribed = false;

function ensureSubscribed() {
  if (subscribed || typeof window === 'undefined') return;
  subscribed = true;
  window.cyberslots?.onCliAccountsUpdated?.(() => {
    for (const engine of [...cache.keys()]) {
      void fetchCliPool(engine, 'list').catch(() => undefined);
    }
  });
}

async function fetchCliPool(
  engine: HotCliAccountEngine,
  action: 'list' | 'check' | 'select',
  id?: string,
  sessionId?: string,
): Promise<CliAccountsSnapshot> {
  ensureSubscribed();
  const snap = await window.cyberslots.cliAccounts({ engine, action, id, sessionId });
  if (!Array.isArray(snap?.rows)) throw new Error('invalid_snapshot');
  cache.set(engine, snap);
  listeners.forEach((fn) => fn());
  return snap;
}

function useCliPool(engine: HotCliAccountEngine | undefined): CliAccountsSnapshot | undefined {
  const [, bump] = useState(0);
  useEffect(() => {
    if (!engine) return;
    ensureSubscribed();
    const notify = () => bump((n) => n + 1);
    listeners.add(notify);
    if (!cache.has(engine)) void fetchCliPool(engine, 'list').catch(() => undefined);
    return () => {
      listeners.delete(notify);
    };
  }, [engine]);
  return engine ? cache.get(engine) : undefined;
}

function slotName(row?: CliAccountRow): string {
  if (!row || row.id === 'default') return '默认配置';
  return '账号 · ' + row.id.slice(0, 6);
}

function statusText(status?: CliAccountRow['status']): string {
  if (status === 'grant') return '登录授权';
  if (status === 'key') return 'API 密钥';
  if (status === 'configured') return '已配置';
  if (status === 'error') return '读取异常';
  return '未检测凭据';
}

function summaryBadge(row?: CliAccountRow): { text: string; warn: boolean } {
  if (!row) return { text: '读取中', warn: false };
  if (row.check === 'expired') return { text: '需重登', warn: true };
  if (row.check === 'denied') return { text: '查询受限', warn: true };
  if (row.plan?.tiers.length) {
    const text = row.plan.tiers.map((t) => Math.round(t.remaining) + '%').join('/');
    const low = row.plan.tiers.some((t) => t.remaining <= 15);
    return { text, warn: low };
  }
  if (row.balances?.length) return { text: row.balances[0]!, warn: false };
  return { text: statusText(row.status), warn: row.status === 'unknown' || row.status === 'error' };
}

export function CliAccountEntry({ meta, open }: { meta?: SessionMeta; open: () => void }) {
  const engine = isHotCliAccountEngine(meta?.engine) ? meta.engine : undefined;
  const snap = useCliPool(engine);
  if (!engine || !meta) return null;
  const row = snap?.rows.find((r) => r.id === snap.current) ?? snap?.rows[0];
  const badge = summaryBadge(row);
  const title = (engine === 'dsh' ? 'DSH · ' : 'Kimi · ') + slotName(row);
  return (
    <button
      type="button"
      disabled={isBusy(meta)}
      title={isBusy(meta) ? busyHint : title}
      onClick={open}
      className="flex w-full items-center gap-2 px-3 py-1.5 text-ui text-ink hover:bg-bg-hover disabled:opacity-50"
    >
      <Users size={13} />
      <span className="min-w-0 flex-1 truncate text-left">{title}</span>
      <span className={'shrink-0 rounded-full bg-bg px-2 py-0.5 text-xs tabular-nums ' + (badge.warn ? 'text-amber-600' : 'text-accent')}>
        {badge.text}
      </span>
    </button>
  );
}

export function CliAccountMenu({
  meta,
  id,
  back,
  close,
}: {
  meta?: SessionMeta;
  id: string;
  back: () => void;
  close: () => void;
}) {
  const engine = isHotCliAccountEngine(meta?.engine) ? meta.engine : undefined;
  const snap = useCliPool(engine);
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(false);
  const [switching, setSwitching] = useState(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!engine) {
      back();
      return;
    }
    void fetchCliPool(engine, 'list').catch(() => {
      if (mounted.current) setError('无法读取账号列表');
    });
  }, [engine, back]);

  const refreshAll = useCallback(async () => {
    if (!engine || checking) return;
    setError('');
    setChecking(true);
    try {
      await fetchCliPool(engine, 'check', '*');
    } catch {
      if (mounted.current) setError('刷新余额/额度失败，请稍后重试');
    } finally {
      if (mounted.current) setChecking(false);
    }
  }, [engine, checking]);

  const selectSlot = useCallback(
    async (targetId: string) => {
      if (!engine || switching || isBusy(meta)) return;
      setError('');
      setSwitching(true);
      try {
        await fetchCliPool(engine, 'select', targetId, id);
        close();
      } catch (err) {
        if (mounted.current) {
          const msg = err instanceof Error && err.message ? err.message : '';
          setError(msg.includes('尚未完成登录') || msg.includes('回复进行中') ? msg : '切换失败，请确认当前无运行中对话且账号已登录');
        }
      } finally {
        if (mounted.current) setSwitching(false);
      }
    },
    [engine, switching, meta, id, close],
  );

  if (!engine) return null;
  const rows = snap?.rows ?? [];
  const current = snap?.current ?? 'default';
  const heading = engine === 'dsh' ? 'DeepSeek Harness 账号' : 'Kimi Code 账号';
  const hasCheckable = rows.some((r) => r.canCheck);

  return (
    <div className="w-[330px] max-w-[85vw] text-ui text-ink">
      <div className="flex items-center gap-2 px-3 py-2">
        <button type="button" aria-label="返回" onClick={back}>
          <ChevronLeft size={16} />
        </button>
        <strong>{heading}</strong>
        <span className="ml-auto text-xs text-ink-faint">{rows.length} 个配置</span>
        <button
          type="button"
          aria-label="刷新额度或余额"
          disabled={checking || !hasCheckable}
          title={hasCheckable ? '查询余额或套餐额度' : '当前无支持在线查额的凭据'}
          onClick={() => void refreshAll()}
        >
          <RefreshCw size={14} className={checking ? 'animate-spin' : ''} />
        </button>
      </div>
      <div className="max-h-[50vh] space-y-1 overflow-auto px-1">
        {rows.map((r) => {
          const unconfigured = r.id !== 'default' && (r.status === 'unknown' || r.status === 'error');
          const disabled = isBusy(meta) || switching || r.id === current || unconfigured;
          return (
            <div key={r.id} className={'rounded-lg p-2 hover:bg-bg-hover ' + (r.id === current ? 'bg-bg' : '')}>
              <button
                type="button"
                disabled={disabled}
                title={isBusy(meta) ? busyHint : unconfigured ? '请先在设置页查看命令完成登录' : undefined}
                onClick={() => void selectSlot(r.id)}
                className="block w-full text-left disabled:opacity-60"
              >
                <span className="block truncate font-medium">
                  {slotName(r)}
                  {r.contact ? ' · ' + r.contact : ''}
                </span>
                <span className={'text-xs ' + (r.check === 'expired' || r.check === 'denied' || unconfigured ? 'text-amber-600' : 'text-ink-soft')}>
                  {statusText(r.status)}
                  {r.id === current ? ' · 当前生效' : ''}
                  {r.check === 'expired' ? ' · 登录已过期' : r.check === 'denied' ? ' · 查询被拒' : ''}
                </span>
                {r.plan && r.plan.tiers.length > 0 && (
                  <span className="mt-2 flex gap-3">
                    {r.plan.tiers.map((tier, idx) => (
                      <span key={tier.kind + idx} className="block min-w-0 flex-1 text-xs tabular-nums">
                        {tier.kind === 'planWindow' ? '5小时' : tier.kind === 'planTools' ? '工具' : '套餐'}剩余 {Math.round(tier.remaining)}%
                        <span className="my-1 block h-1 overflow-hidden rounded-full bg-line">
                          <span
                            className={'block h-full rounded-full ' + (tier.remaining <= 15 ? 'bg-amber-500' : 'bg-accent')}
                            style={{ width: tier.remaining + '%' }}
                          />
                        </span>
                        {tier.reset && <span className="text-ink-faint">{clock(tier.reset)} 重置</span>}
                      </span>
                    ))}
                  </span>
                )}
                {!r.plan && r.balances && r.balances.length > 0 && (
                  <span className="mt-1 block text-xs tabular-nums text-ink-soft">
                    余额 {r.balances.join(' · ')}
                    {r.bonus?.length ? `（赠金 ${r.bonus.join(' · ')}）` : ''}
                  </span>
                )}
                {!r.plan && !r.balances?.length && r.canCheck && (
                  <span className="mt-1 block text-xs text-ink-faint">点击右上角刷新查看余额/额度</span>
                )}
              </button>
            </div>
          );
        })}
      </div>
      {error && (
        <p role="alert" className="px-3 py-1 text-xs text-amber-600">
          {error}
        </p>
      )}
      <div className="flex justify-between px-3 py-2 text-xs">
        <button
          type="button"
          className="text-accent"
          onClick={() => {
            close();
            useChatStore.getState().openSettings({ engine });
          }}
        >
          管理账号 / 添加新账号
        </button>
        <span className="text-ink-soft">空闲免重启热切</span>
      </div>
    </div>
  );
}
