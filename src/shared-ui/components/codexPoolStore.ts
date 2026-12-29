import {useSyncExternalStore} from 'react';
import type {CodexPool} from '../../shared/codexPool';

type Bridge={codexAccounts:(req:Record<string,unknown>)=>Promise<CodexPool>;
  cyberslots:{onCodexAccountsUpdated?:(fn:()=>void)=>()=>void}};
const bridge=()=>window as unknown as Bridge;
let snapshot:CodexPool|undefined;
let revision=0;
let off:(()=>void)|undefined;
const listeners=new Set<()=>void>();
export async function requestPool(req:Record<string,unknown>){
  const seq=++revision;
  const next=await bridge().codexAccounts(req);
  if(seq===revision){
    snapshot=next;
    listeners.forEach(fn=>fn());
  }
  return next;
}
function subscribe(fn:()=>void){
  listeners.add(fn);
  if(listeners.size===1){
    const update=()=>void requestPool({action:'list'}).catch(()=>undefined);
    off=bridge().cyberslots?.onCodexAccountsUpdated?.(update);
    update();
  }
  return ()=>{listeners.delete(fn);if(!listeners.size){off?.();off=undefined}};
}
export const usePool=()=>useSyncExternalStore(subscribe,()=>snapshot);
