import { randomUUID } from 'node:crypto';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { CLI_PROFILE_SPECS as specs } from '@shared/engines';
import type { EngineId, OpencodeIntegrationsSnapshot } from '@shared/types';
import type { CliAccountRow, CliAccountsSnapshot } from '@shared/cliAccounts';
import { writeFileAtomic } from '../util/atomicFile';
import { log } from '../log/logger';
import { detectDshDeepseekKey } from '../usage/dshCredential';
import { ompSessionStorage } from '../engine/ompShared/ompHome';
import { setScopedProfile } from './cliProfileEnv';

type Engine = Exclude<EngineId, 'antigravity'>;
const stateSchema = z.object({ ids: z.array(z.string().uuid()).max(12), selected: z.union([z.literal('default'), z.string().uuid()]) });
type State = z.infer<typeof stateSchema>;
const requestSchema = z.object({
  engine: z.enum(['dsh','codex','claude','kimi','opencode','pi','omp']),
  action: z.enum(['list','add','remove','select','check']),
  id: z.string().max(40).optional(),
}).strict();

async function read(path: string): Promise<string> {
  try {
    if ((await stat(path)).size > 2_000_000) throw new Error('size');
    return await readFile(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw new Error('profile_read');
  }
}

// Read only the native account grant. Browser, host and MCP grants are unrelated.
async function platformToken(dir: string): Promise<string | undefined> {
  const lines = (await read(join(dir, '.credentials.yaml'))).split(/\r?\n/);
  const start = lines.indexOf('  deepseek-account-platform/default:');
  if (start < 0) return;
  const fields: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() && !line.startsWith('    ')) break;
    fields.push(line.trim());
  }
  if (!fields.includes('kind: grant') || !fields.includes('issuer: https://platform.deepseek.com')) return;
  return fields.find(line => /^token: [A-Za-z0-9._~-]+$/.test(line))?.slice(7);
}

async function detect(engine: Engine, dir: string, env: NodeJS.ProcessEnv): Promise<CliAccountRow['status']> {
  const json = async (file: string) => JSON.parse(await read(join(dir, file)) || '{}');
  switch (engine) {
    case 'dsh':
      if (await platformToken(dir)) return 'grant';
      return detectDshDeepseekKey(dir, env) ? 'key' : 'unknown';
    case 'codex': {
      const auth = await json('auth.json');
      if (auth.tokens?.access_token || auth.token || env.CODEX_ACCESS_TOKEN) return 'grant';
      return auth.OPENAI_API_KEY || auth.personal_access_token ? 'key' : 'unknown';
    }
    case 'claude':
      if ((await json('.credentials.json')).claudeAiOauth?.accessToken || env.CLAUDE_CODE_OAUTH_TOKEN) return 'grant';
      return env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN ? 'key' : 'unknown';
    case 'kimi':
      if (env.KIMI_API_KEY || env.MOONSHOT_API_KEY) return 'key';
      return /^\s*(?:api_key|api_key_env|oauth)\s*=\s*\S/m.test(await read(join(dir, 'config.toml'))) ? 'configured' : 'unknown';
    case 'omp':
    case 'pi':
    case 'opencode': {
      const auth = await json(engine === 'opencode' ? 'opencode/auth.json' : 'auth.json');
      return Object.values(auth).some(v => v && typeof v === 'object' && ('access' in v || 'key' in v || 'refresh' in v))
        ? 'configured' : 'unknown';
    }
  }
}

