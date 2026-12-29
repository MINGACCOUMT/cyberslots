import { useEffect, useState } from 'react';

import type {CodexPool as Pool} from '../../shared/codexPool';
import {requestPool,usePool} from './codexPoolStore';
type Request = (params:Record<string,unknown>)=>Promise<Pool>;
type Session = {id:string;title:string;engine:string;codexProviderId?:string};

export function CodexAccounts({request,sessions,shared}:{request:Request;sessions:Session[];shared?:Pool}) {
  const [local,setPool]=useState<Pool>();
  const pool=shared??local;
  const [err,error]=useState('');
  const [busy,lock]=useState(false);
  const [remove,confirmRemove]=useState(0);
  const [session,choose]=useState('');
  async function act(action:string,slot?:number){
    if(busy)return;
    lock(true);error('');
    try{
      const data=await request({action,slot,session,enabled:!pool?.auto});
      if (!Array.isArray(data?.rows) || !data.pins || !Number.isInteger(data.active)) {
        throw new Error('Invalid account response');
      }
      setPool(data);
      if(pool?.login&&!data.login&&!data.rows.find(r=>r.slot===pool.login?.slot)?.ready)error('授权未完成，请重新添加。');
    }catch{error(action==='remove'?'请先切换默认账号和已绑定的会话。':'无法更新账号，请检查服务端版本或连接后重试。')}
    finally{lock(false)}
  }
  useEffect(()=>{void act('list')},[]);
  useEffect(()=>{
    if(shared)return;
    const sync=()=>void request({action:'list'}).then(setPool).catch(()=>undefined);
    window.addEventListener('codex:accounts-updated',sync);
    return ()=>window.removeEventListener('codex:accounts-updated',sync);
  },[shared,request]);
  useEffect(()=>{
    if(!pool?.login||busy)return;
    const timer=setTimeout(()=>void act('list'),2500);
    return ()=>clearTimeout(timer);
  },[pool,busy]);
  const selected=session?pool?.pins[session]??pool?.active:pool?.active;
  const button='rounded-lg border border-line px-3 py-2 text-xs font-medium hover:bg-bg-hover disabled:opacity-50';
  return <section className="my-3 rounded-2xl border border-line p-3 text-sm">
    <div className="flex items-center justify-between gap-2"><strong>ChatGPT 账号</strong>
      <button className={button} disabled={busy} onClick={()=>void act(pool?'refresh':'list')}>{busy?'更新中…':'刷新额度'}</button></div>
    {err&&<p role="alert" className="mt-2 text-xs text-err">{err}</p>}
    {pool&&<>
      <p className="mt-3 text-xs text-ink-soft">{session?'只切换所选会话，下一次发送生效。':'这里只更改新会话。要切换旧对话，请在下方选中对应会话。'}</p>
      <select aria-label="切换范围" className="my-3 w-full rounded-lg border border-line bg-bg p-2" value={session} onChange={e=>{choose(e.target.value);confirmRemove(0)}}>
        <option value="">新会话的默认账号</option>
        {sessions.filter(s=>s.engine==='codex'&&(!s.codexProviderId||s.codexProviderId==='openai')).map(s=><option key={s.id} value={s.id}>{s.title||s.id} · {s.id.slice(0,8)} · {pool.pins[s.id] ? '账号 '+pool.pins[s.id] : '跟随默认'}</option>)}
      </select>
      {pool.rows.map(({slot,ready,quota,label,health})=><div key={slot} className="flex flex-wrap items-center justify-between gap-2 border-t border-line py-3">
        <div><strong>账号 {slot} {ready&&label!=='账号 '+slot?label:null}</strong> {health==='auth_revoked'?'需重登':health==='rate_limited'?'已限额':null} {selected===slot&&ready&&<span className="text-xs text-accent">已选中</span>}
          <div className="mt-1 text-xs text-ink-faint">{!ready?'未登录':quota?
          '剩余 · 5 小时 '+(quota.short==null?'—':quota.short+'%')+' · 每周 '+(quota.week==null?'—':quota.week+'%')+' · '+new Date(quota.at).toLocaleTimeString():'已授权 · 点击刷新查看额度'}</div></div>
        <div className="flex gap-2">
        {!ready?<button className={button} disabled={!!pool.login||busy} onClick={()=>void act('login',slot)}>添加账号</button>:
        selected!==slot&&<button className={button} disabled={busy} onClick={()=>void act('select',slot)}>{session?'切换此会话':'设为默认'}</button>}
        {ready&&slot!==1&&slot!==pool.active&&<button className={button} disabled={busy} onClick={()=>{
          if(remove===slot){void act('remove',slot);confirmRemove(0)}else confirmRemove(slot);
        }}>{remove===slot?'确认移除登录':'移除'}</button>}
        </div>
      </div>)}
      {pool.login&&<div className="rounded-xl bg-bg-active p-3">
        <p>账号 {pool.login.slot} · {pool.login.code||'正在获取授权码…'}</p>
        <p className="my-2 select-text text-xs">在浏览器打开 https://auth.openai.com/codex/device，使用另一个账号完成授权。</p>
        <button className={button} disabled={busy} onClick={()=>void act('cancel')}>取消授权</button>
      </div>}
      <button className="flex w-full items-center justify-between gap-3 border-t border-line py-3" role="switch" aria-checked={pool.auto} disabled={busy} onClick={()=>void act('auto')}>
        <span>额度用尽时换号一次</span><span className={button}>{pool.auto?'已开启':'已关闭'}</span>
      </button>
      <p className="text-xs leading-5 text-ink-faint">切换从下一轮生效。自动换号需开启错误重试，会把当前对话带到另一个账号。账号 1 沿用本机登录。</p>
    </>}
  </section>
}

export function DesktopCodexAccounts({sessions}:{sessions:Session[]}){
  const shared=usePool();
  return <CodexAccounts sessions={sessions} request={requestPool} shared={shared}/>;
}
