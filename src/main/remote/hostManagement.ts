import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir } from 'node:os';
import { join, delimiter } from 'node:path';
import { z } from 'zod';
import { ENGINE_IDS } from '@shared/engines';
import type { EngineId, EngineCliVersionsSnapshot, EngineCliUpdateResult } from '@shared/types';
import type { RpcDeps } from './rpcShared';
import { toPublicSettings } from './settingsProjection';

type Controls = {
  versions(force?:boolean):Promise<EngineCliVersionsSnapshot>;
  update(engine:EngineId):Promise<EngineCliUpdateResult>;
  rollback(engine:EngineId, version:string):Promise<EngineCliUpdateResult>;
  cancel(engine:EngineId):boolean;
  invalidate():void;
};
let cli:Controls | undefined;
let installing:EngineId|undefined;
export function registerCliManagement(value:Controls){cli=value;}
const engine=z.enum(ENGINE_IDS as [EngineId,...EngineId[]]);
const input=z.discriminatedUnion('op',[
  z.object({op:z.literal('versions'),force:z.boolean().optional()}),
  z.object({op:z.literal('update'),engine}),
  z.object({op:z.literal('install'),engine}),
  z.object({op:z.literal('cancel'),engine}),
  z.object({op:z.literal('rollback'),engine,version:z.string().max(80)}),
  z.object({op:z.literal('trees')}),
  z.object({op:z.literal('remove'),path:z.string().min(1)}),
  z.object({op:z.literal('branch'),repoRoot:z.string().min(1),branch:z.string().min(1)}),
  z.object({op:z.literal('prompts'),commit:z.string().max(12000),conflictResolve:z.string().max(12000)}),
]);
const prefix=join(homedir(),'.local','cyber-cli');
function managedPrefix(){
  return process.platform==='linux' && process.env.npm_config_prefix===prefix &&
    process.env.PATH?.split(delimiter).includes(join(prefix,'bin'));
}
async function installPackage(engine:EngineId){
  if(!managedPrefix()||engine==='omp'||engine==='antigravity')return;
  const {enginePlugin}=await import('../engine/plugins');
  return enginePlugin(engine)?.cliSpec?.npmPackage;
}
export async function hostManagement(deps:RpcDeps,raw:unknown){
  const parsed=input.safeParse(raw);
  if(!parsed.success)return {error:'请求参数无效'};
  const p=parsed.data;
  try {
    if(p.op==='prompts'){
      const next=deps.settings.set({worktreePrompts:{commit:p.commit||undefined,conflictResolve:p.conflictResolve||undefined}});
      if(!deps.managedSettingsBroadcast){
        deps.onSettingsChanged?.(next);
        deps.service.push('settings.updated',toPublicSettings(next));
      }
      return {ok:true};
    }
    if(p.op==='trees'||p.op==='remove'||p.op==='branch'){
      const wt=deps.application?.worktree;
      if(!wt)return {error:'工作区服务未就绪'};
      const all=await wt.manageList();
      if(p.op==='trees')return {...all,prompts:deps.settings.get().worktreePrompts??{}};
      if(p.op==='remove'){
        const row=all.checkouts.find(c=>c.path===p.path);
        if(!row||row.session?.busy||row.dirtyCount||(!row.merged&&row.commitsAhead!==0))
          return {error:'检出忙碌、状态未知或有未合并的修改，已保留'};
        await wt.manageRemoveCheckout({path:row.path});
      }else{
        const row=all.branches.find(b=>b.repoRoot===p.repoRoot&&b.branch===p.branch);
        if(!row||row.checkoutPath||!row.base||(!row.merged&&row.commitsAhead!==0))return {error:'分支尚未安全合入或仍有检出，已保留'};
        await wt.manageDeleteBranch({repoRoot:row.repoRoot,branch:row.branch});
      }
      return {ok:true};
    }
    if(!cli)return {error:'引擎管理器未启动'};
    if(p.op==='cancel')return cli.cancel(p.engine)?{ok:true}:{error:'任务已结束或无法取消'};
    const snap=await cli.versions(p.op==='versions'?p.force:true);
    const rows=await Promise.all(snap.versions.map(async v=>({
      engine:v.engine,current:v.current,latest:v.latest,state:v.state,
      locked:managedPrefix()&&(v.engine==='codex'||v.engine==='dsh')&&v.state!=='not-installed',
      install:v.state==='not-installed'?await installPackage(v.engine):undefined,
      rollback:v.rollbackTargets?.map(t=>t.version)??[],
      busy:installing===v.engine?'安装中':snap.queued.includes(v.engine)?'等待空闲':snap.updating.includes(v.engine)?'正在更新':'',
      result:snap.terminals?.[v.engine]?.code,
    })));
    if(p.op==='versions')return {rows};
    const row=rows.find(v=>v.engine===p.engine);
    if(!row||row.locked||row.busy||installing)return {error:'引擎忙碌或由部署端维护'};
    if(p.op==='install'){
      if(!row.install||row.current||deps.sessions.engineCliUpdateBlockers(p.engine))return {error:'当前不允许安装'};
      installing=p.engine;
      try {
        await promisify(execFile)('/usr/bin/npm',['install','--global','--prefix',prefix,'--registry=https://registry.npmjs.org','--no-fund','--no-audit','--ignore-scripts',row.install+'@latest'],{cwd:homedir(),timeout:150000});
        cli.invalidate();
        const verified=(await cli.versions(true)).versions.find(v=>v.engine===p.engine);
        return verified?.current?{ok:true}:{error:'包已安装，尚未检测到可运行版本，请检查平台兼容性'};
      }finally{installing=undefined;cli.invalidate();}
    }
    if(p.op==='rollback'?!row.rollback.includes(p.version):!['outdated','delegated'].includes(row.state))
      return {error:'版本状态已变化，请刷新'};
    const result=p.op==='rollback'?await cli.rollback(p.engine,p.version):await cli.update(p.engine);
    return result.ok&&!result.queued?{ok:true}:{error:result.queued?'已排队等待引擎空闲':'操作未完成 · '+result.code};
  }catch{return {error:'操作失败，请刷新确认主机状态和访问权限'};}
}
