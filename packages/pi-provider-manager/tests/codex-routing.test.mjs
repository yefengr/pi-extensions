import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { credentialId } from '../src/types.ts';
import { credential, offline } from './fixtures/pm-codex-transport.mjs';

const native = 'openai-codex';
const settings = { transport: 'sse', retry: { enabled: false, provider: { maxRetries: 0 } }, compaction: { enabled: false } };

test('managed SDK separates two Codex chat routes and independent image auth on a single runtime', { timeout: 30000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pm-codex-routing-'));
  const oldDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.mock.method(process, 'cwd', () => root);
  const wire = offline();
  let session;
  t.after(async () => {
    try {
      await session?.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    } finally {
      session?.dispose();
      if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = oldDir;
      await rm(root, { recursive: true, force: true });
    }
    assert.deepEqual(wire.unexpected, []);
  });
  const { ModelRuntime, SessionManager, SettingsManager, createAgentSession, createAgentSessionServices } =
    await import('@earendil-works/pi-coding-agent');
  const { createManagedProvider, readProviders } = await import('../src/managed.ts');
  const json = (path, value) => writeFile(path, JSON.stringify(value), { mode: 0o600 });
  const configPath = join(root, 'provider-manager.json');
  const authPath = join(root, 'auth.json');
  const modelsPath = join(root, 'models.json');
  const accounts = ['A', 'B', 'C'].map((name) => ({ id: randomUUID(), name }));
  const [a, b, c] = accounts;
  const slot = (account) => credentialId(account.id);
  const auth = Object.fromEntries(accounts.map((account) => [slot(account), credential(account.name)]));
  const set = async (id, value) => { auth[id] = value; await json(authPath, auth); };
  await json(authPath, auth);
  await json(modelsPath, { providers: {} });
  const runtime = await ModelRuntime.create({ authPath, modelsPath, allowModelNetwork: false });
  const [alpha, beta] = runtime.getModels(native);
  assert.ok(alpha && beta);
  const route = (modelId, account) => ({ kind: 'native-oauth', provider: native, modelId, accountId: account.id });
  const mixed = { id: randomUUID(), name: 'Mixed', imageAccountId: c.id,
    routes: [route(alpha.id, a), route(beta.id, b), route('offline-removed-model', c)] };
  const other = { id: randomUUID(), name: 'Other', routes: [route(alpha.id, b), route(beta.id, a)] };
  const config = { version: 4, codexAccounts: accounts, providers: [], groups: [mixed, other], activeGroupId: other.id };
  await json(configPath, config);
  const selection = async (group) => ({ groupId: group.id, revision: (await readProviders(root)).revision });
  const controller = createManagedProvider(root, await selection(mixed));
  const options = { cwd: root, agentDir: root, modelRuntime: runtime, settingsManager: SettingsManager.inMemory(settings) };
  const { resourceLoader, diagnostics } = await createAgentSessionServices({ ...options,
    resourceLoaderOptions: { extensionFactories: [controller.extension] } });
  assert.deepEqual(diagnostics, []);
  const pm = (m) => runtime.getModel('pm', m.id);
  const created = await createAgentSession({ ...options, resourceLoader, sessionManager: SessionManager.inMemory(root), model: pm(alpha), noTools: 'all' });
  session = created.session;
  assert.deepEqual(created.extensionsResult.errors, []);
  const statuses = [], errors = [];
  await session.bindExtensions({ mode: 'tui', onError: (event) => errors.push(event.error), uiContext: {
    theme: { fg: (_color, value) => value }, setStatus: (_key, value) => statuses.push(value),
    notify: (message, level) => { if (level === 'error') errors.push(message); },
  } });
  assert.deepEqual(errors, []);
  const ids = (...models) => new Set(models.map((model) => model.id));
  assert.deepEqual(await controller.available(), ids(alpha, beta));
  assert.equal(runtime.getModel('pm', 'offline-removed-model'), undefined);
  assert.equal(pm(alpha).name, alpha.name);
  assert.equal(pm(beta).name, beta.name);
  assert.ok(!runtime.getAvailableSnapshot().some(({ provider }) => provider === native || provider.startsWith('pm-line-')));
  assert.equal(runtime.getRegisteredProviderIds().filter((id) => id.startsWith('pm-line-')).length, 2);
  let seq = 0;
  async function chat(model, account, extra = {}) {
    const marker = `POC_${++seq}`;
    const context = { messages: [{ role: 'user', content: marker, timestamp: Date.now() }] };
    const result = await runtime.streamSimple(model, context, { transport: 'sse', maxRetries: 0, ...extra }).result();
    assert.equal(result.stopReason, account ? 'stop' : 'error', result.errorMessage);
    assert.deepEqual(wire.packets.filter((packet) => packet.marker === marker),
      account ? [{ marker, id: account.name, version: 1, kind: 'chat' }] : []);
    if (account) {
      assert.equal(result.model, model.id);
      assert.equal(wire.models.get(marker), model.id);
      assert.match(result.provider, /^pm-line-/);
    } else assert.doesNotMatch(result.errorMessage, /e30\.|fixture-[ABC]|not-openai/);
    return result;
  }
  async function image(account) {
    const hook = await session.extensionRunner.emitToolCall({ type: 'tool_call', toolName: 'image_gen',
      toolCallId: randomUUID(), input: { prompt: 'offline' } });
    const auth = await runtime.getAuth(native);
    if (account) {
      assert.ok(!hook?.block, hook?.reason);
      assert.ok(auth?.auth.apiKey === credential(account.name).access, 'image bridge returned a different account');
    } else {
      assert.equal(hook?.block, true);
      assert.match(hook.reason, /生图授权/);
      assert.equal(auth, undefined);
    }
  }
  async function choose(model, account) {
    await session.setModel(pm(model));
    assert.deepEqual(await controller.binding(), {
      groupId: mixed.id, groupName: mixed.name, stale: false, channel: account.name, imageAccount: c.name,
    });
    assert.match(statuses.at(-1), new RegExp(`Mixed · Codex 订阅 · ${account.name}$`));
    const marker = `POC_${++seq}`;
    await session.prompt(marker);
    assert.equal(session.messages.at(-1).stopReason, 'stop', session.messages.at(-1).errorMessage);
    assert.deepEqual(wire.packets.at(-1), { marker, id: account.name, version: 1, kind: 'chat' });
    assert.equal(wire.models.get(marker), model.id);
    await image(c);
  }
  await choose(alpha, a);
  await choose(beta, b);
  const [first, second] = await Promise.all([chat(pm(alpha), a), chat(pm(beta), b), image(c)]);
  assert.notEqual(first.provider, second.provider);
  assert.ok(wire.overlap >= 2);
  const physical = runtime.getModel(first.provider, alpha.id);
  await chat(alpha, null); // 原生生图桥不接受聊天，包括直接 SDK 调用。
  await chat(physical, null, { apiKey: credential('C').access });
  await chat({ ...physical, baseUrl: 'https://not-openai.invalid' }, null);
  await runtime.setRuntimeApiKey(first.provider, credential('B').access);
  await chat(pm(alpha), null);
  assert.deepEqual(await controller.available(), ids(beta));
  await runtime.removeRuntimeApiKey(first.provider);
  await json(modelsPath, { providers: { [first.provider]: { baseUrl: 'https://not-openai.invalid' } } });
  await runtime.refresh({ allowNetwork: false });
  await chat(pm(alpha), null);
  await chat(pm(beta), b);
  await json(modelsPath, { providers: {} });
  await runtime.refresh({ allowNetwork: false });
  await chat(pm(alpha), null, { transformHeaders: async () => { await set(slot(a), credential('B')); return {}; } });
  await chat(pm(alpha), null);
  assert.equal((await controller.binding()).stale, false);
  assert.deepEqual(await controller.available(), ids(beta));
  await session.setModel(pm(alpha));
  assert.equal((await controller.binding()).stale, true);
  await set(slot(a), undefined);
  await chat(pm(alpha), null);
  await chat(pm(beta), b);
  await image(c);
  await set(slot(a), credential('A'));
  await set(slot(c), credential('B'));
  await image(null);
  await set(slot(c), undefined);
  await image(null);
  assert.equal((await controller.binding()).stale, false);
  await chat(pm(alpha), a);
  await chat(pm(beta), b);
  await set(slot(c), credential('C'));
  await json(configPath, { ...config, groups: [{ ...mixed, imageAccountId: b.id }, other] });
  await image(null);
  await chat(pm(alpha), a);
  await json(configPath, { ...config, groups: [{ ...mixed, routes: [route(alpha.id, b), route(beta.id, b)] }, other] });
  await chat(pm(alpha), null);
  await chat(pm(beta), b);
  await image(c);
  await json(configPath, config);
  await controller.select(await selection(other));
  await image(null);
  await chat(pm(alpha), b);
  assert.equal(runtime.getProvider(first.provider), undefined);
  await controller.select(await selection(mixed));
  await choose(beta, b);
  await session.reload();
  assert.deepEqual(errors, []);
  assert.equal(session.model.id, beta.id);
  assert.deepEqual(await controller.available(), ids(alpha, beta));
  await choose(beta, b);
  await choose(alpha, a);
  assert.deepEqual(wire.refreshes, []);
});
