import { expect,it } from 'vitest';
import {skillMention,insertSkill} from './skillMention';
it('uses the session slash router and keeps text around the caret',()=>{
 const text='设计 $ui 首页';
 const pick=skillMention(text,6)!;
 expect(pick.query).toBe('ui');
 expect(insertSkill(text,pick,'ui-ux-pro-max').text).toBe('/ui-ux-pro-max 设计  首页');
});
it('does not turn currency, shell expressions or escaped dollars into references',()=>{
 for(const t of ['$50','a$b','$(pwd)','\\$test'])expect(skillMention(t,t.length)).toBeNull();
});
it('keeps existing slash command and names the selected plugin',()=>{
 const text='/plan $debug';
 expect(insertSkill(text,skillMention(text,text.length)!,'debug','superpowers').text).toBe('/plan 使用 superpowers 插件的 $debug 技能 ');
});
