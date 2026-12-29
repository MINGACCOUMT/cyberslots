import {useEffect,useState} from 'react';
import {ChevronLeft,RefreshCw,Users} from 'lucide-react';
import type {SessionMeta} from '@shared/types';
import {officialChatGPT,type CodexRow} from '@shared/codexPool';
import {requestPool,usePool} from '@shared-ui/components/codexPoolStore';
import {useEngineConfigsSnapshot} from '../../store/engineConfigsSnapshot';
import {useChatStore} from '../../store/chatStore';

type Meta={meta?:SessionMeta};
const busy=(m?:SessionMeta)=>!m||['running','starting','awaiting'].includes(m.status);
const message='回复进行中暂不可切换账号';
const pct=(n?:number)=>n==null?'—':Math.round(n)+'%';
const clock=(at:number)=>new Date(at).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
function useOfficial(meta?:SessionMeta){
  const config=useEngineConfigsSnapshot()?.codex;
  return meta?.engine==='codex'&&officialChatGPT(config,meta.codexProviderId);
}
export function CodexEntry({meta,open}:Meta&{open:()=>void}){
  const official=useOfficial(meta);
  return official&&meta?<Entry meta={meta} open={open}/>:null;
}
function Entry({meta,open}:{meta:SessionMeta;open:()=>void}){
  const pool=usePool();
  const slot=pool?.pins[meta.id]??pool?.active;
  const row=pool?.rows.find(r=>r.slot===slot);
  const alert=row&&(row.health!=='ok'||!row.ready||Math.min(row.quota?.short??100,row.quota?.week??100)<15);
  return <button type="button" disabled={busy(meta)} title={busy(meta)?message:row?.healthReason}
    onClick={open} className="flex w-full items-center gap-2 px-3 py-1.5 text-ui text-ink hover:bg-bg-hover disabled:opacity-50">
    <Users size={13}/><span className="min-w-0 flex-1 truncate text-left">{row?.label??'Codex 账号'}</span>
    <span className={'shrink-0 rounded-full bg-bg px-2 py-0.5 text-xs tabular-nums '+(alert?'text-amber-600':'text-accent')}>
    #{slot??'–'} · {row?.health==='auth_revoked'?'需重登':row?.health==='rate_limited'?'已限额':pct(row?.quota?.short)+'/'+pct(row?.quota?.week)}</span>
  </button>;
}
function Meter({row,week=false}:{row:CodexRow;week?:boolean}){
  const q=row.quota;
  const value=week?q?.week:q?.short;
  const reset=week?q?.weekResetAt:q?.shortResetAt;
  return <span className="block min-w-0 flex-1 text-xs tabular-nums">
    {week?'7天':'5小时'}剩余 {pct(value)}
    <span className="my-1 block h-1 overflow-hidden rounded-full bg-line">
      <span className={'block h-full rounded-full '+((value??100)<15?'bg-amber-500':'bg-accent')} style={{width:(value??0)+'%'}}/>
    </span>
    {reset&&<span className="text-ink-faint">{clock(reset)} 重置</span>}
  </span>;
}
type Props=Meta&{id:string;back:()=>void;close:()=>void};
export function CodexMenu(props:Props){
  const official=useOfficial(props.meta);
  useEffect(()=>{if(!official)props.back()},[official,props.back]);
  return official?<Panel {...props}/>:null;
}
function Panel({meta,id,back,close}:Props){
  const pool=usePool();
  const [error,setError]=useState('');
  const [loading,setLoading]=useState(false);
  const [switching,setSwitching]=useState(false);
  const rows=pool?.rows.filter(r=>r.ready)??[];
  const current=pool?.pins[id]??pool?.active;
  const at=Math.max(0,...rows.map(r=>r.quota?.at??0));
  useEffect(()=>{void requestPool({action:'stale'}).catch(()=>setError('无法获取用量'))},[]);
  async function act(slot?:number,asDefault=false){
    setError('');
    if(slot)setSwitching(true);else setLoading(true);
    try{
      if(!slot)await requestPool({action:'refresh'});
      else if(asDefault)await requestPool({action:'select',slot});
      else{
        await window.cyberslots.sessionSwitchCodexAccount({sessionId:id,slot});
        close();
      }
    }catch{setError(slot?'无法切换，请确认账号可用且回复已结束':'刷新失败，请稍后再试')}
    finally{setLoading(false);setSwitching(false)}
  }
  return <div className="w-[330px] max-w-[85vw] text-ui text-ink">
    <div className="flex items-center gap-2 px-3 py-2">
      <button type="button" aria-label="返回" onClick={back}><ChevronLeft size={16}/></button>
      <strong>Codex 账号</strong><span className="ml-auto text-xs text-ink-faint">{at?clock(at)+' 更新':'暂无用量'}</span>
      <button type="button" aria-label="刷新用量" disabled={loading||pool?.refreshing} onClick={()=>void act()}>
        <RefreshCw size={14} className={loading||pool?.refreshing?'animate-spin':''}/>
      </button>
    </div>
    <div className="max-h-[50vh] overflow-auto px-1">
      {rows.map(r=><div key={r.slot} className={'relative rounded-lg p-2 hover:bg-bg-hover '+(r.slot===current?'bg-bg':'')}>
        <button type="button" disabled={busy(meta)||switching||r.slot===current||r.health==='auth_revoked'}
          title={busy(meta)?message:r.healthReason} onClick={()=>void act(r.slot)} className="block w-full text-left">
          <span className="block truncate pr-16 font-medium">#{r.slot} · {r.label}</span>
          <span className={'text-xs '+(r.health==='ok'?'text-ink-soft':'text-amber-600')}>
            {r.health==='ok'?'正常':r.health==='auth_revoked'?'需重登':'已限额'}{r.slot===current?' · 当前会话':''}
            {r.slot===pool?.active?' · 默认':''}{r.retryAt?' · '+clock(r.retryAt)+' 恢复':''}
          </span>
          {r.quota?<span className="mt-2 flex gap-3"><Meter row={r}/><Meter row={r} week/></span>:<span className="block text-xs text-ink-faint">点击刷新查看额度</span>}
        </button>
        {r.slot!==pool?.active&&<button type="button" disabled={switching||r.health==='auth_revoked'} className="absolute right-2 top-2 text-xs text-accent" onClick={()=>void act(r.slot,true)}>设为默认</button>}
      </div>)}
    </div>
    {error&&<p role="alert" className="px-3 text-xs text-amber-600">{error}</p>}
    <div className="flex justify-between px-3 py-2 text-xs">
      <button type="button" className="text-accent" onClick={()=>{close();useChatStore.getState().openSettings({engine:'codex'})}}>管理账号 / 添加新账号</button>
      <span className="text-ink-soft">自动切号{pool?.auto?'已开启':'已关闭'}</span>
    </div>
  </div>;
}
