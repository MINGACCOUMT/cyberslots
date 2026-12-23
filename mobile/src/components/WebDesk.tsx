import { useEffect, useState } from 'react';
import { ArrowUpRight, FolderOpen, FileDiff, Terminal, GitBranch, RefreshCw, Search, SquarePen, Gauge, PanelsTopLeft } from 'lucide-react';
import { useRemoteStore, client } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { RemoteGitStatusResult, RemoteSessionChangeEntry } from '../rpc/protocol';

export function useWideScreen() {
  const [wide, set] = useState(() => window.matchMedia?.('(min-width: 768px)')?.matches ?? false);
  useEffect(() => {
    const mq = window.matchMedia?.('(min-width: 768px)');
    if (!mq) return;
    const update = () => set(mq.matches);
    update();
    mq.addEventListener?.('change', update);
    return () => mq.removeEventListener?.('change', update);
  }, []);
  return wide;
}

export function WebWelcome() {
  const zh = useI18nStore(s => s.locale === 'zh');
  const items = useRemoteStore(s => s.sessions);
  const recent = [...(items || [])].sort((a,b) => b.updatedAt-a.updatedAt).slice(0,5);
  return <div className="desk-welcome"><section>
    <PanelsTopLeft size={32} color="var(--accent)" />
    <h1>{zh ? '开发工作台' : 'Workbench'}</h1>
    <div className="desk-actions">
      <button onClick={() => document.querySelector<HTMLButtonElement>('.desk-create')?.click()}><SquarePen size={17}/>{zh?'新建对话':'New chat'}</button>
      <button onClick={() => document.querySelector<HTMLButtonElement>('.desk-search')?.click()}><Search size={17}/>{zh?'搜索会话':'Search'} <kbd>Ctrl K</kbd></button>
    </div>
    <h3>{zh?'最近使用':'Recent'}</h3>
    {recent.map(s => <a key={s.id} href={'#session/'+s.id}><span className="truncate">{s.title || s.engine}</span><small>{new Date(s.updatedAt).toLocaleDateString()}</small><ArrowUpRight size={15}/></a>)}
  </section></div>;
}

export function DeskTools({id, folder, model, state, changes, files, diff, terminal, usage}: {
  id:string; folder:string; model:string; state:string; changes: RemoteSessionChangeEntry[];
  files:()=>void; diff:()=>void; terminal:()=>void; usage:()=>void;
}) {
  const zh = useI18nStore(s => s.locale === 'zh');
  const [git,setGit] = useState<RemoteGitStatusResult | null>();
  const [tick,refresh] = useState(0);
  const [open,toggle]=useState(false);
  useEffect(()=>{
    if(!folder || (!open && !window.matchMedia('(min-width: 1200px)').matches))return;
    let valid=true;
    setGit(undefined);
    client.call<RemoteGitStatusResult>('fs.gitStatus',{sessionId:id},30000)
      .then(g=>{if(valid)setGit(g)},()=>{if(valid)setGit(null)});
    return ()=>{valid=false};
  },[id,folder,state,tick,open]);
  return <aside className={'desk-tools'+(open?' expanded':'')}>
    <button className="desk-toggle" aria-expanded={open} onClick={()=>toggle(!open)}><PanelsTopLeft size={16}/>{zh?'工具':'Tools'}</button>
    <div className="desk-panel">
      <h2>{zh?'会话详情':'Session details'}</h2>
      <div className="desk-info"><strong>{model}</strong><small>{state}</small></div>
      <button onClick={usage}><Gauge size={16}/>{zh?'用量统计':'Usage'}</button>
      {folder && <>
        <h3>{zh?'工作目录':'Directory'}</h3><p>{folder}</p>
        <button onClick={files}><FolderOpen size={16}/>{zh?'浏览文件':'Files'}</button>
        <button onClick={terminal}><Terminal size={16}/>{zh?'终端':'Terminal'}</button>
        <button onClick={diff}><FileDiff size={16}/>{zh?'会话变更':'Session changes'}<small>{changes.length}</small></button>
        {changes.slice(0,6).map(c=><button key={c.path} title={c.path} onClick={diff}><span className="truncate">{c.name}</span><small style={{color:'var(--ok)'}}>+{c.adds}</small><span style={{color:'var(--err)'}}>−{c.dels}</span></button>)}
        <h3><GitBranch size={15}/>Git <button aria-label={zh?'刷新 Git':'Refresh Git'} onClick={()=>refresh(tick+1)}><RefreshCw size={14}/></button></h3>
        {git?.status ? Object.keys(git.status).length ? Object.entries(git.status).slice(0,50).map(([path,status])=><button key={path} title={path} onClick={files}><span className="truncate">{path}</span><small>{status}</small></button>) : <p>{zh?'未列出文件变动':'No changes listed'}</p> : <p>{git===null?(zh?'无法读取 Git 状态':'Git unavailable'):'…'}</p>}
      </>}
    </div>
  </aside>;
}
