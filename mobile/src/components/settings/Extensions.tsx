import { useEffect, useState } from 'react';
import { MCP_ENGINE_IDS, SKILL_TARGET_IDS } from '@shared/extensionRegistry';
import { readBundle } from './skillBundle';
import { client } from '../../store/remoteStore';

type Item = {id:string; name:string; description:string; status:string; engines:Record<string,boolean>; tools?:number};
type Snapshot = {plugins?:{name:string;slot:number;enabled:boolean}[];skills:Item[]; mcp:Item[]; discovered:{name:string;engine:string}[]; skillOn:boolean; mcpOn:boolean};
const button='rounded-xl bg-[var(--bg-active)] px-3 py-2 text-sm disabled:opacity-50';
const labels:Record<string,string>={generic:'共享目录',dsh:'DeepSeek',codex:'Codex',claude:'Claude',kimi:'Kimi',opencode:'OpenCode',omp:'OMP',pi:'Pi',antigravity:'Antigravity'};

export function Extensions() {
  const [data,setData]=useState<Snapshot>();
  const [skills,setSkills]=useState(true);
  const [busy,setBusy]=useState(false);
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
  const plugins=data?.plugins?.filter(p=>p.enabled&&matches(p.name))||[];
  const external=data?.discovered.filter(item=>item.engine===engine&&matches(item.name));
  return <section className="mt-4 rounded-2xl bg-[var(--bg-panel)] p-4">
    <header className="flex items-center justify-between"><strong>扩展管理</strong>
      <button className={button} disabled={busy} onClick={()=>void run()}>{busy?'处理中…':'刷新'}</button>
    </header>
    <div className="my-3 flex gap-2">{['Skills','MCP'].map((title,i)=>
      <button key={title} disabled={busy} aria-pressed={skills===(i===0)}
        className={button+' flex-1 aria-pressed:bg-blue-600 aria-pressed:text-white'}
        onClick={()=>{setSkills(i===0);setEdit(undefined);setJson('');if((i===0?SKILL_TARGET_IDS:MCP_ENGINE_IDS).every(e=>e!==engine))setEngine('codex');setSearch('');setMessage('');setSource(undefined);}}>
        {title} · {(i?data?.mcp:data?.skills)?.length??'–'}
      </button>)}</div>
    <label className="mb-3 flex items-center gap-3 text-sm">目标引擎
      <select className={button+' min-w-0 flex-1'} value={engine} disabled={busy} onChange={e=>{setEngine(e.target.value);setMessage('');setSearch('');}}>
        {(skills?SKILL_TARGET_IDS:MCP_ENGINE_IDS).map(id=><option key={id} value={id}>{labels[id]} · {items?.filter(it=>it.engines[id]).length||0} 已启用</option>)}
      </select>
    </label>
    {skills&&engine==='codex'&&plugins.length>0&&<details className="mb-3 text-sm"><summary>Codex 插件配置 · 只读</summary>
      {[...new Set(plugins.map(p=>p.name))].map(name=><p key={name} className="my-2 break-all">{name} · 账号 {plugins.filter(p=>p.name===name).map(p=>p.slot).join('、')}</p>)}
    </details>}
    <p className="text-xs leading-5 opacity-75">{skills?(engine==='generic'?'共享目录可能被多个引擎读取。':'仅切换所选引擎。技能库共用，启用前请核对工具依赖。')+' 支持 SKILL.md、文件夹或单技能 ZIP。':'从主机已有配置导入。检测可能启动服务，请仅启用可信来源。内置浏览器和计算机由工具开关控制。'} 更改后建议新建对话。</p>
    {data&&!enabled&&<p>主机已关闭此管理器</p>}
    {message&&<p role="status" className="my-2 text-sm">{message}</p>}
    {data&&<fieldset disabled={busy||!enabled} className="min-w-0 space-y-3 pt-3">
      <div className="flex flex-wrap items-center gap-2">
        <input className={button+' min-w-0 flex-1'} placeholder="搜索名称" value={search} onChange={e=>setSearch(e.target.value)}/>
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
      {visible?.map(item=><article className="space-y-2 border-t border-current/10 pt-3" key={item.id}>
        <div className="flex flex-wrap items-center gap-2"><strong className="min-w-0 flex-1 break-all">{item.name}</strong>
          {!skills&&<button className={button} onClick={()=>{setEdit(item);setJson('');}}>替换配置</button>}
          {(!skills||item.status==='副本有变化')&&<button className={button} onClick={()=>{
            if(window.confirm(skills?'从托管源重新生成技能副本？':'检测主机上的 '+item.name+' 服务？'))void run({op:skills?'repair':'test',id:item.id});
          }}>{skills?'重新同步':'检测连接'}</button>}
          <button className="px-2 py-2 text-sm text-red-500" onClick={()=>{
            if(window.confirm('从主机移除 '+item.name+'？会影响所有使用它的会话。'))void run({op:skills?'removeSkill':'removeMcp',id:item.id});
          }}>移除</button>
        </div>
        <p className="break-words text-xs leading-5 opacity-75">{item.description} {item.status} {item.tools!=null&&(' · '+item.tools+' 个工具')}</p>
        <div className="flex flex-wrap gap-2">{[engine].map(target=>{
          const on=!!item.engines[target];
          return <button key={target} aria-pressed={on} className={button+' aria-pressed:bg-blue-600 aria-pressed:text-white'} onClick={()=>{
            if(!on&&!window.confirm('为 '+labels[target]+' 启用 '+item.name+'？请确认来源可信。'))return;
            void run({op:skills?'skill':'mcp',target,id:item.id,on:!on});
          }}>{labels[target]} · {on?'✓ 已启用':'启用'}</button>;
        })}</div>
      </article>)}
    </fieldset>}
    {skills&&!!external?.length&&<details className="mt-4 text-sm"><summary>引擎自管 · {external.length}（只读）</summary>
      {external.map(({name,engine},i)=><div className="flex justify-between gap-3 py-2" key={i}><span className="break-all">{name}</span><span>{labels[engine]||engine}</span></div>)}
    </details>}
  </section>;
}
