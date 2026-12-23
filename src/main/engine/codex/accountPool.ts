import { unlinkSync, existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { codexHomeDir } from './codexHome';
import { resolveCodexCli } from './resolveCodex';
import { spawnCodexProcess } from './codexSpawnError';
import { NdjsonRpc } from './rpc';
import { withTimeout } from '../../util/async';
import { killEngineTree } from '../killTree';

type Config = { active:number; auto:boolean; pins:Record<string,number> };
const slots=[1,2,3];
const directory=()=>join(codexHomeDir(),'cyberslots-accounts');
const configFile=()=>join(directory(),'pool.json');
function home(n:number){
  if(!slots.includes(n)) throw Error('账号编号无效');
  return n===1?codexHomeDir():join(directory(),String(n));
}
function read():Config{
  if(!existsSync(configFile()))return {active:1,auto:false,pins:{}};
  return JSON.parse(readFileSync(configFile(),'utf8'));
}
function save(c:Config){
  mkdirSync(directory(),{recursive:true,mode:0o700});
  writeFileSync(configFile()+'.tmp',JSON.stringify(c),{mode:0o600});
  renameSync(configFile()+'.tmp',configFile());
}
function ready(n:number){return existsSync(join(home(n),'auth.json'))}
function prepare(n:number){
  const dir=home(n);
  mkdirSync(dir,{recursive:true,mode:0o700});
  if(n!==1){
    for(const name of ['sessions','archived_sessions']){
      const src=join(home(1),name), target=join(dir,name);
      mkdirSync(src,{recursive:true,mode:0o700});
      if(!existsSync(target))symlinkSync(src,target,process.platform==='win32'?'junction':'dir');
      if(realpathSync(src)!==realpathSync(target))throw Error('会话目录冲突');
    }
  }
  return dir;
}
const known=new Map<string,number>();
export function pinCodex(id:string,provider:string){
  if(provider!=='openai'){known.delete(id);return undefined}
  const c=read();
  const n=c.pins[id]??c.active;
  if(n!==1&&!ready(n))throw Error('所选 Codex 账号已退出，请在设置中重新授权');
  if(!Object.hasOwn(c.pins,id)){c.pins[id]=n;save(c)}
  known.set(id,n);
  return n===1?undefined:prepare(n);
}
export function codexChanged(id:string){
  return known.has(id)&&known.get(id)!==read().pins[id];
}
type Quota={short?:number;week?:number;at:number};
const quotas=new Map<number,Quota>();
export function rotateCodex(id:string){
  const c=read(), current=known.get(id);
  if(!c.auto||!current||current!==c.pins[id])return false;
  const next=[c.active,...slots.slice(current),...slots.slice(0,current-1)].find(n=>{
    if(n===current)return false;
    const q=quotas.get(n);
    return ready(n)&&(!q||Date.now()-q.at>300000||(q.short!==0&&q.week!==0));
  });
  if(!next)return false;
  c.pins[id]=next;save(c);return true;
}
async function measure(n:number){
  const child=spawnCodexProcess(resolveCodexCli(['app-server']),home(n),{CODEX_HOME:home(n)});
  child.stderr.resume();child.stdin.on('error',()=>undefined);
  const rpc=new NdjsonRpc(child.stdin,child.stdout,()=>undefined,async()=>({}));
  child.on('error',()=>rpc.close('start failed'));
  child.on('exit',()=>rpc.close('exited'));
  try{
    await withTimeout((async()=>{
      await rpc.request('initialize',{clientInfo:{name:'cyberslots',version:'1.3.1'}});
      rpc.notify('initialized');
      const limits=(await rpc.request('account/rateLimits/read',{})).rateLimits as Record<string,{usedPercent:number;windowDurationMins:number}>;
      const q:Quota={at:Date.now()};
      for(const w of [limits.primary,limits.secondary]){
        if(!w||!Number.isFinite(w.usedPercent))continue;
        if(w.windowDurationMins===300)q.short=100-w.usedPercent;
        if(w.windowDurationMins===10080)q.week=100-w.usedPercent;
      }
      quotas.set(n,q);
    })(),12000,'quota timeout');
  }finally{rpc.close('done');killEngineTree(child)}
}
let pending:{slot:number;code:string;cancel:()=>void}|undefined;
let refresh:Promise<unknown>|undefined;
function login(slot:number){
  if(!slots.includes(slot)||pending||ready(slot))throw Error('请先完成当前授权');
  const dir=prepare(slot);
  const child=spawnCodexProcess(resolveCodexCli(['-c','cli_auth_credentials_store="file"','login','--device-auth']),dir,{CODEX_HOME:dir});
  const item={slot,code:'',cancel:()=>killEngineTree(child)};
  pending=item;
  let buf='';
  function consume(chunk:Buffer){
    buf=(buf+chunk.toString()).slice(-4096);
    const match=buf.replace(/\x1b\[[0-9;]*m/g,'').match(/\b[A-Z0-9]{4}-[A-Z0-9]{4,6}\b/);
    if(match)item.code=match[0];
  }
  child.stdout.on('data',consume);child.stderr.on('data',consume);
  const timeout=setTimeout(item.cancel,910000);
  const finish=()=>{clearTimeout(timeout);if(pending===item)pending=undefined};
  child.once('error',finish);child.once('close',finish);
}
export async function codexAccounts(req:Record<string,unknown>){
  const c=read(), n=Number(req.slot), id=String(req.session??'');
  switch(req.action){
    case 'list':break;
    case 'refresh':
      refresh??=Promise.allSettled(slots.filter(s=>ready(s)).map(measure)).finally(()=>{refresh=undefined});
      await refresh;break;
    case 'auto':c.auto=req.enabled===true;save(c);break;
    case 'cancel':pending?.cancel();break;
    case 'login':login(n);break;
    case 'select':
      if(!slots.includes(n)||!ready(n))throw Error('未授权');
      if(id){
        if(!/^[a-zA-Z0-9_-]{1,120}$/.test(id)||id in Object.prototype)throw Error('无效会话');
        c.pins[id]=n;
      }else c.active=n;
      save(c);break;
    case 'remove':
      if(!slots.includes(n)||n===1||n===c.active||Object.values(c.pins).includes(n)||pending?.slot===n||refresh)throw Error('请先切换关联会话');
      if(ready(n))unlinkSync(join(home(n),'auth.json'));
      quotas.delete(n);break;
    default:throw Error('无效操作');
  }
  const latest=read();
  return {active:latest.active,auto:latest.auto,pins:latest.pins,login:pending?{slot:pending.slot,code:pending.code}:null,
    rows:slots.map(slot=>({slot,ready:ready(slot),quota:quotas.get(slot)}))};
}
