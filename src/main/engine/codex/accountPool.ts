import { createHash } from 'node:crypto';
import type { Health, Quota } from '../../../shared/codexPool';
import { unlinkSync, existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { codexHomeDir } from './codexHome';
import { resolveCodexCli } from './resolveCodex';
import { spawnCodexProcess } from './codexSpawnError';
import { NdjsonRpc } from './rpc';
import { withTimeout } from '../../util/async';
import { killEngineTree } from '../killTree';

type Config = { active:number; auto:boolean; pins:Record<string,number>; quotas?:Record<number,Quota>; health?:Record<number,Health>; keys?:Record<number,string> };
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
let changed=()=>{};
export function onPoolChange(fn:()=>void){changed=fn}
function save(c:Config){
  mkdirSync(directory(),{recursive:true,mode:0o700});
  writeFileSync(configFile()+'.tmp',JSON.stringify(c),{mode:0o600});
  renameSync(configFile()+'.tmp',configFile());
  changed();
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
function identity(slot:number){
  try{
    const {tokens}=JSON.parse(readFileSync(join(home(slot),'auth.json'),'utf8'));
    const {email}=JSON.parse(Buffer.from(tokens.id_token.split('.')[1],'base64url').toString());
    if(typeof email==='string'&&/^[^@\s]+@[^@\s]+$/.test(email)){
      const [user='',domain]=email.split('@');
      return {label:user.slice(0,2)+'***@'+domain,accountKey:createHash('sha256').update(email+(tokens.account_id??'')).digest('hex').slice(0,16)};
    }
  }catch{/* Never expose credentials or decoding errors. */}
  return {label:'账号 '+slot,accountKey:undefined};
}
function matching(c:Config,n:number){
  return !c.keys?.[n]||c.keys[n]===identity(n).accountKey;
}
function clear(c:Config,n:number){
  delete c.quotas?.[n];delete c.health?.[n];delete c.keys?.[n];
}
function update(n:number,h:Health,q?:Quota){
  if(!ready(n))return;
  const c=read();
  if(!matching(c,n))clear(c,n);
  (c.keys??={})[n]=identity(n).accountKey??'';
  (c.health??={})[n]=h;
  if(q)(c.quotas??={})[n]=q;
  save(c);
}
function failure(n:number,message:string){
  if(/refresh token (?:was |has been )?revoked|please log out and sign in again|refresh_token_revoked/i.test(message))
    update(n,{health:'auth_revoked',healthReason:'登录已失效，请重新登录'});
  else if(/usage[_ ]limit|usageLimitExceeded/i.test(message)){
    const c=read(), retryAt=c.health?.[n]?.retryAt;
    update(n,{health:'rate_limited',healthReason:'额度已用尽',retryAt:retryAt&&retryAt>Date.now()?retryAt:undefined});
  }
}
type WindowLimit={usedPercent:number;windowDurationMins:number;resetsAt?:number};
function record(n:number,limits:unknown){
  const data=limits as {primary?:WindowLimit;secondary?:WindowLimit};
  const q:Quota={at:Date.now()};
  let retryAt=0,unknownReset=false;
  for(const w of [data?.primary,data?.secondary]){
    if(!w||!Number.isFinite(w.usedPercent)||![300,10080].includes(w.windowDurationMins))continue;
    const short=w.windowDurationMins===300;
    const left=Math.max(0,Math.min(100,100-w.usedPercent));
    q[short?'short':'week']=left;
    const reset=w.resetsAt&&Number.isFinite(w.resetsAt)?w.resetsAt*(w.resetsAt<1e12?1000:1):undefined;
    if(reset)q[short?'shortResetAt':'weekResetAt']=reset;
    if(!left){if(reset)retryAt=Math.max(retryAt,reset);else unknownReset=true}
  }
  if(q.short===undefined&&q.week===undefined)return;
  update(n,retryAt||unknownReset?{health:'rate_limited',healthReason:'额度已用尽',retryAt:unknownReset?undefined:retryAt}:{health:'ok'},q);
}
export function accountEvent(id:string,limits?:unknown,message?:string){
  const slot=known.get(id);
  if(!slot)return;
  try{
    if(read().pins[id]!==slot)return;
    if(message)failure(slot,message);
    else if(limits)record(slot,limits);
  }catch{/* A quota cache write must never interrupt the turn stream. */}
}
export function selectSession(id:string,n:number){
  if(!slots.includes(n)||!ready(n))throw Error('未授权');
  if(!/^[a-zA-Z0-9_-]{1,120}$/.test(id)||id in Object.prototype)throw Error('无效会话');
  prepare(n);
  const c=read();
  if(matching(c,n)&&c.health?.[n]?.health==='auth_revoked')throw Error('请重新登录目标账号');
  c.pins[id]=n;save(c);
  return identity(n).label;
}
export function rotateCodex(id:string){
  const c=read(), current=known.get(id);
  if(!c.auto||!current||current!==c.pins[id])return false;
  const next=[c.active,...slots.slice(current),...slots.slice(0,current-1)].find(n=>{
    if(n===current)return false;
    if(!ready(n))return false;
    const h=matching(c,n)?c.health?.[n]:undefined;
    const q=matching(c,n)?c.quotas?.[n]:undefined;
    if(!h&&q&&Date.now()-q.at<300000&&(q.short===0||q.week===0))return false;
    const key=identity(n).accountKey;
    if(key&&key===identity(current).accountKey)return false;
    return h?.health!=='auth_revoked'&&(h?.health!=='rate_limited'||!!h.retryAt&&h.retryAt<=Date.now());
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
      record(n,(await rpc.request('account/rateLimits/read',{})).rateLimits);
    })(),12000,'quota timeout');
  }catch(e){failure(n,String(e));throw e;
  }finally{rpc.close('done');killEngineTree(child)}
}
let pending:{slot:number;code:string;cancel:()=>void}|undefined;
let refresh:Promise<unknown>|undefined;
function startRefresh(stale:boolean){
  if(refresh)return refresh;
  const c=read();
  const selected=slots.filter(n=>ready(n)&&(!stale||!matching(c,n)||Date.now()-(c.quotas?.[n]?.at??0)>120000));
  refresh=Promise.allSettled(selected.map(measure)).finally(()=>{refresh=undefined;changed()});
  changed();
  return refresh;
}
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
  const finish=()=>{
    clearTimeout(timeout);
    if(pending!==item)return;
    pending=undefined;
    if(ready(slot)){const c=read();clear(c,slot);save(c)}else changed();
  };
  child.once('error',finish);child.once('close',finish);
}
export async function codexAccounts(req:Record<string,unknown>){
  const c=read(), n=Number(req.slot), id=String(req.session??'');
  switch(req.action){
    case 'list':break;
    case 'stale':
      if(slots.some(i=>ready(i)&&(!matching(c,i)||Date.now()-(c.quotas?.[i]?.at??0)>120000)))startRefresh(true);
      break;
    case 'refresh':
      await startRefresh(false);break;
    case 'auto':c.auto=req.enabled===true;save(c);break;
    case 'cancel':pending?.cancel();changed();break;
    case 'login':login(n);changed();break;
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
      clear(c,n);save(c);break;
    default:throw Error('无效操作');
  }
  const latest=read();
  return {active:latest.active,auto:latest.auto,pins:latest.pins,login:pending?{slot:pending.slot,code:pending.code}:null,
    refreshing:!!refresh,rows:slots.map(slot=>{
      const valid=ready(slot)&&matching(latest,slot);
      return {slot,ready:ready(slot),...identity(slot),health:'ok' as const,
        ...(valid?latest.health?.[slot]:undefined),quota:valid?latest.quotas?.[slot]:undefined};
    })};
}
