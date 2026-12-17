import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { convertV3, migrateV3 } from '../src/migrate-v3.ts';
import { loadProviderConfig } from '../src/storage.ts';

const account = { id: randomUUID(), name: 'Codex' };
const line = { id: randomUUID(), name: 'API', provider: 'openai', baseUrl: 'https://fixture.invalid' };
const api = { provider: line.provider, modelId: 'one', providerId: line.id };
const sub = { provider: 'openai-codex', kind: 'native-oauth', modelId: 'two' };
const mixed = { id: randomUUID(), name: 'mixed', codexAccountId: account.id, routes: [api, sub, { ...sub, modelId: 'three' }] };
const old = { version: 3, providers: [line], codexAccounts: [account], activeGroupId: mixed.id, groups: [
  mixed, { ...mixed, id: randomUUID(), name: 'images', routes: [api] }, { id: randomUUID(), name: 'API only', routes: [api] },
] };

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'provider-v3-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'provider-manager.json');
  const auth = join(dir, 'auth.json');
  const source = JSON.stringify(old);
  const credentials = JSON.stringify({ [`pm-${line.id}`]: { type: 'api_key', key: 'fake-only' }, [`pm-${account.id}`]: { type: 'oauth' } });
  await writeFile(path, source);
  await writeFile(auth, credentials);
  return { dir, path, auth, source, credentials, backup: `${path}.v3.bak` };
}

test('预检不落盘，逐线路保留、独立生图、原子迁移、重复运行、回退', async (t) => {
  const { dir, path, auth, source, credentials, backup } = await fixture(t);
  await assert.rejects(loadProviderConfig(path));
  await migrateV3(dir);
  assert.deepEqual((await readdir(dir)).sort(), ['auth.json', 'provider-manager.json']);
  assert.equal(await readFile(path, 'utf8'), source);
  await migrateV3(dir, true);
  assert.equal(await readFile(backup, 'utf8'), source);
  if (process.platform !== 'win32') assert.equal((await stat(backup)).mode & 0o777, 0o600);
  const next = await loadProviderConfig(path);
  assert.deepEqual(next, { ...old, version: 4, groups: old.groups.map(({ codexAccountId, ...g }) => ({
    ...g, ...(codexAccountId ? { imageAccountId: codexAccountId } : {}),
    routes: g.routes.map((route) => route.kind ? { ...route, accountId: account.id } : route),
  })) });
  const before = await stat(path, { bigint: true });
  await migrateV3(dir, true);
  assert.equal((await stat(path, { bigint: true })).mtimeNs, before.mtimeNs);
  assert.equal(await readFile(auth, 'utf8'), credentials);
  await writeFile(path, await readFile(backup));
  assert.equal(await readFile(path, 'utf8'), source);
});

test('损坏版本、混合字段、悬空引用、重复 ID、无凭据或已有备份都不能覆盖原件', async (t) => {
  for (const candidate of [{ ...old, version: 2 }, { ...old, codexAccounts: [] }, { ...old, providers: [] },
    ...[{ routes: [api, api] }, { routes: [{ ...sub, accountId: account.id }] }, { codexAccountId: undefined },
      { imageAccountId: account.id }].map((extra) => ({ ...old, groups: [{ ...mixed, ...extra }] })),
  ]) assert.throws(() => convertV3(candidate));
  const { dir, path, auth, source, credentials, backup } = await fixture(t);
  await writeFile(auth, '{}');
  await assert.rejects(migrateV3(dir, true));
  await writeFile(auth, credentials);
  await writeFile(backup, 'previous');
  await assert.rejects(migrateV3(dir, true));
  assert.equal(await readFile(backup, 'utf8'), 'previous');
  assert.equal(await readFile(path, 'utf8'), source);
});
