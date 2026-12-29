import type { CodexConfigSnapshot } from './domain/engine';

export type Quota = {at:number;short?:number;week?:number;shortResetAt?:number;weekResetAt?:number};
export type Health = {health:'ok'|'auth_revoked'|'rate_limited';healthReason?:string;retryAt?:number};
export type CodexRow = Health & {slot:number;ready:boolean;label:string;accountKey?:string;quota?:Quota};
export type CodexPool = {
  active:number;auto:boolean;pins:Record<string,number>;rows:CodexRow[];refreshing?:boolean;
  login:null|{slot:number;code:string};
};
export function officialChatGPT(cfg:CodexConfigSnapshot|undefined,provider?:string){
  return cfg?.authMode==='chatgpt' && (provider?.trim()||cfg.activeProvider?.trim()||'openai')==='openai'
    && !cfg.providers?.some(p=>p.id==='openai');
}
