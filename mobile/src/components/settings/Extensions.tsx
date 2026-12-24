import { useEffect, useState } from 'react';
import { MCP_ENGINE_IDS, SKILL_TARGET_IDS } from '@shared/extensionRegistry';
import { SettingGroup, SettingRow, Toggle } from '../SettingRow';
import { Segmented } from '../Segmented';
import { Market } from './Market';
import { readBundle } from './skillBundle';
import { client } from '../../store/remoteStore';

type Item = {id:string; name:string; description:string; status:string; engines:Record<string,boolean>; tools?:number};
type Snapshot = {plugins?:{name:string;slot:number;enabled:boolean}[];skills:Item[]; mcp:Item[]; discovered:{name:string;engine:string}[]; skillOn:boolean; mcpOn:boolean};
const button='cursor-pointer rounded-xl bg-bg-panel px-3 py-2 text-[13px] font-medium text-ink disabled:opacity-50';
const tabs=[{id:'skills',label:'Skills'},{id:'plugins',label:'插件'},{id:'mcp',label:'MCP'},{id:'market',label:'市场'}];
const accounts=[{id:'all',label:'全部'},...[1,2,3].map(slot=>({id:String(slot),label:'账号 '+slot}))];
const labels:Record<string,string>={generic:'共享目录',dsh:'DeepSeek',codex:'Codex',claude:'Claude',kimi:'Kimi',opencode:'OpenCode',omp:'OMP',pi:'Pi',antigravity:'Antigravity'};

