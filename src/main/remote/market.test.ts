import { expect,it,vi } from 'vitest';
import type { RpcDeps } from './rpcShared';
import {compatible,market,safeFiles} from './market';
vi.mock('./settingsProjection',()=>({toPublicSettings:()=>({})}));
vi.mock('../engine/codex/codexSpawnError',()=>({spawnCodexProcess:vi.fn()}));
vi.mock('../engine/codex/resolveCodex',()=>({resolveCodexCli:vi.fn()}));
it('respects engine boundaries for native and GitHub sources',async()=>{
 expect(compatible('openai/skills','codex','dsh')).toBe(false);
 expect(compatible('anthropics/skills','claude-api','dsh')).toBe(false);
 expect(compatible('anthropics/skills','frontend-design','dsh')).toBe(true);
 expect(await market({} as RpcDeps,{op:'install',source:'native',engine:'claude',id:'test'})).toHaveProperty('error');
 expect(await market({} as RpcDeps,{op:'install',source:'native',engine:'codex',slot:4})).toHaveProperty('error');
});
it('only stages bounded regular files inside the selected skill',()=>{
 const row={id:'a',source:'r',version:'v',name:'a',dir:'a/'};
 const file={path:'a/SKILL.md',type:'blob',mode:'100644',size:12};
 expect(safeFiles({...row,files:[file]})).toBe(true);
 for(const patch of [{mode:'120000'},{size:9000000},{path:'a/../evil'},{path:'b/other'},{path:'a/.env'}]){
   expect(safeFiles({...row,files:[{...file,...patch}]})).toBe(false);
 }
});
it('does not expose codex references to a different session engine',async()=>{
 const deps={sessions:{metaOf:()=>({engine:'dsh'})}} as unknown as RpcDeps;
 expect(await market(deps,{op:'references',engine:'codex',sessionId:'s'})).toEqual({items:[]});
});
