import { expect,it,vi } from 'vitest';
import {hostManagement} from './hostManagement';
import type {RpcDeps} from './rpcShared';
vi.mock('./settingsProjection',()=>({toPublicSettings:()=>({})}));
it('only removes a known clean idle checkout, never forces deletion',async()=>{
  const row={path:'/managed',session:{busy:true},dirtyCount:0,merged:true};
  const worktree={manageList:async()=>({checkouts:[row]}),manageRemoveCheckout:vi.fn()};
  const deps={application:{worktree}} as unknown as RpcDeps;
  const run=(path:string)=>hostManagement(deps,{op:'remove',path,force:true});
  await run('/managed');
  row.session.busy=false;
  await run('/outside');
  row.dirtyCount=1;
  await run('/managed');
  expect(worktree.manageRemoveCheckout).not.toHaveBeenCalled();
  row.dirtyCount=0;
  await run('/managed');
  expect(worktree.manageRemoveCheckout).toHaveBeenCalledExactlyOnceWith({path:'/managed'});
});
it('does not take arbitrary CLI package names',async()=>{
  expect(await hostManagement({} as RpcDeps,{op:'install',engine:'anything'})).toHaveProperty('error');
});
