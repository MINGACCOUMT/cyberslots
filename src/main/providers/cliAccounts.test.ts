import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CliProfiles, CliProfileUserError } from './cliAccounts';
vi.mock('../log/logger', () => ({ log: { info: vi.fn(), warn: vi.fn() } }));
let dir: string;
let pool: CliProfiles;
const grant = 'records:\n  deepseek-account-platform/default:\n    kind: grant\n    payload:\n      version: 1\n      token: fake-value\n      issuer: https://platform.deepseek.com\n';
const check = { engine: 'dsh', action: 'check', id: 'default' };
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cli-accounts-'));
  pool = new CliProfiles(dir, { DSH_HOME: dir, CODEX_HOME: dir });
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
it('ignores host grants and nonstandard issuers without a network request', async () => {
  const send = vi.fn();
  vi.stubGlobal('fetch', send);
  for (const text of [grant.replace('deepseek-account-platform/default','host-authentication-token/device'), grant.replace('platform.deepseek.com','invalid.local')]) {
    writeFileSync(join(dir, '.credentials.yaml'), text);
    await expect(pool.run(check)).rejects.toThrow();
  }
  expect(send).not.toHaveBeenCalled();
});
it('returns only masked identity and whitelisted wallet fields', async () => {
  writeFileSync(join(dir, '.credentials.yaml'), grant);
  const reply = (biz_data: unknown) => Response.json({ code: 0, data: { biz_code: 0, biz_data } });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(reply({ email: 'masked@example.invalid' }))
    .mockResolvedValueOnce(reply({ normal_wallets: [{ currency: 'USD', balance: '0.00' }] })));
  const result = await pool.run(check);
  expect(result.rows[0]).toMatchObject({ check: 'ok', balances: ['USD 0.00'], contact: 'ma***id' });
  expect(JSON.stringify(result)).not.toMatch(/fake-value|example.invalid/);
});
it('distinguishes expired credentials and network failure', async () => {
  writeFileSync(join(dir, '.credentials.yaml'), grant);
  vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new Error()).mockResolvedValueOnce(new Response('', { status: 401 })).mockRejectedValue(new Error()));
  expect((await pool.run(check)).rows[0]?.check).toBe('expired');
  expect((await pool.run(check)).rows[0]?.check).toBe('failed');
});
it('persists selection, protects active profiles, never deletes credentials', async () => {
  vi.stubEnv('DSH_HOME', dir);
  const call = (action: string, id?: string) => pool.run({ engine: 'dsh', action, id });
  const id = (await call('add')).rows[1]!.id;
  const file = join(dir, 'dsh', id, '.credentials.yaml');
  writeFileSync(file, grant);
  expect((await call('select', id)).current).toBe('default');
  await pool.boot();
  expect(process.env.DSH_HOME).toBe(join(dir, 'dsh', id));
  expect((await call('select', 'default')).current).toBe(id);
  await expect(call('remove', id)).rejects.toThrow();
  pool = new CliProfiles(dir, { DSH_HOME: dir });
  expect((await call('remove', id)).rows).toHaveLength(1);
  expect(readFileSync(file, 'utf8')).toBe(grant);
});
it('rejects unknown engines, paths, default removal and remote env injection', async () => {
  for (const req of [{engine:'../x'}, {id:'../../x',action:'select'}, {action:'remove'}, {env:{}}]) {
    await expect(pool.run({ ...check, ...req })).rejects.toThrow();
  }
});
it('does not send OAuth secrets to either client', async () => {
  writeFileSync(join(dir,'auth.json'), JSON.stringify({ tokens: { access_token: 'fake-value' } }));
  await expect(pool.run({ engine:'codex', action:'add' })).rejects.toThrow('cli_profile_unavailable');
  const snapshot = await pool.run({ engine:'codex', action:'list' });
  expect(snapshot.rows[0]?.status).toBe('grant');
  expect(JSON.stringify(snapshot)).not.toContain('fake-value');
});
it('uses the API balance endpoint only for an API key and keeps failures distinct', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ balance_infos: [{ currency: 'CNY', total_balance: '1.23' }] }))
    .mockResolvedValueOnce(new Response('', { status: 403 }));
  vi.stubGlobal('fetch', fetcher);
  pool = new CliProfiles(dir, { DSH_HOME: dir, DEEPSEEK_API_KEY: 'fake' });
  expect((await pool.run(check)).rows[0]?.balances).toEqual(['CNY 1.23']);
  expect(fetcher.mock.calls[0]?.[0]).toBe('https://api.deepseek.com/user/balance');
  expect((await pool.run(check)).rows[0]?.check).toBe('denied');
});
it('projects only connection counts and auth state from the live OpenCode host', async () => {
  pool.integrations = async () => ({ integrations: [{
    id: 'provider', name: 'Provider', connections: [
      { id: 'opaque', label: 'hidden', method: 'oauth', type: 'credential', needsAuth: { message: 'private' } },
    ],
  }] });
  const snap = await pool.run({ engine: 'opencode', action: 'list' });
  expect(snap.rows[0]?.providers).toEqual([{ name: 'Provider', count: 1, needsAuth: true }]);
  expect(JSON.stringify(snap)).not.toMatch(/opaque|hidden|private/);
});
it.each(['0', '-0.02095336'])('keeps wallet %s and bonuses when profile returns 403', async balance => {
  writeFileSync(join(dir, '.credentials.yaml'), grant);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('', { status: 403 }))
    .mockResolvedValueOnce(Response.json({ code: 0, data: { biz_code: 0, biz_data: {
      normal_wallets: [{ currency: 'CNY', balance }],
      bonus_wallets: [{ currency: 'CNY', balance: '0.10' }],
    } } })));
  expect((await pool.run(check)).rows[0]).toMatchObject({
    check: 'ok', balances: ['CNY ' + balance], bonus: ['CNY 0.10'],
  });
});
it('serializes simultaneous mobile and desktop additions', async () => {
  await Promise.all([1,2].map(() => pool.run({ engine:'dsh', action:'add' })));
  expect((await pool.run({engine:'dsh',action:'list'})).rows).toHaveLength(3);
});

