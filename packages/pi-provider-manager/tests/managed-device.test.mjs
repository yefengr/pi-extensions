import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { offline } from './fixtures/pm-codex-transport.mjs';
import { authorizeProvider, readProviders, updateProviders } from '../src/managed.ts';

test('设备码等待期间可编辑，提交前复核版本，取消不创建账号', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pm-device-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const wire = offline();
  wire.login.user = 'A';
  const empty = await readProviders(dir);
  const auth = (signal, code) => authorizeProvider(dir, empty.revision, { name: 'A' }, code, signal);
  const stop = new AbortController();
  await assert.rejects(auth(stop.signal, () => stop.abort()));
  assert.equal((await readProviders(dir)).codexAccounts.length, 0);
  const saved = await auth(new AbortController().signal, (code, url) => {
    assert.equal(code, 'fixture');
    assert.equal(url, 'https://auth.openai.com/codex/device');
  });
  assert.equal(saved.codexAccounts[0].configured, true);
  assert.doesNotMatch(JSON.stringify(saved), /fixture|e30\./);
  const previous = await readFile(join(dir, 'auth.json'), 'utf8');
  const offlinePhone = new AbortController();
  wire.login.user = 'B';
  let ready = false;
  await assert.rejects(authorizeProvider(dir, saved.revision, saved.codexAccounts[0], () => {}, offlinePhone.signal,
    () => true, async () => { ready = true; offlinePhone.abort(); }), { name: 'AbortError' });
  assert.ok(ready);
  assert.ok(await readFile(join(dir, 'auth.json'), 'utf8') === previous);
  const fetch = globalThis.fetch;
  globalThis.fetch = async (req, opts) => {
    if (String(req.url ?? req).endsWith('/deviceauth/token'))
      await updateProviders(dir, saved.revision, { kind: 'add_group', name: '另一个窗口' });
    return fetch(req, opts);
  };
  await assert.rejects(
    authorizeProvider(dir, saved.revision, { name: 'B' }, () => {}, new AbortController().signal),
    /配置已变化/,
  );
  const after = await readProviders(dir);
  assert.equal(after.groups.length, 1);
  assert.equal(after.codexAccounts.length, 1);
  const id = after.groups[0].id;
  const accountId = after.codexAccounts[0].id;
  const model = after.catalog.find((m) => m.provider === 'openai-codex');
  assert.ok(model);
  const route = { kind: 'add_routes', id, provider: model.provider, modelIds: [model.modelId] };
  await assert.rejects(updateProviders(dir, after.revision, route), /指定 Codex 账号/);
  const bound = await updateProviders(dir, after.revision, { ...route, accountId });
  assert.equal(bound.groups[0].routes[0].accountId, accountId);
  assert.equal(bound.groups[0].imageAccountId, undefined);
  await assert.rejects(updateProviders(dir, bound.revision, { kind: 'delete_account', id: accountId }), /聊天线路或生图绑定/);
  const images = await updateProviders(dir, bound.revision, { kind: 'bind_image', id, accountId });
  const unbound = await updateProviders(dir, images.revision, { kind: 'bind_image', id, accountId: null });
  assert.deepEqual(unbound.groups[0].routes, bound.groups[0].routes);
  const rebound = await updateProviders(dir, unbound.revision, { kind: 'bind_image', id, accountId });
  const imageOnly = await updateProviders(dir, rebound.revision, { kind: 'remove_route', id, modelId: model.modelId });
  await assert.rejects(updateProviders(dir, imageOnly.revision, { kind: 'delete_account', id: accountId }), /聊天线路或生图绑定/);
  const detached = await updateProviders(dir, imageOnly.revision, { kind: 'bind_image', id, accountId: null });
  const deleted = await updateProviders(dir, detached.revision, {kind: 'delete_account', id: accountId});
  assert.equal(deleted.codexAccounts.length, 0);
  assert.ok(!JSON.parse(await readFile(join(dir, 'auth.json'), 'utf8'))[`pm-${accountId}`]);
});
