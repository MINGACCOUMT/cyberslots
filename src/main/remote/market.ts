import {parse} from 'smol-toml';
import {join,dirname} from 'node:path';
import {mkdir,mkdtemp,writeFile,rm,readdir,access} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {z} from 'zod';
import {SKILL_TARGET_IDS,isValidSkillName} from '@shared/extensionRegistry';
import {isRemoteVisible} from '@shared/remote';
import type {RpcDeps} from './rpcShared';
import {codexHomeDir} from '../engine/codex/codexHome';
import {spawnCodexProcess} from '../engine/codex/codexSpawnError';
import {resolveCodexCli} from '../engine/codex/resolveCodex';
import {readSkillMeta} from '../extension/skillStore';
import {toPublicSettings} from './settingsProjection';

const repositories=['openai/skills','anthropics/skills','vercel-labs/agent-skills','obra/superpowers'];
const request=z.object({
  op:z.enum(['search','install','references']),engine:z.enum(['codex','claude','dsh','kimi','opencode']),
  source:z.enum(['github','native']).default('github'),slot:z.number().int().min(1).max(3).default(1),
  query:z.string().max(100).default(''),id:z.string().max(256).optional(),sessionId:z.string().max(256).optional(),
  offset:z.number().int().min(0).max(100000).default(0),force:z.boolean().default(false)
}).strict();
type Request=z.infer<typeof request>;
type FileInfo={path:string;type:string;mode:string;size:number};
type Entry={id:string;name:string;source:string;version:string;stars?:number;date?:string;installed?:boolean;enabled?:boolean;files?:FileInfo[];dir?:string};
const cache=new Map<string,{until:number;value:Promise<Entry[]>}>();
function cached(key:string,force:boolean,load:()=>Promise<Entry[]>){
  const saved=cache.get(key);
  if(saved&&saved.until>Date.now()&&!force)return saved.value;
  const value=load().catch(e=>{if(cache.get(key)?.value===value)cache.delete(key);throw e;});
  cache.set(key,{until:Date.now()+(key.startsWith('cli')?120000:1800000),value});
  return value;
}
const home=(slot:number)=>slot===1?codexHomeDir():join(codexHomeDir(),'cyberslots-accounts',String(slot));
async function cli(slot:number,args:string[]){
  const cwd=home(slot);
  await access(join(cwd,'auth.json'));
  const spec=resolveCodexCli(['plugin',...args]);
  if(spec.shell)throw Error('unsupported');
  const child=spawnCodexProcess(spec,cwd,{CODEX_HOME:cwd});
  return new Promise<string>((resolve,reject)=>{
    const timer=setTimeout(()=>{child.kill();reject(Error('timeout'));},45000);
    const chunks:Buffer[]=[];
    let bytes=0;
    child.stdin.end();
    child.stderr.resume();
    child.stdout.on('data',(b:Buffer)=>{
      if((bytes+=b.length)>24000000){child.kill();reject(Error('large'));return;}
      chunks.push(b);
    });
    child.on('error',e=>{clearTimeout(timer);reject(e);});
    child.once('close',code=>{clearTimeout(timer);if(code===0)resolve(Buffer.concat(chunks).toString());else reject(Error('cli'));});
  });
}
const plugin=z.object({pluginId:z.string(),name:z.string(),marketplaceName:z.string(),version:z.string().nullish(),installed:z.boolean(),enabled:z.boolean(),installPolicy:z.string().optional()});
function native(slot:number,force=false){
  return cached('cli'+slot,force,async()=>{
    const raw=JSON.parse(await cli(slot,['list','--available','--json']));
    const entries:Entry[]=[];
    for(const obj of [...raw.installed,...raw.available]){
      const item=plugin.safeParse(obj);
      if(!item.success)continue;
      const v=item.data;
      if(!['openai-curated-remote','forge-design'].includes(v.marketplaceName)||(!v.installed&&v.installPolicy!=='AVAILABLE')||
        !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(v.name)||v.pluginId!==v.name+'@'+v.marketplaceName)continue;
      entries.push({id:v.pluginId,name:v.name,source:v.marketplaceName,version:v.version||'',installed:v.installed,enabled:v.enabled});
    }
    return entries;
  });
}
async function github(path:string){
  const r=await fetch('https://api.github.com/repos/'+path,{redirect:'error',signal:AbortSignal.timeout(12000)});
  if(!r.ok)throw Error('github');
  return await r.json();
}
function catalog(repo:string,force:boolean){
  return cached(repo,force,async()=>{
    const [meta,head]=await Promise.all([github(repo),github(repo+'/commits/HEAD')]);
    const version=z.object({sha:z.string()}).parse(head).sha;
    const info=z.object({stargazers_count:z.number(),pushed_at:z.string().nullable()}).parse(meta);
    if(!/^[a-f0-9]{40}$/.test(version))throw Error('revision');
    const tree=z.object({truncated:z.boolean(),tree:z.array(z.object({
      path:z.string(),type:z.string(),mode:z.string(),size:z.number().optional().default(0)
    }))}).parse(await github(repo+'/git/trees/'+version+'?recursive=1'));
    if(tree.truncated||!Array.isArray(tree.tree))throw Error('tree');
    const files:FileInfo[]=tree.tree;
    const result:Entry[]=[];
    for(const file of files){
      const match=/^skills\/(?:\.curated\/)?([\w-]+)\/SKILL\.md$/.exec(file.path);
      if(!match)continue;
      const dir=dirname(file.path).replaceAll('\\','/')+'/';
      const contents=files.filter(f=>f.path.startsWith(dir)&&f.type!=='tree');
      result.push({id:repo+'@'+version+':'+match[1],name:match[1]!,source:repo,version,dir,files:contents,stars:info.stargazers_count,date:info.pushed_at?.slice(0,10)});
    }
    return result;
  });
}
export function compatible(repo:string,name:string,engine:string){
  if(!['codex','claude','dsh','kimi','opencode'].includes(engine))return false;
  if(repo==='openai/skills')return engine==='codex';
  if(repo==='obra/superpowers')return engine==='codex'||engine==='claude';
  if(repo==='anthropics/skills'&&engine!=='claude')return ['frontend-design','canvas-design','brand-guidelines','algorithmic-art','theme-factory','doc-coauthoring'].includes(name);
  return repo==='anthropics/skills'||repo==='vercel-labs/agent-skills';
}
export function safeFiles(entry:Entry){
  const files=entry.files||[];
  return !!entry.dir&&files.length>0&&files.length<=256&&files.every(f=>f.type==='blob'&&['100644','100755'].includes(f.mode)&&f.path.startsWith(entry.dir!)&&
    f.path.slice(entry.dir!.length).split('/').every(part=>!!part&&!part.startsWith('.')&&!/[\\:\x00-\x1f]/.test(part)&&!part.endsWith(' ')&&!part.endsWith('.'))&&Number.isSafeInteger(f.size)&&f.size>=0)&&files.reduce((n,f)=>n+f.size,0)<=8388608;
}
async function installSkill(deps:RpcDeps,item:Entry,engine:Request['engine']){
  const service=deps.skillService;
  if(!service||!deps.settings.get().skillManager||!SKILL_TARGET_IDS.includes(engine)||!safeFiles(item))return {error:'技能管理未开启，或文件超限、含不支持的路径'};
  const root=await mkdtemp(join(tmpdir(),'cyber-market-'));
  try{
    const files=item.files!;
    for(let i=0;i<files.length;i+=6){
      const batch=await Promise.allSettled(files.slice(i,i+6).map(async file=>{
        const url='https://raw.githubusercontent.com/'+item.source+'/'+item.version+'/'+file.path.split('/').map(encodeURIComponent).join('/');
        const r=await fetch(url,{signal:AbortSignal.timeout(12000),redirect:'error'});
        if(!r.ok)throw Error('download');
        const bytes=Buffer.from(await r.arrayBuffer());
        if(bytes.length!==file.size)throw Error('size');
        const dest=join(root,file.path.slice(item.dir!.length));
        await mkdir(dirname(dest),{recursive:true});
        await writeFile(dest,bytes,{flag:'wx',mode:file.mode==='100755'?0o700:0o600});
      }));
      if(batch.some(r=>r.status==='rejected'))throw Error('download');
    }
    const name=(await readSkillMeta(root)).name;
    if(!name||!isValidSkillName(name))return {error:'技能名称不符合主机规范'};
    const installed=await service.install(root);
    if(!installed.ok||!installed.entry)return {error:'无法安装，请检查技能库中是否已有同名技能。已有文件已保留。'};
    const enabled=await service.setTarget(installed.entry.id,engine,true);
    if(!deps.managedSettingsBroadcast){
      const state=deps.settings.get();
      deps.onSettingsChanged?.(state);
      deps.service.push('settings.updated',toPublicSettings(state));
    }
    return {message:enabled.ok?'已安装并启用 '+name:'已安装，启用失败。请在 Skills 中处理同名冲突或检查权限。'};
  }finally{await rm(root,{force:true,recursive:true});}
}
async function references(deps:RpcDeps,id:string){
  const session=deps.sessions.metaOf(id);
  if(!session||!isRemoteVisible(session)||session.engine!=='codex'||(session.codexProviderId&&session.codexProviderId!=='openai'))return [];
  const pool=JSON.parse(await (await import('node:fs/promises')).readFile(join(codexHomeDir(),'cyberslots-accounts','pool.json'),'utf8').catch(()=>'{}'));
  const slot=pool.pins?.[id]??pool.active??1;
  if(![1,2,3].includes(slot))return [];
  const result=[];
  const {readFile}=await import('node:fs/promises');
  const config=parse(await readFile(join(home(slot),'config.toml'),'utf8').catch(()=>''));
  const candidates:Entry[]=[];
  for(const [id,flag] of Object.entries(config.plugins??{})){
    if(flag?.enabled!==true||!/^[a-zA-Z0-9_-]+@(forge-design|openai-curated-remote)$/.test(id))continue;
    const [name,source]=id.split('@') as [string,string];
    const versions=await readdir(join(home(slot),'plugins','cache',source,name)).catch(()=>[]);
    const version=versions.sort((a,b)=>b.localeCompare(a,'en',{numeric:true}))[0];
    if(version)candidates.push({id,name,source,version,installed:true,enabled:true});
  }
  for(const p of candidates){
    if(!p.installed||!p.enabled||!/^\d[\w.-]*$/.test(p.version))continue;
    const dir=join(home(slot),'plugins','cache',p.source,p.name,p.version,'skills');
    for(const d of await readdir(dir,{withFileTypes:true}).catch(()=>[])){
      if(!d.isDirectory()||!isValidSkillName(d.name))continue;
      const meta=await readSkillMeta(join(dir,d.name)).catch(()=>null);
      if(meta?.name&&isValidSkillName(meta.name))result.push({name:meta.name,description:meta.description.slice(0,240),plugin:p.name});
    }
  }
  return result;
}
let installing=false;
export async function market(deps:RpcDeps,input:unknown){
  const parsed=request.safeParse(input);
  if(!parsed.success)return {error:'无效请求'};
  const p=parsed.data;
  if(p.op==='references')return {items:await references(deps,p.sessionId||'').catch(()=>[])};
  if(p.source==='native'&&p.engine!=='codex')return {error:'该插件源仅支持 Codex'};
  if(p.op==='install'&&installing)return {error:'已有安装进行中'};
  if(p.op==='install')installing=true;
  try{
    const sources=p.source==='native'?[native(p.slot,p.force)]:repositories.filter(repo=>repo!=='openai/skills'||p.engine==='codex').map(repo=>catalog(repo,p.force));
    const responses=await Promise.allSettled(sources);
    const rows=responses.flatMap(r=>r.status==='fulfilled'?r.value:[]).filter(it=>p.source==='native'||compatible(it.source,it.name,p.engine));
    if(!rows.length)return {error:'市场暂不可用，请检查网络或账号登录状态后刷新'};
    if(p.op==='install'){
      const item=rows.find(it=>it.id===p.id);
      if(!item)return {error:'目录已变化，请刷新后重试'};
      if(p.source==='github')return await installSkill(deps,item,p.engine);
      if(item.installed)return {error:'该账号已安装此插件'};
      await cli(p.slot,['add',item.id]);
      cache.delete('cli'+p.slot);
      const confirmed=(await native(p.slot)).find(i=>i.id===item.id);
      return confirmed?.installed?{message:'已安装 '+item.name+'，部分插件还需在官方服务授权'}:{error:'未能确认安装结果，请刷新核对'};
    }
    const query=p.query.trim().toLowerCase();
    const filtered=rows.filter(it=>(it.name+' '+it.source).toLowerCase().includes(query));
    filtered.sort((a,b)=>Number(b.name===query)-Number(a.name===query)||Number(b.name.startsWith(query))-Number(a.name.startsWith(query))||(b.stars??0)-(a.stars??0)||Number(!!b.installed)-Number(!!a.installed)||a.name.localeCompare(b.name));
    return {total:filtered.length,partial:responses.some(r=>r.status==='rejected'),items:filtered.slice(p.offset,p.offset+20).map(({files,dir,...row})=>row)};
  }catch{return {error:'未能完成操作，请检查网络、授权或已安装列表后再试'};}
  finally{if(p.op==='install')installing=false;}
}
