import { useState } from 'react';
import type { WorktreeManageList } from '@shared/ipc';
import { client } from '../../store/remoteStore';

type Row = {engine:string;current?:string; latest?:string;state:string;locked:boolean;install?:string;busy:string;rollback:string[];result?:string};
type Trees = WorktreeManageList & {prompts:{commit?:string; conflictResolve?:string}};
const states:Record<string,string>={current:'已是最新',ahead:'高于发布版',outdated:'可更新',delegated:'官方更新器','not-installed':'未安装',unmanaged:'外部维护',unknown:'未知','check-failed':'检测失败'};
const button='rounded-xl bg-bg-canvas px-3 py-2 text-[13px] text-ink disabled:opacity-50';
const panel='space-y-3 px-4 py-3 text-[13px] text-ink';
const call=<T,>(args:Record<string,unknown>)=>client.call<T & {error?:string}>('engine.management',args,210000);

export function CliTools(){
  const [rows,setRows]=useState<Row[]>([]);
  const [busy,setBusy]=useState(false);
  const [note,setNote]=useState('');
  async function load(op='versions',engine?:string,version?:string){
    if(busy)return;
    if(engine&&!window.confirm('确认对服务器上的 '+engine+' 执行'+({update:'更新',install:'安装',rollback:'回退到 '+version,cancel:'取消任务'}[op]??op)+'？'))return;
    setBusy(true);setNote('');
    try{
      if(engine){
        const res=await call({op,engine,version});
        setNote(res.error||'操作完成');
      }
      const res=await call<{rows:Row[]}>({op:'versions',force:!engine});
      if(res.error||!Array.isArray(res.rows))throw Error();
      setRows(res.rows);
    }catch{setNote('未能确认结果，请重新检查版本');}
    finally{setBusy(false);}
  }
  return <details className={panel}>
    <summary className="cursor-pointer font-medium">CLI 安装与版本管理</summary>
    <p className="text-xs opacity-75">操作作用于服务器。只读镜像内的引擎由部署端更新。安装后仍需登录对应账号。</p>
    <button disabled={busy} className={button} onClick={()=>void load()}>{busy?'正在处理…':'检查版本和更新'}</button>
    {note&&<p role="status">{note}</p>}
    {!busy&&rows.map(row=><div key={row.engine} className="flex flex-wrap items-center gap-2 border-t border-current/10 pt-3">
      <div className="min-w-0 flex-1"><strong>{row.engine==='dsh'?'DeepSeek Harness':row.engine}</strong>
        <div className="text-xs opacity-75">{row.current||'—'} {row.latest&&' / 最新 '+row.latest} · {row.busy||(row.locked?'部署端维护':states[row.state])} {row.result}</div></div>
      {row.busy?<button className={button} onClick={()=>void load('cancel',row.engine)}>取消任务</button>:!row.locked&&<>
        {row.install&&<button className={button} onClick={()=>void load('install',row.engine)}>安装 {row.install}</button>}
        {['outdated','delegated'].includes(row.state)&&<button className={button} onClick={()=>void load('update',row.engine)}>更新</button>}
        {row.rollback.map(v=><button className={button} key={v} onClick={()=>void load('rollback',row.engine,v)}>回退 {v}</button>)}
      </>}
    </div>)}
  </details>;
}

export function TreeTools(){
  const [trees,setTrees]=useState<Trees>();
  const [busy,setBusy]=useState(false);
  const [note,setNote]=useState('');
  const [commit,setCommit]=useState('');
  const [conflictResolve,setConflict]=useState('');
  async function load(params?:Record<string,string>){
    if(busy)return;
    if(params?.op==='remove'&&!window.confirm('移除检出 '+params.path+'？分支保留。'))return;
    if(params?.op==='branch'&&!window.confirm('删除 '+params.repoRoot+' 的本地分支 '+params.branch+'？'))return;
    setBusy(true);setNote('');
    try{
      if(params){
        const result=await call(params);
        setNote(result.error||'操作完成');
        if(params.op==='prompts')return;
      }
      const data=await call<Trees>({op:'trees'});
      if(!Array.isArray(data.checkouts)||!Array.isArray(data.branches))throw Error();
      setTrees(data);
      if(!trees){setCommit(data.prompts.commit||'');setConflict(data.prompts.conflictResolve||'');}
    }catch{setNote('无法确认结果，请重新加载工作区');}
    finally{setBusy(false);}
  }
  return <details className={panel} onToggle={e=>{if(e.currentTarget.open&&!trees&&!busy)void load();}}>
    <summary className="cursor-pointer font-medium">Worktree 隔离工作区</summary>
    <button disabled={busy} className={button} onClick={()=>void load()}>{busy?'处理中…':'刷新工作区'}</button>
    {note&&<p role="status">{note}</p>}
    {trees&&<fieldset disabled={busy} className="min-w-0 space-y-3">
      <p className="text-xs opacity-75">留空使用默认指令。模板会在合并面板请求 AI 提交或处理冲突时使用。</p>
      <label className="block">AI 提交指令<textarea className={button+' mt-1 block w-full'} value={commit} maxLength={12000} onChange={e=>setCommit(e.target.value)}/></label>
      <label className="block">冲突处理指令<textarea className={button+' mt-1 block w-full'} value={conflictResolve} maxLength={12000} onChange={e=>setConflict(e.target.value)}/></label>
      <button className={button} onClick={()=>void load({op:'prompts',commit,conflictResolve})}>保存指令</button>
      <button className={button} onClick={()=>{setCommit('');setConflict('');}}>清空草稿</button>
      <h4>托管检出 · {trees.checkouts.length}</h4>
      {trees.checkouts.map(c=><div key={c.path} className="break-all border-t border-current/10 py-2 text-sm">
        <strong>{c.branch}</strong> · {c.session?(c.session.archived?'归档':'活跃')+' · '+c.session.title:c.owner?'孤立检出':'无归属'}
        <p>{c.repoRoot}</p><p>{c.path}</p>
        <span>{c.session?.busy?'忙碌 · ':''}{c.dirtyCount} 处变更 · {c.merged?'已合并':'领先 '+c.commitsAhead+' 个提交'}</span>
        <button className={button} disabled={c.session?.busy||!!c.dirtyCount||(!c.merged&&c.commitsAhead!==0)} onClick={()=>void load({op:'remove',path:c.path})}>移除检出</button>
      </div>)}
      <h4>任务分支 · {trees.branches.length}</h4>
      {trees.branches.map(b=><div className="break-all text-sm" key={b.repoRoot+'#'+b.branch}>
        <strong>{b.branch}</strong> · {b.repoRoot}<p>{b.checkoutPath||(!b.base?'基线未知':b.merged?'已合入 '+b.base:'领先 '+b.commitsAhead+' 个提交')}</p>
        <button className={button} disabled={!!b.checkoutPath||!b.base||(!b.merged&&b.commitsAhead!==0)} onClick={()=>void load({op:'branch',repoRoot:b.repoRoot,branch:b.branch})}>删除分支</button>
      </div>)}
    </fieldset>}
  </details>;
}
