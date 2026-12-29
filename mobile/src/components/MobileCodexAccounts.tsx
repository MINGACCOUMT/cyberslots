import {useCallback,useEffect,useRef,useState} from 'react';
import {RefreshCw,Users,X} from 'lucide-react';
import type {CodexPool} from '@shared/codexPool';
import {client} from '../store/remoteStore';
import {Sheet} from './Sheet';

const percent=(n?:number)=>n==null?'—':Math.round(n)+'%';
const time=(n:number)=>new Date(n).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});

export function MobileCodexAccounts({id,busy,close}:{id:string;busy:boolean;close:()=>void}){
  const [pool,setPool]=useState<CodexPool|null>(null);
  const [open,setOpen]=useState(false);
  const [pending,setPending]=useState(false);
  const [error,setError]=useState('');
  const generation=useRef(0);
  const load=useCallback(async(action:string)=>{
    const seq=++generation.current;
    try{
      const value=await client.call<CodexPool|null>('codex.accounts',{action,sessionId:id},25000);
      if(seq===generation.current)setPool(value);
    }catch{setError('读取用量失败，请刷新')}
  },[id]);
  useEffect(()=>{
    const sync=()=>void load('list');
    sync();
    window.addEventListener('codex:accounts-updated',sync);
    return ()=>{generation.current++;window.removeEventListener('codex:accounts-updated',sync)};
  },[load]);
  async function choose(slot:number,global=false){
    if(pending||(!global&&busy))return;
    setPending(true);setError('');
    try{
      await client.call('codex.accounts',{action:'select',slot,session:global?'':id},25000);
      await load('list');
      if(!global){setOpen(false);close()}
    }catch{setError('切换失败，请确认回复已结束、账号仍然可用')}
    finally{setPending(false)}
  }
  if(!pool)return null;
  const current=pool.pins[id]??pool.active;
  const row=pool.rows.find(r=>r.slot===current);
  const rows=pool.rows.filter(r=>r.ready);
  const at=Math.max(0,...rows.map(r=>r.quota?.at??0));
  return <>
    <button type="button" disabled={busy} title={busy?'回复进行中暂不可切换账号':'Codex 账号'}
      className="flex min-h-11 w-full items-center gap-2 rounded-xl px-3 text-sm text-ink disabled:opacity-50"
      onClick={()=>{setOpen(true);void load('stale')}}>
      <Users size={17}/><span className="min-w-0 flex-1 truncate text-left">{row?.label??'Codex 账号'}</span>
      <span className={'rounded-full bg-accent-soft px-2 py-1 text-xs tabular-nums '+(row?.health==='ok'?'text-accent':'text-amber-600')}>
        #{current} · {row?.health==='auth_revoked'?'需重登':row?.health==='rate_limited'?'已限额':percent(row?.quota?.short)+'/'+percent(row?.quota?.week)}
      </span>
    </button>
    <Sheet open={open} onClose={()=>setOpen(false)} dock portal>
      <div className="px-4 pb-4 text-ink" onClick={e=>e.stopPropagation()}>
        <div className="flex items-center gap-2 py-2">
          <strong>Codex 账号</strong><span className="ml-auto text-xs text-ink-faint">{at?time(at)+' 更新':'暂无用量'}</span>
          <button type="button" aria-label="刷新用量" className="p-2" disabled={pool.refreshing} onClick={()=>{setError('');void load('refresh')}}><RefreshCw size={17} className={pool.refreshing?'animate-spin':''}/></button>
          <button type="button" aria-label="关闭" className="p-2" onClick={()=>setOpen(false)}><X size={18}/></button>
        </div>
        <div className="max-h-[53vh] space-y-2 overflow-auto">
          {rows.map(r=><div key={r.slot} className={'relative rounded-2xl p-3 '+(current===r.slot?'bg-accent-soft':'bg-bg')}>
            <button type="button" disabled={pending||busy||current===r.slot||r.health==='auth_revoked'} className="block w-full text-left" onClick={()=>void choose(r.slot)}>
              <span className="block truncate pr-20 text-sm font-semibold">#{r.slot} · {r.label}</span>
              <span className={'text-xs '+(r.health==='ok'?'text-ink-soft':'text-amber-600')}>
                {r.health==='ok'?'正常':r.health==='auth_revoked'?'需重登':'已限额'}{r.slot===current?' · 当前会话':''}{r.slot===pool.active?' · 默认':''}
              </span>
              {r.quota?<span className="mt-2 flex gap-4">
                {(['short','week'] as const).map(k=>{
                  const v=r.quota?.[k], reset=k==='short'?r.quota?.shortResetAt:r.quota?.weekResetAt;
                  return <span key={k} className="flex-1 text-xs tabular-nums">
                    {k==='short'?'5小时':'7天'}剩余 {percent(v)}
                    <span className="my-1.5 block h-1.5 overflow-hidden rounded-full bg-line"><span className={'block h-full rounded-full '+((v??100)<15?'bg-amber-500':'bg-accent')} style={{width:(v??0)+'%'}}/></span>
                    {reset&&<span className="text-ink-faint">{time(reset)} 重置</span>}
                  </span>;
                })}
              </span>:<span className="block text-xs">点击刷新查看额度</span>}
            </button>
            {pool.active!==r.slot&&<button type="button" disabled={pending||r.health==='auth_revoked'} className="absolute right-1 top-1 p-3 text-xs text-accent" onClick={()=>void choose(r.slot,true)}>设为默认</button>}
          </div>)}
        </div>
        {error&&<p role="alert" className="text-xs text-amber-600">{error}</p>}
        <div className="mt-3 flex items-center justify-between text-xs">
          <button type="button" className="py-3 text-accent" onClick={()=>{close();location.hash='#settings?engine=codex'}}>管理账号 / 添加新账号</button>
          <span className="text-ink-soft">自动切号{pool.auto?'已开启':'已关闭'}</span>
        </div>
      </div>
    </Sheet>
  </>;
}
