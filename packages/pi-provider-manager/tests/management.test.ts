import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { previewProviders, readProviders, updateProviders, type ProviderMutation } from '../src/management.ts';
import { references } from '../src/provider-lines.ts';
import { createEmptyProviderConfig, createManagedProvider, writeProviderConfigAtomic } from '../src/storage.ts';
import { credentialId, type ProviderGroup } from '../src/types.ts';

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'pm-management-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.mock.method(globalThis, 'fetch', async () => assert.fail('管理操作不请求远端目录或供应商'));
  return { dir, configPath: join(dir, 'provider-manager.json'), authPath: join(dir, 'auth.json') };
}

const line = (name: string, provider = 'openai') => createManagedProvider({ name, provider, baseUrl: 'http://127.0.0.1:9999/v1' });
const account = (name: string) => ({ id: randomUUID(), name });

test('批量路由在锁内检查重复、来源、目录和运行状态，任一失败不写入', async (t) => {
  const { dir, configPath } = await fixture(t);
  const a = line('A'), b = line('B'), other = line('Other', 'anthropic');
  const codex = account('Codex');
  const group: ProviderGroup = { id: randomUUID(), name: '空组', routes: [] };
  await writeProviderConfigAtomic(configPath, { ...createEmptyProviderConfig(), providers: [a, b, other], codexAccounts: [codex], groups: [group] });
  const initial = await readProviders(dir);
  const models = initial.catalog.filter(({ provider }) => provider === 'openai');
  assert.ok(models.length >= 3);
  const [first, second, third] = models.map(({ modelId }) => modelId);
  const add = { kind: 'add_routes' as const, id: group.id, provider: 'openai', providerId: a.id, modelIds: [first, second] };
  const set = { kind: 'set_route' as const, id: group.id, provider: 'openai', providerId: b.id, modelId: first };
  const before = await readFile(configPath, 'utf8');
  const bad: [ProviderMutation, RegExp][] = [
    [{ ...add, modelIds: [] }, /1–100/],
    [{ ...add, modelIds: Array.from({ length: 101 }, (_, index) => `model-${index}`) }, /1–100/],
    [{ ...add, modelIds: [first, first] }, /重复/],
    [{ ...add, modelIds: [first, 'fixture-unavailable-model'] }, /模型不存在/],
    [{ ...add, accountId: codex.id }, /仅指定供应商/],
    [{ ...add, providerId: other.id }, /类型不匹配/],
    [{ ...add, providerId: randomUUID() }, /供应商不存在/],
    [{ ...add, provider: 'openai-codex', accountId: codex.id }, /仅指定 Codex 账号/],
    [{ ...add, provider: 'openai-codex', providerId: undefined, accountId: randomUUID() }, /Codex 账号不存在/],
    [set, /模型线路不存在/],
  ];
  for (const [mutation, reason] of bad) {
    await assert.rejects(updateProviders(dir, initial.revision, mutation), reason);
    assert.equal(await readFile(configPath, 'utf8'), before);
  }
  await assert.rejects(updateProviders(dir, initial.revision, add, () => [{ groupId: group.id, modelId: first, running: true }]), /线路使用中/);
  assert.equal(await readFile(configPath, 'utf8'), before);
  const [one, two] = await Promise.allSettled([updateProviders(dir, initial.revision, add), updateProviders(dir, initial.revision, add)]);
  assert.equal([one, two].filter(({ status }) => status === 'fulfilled').length, 1);
  const rejected = [one, two].find((item) => item.status === 'rejected');
  assert.match(String(rejected?.reason), /配置已变化/);
  const added = await readProviders(dir);
  const addedText = await readFile(configPath, 'utf8');
  assert.deepEqual(added.groups[0].routes, [first, second].map((modelId) => ({ provider: 'openai', modelId, providerId: a.id })));
  await assert.rejects(updateProviders(dir, added.revision, { ...add, modelIds: [third, second] }), /重复/);
  await assert.rejects(updateProviders(dir, added.revision, { ...set, accountId: codex.id }), /仅指定供应商/);
  assert.equal(await readFile(configPath, 'utf8'), addedText);
  const edited = await updateProviders(dir, added.revision, set);
  assert.deepEqual(edited.groups[0].routes, [{ ...added.groups[0].routes[0], providerId: b.id }, added.groups[0].routes[1]]);
});

