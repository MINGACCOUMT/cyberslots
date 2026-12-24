import {useEffect,useRef,useState} from 'react';
import { SettingGroup, SettingRow } from '../SettingRow';
import { Segmented } from '../Segmented';
import { client } from '../../store/remoteStore';

type Entry={id:string;name:string;source:string;version:string;stars?:number;date?:string;installed?:boolean;enabled?:boolean};
type Result={items?:Entry[];error?:string;partial?:boolean;total?:number;message?:string};
const engines:Record<string,string>={codex:'Codex',dsh:'DeepSeek Harness',claude:'Claude',kimi:'Kimi',opencode:'OpenCode'};
const options=[{id:'native',label:'原生插件'},{id:'github',label:'GitHub 技能'}];
const btn='px-2 py-2 text-[13px] font-medium text-accent disabled:opacity-50';
export function Market({initial,onChange,onBusy}:{initial:string;onChange:()=>void;onBusy:(busy:boolean)=>void}){
  const [engine,setEngine]=useState(engines[initial]?initial:'codex');
  const [source,setSource]=useState(engine==='codex'?'native':'github');
  const [slot,setSlot]=useState(1);
  const [query,setQuery]=useState('');
  const [offset,setOffset]=useState(0);
  const [res,setRes]=useState<Result>({});
  const [loading,setLoading]=useState(true);
  const [installing,setInstalling]=useState('');
  const [notice,setNotice]=useState('');
  const [refresh,setRefresh]=useState(0);
  const force=useRef(false);
  const native=source==='native';
  useEffect(()=>{
    let live=true;
    setLoading(true);
    const timer=setTimeout(()=>{
      void client.call<Result>('engine.market',{op:'search',engine,source,slot,query,offset,force:force.current},60000)
        .then(data=>{if(live)setRes(data??{error:'请刷新重试'});})
        .catch(()=>{if(live)setRes({error:'无法连接市场，请重试'});})
        .finally(()=>{if(live)setLoading(false);});
      force.current=false;
    },250);
    return ()=>{live=false;clearTimeout(timer);};
  },[engine,source,slot,query,offset,refresh]);
  function reset(){setOffset(0);setNotice('');setLoading(true);}
  async function install(item:Entry){
    const destination=native?'Codex 账号 '+slot:engines[engine];
    if(!window.confirm('将 '+item.name+' 安装到 '+destination+'？\n来源 '+item.source+' · '+item.version+'\n'+(native?'可能需要额外授权。':'将为当前引擎启用此技能。')+'扩展可包含脚本或外部服务，请确认来源可信。'))return;
    setInstalling(item.id);onBusy(true);setNotice('');
    try{
      const result=await client.call<Result>('engine.market',{op:'install',engine,source,slot,id:item.id},150000);
      setNotice(result.error||result.message||'请刷新确认安装结果');
      if(result.message){onChange();setRefresh(n=>n+1);}
    }catch{setNotice('未能确认结果，请刷新检查后再重试');}
    finally{setInstalling('');onBusy(false);}
  }
  const total=res.total||0;
  return <fieldset disabled={!!installing} className="min-w-0 space-y-3">
    <SettingGroup>
      <SettingRow label="目标引擎">
        <select aria-label="市场引擎" className="max-w-[170px] bg-transparent py-2 text-[13px]" value={engine} onChange={e=>{
          const id=e.target.value;reset();setEngine(id);setSource(id==='codex'?'native':'github');
        }}>{Object.entries(engines).map(([k,name])=><option key={k} value={k}>{name}</option>)}</select>
      </SettingRow>
      {native&&<SettingRow label="安装到" subtitle="仅作用于选中的 Codex 账号">
        <select aria-label="安装账号" className="bg-transparent py-2 text-[13px]" value={slot} onChange={e=>{reset();setSlot(Number(e.target.value));}}>
          {[1,2,3].map(i=><option key={i} value={i}>账号 {i}</option>)}
        </select>
      </SettingRow>}
    </SettingGroup>
    {engine==='codex'&&<Segmented fullWidth options={options} value={source} onChange={s=>{if(s!==source){reset();setSource(s);}}}/>}
    <div className="flex items-center gap-2">
      <input type="search" aria-label="搜索市场" maxLength={100} className="min-w-0 flex-1 rounded-xl bg-bg-panel px-3 py-2 text-[13px]" value={query} placeholder={native?'搜索插件，例如 canva':'搜索技能或仓库，例如 react'} onChange={e=>{reset();setQuery(e.target.value);}}/>
      <button className={btn} disabled={loading} onClick={()=>{reset();force.current=true;setRefresh(n=>n+1);}}>刷新</button>
    </div>
    <p className="text-xs leading-5 text-ink-faint">{native?'来自 Codex CLI 的官方目录和主机本地市场。':'按引擎筛选精选仓库。星标和日期属于仓库，按星标排序。技能可能依赖额外工具。'} 安装后请新建对话。</p>
    <div role="status" className="text-[13px] text-ink-soft">{notice} {loading?'正在加载市场…':res.error||((res.partial?'部分来源不可用 · ':'')+(total?'共 '+total+' 项':'未找到匹配项'))}</div>
    {!loading&&!!res.items?.length&&<>
      <SettingGroup>{res.items.map(item=><SettingRow key={item.id} label={item.name}
        subtitle={<span className="break-all">{item.source} · {item.version.slice(0,10)} {item.stars!=null&&(' · ★ '+item.stars.toLocaleString()+' · '+item.date)}</span>}
        hint={native?undefined:<a className="text-accent" href={'https://github.com/'+item.source+'/tree/'+item.version+'/skills/'+(item.source==='openai/skills'?'.curated/':'')+item.name} target="_blank" rel="noreferrer">查看源码 ↗</a>}>
        {item.installed?<span className="text-xs text-ink-faint">{item.enabled?'已启用':'已安装'}</span>:<button className={btn} onClick={()=>void install(item)}>{installing===item.id?'正在安装…':'安装'}</button>}
      </SettingRow>)}</SettingGroup>
      {total>20&&<div className="flex items-center justify-between text-xs">
        <button className={btn} disabled={!offset} onClick={()=>setOffset(n=>n-20)}>上一页</button>
        {offset/20+1} / {Math.ceil(total/20)}
        <button className={btn} disabled={offset+20>=total} onClick={()=>setOffset(n=>n+20)}>下一页</button>
      </div>}
    </>}
  </fieldset>;
}
