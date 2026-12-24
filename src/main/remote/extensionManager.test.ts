import { expect, it, vi } from 'vitest';
import { extensions } from './extensionManager';
import type { RpcDeps } from './rpcShared';
vi.mock('../extension/mcpTest',()=>({testMcpServer:vi.fn()}));
vi.mock('../extension/mcpImport',()=>({importEngineMcpConfig:()=>({entries:[]})}));
vi.mock('./settingsProjection',()=>({toPublicSettings:()=>({})}));
function fixture(){
  const config={skillManager:true,mcpManager:true,skills:[{id:'a'}],mcpServers:[
    {id:'b',name:'remote',engines:{codex:true},transport:{type:'stdio',env:{SECRET:'hidden'},command:'private'}},
  ]};
  const skillService={state:async()=>[],discovered:async()=>[],setTarget:vi.fn(async()=>({ok:true})),install:vi.fn(async()=>({ok:true}))};
  const deps={settings:{get:()=>config,set:(patch:object)=>Object.assign(config,patch)},skillService,service:{push:vi.fn()}};
  return {config,skillService,call:(params:object)=>extensions(deps as unknown as RpcDeps,params)};
}
it('never returns server commands or credentials',async()=>{
  const result=await fixture().call({op:'list'});
  expect(result.mcp?.[0]?.name).toBe('remote');
  expect(JSON.stringify(result)).not.toMatch(/private|hidden|SECRET/);
});
it('preserves other engines and host secrets on toggle',async()=>{
  const {config,call}=fixture();
  expect(await call({op:'mcp',id:'b',target:'claude',on:true})).toEqual({ok:true});
  expect(config.mcpServers[0]?.engines).toEqual({codex:true,claude:true});
  expect(config.mcpServers[0]?.transport.env.SECRET).toBe('hidden');
});
it('rejects unknown targets and disabled managers',async()=>{
  const {config,skillService,call}=fixture();
  expect((await call({op:'skill',id:'a',target:'../',on:true})).error).toBeTruthy();
  config.skillManager=false;
  expect((await call({op:'skill',id:'a',target:'codex',on:true})).error).toBeTruthy();
  expect(skillService.setTarget).not.toHaveBeenCalled();
});
it('only accepts a skill document with metadata, never a host path',async()=>{
  const {call,skillService}=fixture();
  expect((await call({op:'install',path:'/tmp'})).error).toBeTruthy();
  expect((await call({op:'install',text:'no metadata'})).error).toBeTruthy();
  expect(await call({op:'install',text:'---\nname: web-check\ndescription: Review web\n---\nReview.'})).toEqual({ok:true});
  expect(skillService.install).toHaveBeenCalledTimes(1);
});
