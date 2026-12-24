import { join } from 'node:path';
import { readFile, rename } from 'node:fs/promises';
import { z } from 'zod';
import { SKILL_TARGET_IDS, isValidSkillName } from '@shared/extensionRegistry';
import type { SkillService } from './skillService';

// Optional host provisioner. The paired client cannot choose this path or overwrite user skills.
export async function provisionSkills(service:SkillService) {
  const root=process.env.CYBERSLOTS_SKILL_SEED;
  if(!root)return;
  const file=join(root,'pending.json');
  const raw=await readFile(file,'utf8').catch(()=>null);
  if(!raw)return;
  const items=z.array(z.object({name:z.string().refine(isValidSkillName),targets:z.array(z.enum(SKILL_TARGET_IDS as [typeof SKILL_TARGET_IDS[number], ...typeof SKILL_TARGET_IDS[number][]]))})).parse(JSON.parse(raw));
  await rename(file,join(root,'processed.json'));
  for(const item of items){
    const installed=await service.install(join(root,item.name));
    if(!installed.ok||!installed.entry||installed.entry.name!==item.name)continue;
    for(const target of item.targets)await service.setTarget(installed.entry.id,target,true);
  }
}
