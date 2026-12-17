import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { credentialId } from '../src/types.ts';
import { credential, offline } from './fixtures/pm-codex-transport.mjs';

const sdk = process.env.PROVIDER_MANAGER_PI_SDK ?? "@earendil-works/pi-coding-agent";
const image = process.env.PROVIDER_MANAGER_IMAGE_EXTENSION;
const subagent = process.env.PROVIDER_MANAGER_SUBAGENTS_EXTENSION;
const extension = new URL('../index.ts', import.meta.url).pathname;
const managedEntry = process.env.PROVIDER_MANAGER_MANAGED_ENTRY ?? '../src/managed.ts';
const codex = 'openai-codex';
const baseSettings = { transport: 'sse', retry: { enabled: false, provider: { maxRetries: 0 } }, compaction: { enabled: false } };

test('production PM: scoped OAuth requests, picture-only binding and hidden native catalog', { skip: !sdk, timeout: 35000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pm-codex-accounts-'));
  const work = join(root, 'work');
  const agentDir = join(root, 'agent');
  await mkdir(work);
  await mkdir(join(agentDir, 'extensions'), { recursive: true });
  const managed = process.env.PROVIDER_MANAGER_MANAGED_SMOKE === '1';
  if (!managed) await symlink(dirname(extension), join(agentDir, 'extensions/provider-manager'));
  const oldDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.mock.method(process, 'cwd', () => work);
  const wire = offline();
  const { ModelRuntime, createAgentSessionServices, createAgentSession, SessionManager, SettingsManager, initTheme } = await import(sdk);
  initTheme('dark');
  const sessions = new Set();
  async function close(s) {
    try { await s.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); }
    finally { s.session.dispose(); sessions.delete(s); }
  }
  t.after(async () => {
    try { for (const s of sessions) await close(s); }
    finally {
      if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = oldDir;
      await rm(root, { recursive: true, force: true });
    }
    assert.deepEqual(wire.unexpected, []);
  });
  const account = (name) => ({ id: randomUUID(), name });
  const A = account('Account A'), B = account('Account B');
  const slot = ({ id }) => credentialId(id);
  const line = { id: randomUUID(), name: 'API fixture', provider: 'openai', baseUrl: 'https://unused.example/v1' };
  const authPath = join(agentDir, 'auth.json'), modelsPath = join(agentDir, 'models.json');
  const configPath = join(agentDir, 'provider-manager.json');
  const json = (path, value) => writeFile(path, JSON.stringify(value), { mode: 0o600 });
  const auth = () => readFile(authPath, 'utf8').then(JSON.parse);
  const set = async (id, value) => json(authPath, { ...await auth(), [id]: value });
  const initial = { [slot(A)]: credential('A'), [slot(B)]: credential('B'), [slot(line)]: { type: 'api_key', key: 'fixture-api' } };
  await json(authPath, initial);
  await json(modelsPath, { providers: {} });
  await json(join(agentDir, 'settings.json'), baseSettings);
  const newRuntime = () => ModelRuntime.create({ authPath, modelsPath, allowModelNetwork: false });
  const probe = await newRuntime();
  const catalog = new Set(probe.getModels(codex).map(({ id }) => id));
  const model = probe.getModels('openai').find(({ id, api }) => api === 'openai-responses' && catalog.has(id));
  assert.ok(model);
  const subscription = ({ id }) => ({ kind: 'native-oauth', provider: codex, modelId: model.id, accountId: id });
  const api = { provider: 'openai', modelId: model.id, providerId: line.id };
  const ga = { id: randomUUID(), name: 'Group-A', imageAccountId: A.id, routes: [subscription(A)] };
  const gb = { id: randomUUID(), name: 'Group-B', imageAccountId: B.id, routes: [subscription(B)] };
  const images = { id: randomUUID(), name: 'Images only', imageAccountId: B.id, routes: [api] };
  const pure = { id: randomUUID(), name: 'API only', routes: [api] };
  await json(configPath, { version: 4, providers: [line], codexAccounts: [A, B], groups: [ga, gb, images, pure], activeGroupId: ga.id });
  const original = await readFile(configPath, 'utf8');
  const enter = '\r', esc = '\x1b', down = '\x1b[B', up = '\x1b[A';
  const paste = text => `\x1b[200~${text}\x1b[201~`;
  const keys = { 'tui.select.up': up, 'tui.select.down': down, 'tui.select.confirm': enter, 'tui.select.cancel': esc };
  const theme = { fg: (_c, text) => text, bold: text => text };
  const screen = (text, ...input) => ({ text, input });
  const forbidden = /fixture-api|fixture-[AB]-\d|e30\.|!test-|changed-key|url-secret/;
  async function open(transport = 'sse') {
    const modelRuntime = await newRuntime();
    const settingsManager = SettingsManager.inMemory({ ...baseSettings, transport });
    const common = { cwd: work, agentDir, modelRuntime, settingsManager };
    const controller = managed ? (await import(managedEntry)).createManagedProvider(agentDir) : undefined;
    const { resourceLoader, diagnostics } = await createAgentSessionServices({ ...common, resourceLoaderOptions: {
      additionalExtensionPaths: [image, subagent].filter(Boolean), extensionFactories: controller ? [controller.extension] : [],
    } });
    assert.deepEqual(diagnostics, []);
    const manager = SessionManager.create(work, join(agentDir, 'sessions'));
    const { session, extensionsResult } = await createAgentSession({ ...common, resourceLoader, sessionManager: manager,
      model: modelRuntime.getModel('pm', model.id), tools: [...(image ? ['image_gen'] : []), ...(subagent ? ['subagent'] : [])] });
    const s = { controller, session, modelRuntime, manager, errors: [], notices: [], choice: '', inputs: [], screens: [], confirms: [], approve: true };
    sessions.add(s);
    assert.deepEqual(extensionsResult.errors, []);
    await session.bindExtensions({ mode: 'tui', onError: (e) => s.errors.push(e.error), uiContext: {
      theme, setStatus() {}, setWidget() {}, confirm: async (title, message) => {
        assert.doesNotMatch(message, forbidden);
        s.confirms.push({ title, message });
        return s.approve;
      },
      input: async () => s.inputs.shift(),
      custom: (factory) => new Promise((resolve, reject) => {
        const next = s.screens.shift();
        let component;
        const frame = () => component.render(120).join('\n');
        const requestRender = () => {
          if (!component) return;
          const text = frame();
          if (forbidden.test(text) || /保存失败|已被其他会话|请输入/.test(text)) reject(new Error(text));
        };
        component = factory({ terminal: { rows: 30 }, requestRender }, theme, { matches: (key, binding) => keys[binding] === key }, resolve);
        assert.ok(next, `unexpected: ${frame()}`);
        assert.match(frame(), next.text);
        assert.doesNotMatch(frame(), forbidden);
        if (next.compact) assert.match(component.render(36).join('\n'), next.compact);
        for (const key of next.input) component.handleInput(key);
      }),
      notify: (message, level) => (level === 'error' ? s.errors : s.notices).push(message),
      select: async (title, choices, options) => {
        if (title === '等待浏览器授权（Esc 取消）') return new Promise(resolve => options.signal.addEventListener('abort', () => resolve(undefined), { once: true }));
        if (title === '选择当前会话分组') {
          assert.match(choices[0], /Group-A.*Codex · Account A.*新会话默认/);
          assert.match(choices[1], /Group-B.*Codex · Account B/);
          assert.match(choices[2], /Images only.*API Key.*生图：Account B/);
          assert.match(choices[3], /API only.*API Key/);
        }
        if (title === '接口类型') return choices.find(c => c.startsWith('openai（'));
        return choices.find(c => c.includes('Device')) ?? choices.find(c => c.includes(s.choice));
      },
    } });
    assert.deepEqual(s.errors, []);
    assert.ok(modelRuntime.getModel(codex, model.id));
    assert.ok(modelRuntime.getAvailableSnapshot().some(x => x.provider === 'pm' && x.id === model.id));
    assert.ok(!modelRuntime.getAvailableSnapshot().some(x => x.provider === codex));
    return s;
  }
  async function choose(s, name) {
    s.choice = name;
    if (s.controller) {
      const {groups, revision} = await (await import(managedEntry)).readProviders(agentDir);
      await s.controller.select({groupId: groups.find(g => g.name === name).id, revision});
    } else await s.session.prompt('/provider');
    assert.deepEqual(s.errors, []);
    assert.equal(await readFile(configPath, 'utf8'), original);
  }
  let seq = 0;
  async function call(s, id, version = 1, toolName, extra = {}) {
    const marker = `POC_${++seq}`;
    let result;
    if (toolName) {
      if (toolName === 'subagent') await mkdir(join(s.manager.getSessionFile().replace(/\.jsonl$/, ''), 'tasks'), { recursive: true });
      const tool = s.session.agent.state.tools.find(t => t.name === toolName);
      assert.ok(tool, `inactive ${toolName}`);
      const params = toolName === 'image_gen' ? { prompt: marker } : { subagent_type: 'general-purpose',
        prompt: marker, description: 'offline fixture', model: `pm/${model.id}`, max_turns: 3, wrap_up_turns: 0, max_duration_seconds: 10, ...extra };
      // 直接执行工具时补齐 SDK 的启动通知，否则子代理组件拿不到 UI，无法在空闲时停止刷新。
      const toolCallId = `fixture_${randomUUID()}`;
      await s.session.extensionRunner.emit({ type: 'tool_execution_start', toolCallId, toolName, args: params });
      result = await tool.execute(toolCallId, params, new AbortController().signal, () => {});
    } else {
      await s.session.prompt(marker);
      result = s.session.messages.at(-1);
      assert.ok(id ? result.stopReason === 'stop' : result.stopReason === 'error', result.errorMessage);
    }
    assert.deepEqual(wire.packets.filter(p => p.marker === marker), id ? [{ marker, id, version, kind: toolName === 'image_gen' ? 'image' : 'chat' }] : [],
      result?.errorMessage ?? JSON.stringify(result?.content));
    return result;
  }
  const first = await open(), second = await open();
  await first.session.setModel(first.modelRuntime.getModel(codex, model.id));
  await call(first, null);
  assert.match(first.session.messages.at(-1).errorMessage, /pm\//);
  await first.session.setModel(first.modelRuntime.getModel('pm', model.id));
  await choose(second, gb.name);
  await Promise.all([call(first, 'A'), call(second, 'B')]);
  assert.ok(wire.overlap >= 2);
  assert.deepEqual(await auth(), initial);
  if (subagent) {
    const child = await call(first, 'A', 1, 'subagent');
    assert.ok(child.details.agentId);
    await choose(first, gb.name);
    await call(first, 'B', 1, 'subagent');
    await call(first, 'A', 1, 'subagent', { resume: child.details.agentId });
    await choose(first, ga.name);
  } else t.diagnostic('Subagent smoke disabled: set PROVIDER_MANAGER_SUBAGENTS_EXTENSION.');
  if (image) {
    await call(first, 'A', 1, 'image_gen');
    await choose(second, images.name);
    await call(second, 'B', 1, 'image_gen');
  } else t.diagnostic('Image tool smoke disabled: set PROVIDER_MANAGER_IMAGE_EXTENSION.');
  await choose(second, pure.name);
  assert.equal(second.modelRuntime.getProviderAuthStatus(codex).configured, false);
  assert.equal(await second.modelRuntime.getAuth(codex), undefined);
  const blocked = await second.session.extensionRunner.emitToolCall({
    type: 'tool_call', toolName: 'image_gen', toolCallId: randomUUID(), input: { prompt: 'fixture' },
  });
  assert.equal(blocked?.block, true);
  assert.match(blocked.reason, /Codex 生图授权.*绑定的账号/);
  assert.doesNotMatch(blocked.reason, /\/(?:provider|model)\b/);
  await choose(second, gb.name);
  await call(second, 'B');
  if (managed) {
    await set(slot(A), credential('B'));
    assert.equal((await first.controller.binding()).stale, true);
    const stale = await call(first, null);
    assert.match(stale.errorMessage, /重新选择分组/);
    assert.doesNotMatch(stale.errorMessage, /\/(?:provider|model)\b/);
    await choose(first, ga.name);
    await call(first, 'B');
    return;
  }
  const ws = await open('auto');
  await call(ws, 'A');
  await call(ws, 'A');
  await choose(ws, gb.name);
  await call(ws, 'B');
  await choose(ws, ga.name);
  await call(ws, 'A');
  assert.deepEqual(wire.sockets, ['fixture-A', 'fixture-B']);
  assert.deepEqual(wire.frames, [0, 0, 1, 0]);
  await close(ws);
  await choose(second, ga.name);
  async function list(...steps) {
    first.screens.push(...steps);
    await first.session.prompt('/provider list');
    assert.deepEqual(first.errors, []);
    assert.equal(first.screens.length, 0);
  }
  const back = screen(/供应商管理/, esc);
  await set(slot(A), credential('A', 1, false));
  const beforeList = await readFile(authPath, 'utf8');
  const summary = /Codex 订阅账号 2.*API 供应商 1[\s\S]*Account A.*已保存授权.*1 个分组引用[\s\S]*Account B.*2 个分组引用[\s\S]*API fixture.*已配置/;
  await list({ ...screen(summary, down, enter), compact: /已保存授权.*1 个分组引用/ },
    screen(/Codex 订阅账号 · Account B[\s\S]*订阅模型 +1 个[\s\S]*生图绑定 +Group-B、Images only/, down, down, enter),
    screen(/关联分组及模型[\s\S]*Group-B[\s\S]*Images only.*生图绑定/, esc),
    screen(/Account B/, down, enter), screen(/无法删除[\s\S]*Images only/, esc), screen(/Account B/, esc), back);
  first.approve = false;
  await list(screen(/供应商管理/, paste('API fixture'), enter), screen(/API 供应商 · API fixture[\s\S]*unused.example/, down, enter),
    screen(/API 供应商/, esc), back);
  assert.match(first.confirms.at(-1).message, /Images only、API only/);
  first.approve = true;
  for (const legacy of ['add', 'edit', 'remove', 'default']) {
    await first.session.prompt(`/provider ${legacy}`);
    assert.match(first.notices.at(-1), /用法：\/provider \[list\|group\]/);
  }
  assert.deepEqual(wire.refreshes, []);
  assert.equal(await readFile(configPath, 'utf8'), original);
  assert.equal(await readFile(authPath, 'utf8'), beforeList);
  await Promise.all([call(first, 'A', 2), call(second, 'A', 2)]);
  assert.deepEqual(wire.refreshes, ['A1']);
  assert.equal((await auth())[slot(A)].refresh, 'fixture-A-2');
  assert.deepEqual((await auth())[slot(B)], initial[slot(B)]);
  await set(codex, credential('B'));
  await first.modelRuntime.refresh({ allowNetwork: false });
  await call(first, null);
  await set(codex, undefined);
  await first.modelRuntime.refresh({ allowNetwork: false });
  await call(first, 'A', 2);
  wire.rejected.add('A');
  await set(slot(A), credential('A', 2, false));
  await call(first, null);
  await choose(second, gb.name);
  await call(second, 'B');
  wire.rejected.clear();
  wire.login.user = 'A';
  await list(screen(/供应商管理/, enter), screen(/Account A/, down, enter), screen(/已保存授权/, esc), back);
  assert.match(first.confirms.at(-1).message, /Group-A/);
  assert.deepEqual(wire.logins, ['A']);
  await call(first, 'A');
  assert.equal((await auth())[codex], undefined);
  assert.equal(await readFile(configPath, 'utf8'), original);

  first.choice = 'API 供应商';
  const add = screen(/添加供应商/, up, enter);
  await list(add, screen(/添加 API 供应商/, paste('New API fixture'), enter, paste('https://another.example/v1'), enter, paste('!test-$fixture'), enter),
    screen(/New API fixture.*已配置.*未使用/, esc));
  const storedConfig = () => readFile(configPath, 'utf8').then(JSON.parse);
  const added = (await storedConfig()).providers.find(({ name }) => name === 'New API fixture');
  assert.ok(added);
  assert.ok(!Object.hasOwn(added, 'apiKey'));
  assert.deepEqual((await auth())[slot(added)], { type: 'api_key', key: '$!test-$$fixture' });
  const pickApi = screen(/供应商管理/, paste('New API fixture'), enter);
  first.inputs.push('Updated API', 'https://another.example/v2?token=url-secret');
  await list(pickApi, screen(/API 供应商 · New API fixture/, enter), screen(/Updated API[\s\S]*another.example\/v2/, esc), back);
  assert.equal((await auth())[slot(added)].key, '$!test-$$fixture');
  assert.equal((await storedConfig()).providers.at(-1).baseUrl, 'https://another.example/v2?token=url-secret');
  const pickUpdated = screen(/供应商管理/, paste('Updated API'), enter);
  await list(pickUpdated, screen(/更新 API Key/, down, enter), screen(/更新 API Key/, paste('changed-key'), enter), screen(/已配置/, esc), back);
  assert.equal((await auth())[slot(added)].key, 'changed-key');
  await list(pickUpdated, screen(/删除供应商/, up, enter), back);
  assert.equal((await auth())[slot(added)], undefined);
  first.choice = 'Codex 订阅账号';
  first.inputs.push('Spare');
  wire.login.user = 'B';
  await list(add, screen(/Spare.*已保存授权.*未使用/, esc));
  const spare = (await storedConfig()).codexAccounts.at(-1);
  assert.equal((await auth())[slot(spare)].accountId, 'fixture-B');
  first.inputs.push('Renamed');
  await list(screen(/Spare/, paste('Spare'), enter), screen(/Spare/, enter), screen(/Renamed/, up, enter), back);
  assert.equal((await auth())[slot(spare)], undefined);
  assert.deepEqual(await storedConfig(), JSON.parse(original));
  const empty = { id: randomUUID(), name: 'Empty', routes: [] };
  const withEmpty = JSON.parse(original);
  withEmpty.groups.push(empty);
  await json(configPath, withEmpty);
  const beforeGroup = await readFile(authPath, 'utf8');
  first.screens.push(screen(/管理分组/, down, down, down, down, enter), screen(/编辑分组 · Empty/, enter),
    screen(/添加模型/, paste(model.id), enter), screen(/Codex 订阅.*选择模型账号[\s\S]*API · API fixture/, down, enter),
    screen(/编辑分组 · Empty[\s\S]*API · API fixture/, esc), screen(/管理分组/, esc));
  await first.session.prompt('/provider group');
  assert.deepEqual(first.errors, []);
  assert.equal(first.screens.length, 0);
  assert.deepEqual((await storedConfig()).groups.at(-1), { ...empty, routes: [api] });
  assert.equal(await readFile(authPath, 'utf8'), beforeGroup);
  await set(slot(B), undefined);
  await set(slot(line), undefined);
  await list(screen(/Account B.*未授权[\s\S]*API fixture.*缺少密钥/, esc));

  const withoutProviders = { version: 4, providers: [], codexAccounts: [], groups: [empty] };
  await json(configPath, withoutProviders);
  await list(screen(/共 0 个[\s\S]*添加供应商/, esc));
  const noticeCount = first.notices.length;
  first.screens.push(screen(/管理分组/, enter), screen(/添加模型/, enter), screen(/绑定生图账号/, down, enter),
    screen(/未绑定/, esc), screen(/管理分组/, esc));
  await first.session.prompt('/provider group');
  assert.equal(first.screens.length, 0);
  assert.equal(first.notices.length - noticeCount, 2);
  assert.ok(first.notices.slice(-2).every(text => text.includes('/provider list')));
  assert.deepEqual(await storedConfig(), withoutProviders);
  assert.deepEqual(first.errors, []);
});