test('额度模板仅显式启用，编辑省略后移除，未知模板不修改配置或凭据', async (t) => {
  const { dir, configPath, authPath } = await fixture(t);
  const initial = await readProviders(dir);
  const add = { kind: 'add_provider' as const, name: 'Fixture', provider: 'deepseek', baseUrl: 'http://127.0.0.1:9999/v1', apiKey: 'secret-fixture' };
  const added = await updateProviders(dir, initial.revision, { ...add, quotaTemplate: 'deepseek' });
  assert.equal(added.providers[0].quotaTemplate, 'deepseek');
  assert.equal(added.providers[0].configured, true);
  assert.doesNotMatch(await readFile(configPath, 'utf8'), /secret-fixture/);
  const edit = { kind: 'edit_provider' as const, id: added.providers[0].id, name: add.name, baseUrl: add.baseUrl };
  const edited = await updateProviders(dir, added.revision, { ...edit, quotaTemplate: 'sub2api' });
  assert.equal(edited.providers[0].quotaTemplate, 'sub2api');
  const disabled = await updateProviders(dir, edited.revision, edit);
  assert.equal(Object.hasOwn(disabled.providers[0], 'quotaTemplate'), false);
  assert.doesNotMatch(await readFile(configPath, 'utf8'), /quotaTemplate/);
  const config = await readFile(configPath, 'utf8'), auth = await readFile(authPath, 'utf8');
  const invalid = 'custom' as 'deepseek';
  await assert.rejects(updateProviders(dir, disabled.revision, { ...add, quotaTemplate: invalid }), /额度模板无效/);
  await assert.rejects(updateProviders(dir, disabled.revision, { ...edit, quotaTemplate: invalid }), /额度模板无效/);
  assert.equal(await readFile(configPath, 'utf8'), config);
  assert.equal(await readFile(authPath, 'utf8'), auth);
});

test('管理预览按每条账号凭据过滤，目录失效不影响其他模型，生图引用独立', async (t) => {
  const { dir, configPath, authPath } = await fixture(t);
  const a = account('A'), b = account('B'), image = account('Image');
  const api = line('API');
  const group: ProviderGroup = { id: randomUUID(), name: 'Mixed', routes: [] };
  const imageOnly: ProviderGroup = { id: randomUUID(), name: 'Images', routes: [], imageAccountId: image.id };
  const config = { ...createEmptyProviderConfig(), providers: [api], codexAccounts: [a, b, image], groups: [group, imageOnly] };
  await writeProviderConfigAtomic(configPath, config);
  let snapshot = await readProviders(dir);
  const codex = snapshot.catalog.filter(({ provider }) => provider === 'openai-codex');
  assert.ok(codex.length >= 2);
  const [first, second] = codex.map(({ modelId }) => modelId);
  const apiModel = snapshot.catalog.find(({ provider, modelId }) => provider === 'openai' && modelId !== first && modelId !== second)!;
  assert.ok(apiModel.name);
  const append = (provider: string, modelId: string, source: { providerId: string } | { accountId: string }) =>
    updateProviders(dir, snapshot.revision, { kind: 'add_routes', id: group.id, provider, modelIds: [modelId], ...source });
  snapshot = await append('openai-codex', first, { accountId: a.id });
  snapshot = await append('openai-codex', second, { accountId: b.id });
  snapshot = await append('openai', apiModel.modelId, { providerId: api.id });
  snapshot = await updateProviders(dir, snapshot.revision, { kind: 'bind_image', id: group.id, accountId: image.id });
  assert.deepEqual(snapshot.groups[0].routes, [
    { provider: 'openai-codex', modelId: first, accountId: a.id },
    { provider: 'openai-codex', modelId: second, accountId: b.id },
    { provider: 'openai', modelId: apiModel.modelId, providerId: api.id },
  ]);
  assert.equal(snapshot.groups[0].imageAccountId, image.id);
  const saved = JSON.parse(await readFile(configPath, 'utf8')) as typeof config;
  assert.deepEqual(references(saved, a).map(({ group: g, image: used, models }) => [g.id, used, models]), [[group.id, false, [first]]]);
  assert.deepEqual(references(saved, image).map(({ group: g, image: used, models }) => [g.id, used, models]), [
    [group.id, true, []], [imageOnly.id, true, []],
  ]);
  await assert.rejects(updateProviders(dir, snapshot.revision, { kind: 'rename_account', id: a.id, name: 'Protected' },
    () => [{ groupId: group.id, running: true, modelId: first }]), /线路使用中/);
  await assert.rejects(updateProviders(dir, snapshot.revision, { kind: 'rename_account', id: image.id, name: 'Protected' },
    () => [{ groupId: imageOnly.id, running: true, modelId: '' }]), /线路使用中/);
  saved.groups[0].routes.unshift({ provider: 'openai', providerId: api.id, modelId: 'fixture-withdrawn-model' });
  await writeProviderConfigAtomic(configPath, saved);
  const oauth = { type: 'oauth', access: 'test-only-access', refresh: 'test-only-refresh', expires: Date.now() + 60_000 };
  await writeFile(authPath, JSON.stringify({ [credentialId(b.id)]: oauth, [credentialId(image.id)]: oauth,
    [credentialId(api.id)]: { type: 'api_key', key: 'test-only-key' } }), { mode: 0o600 });
  const runtime = await ModelRuntime.create({ authPath, modelsPath: join(dir, 'models.json'), modelsStorePath: join(dir, 'models-store.json'),
    allowModelNetwork: false, refreshOnCreate: false });
  const selection = { groupId: group.id, revision: (await readProviders(dir)).revision };
  const preview = await previewProviders(dir, runtime, selection);
  assert.deepEqual(preview.selection, selection);
  assert.deepEqual(preview.models.map(({ provider, id, name }) => ({ provider, id, name })), [
    { provider: 'pm', id: second, name: codex[1].name },
    { provider: 'pm', id: apiModel.modelId, name: apiModel.name },
  ]);
});
