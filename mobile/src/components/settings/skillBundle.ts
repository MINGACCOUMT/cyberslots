export async function readBundle(files: File[]) {
  const rows:{path:string;data:string}[]=[];
  let size=0;
  function add(path:string, bytes:Uint8Array){
    if(!path||path.endsWith('/'))return;
    if(path.split('/').some(n=>n.startsWith('.')||n==='__pycache__'||n==='node_modules'))return;
    size+=bytes.length;
    if(size>8388608||rows.length>=512)throw Error('最多 512 个文件，解压后不超过 8 MB');
    let binary='';
    for(let i=0;i<bytes.length;i+=16384)binary+=String.fromCharCode(...bytes.subarray(i,i+16384));
    rows.push({path,data:btoa(binary)});
  }
  if(files.length===1&&files[0].name.toLowerCase().endsWith('.zip')){
    if(files[0].size>8388608)throw Error('ZIP 不能超过 8 MB');
    const {unzipSync}=await import('fflate');
    let total=0;
    const map=unzipSync(new Uint8Array(await files[0].arrayBuffer()),{filter:f=>{
      total+=f.originalSize;
      if(total>8388608||f.name.split('/').includes('..')||f.name.startsWith('/'))throw Error('ZIP 路径或大小无效');
      return true;
    }});
    for(const [path,bytes] of Object.entries(map))add(path,bytes);
  }else for(const f of files){
    if(f.size>8388608)throw Error('文件过大');
    add(f.webkitRelativePath||f.name,new Uint8Array(await f.arrayBuffer()));
  }
  const roots=rows.filter(r=>/(^|\/)SKILL\.md$/i.test(r.path));
  if(roots.length!==1)throw Error('请选择仅包含一份 SKILL.md 的技能目录');
  const base=roots[0].path.slice(0,-8);
  return rows.filter(r=>r.path.startsWith(base)).map(r=>({...r,path:r.path.slice(base.length)}));
}
