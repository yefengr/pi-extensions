import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readProviders, updateProviders } from '../src/managed.ts';
test('空配置、并发写入和凭据隔离', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-pm-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const empty = await readProviders(dir);
  const saved = await updateProviders(dir, empty.revision, {
    kind: 'add_provider',
    name: '测试',
    baseUrl: 'http://127.0.0.1:9999/v1',
    provider: 'openai',
    apiKey: 'fake-private-value',
  });
  assert.equal(saved.providers[0]?.configured, true);
  assert.ok(!JSON.stringify(saved).includes('fake-private-value'));
  await assert.rejects(updateProviders(dir, empty.revision, { kind: 'add_group', name: '并发' }));
  const keyChange = { kind: 'set_key' as const, id: saved.providers[0]!.id, apiKey: 'another-test-value' };
  const changed = await updateProviders(dir, saved.revision, keyChange);
  assert.notEqual(changed.revision, saved.revision);
  await assert.rejects(updateProviders(dir, saved.revision, keyChange), /配置已变化/);
  const grouped = await updateProviders(dir, changed.revision, { kind: 'add_group', name: '空组' });
  const groupId = grouped.groups[0]!.id;
  await assert.rejects(updateProviders(dir, grouped.revision, { kind: 'default_group', id: groupId }));
  const modelId = grouped.catalog.find(item => item.provider === 'openai')!.modelId;
  const routed = await updateProviders(dir, grouped.revision, { kind: 'add_routes', id: groupId,
    provider: 'openai', modelIds: [modelId], providerId: keyChange.id });
  let checks = 0;
  await assert.rejects(updateProviders(dir, routed.revision, { ...keyChange, apiKey: 'not-committed' },
    () => [{ groupId, modelId, running: ++checks > 1 }]), /线路使用中/);
  assert.equal(checks, 2);
  assert.ok(!(await readFile(join(dir, 'auth.json'), 'utf8')).includes('not-committed'));
  await assert.rejects(updateProviders(dir, routed.revision, {kind: 'remove_route', id: groupId, modelId},
    () => [{groupId, modelId, running: false}]), /线路使用中/);
  const active = await updateProviders(dir, routed.revision, { kind: 'default_group', id: groupId });
  await assert.rejects(updateProviders(dir, active.revision, {kind: 'remove_route', id: groupId, modelId}));
});
