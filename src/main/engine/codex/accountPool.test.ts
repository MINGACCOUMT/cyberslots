import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, realpathSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { accountEvent,selectSession,codexAccounts, pinCodex, codexChanged, rotateCodex } from './accountPool';

let root:string;
const send=(action:string,slot?:number,session?:string)=>codexAccounts({action,slot,session});
beforeEach(()=>{
  root=mkdtempSync(join(tmpdir(),'cs-pool-'));
  vi.stubEnv('CODEX_HOME',root);
  writeFileSync(join(root,'auth.json'),'{}');
});
afterEach(()=>{vi.unstubAllEnvs();rmSync(root,{recursive:true,force:true})});
function add(n:number){
  const dir=join(root,'cyberslots-accounts',String(n));
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,'auth.json'),'{}');
}
it('keeps existing sessions pinned and uses distinct credentials with shared thread history',async()=>{
  add(2);
  expect(pinCodex('old','openai')).toBeUndefined();
  await send('select',2);
  expect(codexChanged('old')).toBe(false);
  const dir=pinCodex('new','openai')!;
  expect(realpathSync(join(dir,'sessions'))).toBe(realpathSync(join(root,'sessions')));
  await send('select',1,'new');
  expect(codexChanged('new')).toBe(true);
  expect(existsSync(join(root,'auth.json'))).toBe(true);
});
it('rotates only opted-in official sessions to a logged-in account and leaves defaults alone',async()=>{
  add(3);
  pinCodex('retry','openai');
  expect(rotateCodex('retry')).toBe(false);
  await codexAccounts({action:'auto',enabled:true});
  expect(rotateCodex('retry')).toBe(true);
  expect(rotateCodex('retry')).toBe(false);
  expect((await send('list')).active).toBe(1);
  expect(pinCodex('retry','relay')).toBeUndefined();
  expect(rotateCodex('retry')).toBe(false);
});
it('prefers the selected default on quota exhaustion without moving other sessions',async()=>{
  add(2);add(3);
  pinCodex('first','openai');pinCodex('other','openai');
  await send('select',3);
  await codexAccounts({action:'auto',enabled:true});
  expect(rotateCodex('first')).toBe(true);
  expect((await send('list')).pins).toMatchObject({first:3,other:1});
});
it('rejects invalid inputs and protects default and pinned accounts',async()=>{
  await expect(send('select',4)).rejects.toThrow();
  await expect(send('select',2)).rejects.toThrow();
  await expect(send('remove',1)).rejects.toThrow();
  await expect(send('select',1,'__proto__')).rejects.toThrow();
  add(2);
  await send('select',2,'pinned');
  await expect(send('remove',2)).rejects.toThrow();
  await send('select',1,'pinned');
  expect((await send('remove',2)).rows[1]?.ready).toBe(false);
});

it('pins A independently and reloads its remaining windows without exposing secrets',async()=>{
  add(2);
  const token='prefix.'+Buffer.from(JSON.stringify({email:'ab123@example.org'})).toString('base64url')+'.secret';
  writeFileSync(join(root,'cyberslots-accounts','2','auth.json'),JSON.stringify({tokens:{id_token:token,account_id:'private'}}));
  pinCodex('A','openai');
  expect(selectSession('A',2)).toBe('ab***@example.org');
  expect(codexChanged('A')).toBe(true);
  expect(pinCodex('A','openai')).toBe(join(root,'cyberslots-accounts','2'));
  expect(pinCodex('B','openai')).toBeUndefined();
  accountEvent('A',{primary:{usedPercent:12,windowDurationMins:300,resetsAt:2000000000},secondary:{usedPercent:55,windowDurationMins:10080,resetsAt:2000050000}});
  vi.resetModules();
  const pool=await (await import('./accountPool')).codexAccounts({action:'list'});
  expect(pool).toMatchObject({active:1,pins:{A:2,B:1}});
  expect(pool.rows[1]).toMatchObject({health:'ok',label:'ab***@example.org',quota:{short:88,week:45,shortResetAt:2000000000000,weekResetAt:2000050000000}});
  expect(pool.rows[1]?.accountKey).toMatch(/^[a-f0-9]{16}$/);
  expect(JSON.stringify(pool)).not.toMatch(/ab123|private|prefix|secret/);
});
it('excludes revoked and exhausted slots until recovery',async()=>{
  add(2);add(3);
  pinCodex('one','openai');
  for(const n of [2,3]){selectSession('s'+n,n);pinCodex('s'+n,'openai')}
  accountEvent('s2',undefined,'refresh token was revoked');
  accountEvent('s3',{primary:{usedPercent:100,windowDurationMins:300,resetsAt:Date.now()+90000}});
  await codexAccounts({action:'auto',enabled:true});
  expect(rotateCodex('one')).toBe(false);
  expect((await send('list')).rows.map(r=>r.health)).toEqual(['ok','auth_revoked','rate_limited']);
  accountEvent('s2',{primary:{usedPercent:5,windowDurationMins:300}});
  expect(rotateCodex('one')).toBe(true);
  expect((await send('list')).pins.one).toBe(2);
});

it('refuses a busy handover and retires only the idle adapter before the next turn',async()=>{
  add(2);
  pinCodex('A','openai');
  const dispose=vi.fn(async()=>{});
  const s={meta:{id:'A',engine:'codex',status:'running',codexProviderId:'openai'},adapter:{dispose}};
  const host={
    sessions:new Map([['A',s]]),closingSessions:new Set(),isSessionBusy:()=>false,
    detachAdapter:vi.fn(()=>s.adapter),appendSystemText:vi.fn(),
    runtimeLifecycle:{serializeProviderHandover:(_id:string,_s:unknown,task:()=>Promise<void>)=>task()},
  };
  const {SessionManager}=await import('../SessionManager');
  const config=await import('../../config/engineConfigs');
  const configSpy=vi.spyOn(config,'readCodexConfigAsync').mockResolvedValue({authMode:'chatgpt',providers:[]} as Awaited<ReturnType<typeof config.readCodexConfigAsync>>);
  try{
    const change=()=>SessionManager.prototype.switchCodexAccount.call(host as unknown as InstanceType<typeof SessionManager>,'A',2);
    await expect(change()).rejects.toThrow('回复进行中');
    expect(dispose).not.toHaveBeenCalled();
    expect((await send('list')).pins.A).toBe(1);
    s.meta.status='idle';
    s.meta.codexProviderId='relay';
    await expect(change()).rejects.toThrow('仅官方');
    s.meta.codexProviderId='openai';
    await change();
    expect(dispose).toHaveBeenCalledOnce();
    expect(host.appendSystemText).toHaveBeenCalledWith('A',expect.stringContaining('账号 2'));
    expect(pinCodex('A','openai')).toBe(join(root,'cyberslots-accounts','2'));
    expect(pinCodex('B','openai')).toBeUndefined();
  }finally{configSpy.mockRestore()}
},30000);
