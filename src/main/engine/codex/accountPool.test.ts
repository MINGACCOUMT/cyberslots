import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, realpathSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { codexAccounts, pinCodex, codexChanged, rotateCodex } from './accountPool';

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
