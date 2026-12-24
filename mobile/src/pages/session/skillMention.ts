// The host resolves a leading /skill through its own session-scoped dispatcher.
export function skillMention(text:string,caret:number){
  const m=/(?:^|[\s，。！？、：；（])\$([\p{L}_][\p{L}\p{N}_.:/-]*|)$/u.exec(text.slice(0,caret));
  if(!m)return null;
  return {query:m[1],start:caret-m[1].length-1,end:caret};
}
export function insertSkill(text:string,match:NonNullable<ReturnType<typeof skillMention>>,name:string,plugin?:string){
  const before=text.slice(0,match.start);
  const after=text.slice(match.end);
  if(plugin||/^\s*\//.test(before)){
    const token=plugin?'使用 '+plugin+' 插件的 $'+name+' 技能 ':'使用 '+name+' 技能 ';
    return {text:before+token+after,caret:before.length+token.length};
  }
  const prefix='/'+name+' ';
  return {text:prefix+before+after,caret:prefix.length+before.length};
}