async function verify(dir: string, row: CliAccountRow, env: NodeJS.ProcessEnv): Promise<void> {
  if (row.status === 'key') {
    const key = detectDshDeepseekKey(dir, env);
    if (!key || key.startsWith('!') || key.startsWith('{')) throw new Error('no_key');
    try {
      const result = await fetch('https://api.deepseek.com/user/balance', {
        redirect: 'error', signal: AbortSignal.timeout(10000), headers: { Authorization: 'Bearer ' + key },
      });
      if (!result.ok) {
        row.check = result.status === 401 ? 'expired' : result.status === 403 ? 'denied' : 'failed';
        return;
      }
      const data = z.object({ balance_infos: z.array(z.object({
        currency: z.enum(['CNY', 'USD']), total_balance: z.string().max(40).regex(/^-?\d+(?:\.\d+)?$/),
      })).max(8) }).parse(await result.json());
      row.balances = data.balance_infos.map(w => w.currency + ' ' + w.total_balance);
      row.check = 'ok';
    } catch { row.check = 'failed'; }
    return;
  }
  const token = await platformToken(dir);
  if (!token) throw new Error('no_grant');
  const query = async (path: string) => {
    const res = await fetch('https://platform.deepseek.com' + path, {
      redirect: 'error', signal: AbortSignal.timeout(10000), headers: { 'x-dsh-auth-token': token },
    });
    if (res.status === 403) throw new Error('denied');
    if (res.status === 401) throw new Error('expired');
    const body = z.object({ code: z.number(), data: z.object({ biz_code: z.number(), biz_data: z.record(z.string(), z.unknown()).nullish() }).nullish() }).parse(await res.json());
    if (body.code === 40003) throw new Error('expired');
    if (!res.ok || body.code !== 0 || body.data?.biz_code !== 0) throw new Error('failed');
    return body.data.biz_data ?? {};
  };
  // The profile endpoint can reject an otherwise valid wallet session.
  const [profile, summary] = await Promise.allSettled([
    query('/auth-api/v0/users/current'),
    query('/api/v0/users/get_user_summary'),
  ]);
  if (profile.status === 'fulfilled') {
    const user = profile.value;
    const contact = user.mobile || user.mobile_number || user.email;
    if (typeof contact === 'string' && contact.length > 4) row.contact = contact.slice(0, 2) + '***' + contact.slice(-2);
  }
  if (summary.status === 'fulfilled') {
    const walletList = z.array(z.object({
      currency: z.enum(['CNY', 'USD']),
      balance: z.string().max(40).regex(/^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i),
    })).max(8);
    const normal = walletList.safeParse(summary.value.normal_wallets);
    const bonus = walletList.safeParse(summary.value.bonus_wallets);
    if (normal.success || bonus.success) {
      row.balances = normal.data?.map(w => w.currency + ' ' + w.balance);
      row.bonus = bonus.data?.map(w => w.currency + ' ' + w.balance);
      row.check = 'ok';
      return;
    }
  }
  const failure = summary.status === 'rejected' ? summary.reason : undefined;
  row.check = failure instanceof Error && failure.message === 'expired' ? 'expired'
    : failure instanceof Error && failure.message === 'denied' ? 'denied' : 'failed';
}