it('queries only the current Kimi slot and keeps the credential private', async () => {
  pool = new CliProfiles(dir, { KIMI_CODE_HOME: dir });
  writeFileSync(join(dir, 'config.toml'), '[providers.plan]\nbase_url="https://api.kimi.com/coding/v1"\napi_key="private-value"');
  const send = vi.fn().mockResolvedValue(Response.json({ usage: { limit: '100', remaining: '45' },
    limits: [{ window: { duration: 300 }, detail: { limit: '50', remaining: '0', resetTime: '2026-12-28T03:00:00Z' } }] }));
  vi.stubGlobal('fetch', send);
  await pool.run({ engine: 'kimi', action: 'add' });
  const snap = await pool.run({ engine: 'kimi', action: 'list' });
  expect(send).toHaveBeenCalledTimes(1);
  expect(snap.rows[0]?.plan?.tiers.map(t => t.remaining)).toEqual([0, 45]);
  expect(snap.rows[1]?.plan).toBeUndefined();
  expect(JSON.stringify(snap)).not.toContain('private-value');
});
it('separates GLM quota windows and reports failed auth without a false zero', async () => {
  pool = new CliProfiles(dir, { XDG_DATA_HOME: dir });
  mkdirSync(join(dir, 'opencode'));
  writeFileSync(join(dir, 'opencode/auth.json'), JSON.stringify({ 'zhipuai-coding-plan': { type: 'api', key: 'private-value' } }));
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ code: 200, data: { limits: [
    { type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 14 }, { type: 'TIME_LIMIT', percentage: 32 },
  ] } })).mockResolvedValueOnce(new Response(null, { status: 401 })));
  const req = { ...check, engine: 'opencode' };
  const snap = await pool.run(req);
  expect(snap.rows[0]?.plan?.tiers.map(t => [t.kind, t.remaining])).toEqual([['planWindow',86],['planTools',68]]);
  expect(JSON.stringify(snap)).not.toContain('private-value');
  expect((await pool.run(req)).rows[0]).toMatchObject({ check: 'expired', plan: { tiers: [] } });
});
it('hot-switches DSH and Kimi profiles immediately when idle and blocks busy or unlogged chat switches', async () => {
  vi.stubEnv('DSH_HOME', dir);
  const changed: string[] = [];
  pool.onChange = (e) => changed.push(e);
  pool.hotSwitch = vi.fn().mockResolvedValue(true);
  const added = await pool.run({ engine: 'dsh', action: 'add' });
  const slotId = added.rows[1]!.id;
  await expect(pool.run({ engine: 'dsh', action: 'select', id: slotId, sessionId: 's-1' })).rejects.toThrow('尚未完成登录');
  writeFileSync(join(dir, 'dsh', slotId, '.credentials.yaml'), grant);
  const switched = await pool.run({ engine: 'dsh', action: 'select', id: slotId, sessionId: 's-1' });
  expect(switched.current).toBe(slotId);
  expect(switched.selected).toBe(slotId);
  expect(process.env.DSH_HOME).toBe(join(dir, 'dsh', slotId));
  expect(changed).toContain('dsh');

  pool.hotSwitch = vi.fn().mockRejectedValue(new CliProfileUserError('回复进行中暂不可切换账号'));
  await expect(pool.run({ engine: 'dsh', action: 'select', id: 'default', sessionId: 's-1' })).rejects.toThrow('回复进行中');
  expect(process.env.DSH_HOME).toBe(join(dir, 'dsh', slotId));

  pool.hotSwitch = vi.fn().mockResolvedValue(true);
  const back = await pool.run({ engine: 'dsh', action: 'select', id: 'default', sessionId: 's-1' });
  expect(back.current).toBe('default');
  expect(process.env.DSH_HOME).toBe(dir);
});
