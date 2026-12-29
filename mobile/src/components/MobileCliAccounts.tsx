import { useCallback, useEffect, useRef, useState } from 'react';
import { RefreshCw, Users, X } from 'lucide-react';
import type { CliAccountRow, CliAccountsSnapshot, HotCliAccountEngine } from '@shared/cliAccounts';
import { client } from '../store/remoteStore';
import { Sheet } from './Sheet';

const clock = (n: number) =>
  new Date(n).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

function slotTitle(row?: CliAccountRow): string {
  if (!row || row.id === 'default') return '默认配置';
  return '账号 · ' + row.id.slice(0, 6);
}

function statusLabel(status?: CliAccountRow['status']): string {
  if (status === 'grant') return '登录授权';
  if (status === 'key') return 'API 密钥';
  if (status === 'configured') return '已配置';
  if (status === 'error') return '读取异常';
  return '未检测凭据';
}

function badgeOf(row?: CliAccountRow): { text: string; warn: boolean } {
  if (!row) return { text: '—', warn: false };
  if (row.check === 'expired') return { text: '需重登', warn: true };
  if (row.check === 'denied') return { text: '受限', warn: true };
  if (row.plan?.tiers.length) {
    return {
      text: row.plan.tiers.map((t) => Math.round(t.remaining) + '%').join('/'),
      warn: row.plan.tiers.some((t) => t.remaining <= 15),
    };
  }
  if (row.balances?.length) return { text: row.balances[0]!, warn: false };
  return { text: statusLabel(row.status), warn: row.status === 'unknown' || row.status === 'error' };
}