export class CliProfiles {
  private readonly active = new Map<Engine, string>();
  integrations?: () => Promise<OpencodeIntegrationsSnapshot>;
  constructor(private readonly root: string, private readonly env: NodeJS.ProcessEnv = { ...process.env }) {}
  private file(engine: Engine) { return join(this.root, engine + '.json'); }
  private async state(engine: Engine): Promise<State> {
    const text = await read(this.file(engine));
    if (!text) return { ids: [], selected: 'default' };
    const state = stateSchema.parse(JSON.parse(text));
    if (state.selected !== 'default' && !state.ids.includes(state.selected)) throw new Error('invalid_profile');
    return state;
  }
  private value(engine: Engine, id: string) {
    return engine === 'omp' ? 'cs-' + id : join(this.root, engine, id);
  }
  private directory(engine: Engine, id: string) {
    const [variable, fallback] = specs[engine];
    const value = id === 'default' ? this.env[variable] : this.value(engine, id);
    if (engine === 'omp') return ompSessionStorage({ ...this.env, OMP_PROFILE: value }).agentDir;
    return value || join(homedir(), fallback);
  }
  // Apply only at cold boot. A running host may still be writing its own refreshed credentials.
  async boot() {
    for (const engine of requestSchema.shape.engine.options) {
      try {
        if (engine === 'codex') continue; // Managed by the native session account pool.
        const { selected } = await this.state(engine);
        if (selected === 'default') continue;
        const value = this.value(engine, selected);
        if (engine === 'pi' || engine === 'opencode') setScopedProfile(engine, value);
        else process.env[specs[engine][0]] = value;
        this.active.set(engine, selected);
      } catch { log.warn('engine.accounts', 'invalid profile index', { engine }); }
    }
  }
  private pending = Promise.resolve();
  run(input: unknown): Promise<CliAccountsSnapshot> {
    const job = this.pending.then(() => this.execute(input));
    this.pending = job.then(() => undefined, () => undefined);
    return job;
  }
  private async execute(input: unknown): Promise<CliAccountsSnapshot> {
    try {
      const { engine, action, id } = requestSchema.parse(input);
      if (engine === 'codex' && action !== 'list') throw new Error('Use the native Codex pool');
      const current = this.active.get(engine) ?? 'default';
      const state = await this.state(engine);
      if (action === 'add') {
        if (state.ids.length >= 12) throw new Error('limit');
        const next = randomUUID();
        await mkdir(this.directory(engine, next), { recursive: true, mode: 0o700 });
        state.ids.push(next);
      } else if (action !== 'list') {
        if (!id || (id !== 'default' && !state.ids.includes(id))) throw new Error('unknown');
        if (action === 'remove') {
          if ([current, state.selected, 'default'].includes(id)) throw new Error('locked');
          state.ids = state.ids.filter(v => v !== id);
        } else if (action === 'select') state.selected = id;
      }
      if (action !== 'list' && action !== 'check') {
        await mkdir(this.root, { recursive: true, mode: 0o700 });
        await writeFileAtomic(this.file(engine), JSON.stringify(state));
        log.info('engine.accounts', 'profile index updated', { engine, action });
      }
      const rows = await Promise.all(['default', ...state.ids].map(async (slot): Promise<CliAccountRow> => {
        const [key,,cli] = specs[engine];
        const dir = this.directory(engine, slot);
        const value = this.value(engine, slot);
        const command = slot === 'default' ? cli : process.platform === 'win32'
          ? `$env:${key}='${value.replaceAll("'", "''")}'; ${cli}`
          : `${key}='${value.replaceAll("'", "'\\''")}' ${cli}`;
        try {
          const status = await detect(engine, dir, slot === 'default' ? this.env : {});
          return { id: slot, command, status, canCheck: engine === 'dsh' && (status === 'grant' || status === 'key') };
        } catch { return { id: slot, command, status: 'error', canCheck: false }; }
      }));
      if (engine === 'opencode' && this.integrations) {
        const row = rows.find(r => r.id === current);
        if (row) {
          try {
            const snap = await this.integrations();
            const connected = snap.integrations.filter(item => item.connections.length > 0);
            if (snap.error) row.status = 'error';
            else if (!snap.serverStopped && connected.length) {
              row.status = 'configured';
              row.providers = connected.slice(0, 30).map(item => ({
                name: item.name.slice(0, 60), count: item.connections.length,
                needsAuth: !!item.connections[0]?.needsAuth,
              }));
            }
          } catch { row.status = 'error'; }
        }
      }
      if (action === 'check') {
        const row = rows.find(r => r.id === id);
        if (!row?.canCheck) throw new Error('unavailable');
        await verify(this.directory(engine, row.id), row, row.id === 'default' ? this.env : {});
      }
      return { current, selected: state.selected, rows };
    } catch { throw new Error('cli_profile_unavailable'); }
  }
}

let profiles: CliProfiles;
export function bootCliProfiles(userData: string, integrations: () => Promise<OpencodeIntegrationsSnapshot>) {
  profiles = new CliProfiles(join(userData, 'cli-profiles'), { ...process.env });
  profiles.integrations = integrations;
  return profiles.boot();
}
export function cliAccounts(input: unknown) { return profiles.run(input); }
