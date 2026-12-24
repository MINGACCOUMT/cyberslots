// @vitest-environment jsdom
import React, { act } from 'react';
import {createRoot} from 'react-dom/client';
import {expect,it,vi} from 'vitest';
import { Extensions } from './Extensions';

vi.mock('../../services/haptics',()=>({haptics:{selection:vi.fn(),impact:vi.fn()}}));
vi.mock('../../store/remoteStore',()=>({client:{call:async()=>({
  skills:[{name:'sample',id:'sample',engines:{codex:true},description:'Details'}],
  discovered:[],mcp:[],skillOn:true,mcpOn:true,
  plugins:[{name:'foo@local',slot:1,enabled:true},{name:'foo@local',slot:2,enabled:false},{name:'bar@local',slot:1,enabled:true}],
})}}));

it('separates native plugins from skill switches and shows disabled account entries',async()=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  const el=document.createElement('div');
  const root=createRoot(el);
  const click=(label:string)=>act(()=>{Array.from(el.querySelectorAll('button')).find(b=>b.textContent===label)!.click();});
  try{
    await act(async()=>root.render(<Extensions/>));
    expect(el.querySelector('[aria-label="Codex · sample"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(el.textContent).not.toContain('foo');
    await click('插件');
    expect(el.textContent).toContain('部分启用');
    expect(el.textContent).not.toContain('sample');
    await click('账号 2');
    expect(el.textContent).toContain('foo');
    expect(el.textContent).toContain('未启用');
    expect(el.textContent).not.toContain('bar');
    await click('MCP');
    expect(el.textContent).toContain('暂无自定义 MCP 服务');
    expect(el.textContent).not.toContain('foo');
  }finally{act(()=>root.unmount());vi.unstubAllGlobals();}
});