export function MobileCliAccounts({
  id,
  engine,
  busy,
  close,
}: {
  id: string;
  engine: HotCliAccountEngine;
  busy: boolean;
  close: () => void;
}) {
  const [snap, setSnap] = useState<CliAccountsSnapshot | null>(null);
  const [open, setOpen] = useState(false);
  const [checking, setChecking] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const generation = useRef(0);

  const load = useCallback(
    async (action: 'list' | 'check') => {
      const seq = ++generation.current;
      if (action === 'check') setChecking(true);
      try {
        const value = await client.call<CliAccountsSnapshot>(
          'engine.cliAccounts',
          { engine, action, ...(action === 'check' ? { id: '*' } : {}), sessionId: id },
          30000,
        );
        if (seq === generation.current) setSnap(Array.isArray(value?.rows) ? value : null);
      } catch {
        if (seq === generation.current) setError(action === 'check' ? '查询余额/额度失败，请重试' : '读取账号列表失败');
      } finally {
        if (action === 'check' && seq === generation.current) setChecking(false);
      }
    },
    [engine, id],
  );

  useEffect(() => {
    const sync = () => {
      void load('list');
    };
    sync();
    window.addEventListener('cli:accounts-updated', sync);
    return () => {
      generation.current++;
      window.removeEventListener('cli:accounts-updated', sync);
    };
  }, [load]);

  const choose = useCallback(
    async (targetId: string) => {
      if (pending || busy) return;
      setPending(true);
      setError('');
      try {
        const next = await client.call<CliAccountsSnapshot>(
          'engine.cliAccounts',
          { engine, action: 'select', id: targetId, sessionId: id },
          30000,
        );
        setSnap(next);
        setOpen(false);
        close();
      } catch (err) {
        const msg = err instanceof Error && err.message ? err.message : '';
        setError(msg.includes('尚未完成登录') || msg.includes('回复进行中') ? msg : '切换失败，请确认当前无运行中对话且账号已登录');
      } finally {
        setPending(false);
      }
    },
    [pending, busy, engine, id, close],
  );

  if (!snap || !Array.isArray(snap.rows)) return null;
  const current = snap.current;
  const row = snap.rows.find((r) => r.id === current) ?? snap.rows[0];
  const badge = badgeOf(row);
  const shortEngine = engine === 'dsh' ? 'DSH' : 'Kimi';
  const fullEngine = engine === 'dsh' ? 'DeepSeek Harness 账号' : 'Kimi Code 账号';
  const hasCheckable = snap.rows.some((r) => r.canCheck);

  return (
    <>
      <button
        type="button"
        disabled={busy}
        title={busy ? '回复进行中暂不可切换账号' : fullEngine}
        className="flex min-h-11 w-full items-center gap-2 rounded-xl px-3 text-sm text-ink disabled:opacity-50"
        onClick={() => {
          setOpen(true);
          void load('list');
        }}
      >
        <Users size={17} />
        <span className="min-w-0 flex-1 truncate text-left">
          {shortEngine} · {slotTitle(row)}
        </span>
        <span className={'rounded-full bg-accent-soft px-2 py-1 text-xs tabular-nums ' + (badge.warn ? 'text-amber-600' : 'text-accent')}>
          {badge.text}
        </span>
      </button>
      <Sheet open={open} onClose={() => setOpen(false)} dock portal>
        <div className="px-4 pb-4 text-ink" onClick={(e) => e.stopPropagation()}>
          <div className="flex items-center gap-2 py-2">
            <strong>{fullEngine}</strong>
            <span className="ml-auto text-xs text-ink-faint">{snap.rows.length} 个配置</span>
            <button
              type="button"
              aria-label="刷新额度或余额"
              className="p-2 disabled:opacity-40"
              disabled={checking || !hasCheckable}
              onClick={() => {
                setError('');
                void load('check');
              }}
            >
              <RefreshCw size={17} className={checking ? 'animate-spin' : ''} />
            </button>
            <button type="button" aria-label="关闭" className="p-2" onClick={() => setOpen(false)}>
              <X size={18} />
            </button>
          </div>
          <div className="max-h-[53vh] space-y-2 overflow-auto">
            {snap.rows.map((r) => {
              const unconfigured = r.id !== 'default' && (r.status === 'unknown' || r.status === 'error');
              return (
                <div key={r.id} className={'rounded-2xl p-3 ' + (current === r.id ? 'bg-accent-soft' : 'bg-bg')}>
                  <button
                    type="button"
                    disabled={pending || busy || current === r.id || unconfigured}
                    className="block w-full text-left disabled:opacity-60"
                    onClick={() => void choose(r.id)}
                  >
                    <span className="block truncate text-sm font-semibold">
                      {slotTitle(r)}
                      {r.contact ? ' · ' + r.contact : ''}
                    </span>
                    <span className={'text-xs ' + (r.check === 'expired' || r.check === 'denied' || unconfigured ? 'text-amber-600' : 'text-ink-soft')}>
                      {statusLabel(r.status)}
                      {r.id === current ? ' · 当前生效' : ''}
                      {r.check === 'expired' ? ' · 登录已过期' : r.check === 'denied' ? ' · 查询被拒' : ''}
                    </span>
                    {r.plan && r.plan.tiers.length > 0 && (
                      <span className="mt-2 flex gap-4">
                        {r.plan.tiers.map((tier, idx) => (
                          <span key={tier.kind + idx} className="flex-1 text-xs tabular-nums">
                            {tier.kind === 'planWindow' ? '5小时' : tier.kind === 'planTools' ? '工具' : '套餐'}剩余 {Math.round(tier.remaining)}%
                            <span className="my-1.5 block h-1.5 overflow-hidden rounded-full bg-line">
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
                    {unconfigured && (
                      <span className="mt-1 block text-xs text-ink-faint">
                        尚未登录，请前往设置页复制登录命令在主机终端执行
                      </span>
                    )}
                  </button>
                </div>
              );
            })}
          </div>
          {error && (
            <p role="alert" className="mt-2 text-xs text-amber-600">
              {error}
            </p>
          )}
          <div className="mt-3 flex items-center justify-between text-xs">
            <button
              type="button"
              className="py-3 text-accent"
              onClick={() => {
                close();
                location.hash = '#settings?engine=' + engine;
              }}
            >
              管理账号 / 添加新账号
            </button>
            <span className="text-ink-soft">空闲免重启热切</span>
          </div>
        </div>
      </Sheet>
    </>
  );
}
