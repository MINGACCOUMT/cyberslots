import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { SKILL_TARGET_IDS, MCP_ENGINE_IDS, BUILTIN_MCP_SERVER_NAMES, validateMcpEntry } from '@shared/extensionRegistry';
import { testMcpServer } from '../extension/mcpTest';
import { importEngineMcpConfig } from '../extension/mcpImport';
import { readSkillMeta } from '../extension/skillStore';
import type { RpcDeps } from './rpcShared';
import { toPublicSettings } from './settingsProjection';

const id = z.string().min(1).max(128);
const toggle = { id, on: z.boolean() };
const request = z.discriminatedUnion('op', [
  z.object({op:z.literal('list')}),
  z.object({op:z.literal('install'), text:z.string().trim().min(1).max(128000)}),
  z.object({op:z.literal('skill'), ...toggle, target:z.enum(SKILL_TARGET_IDS as [typeof SKILL_TARGET_IDS[number], ...typeof SKILL_TARGET_IDS[number][]])}),
  z.object({op:z.literal('removeSkill'), id}),
  z.object({op:z.literal('repair'), id}),
  z.object({op:z.literal('mcp'), ...toggle, target:z.enum(MCP_ENGINE_IDS as [typeof MCP_ENGINE_IDS[number], ...typeof MCP_ENGINE_IDS[number][]])}),
  z.object({op:z.literal('import'), engine:z.enum(['codex','claude']), name:id.optional()}),
  z.object({op:z.literal('removeMcp'), id}),
  z.object({op:z.literal('test'), id}),
]);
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
      return {skills,discovered,mcp,skillOn:cfg.skillManager,mcpOn:cfg.mcpManager};
    }
    if (p.op==='install' || p.op==='skill' || p.op==='repair' || p.op==='removeSkill') {
      if (!cfg.skillManager) return {error:'主机技能管理已关闭'};
      if (p.op==='install') {
        const dir=await mkdtemp(join(tmpdir(),'cyber-skill-'));
        try {
          await writeFile(join(dir,'SKILL.md'),p.text+'\n');
          if (!(await readSkillMeta(dir)).name) return {error:'SKILL.md 需要在文件头声明 name'};
          if (!(await service.install(dir)).ok) return {error:'安装失败，请检查名称和重复项'};
        } finally { await rm(dir,{recursive:true,force:true}); }
      } else {
        if (!cfg.skills.some(s=>s.id===p.id)) return {error:'技能不存在'};
        const result=p.op==='skill'?await service.setTarget(p.id,p.target,p.on):
          p.op==='repair'?await service.reproject(p.id):await service.delete(p.id);
        if (!result.ok) return {error:'conflict' in result?'已有同名技能，未覆盖原文件':'操作失败，请检查技能文件和权限'};
      }
    } else {
      if (!cfg.mcpManager) return {error:'主机 MCP 管理已关闭'};
      if (p.op==='import') {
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
