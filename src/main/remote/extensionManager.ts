import { parse } from 'smol-toml';
import { readFile } from 'node:fs/promises';
import { codexHomeDir } from '../engine/codex/codexHome';
import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { SKILL_TARGET_IDS, MCP_ENGINE_IDS, BUILTIN_MCP_SERVER_NAMES, validateMcpEntry } from '@shared/extensionRegistry';
import { testMcpServer } from '../extension/mcpTest';
import { importEngineMcpConfig, toEntry } from '../extension/mcpImport';
import { readSkillMeta } from '../extension/skillStore';
import type { RpcDeps } from './rpcShared';
import { toPublicSettings } from './settingsProjection';

const id = z.string().min(1).max(128);
const toggle = { id, on: z.boolean() };
const targetId=z.enum(SKILL_TARGET_IDS as [typeof SKILL_TARGET_IDS[number], ...typeof SKILL_TARGET_IDS[number][]]);
const file=z.object({path:z.string().min(1).max(512),data:z.string().max(12000000)});
const request = z.discriminatedUnion('op', [
  z.object({op:z.literal('list')}),
  z.object({op:z.literal('bundle'),files:z.array(file).min(1).max(512)}),
  z.object({op:z.literal('rename'),id,target:targetId,name:id}),
  z.object({op:z.literal('json'),text:z.string().max(100000),replace:id.optional()}),
  z.object({op:z.literal('install'), text:z.string().trim().min(1).max(128000)}),
  z.object({op:z.literal('skill'), ...toggle, target:z.enum(SKILL_TARGET_IDS as [typeof SKILL_TARGET_IDS[number], ...typeof SKILL_TARGET_IDS[number][]])}),
  z.object({op:z.literal('removeSkill'), id}),
  z.object({op:z.literal('repair'), id}),
  z.object({op:z.literal('mcp'), ...toggle, target:z.enum(MCP_ENGINE_IDS as [typeof MCP_ENGINE_IDS[number], ...typeof MCP_ENGINE_IDS[number][]])}),
  z.object({op:z.literal('import'), engine:z.enum(['codex','claude']), name:id.optional()}),
  z.object({op:z.literal('removeMcp'), id}),
  z.object({op:z.literal('test'), id}),
]);
async function pluginSummary(){
  const list:{name:string;slot:number;enabled:boolean}[]=[];
  for(const slot of [1,2,3]){
    const home=slot===1?codexHomeDir():join(codexHomeDir(),'cyberslots-accounts',String(slot));
    try{
      const config=parse(await readFile(join(home,'config.toml'),'utf8'));
      for(const [name,entry] of Object.entries(config.plugins??{})){
        if(/^[a-zA-Z0-9_.-]+@[a-zA-Z0-9_.-]+$/.test(name)&&typeof entry?.enabled==='boolean')
          list.push({name,slot,enabled:entry.enabled});
      }
    }catch{/* No local config for this slot. */}
  }
  return list;
}
let pending = false;
export async function extensions(deps: RpcDeps, input: unknown) {
  const parsed = request.safeParse(input);
  if (!parsed.success) return {error:'请求参数无效'};
  if (pending) return {error:'扩展正在更新，请稍后刷新'};
  pending = true;
  try {
    const p = parsed.data;
    const {settings, skillService: service} = deps;
    if (!service) return {error:'主机未加载技能服务'};
    const cfg = settings.get();
    const servers = cfg.mcpServers;
    if (p.op === 'list') {
      const skills = (await service.state()).map(({entry,missing,driftedTargets}) => ({
        id:entry.id, name:entry.name, description:entry.description, engines:entry.engines,
        status:missing?'文件缺失':driftedTargets.length?'副本有变化':'',
      }));
      const discovered = (await service.discovered()).filter(s=>s.kind==='skill').map(({name,engine})=>({name,engine}));
      const mcp = servers.map(({id,name,engines,transport,lastTestStatus,tools})=>({
        id,name,engines,description:transport.type,status:lastTestStatus || '', tools:tools?.length,
      }));
      return {skills,discovered,mcp,plugins:await pluginSummary(),skillOn:cfg.skillManager,mcpOn:cfg.mcpManager};
    }
    if (p.op==='bundle'||p.op==='rename'||p.op==='install' || p.op==='skill' || p.op==='repair' || p.op==='removeSkill') {
      if (!cfg.skillManager) return {error:'主机技能管理已关闭'};
      if (p.op==='install'||p.op==='bundle') {
        const dir=await mkdtemp(join(tmpdir(),'cyber-skill-'));
        try {
          if(p.op==='install') await writeFile(join(dir,'SKILL.md'),p.text+'\n');
          else {
            let size=0;
            for(const f of p.files){
              if(f.path.includes('\\')||f.path.includes(':')||f.path.split('/').some(n=>!n||n.startsWith('.')||n.endsWith(' ')||n.endsWith('.')))
                return {error:'目录包含不安全路径或隐藏文件'};
              const content=Buffer.from(f.data,'base64');
              size+=content.length;
              if(size>8*1024*1024) return {error:'目录超过 8 MB'};
              const dest=join(dir,f.path);
              await mkdir(dirname(dest),{recursive:true});
              await writeFile(dest,content,{flag:'wx'});
            }
          }
          if (!(await readSkillMeta(dir)).name) return {error:'SKILL.md 需要在文件头声明 name'};
          if (!(await service.install(dir)).ok) return {error:'安装失败，请检查名称和重复项'};
        } finally { await rm(dir,{recursive:true,force:true}); }
      } else {
        if (!cfg.skills.some(s=>s.id===p.id)) return {error:'技能不存在'};
        const result=p.op==='rename'?await service.resolveConflict(p.id,p.target,'rename-install',p.name):p.op==='skill'?await service.setTarget(p.id,p.target,p.on):
          p.op==='repair'?await service.reproject(p.id):await service.delete(p.id);
        if (!result.ok) return {conflict:'conflict' in result,error:'conflict' in result?'已有同名技能，未覆盖原文件':'操作失败，请检查技能文件和权限'};
      }
    } else {
      if (!cfg.mcpManager) return {error:'主机 MCP 管理已关闭'};
      if(p.op==='json'){
        let raw;
        try {raw=JSON.parse(p.text)?.mcpServers;}catch{return {error:'JSON 格式不正确'};}
        if(!raw||typeof raw!=='object'||Array.isArray(raw))return {error:'需要 mcpServers 对象'};
        const entries=Object.entries(raw);
        if(!entries.length||entries.length>20)return {error:'每次可导入 1 到 20 项'};
        if(p.replace&&(entries.length!==1||!servers.some(s=>s.id===p.replace)))return {error:'替换时仅允许一个现有服务'};
        const next=servers.filter(s=>s.id!==p.replace);
        const names=new Set<string>([...Object.values(BUILTIN_MCP_SERVER_NAMES),...next.map(s=>s.name)]);
        for(const [name,spec] of entries){
          const item=toEntry(name,spec,'claude');
          if(!item||names.has(name))return {error:'服务重名或配置无效，未导入任何项'};
          next.push({...item,id:p.replace??item.id,engines:{}});
          names.add(name);
        }
        settings.set({mcpServers:next});
      }else if (p.op==='import') {
        const source=importEngineMcpConfig(p.engine);
        if (source.error) return {error:'主机未找到可读取的配置'};
        const names=new Set<string>([...Object.values(BUILTIN_MCP_SERVER_NAMES),...servers.map(s=>s.name)]);
        const available=source.entries.filter(s=>!names.has(s.name));
        if (!p.name) return {available:available.map(s=>s.name)};
        const entry=available.find(s=>s.name===p.name);
        if (!entry) return {error:'配置已变化，请刷新'};
        const clean=validateMcpEntry({...entry,id:randomUUID(),engines:{}});
        if (!clean) return {error:'无效配置'};
        settings.set({mcpServers:[...servers,clean]});
      } else {
        const entry=servers.find(s=>s.id===p.id);
        if (!entry || entry.builtin) return {error:'找不到自定义服务'};
        if (p.op==='removeMcp') settings.set({mcpServers:servers.filter(s=>s.id!==p.id)});
        if (p.op==='mcp') settings.set({mcpServers:servers.map(s=>s.id===p.id?{...s,engines:{...s.engines,[p.target]:p.on}}:s)});
        if (p.op==='test') {
          const result=await testMcpServer(entry);
          const current=settings.get().mcpServers;
          if (JSON.stringify(current.find(s=>s.id===p.id))!==JSON.stringify(entry)) return {error:'配置已变化，请重新检测'};
          settings.set({mcpServers:current.map(s=>s.id===p.id?{...s,lastTestAt:Date.now(),lastTestStatus:result.status,lastTestError:undefined,tools:result.ok?result.tools:undefined}:s)});
        }
      }
    }
    if (!deps.managedSettingsBroadcast) {
      deps.onSettingsChanged?.(settings.get());
      deps.service.push('settings.updated',toPublicSettings(settings.get()));
    }
    return {ok:true};
  } catch { return {error:'扩展操作失败，请检查主机配置'}; }
  finally {pending=false;}
}