export function Extensions() {
  const [data,setData]=useState<Snapshot>();
  const [tab,setTab]=useState('skills');
  const [slot,setSlot]=useState('all');
  const skills=tab==='skills';
  const [busy,setBusy]=useState(false);
  const [installing,setInstalling]=useState(false);
  const [message,setMessage]=useState('');
  const [source,setSource]=useState<{engine:string;names:string[]}>();
  const [engine,setEngine]=useState('codex');
  const [json,setJson]=useState('');
  const [edit,setEdit]=useState<Item>();
  const [search,setSearch]=useState('');
  async function run(params:Record<string,unknown>={op:'list'}) {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try {
      const request=(args:Record<string,unknown>)=>client.call<Snapshot & {error?:string;conflict?:boolean;available?:string[]}>('engine.extensions',args,45000);
      let result=await request(params);
      if(result?.conflict&&params.op==='skill'){
        const name=window.prompt('已有同名技能，原文件不会被覆盖。为托管技能指定新名称后再启用，其他已启用的引擎也会同步改名。');
        if(name)result=await request({...params,op:'rename',name});
      }
      if(result?.error) return setMessage(result.error);
      if(params.op==='json'){setJson('');setEdit(undefined);}
      if(result?.available) {
        setSource({engine:String(params.engine),names:result.available});
        if(!result.available.length) setMessage('没有可导入的新服务');
        return;
      }
      if(params.op!=='list') result=await request({op:'list'});
      if(!Array.isArray(result?.skills)||!Array.isArray(result?.mcp)||!Array.isArray(result?.discovered))
        return setMessage(result?.error||'主机未返回扩展列表');
      setData(result);
      setSource(undefined);
      if(params.op==='install'||params.op==='import') setMessage('已添加，请选择要启用的引擎');
    } catch {setMessage('无法读取操作结果，请刷新检查主机连接');}
    finally {setBusy(false);}
  }
  useEffect(()=>{void run();},[]);
  async function upload(input:HTMLInputElement){
    const files=Array.from(input.files||[]);input.value='';
    if(!files.length)return;
    try{
      const entries=await readBundle(files);
      if(window.confirm('上传 '+entries.length+' 个文件到主机？请确认来源可信且不含密钥。安装后默认关闭。'))await run({op:'bundle',files:entries});
    }catch(err){setMessage(err instanceof Error?err.message:'请检查技能目录');}
  }
  const items=skills?data?.skills:data?.mcp;
  const enabled=skills?data?.skillOn:data?.mcpOn;
  const matches=(name:string)=>name.toLowerCase().includes(search.trim().toLowerCase());
  const visible=items?.filter(item=>matches(item.name)).sort((a,b)=>Number(!!b.engines[engine])-Number(!!a.engines[engine]));
  const plugins=data?.plugins?.filter(p=>(slot==='all'||String(p.slot)===slot)&&matches(p.name))||[];
  const names=[...new Set(plugins.map(p=>p.name))].sort();
  const external=data?.discovered.filter(item=>item.engine===engine&&matches(item.name));
  return <div className="space-y-3">
    <Segmented value={tab} options={tabs} fullWidth size="md" disabled={busy||installing} onChange={id=>{
      setTab(id);setEdit(undefined);setJson('');setSource(undefined);setSearch('');setMessage('');
      if(id!=='plugins'&&id!=='market'&&(id==='skills'?SKILL_TARGET_IDS:MCP_ENGINE_IDS).every(e=>e!==engine))setEngine('codex');
    }}/>
    {tab==='market'?<Market initial={engine} onBusy={setInstalling} onChange={()=>void run()}/>:<>
    <div className="flex items-center gap-3">
      <input type="search" className={button+' min-w-0 flex-1'} aria-label="搜索扩展" placeholder={tab==='plugins'?'搜索插件或来源':'搜索名称'} value={search} onChange={e=>setSearch(e.target.value)}/>
      <button className="px-2 py-2 text-[13px] font-medium text-accent disabled:opacity-50" disabled={busy} onClick={()=>void run()}>{busy?'处理中…':'刷新'}</button>
    </div>
    {message&&<p role="status" className="text-sm text-ink-soft">{message}</p>}
    {tab==='plugins'?<>
      <SettingGroup>
        <SettingRow label="Codex 原生插件" subtitle="按账号读取主机配置，当前仅供查看。">
          <span className="text-[13px] text-ink-soft">{names.length} 个</span>
        </SettingRow>
      </SettingGroup>
      <Segmented value={slot} options={accounts} fullWidth onChange={setSlot}/>
      <SettingGroup>
        {names.map(key=>{
          const [name,market]=key.split('@');
          const rows=plugins.filter(p=>p.name===key).sort((a,b)=>a.slot-b.slot);
          const active=rows.filter(p=>p.enabled);
          const enabledCount=active.length;
          const scope=slot!=='all'?'':enabledCount>0&&enabledCount<rows.length
            ?' · 账号 '+active.map(p=>p.slot).join('、')+' 已启用'
            :rows.length===3?' · 全部账号':' · 账号 '+rows.map(p=>p.slot).join('、');
          return <SettingRow key={key} label={name} subtitle={<span className="break-all">{market}{scope}</span>}>
            <span className={enabledCount?'text-[12px] font-medium text-accent':'text-[12px] text-ink-faint'}>{enabledCount===0?'未启用':enabledCount===rows.length?'已启用':'部分启用'}</span>
          </SettingRow>;
        })}
        {!names.length&&data&&<div className="px-4 py-5 text-center text-[13px] text-ink-soft">{search?'未找到匹配的插件':'此范围暂无插件配置'}</div>}
      </SettingGroup>
      <p className="px-1 text-xs leading-5 text-ink-faint">DeepSeek 的独立技能在 Skills 中查看。插件启用状态不代表本次对话已调用。</p>
    </>:<>
    <SettingGroup>
      <SettingRow label="目标引擎" subtitle={items?(items.filter(it=>it.engines[engine]).length+' / '+items.length+' 已启用'):undefined}>
        <select aria-label="目标引擎" className="max-w-[150px] bg-transparent py-2 text-[13px] text-ink" value={engine} disabled={busy} onChange={e=>{setEngine(e.target.value);setMessage('');setSearch('');}}>
          {(skills?SKILL_TARGET_IDS:MCP_ENGINE_IDS).map(id=><option key={id} value={id}>{labels[id]}</option>)}
        </select>
      </SettingRow>
    </SettingGroup>
    <p className="text-xs leading-5 opacity-75">{skills?(engine==='generic'?'共享目录可能被多个引擎读取。':'仅切换所选引擎。技能库共用，启用前请核对工具依赖。')+' 支持 SKILL.md、文件夹或单技能 ZIP。':'从主机已有配置导入。检测可能启动服务，请仅启用可信来源。内置浏览器和计算机由工具开关控制。'} 更改后建议新建对话。</p>
    {data&&!enabled&&<p>主机已关闭此管理器</p>}

    {data&&<fieldset disabled={busy||!enabled} className="min-w-0 space-y-3 pt-3">
      <div className="flex flex-wrap items-center gap-2">

        {skills?<><label className={button}>＋ 文件 / ZIP<input type="file" className="sr-only" accept=".md,.zip" onChange={e=>void upload(e.target)}/></label>
        <label className={button}>目录<input className="sr-only" type="file" multiple {...{webkitdirectory:''}} onChange={e=>void upload(e.target)}/></label></>:['codex','claude'].map(engine=><button className={button} key={engine} onClick={()=>{setSource(undefined);void run({op:'import',engine});}}>从 {labels[engine]} 导入</button>)}
      </div>
      {!skills&&<details open={!!edit||undefined} key={edit?.id||'new'}>
        <summary>{edit?'替换 '+edit.name:'＋ 自定义 MCP / 批量 JSON'}</summary>
        <p className="my-2 text-xs">支持 stdio、SSE 和 HTTP。完整替换会关闭所有引擎且不回显原密钥。配置会存入主机。</p>
        <textarea autoComplete="off" spellCheck={false} className={button+' w-full font-mono'} rows={5} value={json} onChange={e=>setJson(e.target.value)} placeholder='{"mcpServers":{"example":{"type":"http","url":"https://example.org/mcp"}}}'/>
        <button className={button} disabled={!json.trim()} onClick={()=>{
          if(window.confirm('仅导入可信来源。检测或启用后，stdio 服务会在主机执行命令。确认保存？'))void run({op:'json',text:json,replace:edit?.id});
        }}>保存配置</button>
        <button className={button} onClick={()=>{setJson('');setEdit(undefined);}}>取消</button>
      </details>}
      {source?.names.map(name=><button key={name} className={button} onClick={()=>void run({op:'import',name,engine:source.engine})}>＋ 导入 {name}</button>)}
      {visible?.length===0&&<p className="text-sm opacity-60">{search?'未找到匹配项':skills?'暂无托管技能':'暂无自定义 MCP 服务'}</p>}
      <SettingGroup>
        {visible?.map(item=><SettingRow key={item.id} label={item.name}
          subtitle={<span className="break-words">{item.status} {item.tools!=null&&(' · '+item.tools+' 个工具')}</span>}
          hint={<div className="space-y-2" onClick={e=>e.stopPropagation()}>
            <p className="break-words">{item.description}</p>
            <div className="flex flex-wrap gap-2">
          {!skills&&<button className={button} onClick={()=>{setEdit(item);setJson('');}}>替换配置</button>}
          {(!skills||item.status==='副本有变化')&&<button className={button} onClick={()=>{
            if(window.confirm(skills?'从托管源重新生成技能副本？':'检测主机上的 '+item.name+' 服务？'))void run({op:skills?'repair':'test',id:item.id});
          }}>{skills?'重新同步':'检测连接'}</button>}
          <button className="px-2 py-2 text-sm text-red-500" onClick={()=>{
            if(window.confirm('从主机移除 '+item.name+'？会影响所有使用它的会话。'))void run({op:skills?'removeSkill':'removeMcp',id:item.id});
          }}>移除</button>
            </div>
          </div>}>
          <Toggle ariaLabel={labels[engine]+' · '+item.name} checked={!!item.engines[engine]} disabled={busy||!enabled} onChange={on=>{
            if(on&&!window.confirm('为 '+labels[engine]+' 启用 '+item.name+'？请确认来源可信。'))return;
            void run({op:skills?'skill':'mcp',target:engine,id:item.id,on});
          }}/>
        </SettingRow>)}
      </SettingGroup>
      {!!visible?.length&&<p className="px-1 text-xs text-ink-faint">点名称展开说明和更多操作。</p>}
    </fieldset>}
    {skills&&!!external?.length&&<details className="mt-4 text-sm"><summary>引擎自管 · {external.length}（只读）</summary>
      {external.map(({name,engine},i)=><div className="flex justify-between gap-3 py-2" key={i}><span className="break-all">{name}</span><span>{labels[engine]||engine}</span></div>)}
    </details>}
    </>}
    </>}
  </div>;
}
