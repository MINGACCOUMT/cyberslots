// @vitest-environment jsdom
import {it,expect,vi} from 'vitest';
import {renderToStaticMarkup} from 'react-dom/server';
import type {SessionMeta} from '@shared/types';
import {CodexEntry,CodexMenu} from './CodexAccountMenu';
vi.mock('../../store/chatStore',()=>({useChatStore:{}}));
vi.mock('../../store/engineConfigsSnapshot',()=>({useEngineConfigsSnapshot:()=>({codex:{authMode:'chatgpt',providers:[]}})}));
vi.mock('@shared-ui/components/codexPoolStore',()=>({usePool:()=>({active:1,pins:{A:2},rows:[
  {slot:2,label:'xy***@example.org',ready:true,quota:{short:61,week:35,at:123},health:'ok'}]})}));
const meta={id:'A',engine:'codex',status:'idle'} as SessionMeta;
it('shows the pinned account, disables streaming switches and hides custom providers',()=>{
  const entry=(patch:Partial<SessionMeta>)=>renderToStaticMarkup(<CodexEntry meta={{...meta,...patch}} open={vi.fn()}/>);
  expect(entry({})).toContain('xy***@example.org');
  expect(entry({status:'running'})).toContain('disabled');
  expect(entry({codexProviderId:'relay'})).toBe('');
  const panel=renderToStaticMarkup(<CodexMenu id="A" meta={meta} close={vi.fn()} back={vi.fn()}/>);
  expect(panel).toContain('61%');
  expect(panel).toContain('35%');
  expect(panel).toContain('设为默认');
});
