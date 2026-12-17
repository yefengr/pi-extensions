import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createManagedProvider, writeProviderConfigAtomic } from "../src/storage.ts";

import { credentialId } from "../src/types.ts";
const sdk = process.env.PROVIDER_MANAGER_PI_SDK ?? "@earendil-works/pi-coding-agent";
const extension = new URL("../index.ts", import.meta.url).pathname;
test("independent sessions persist selection, inherit once, restore branches and ignore shared defaults", { skip: !sdk, timeout: 20000 }, async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "pm-sessions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(() => { if (old === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = old; });
  t.mock.method(process, "cwd", () => root);
  const calls = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const request = new Request(input, init);
    calls.push(new URL(request.url).host);
    assert.ok(["a.example", "b.example", "native.example"].includes(calls.at(-1)));
    return new Response(JSON.stringify({ error: { message: "fixture" } }), { status: 400, headers: { "content-type": "application/json" } });
  });
  const { createAgentSession, createAgentSessionServices, ModelRuntime, SessionManager, SettingsManager } = await import(sdk);
  const modelsPath = path.join(root, "models.json");
  const authPath = path.join(root, "auth.json");
  await writeFile(modelsPath, JSON.stringify({ providers: { openai: { baseUrl: "https://native.example/v1", apiKey: "native-fixture" } } }));
  const probe = await ModelRuntime.create({ modelsPath, authPath, allowModelNetwork: false });
  const [model, unique] = probe.getModels("openai").filter((m) => m.api === "openai-responses");
  assert.ok(model && unique);
  const a = createManagedProvider({ name: "A", provider: "openai", baseUrl: "https://a.example/v1", apiKey: "fixture-a" });
  const b = createManagedProvider({ name: "B", provider: "openai", baseUrl: "https://b.example/v1", apiKey: "fixture-b" });
  const route = (m, line) => ({ provider: m.provider, modelId: m.id, providerId: line.id });
  const alphaId = "11111111-1111-4111-8111-111111111111";
  const betaId = "22222222-2222-4222-8222-222222222222";
  const ga = { id: alphaId, name: "Alpha", routes: [route(model, a)] };
  const gb = { id: betaId, name: "Beta", routes: [route(model, b), route(unique, b)] };
  const setKeys = (keyB) => writeFile(authPath, JSON.stringify({
    [credentialId(a.id)]: { type: "api_key", key: "fixture-a" }, [credentialId(b.id)]: { type: "api_key", key: keyB },
  }), { mode: 0o600 });
  await setKeys("fixture-b");
  const config = { version: 4, providers: [a, b], codexAccounts: [], groups: [ga, gb], activeGroupId: alphaId };
  const configPath = path.join(root, "provider-manager.json");
  await writeProviderConfigAtomic(configPath, config);
  const settings = SettingsManager.inMemory({ transport: "sse", retry: { enabled: false, provider: { maxRetries: 0 } } });
  const sessions = [];
  t.after(async () => { for (const s of sessions) { await s.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); s.session.dispose(); } });
  async function open(manager = SessionManager.inMemory(root), id = model.id, allowErrors = false, provider = "pm") {
    const runtime = await ModelRuntime.create({ modelsPath, authPath, allowModelNetwork: false });
    const { resourceLoader, diagnostics } = await createAgentSessionServices({ cwd: root, agentDir: root, modelRuntime: runtime, settingsManager: settings,
      resourceLoaderOptions: { additionalExtensionPaths: [extension] } });
    assert.deepEqual(diagnostics, []);
    if (!allowErrors) assert.ok(runtime.getModel("pm", unique.id), "union registered before model selection");
    const { session, extensionsResult } = await createAgentSession({ cwd: root, agentDir: root, modelRuntime: runtime, settingsManager: settings,
      resourceLoader, sessionManager: manager, ...(id ? { model: runtime.getModel(provider, id) } : {}), noTools: "all" });
    assert.deepEqual(extensionsResult.errors, []);
    const state = { session, manager, runtime, errors: [], choice: "Beta", screens: [] };
    sessions.push(state);
    await session.bindExtensions({ mode: "tui", onError: (e) => state.errors.push(e.error), uiContext: {
      theme: { fg: (_c, text) => text }, setStatus() {}, confirm: async () => true,
      custom: (factory) => new Promise((resolve, reject) => {
        const input = state.screens.shift();
        if (!input) return reject(new Error("unexpected screen"));
        const navigation = { "tui.select.up": "\x1b[A", "tui.select.down": "\x1b[B", "tui.select.confirm": "\r", "tui.select.cancel": "\x1b" };
        try {
          const component = factory({ terminal: { rows: 30 }, requestRender() {} },
            { fg: (_c, text) => text, bold: (text) => text }, { matches: (key, binding) => navigation[binding] === key }, resolve);
          for (const key of input) component.handleInput(key);
        } catch (error) { reject(error); }
      }),
      notify: (m, level) => { if (level === "error") state.errors.push(m); },
      select: async (_title, choices) => choices.find((c) => c.includes(state.choice)),
    } });
    if (!allowErrors) assert.deepEqual(state.errors, []);
    return state;
  }
  async function send(s, expected) {
    await s.session.prompt("fixture");
    assert.deepEqual(calls.splice(0), expected ? [expected] : [], s.session.messages.at(-1)?.errorMessage);
  }
  const first = await open();
  const second = await open();
  const originalBytes = await readFile(configPath, "utf8");
  await second.session.prompt("/provider");
  assert.equal(await readFile(configPath, "utf8"), originalBytes, "selection does not write global config");
  await send(first, "a.example");
  await send(second, "b.example");
  // An explicitly initialized child copies parent once and does not follow later changes.
  const childManager = SessionManager.inMemory(root);
  childManager.newSession({ parentSession: second.manager.getSessionId() });
  const child = await open(childManager);
  await send(child, "b.example");
  second.choice = "Alpha";
  await second.session.prompt("/provider");
  await send(child, "b.example");
  await child.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  child.session.dispose();
  sessions.splice(sessions.indexOf(child), 1);
  const resumedChild = await open(childManager);
  await send(resumedChild, "b.example");

  async function makeBetaDefault(state, onBeta) {
    const down = "\x1b[B", enter = "\r", esc = "\x1b";
    state.screens.push(onBeta ? [enter] : [down, enter], [down, down, down, down, enter], [esc], [esc]);
    await state.session.prompt("/provider group");
    assert.equal(state.screens.length, 0);
    assert.deepEqual(state.errors, []);
    assert.equal(JSON.parse(await readFile(configPath)).activeGroupId, betaId);
  }
  await makeBetaDefault(first, false);
  await send(first, "a.example");
  await send(second, "a.example");
  const fresh = await open();
  await send(fresh, "b.example");
  await fresh.session.setModel(fresh.runtime.getModel("pm", unique.id));
  const manager = fresh.manager;
  await fresh.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  fresh.session.dispose();
  sessions.splice(sessions.indexOf(fresh), 1);
  await writeProviderConfigAtomic(configPath, config);
  const restored = await open(manager, unique.id);
  assert.equal(restored.session.model.id, unique.id);
  await send(restored, "b.example");
  const betaLeaf = manager.getLeafId();
  await restored.session.setModel(restored.runtime.getModel("pm", model.id));
  restored.choice = "Alpha";
  await restored.session.prompt("/provider");
  await send(restored, "a.example");
  manager.branch(betaLeaf);
  await restored.session.extensionRunner.emit({ type: "session_tree" });
  await send(restored, "b.example");

  await writeProviderConfigAtomic(configPath, { ...config, groups: [{ ...ga, name: "unrelated renamed" }, gb] });
  await send(restored, "b.example");
  await setKeys("changed");
  await send(restored, null);
  assert.match(restored.session.messages.at(-1).errorMessage, /被其他会话修改/);
  await makeBetaDefault(restored, true);
  await send(restored, null);
  assert.match(restored.session.messages.at(-1).errorMessage, /被其他会话修改/);
  restored.screens.push(["\x1b[A", "\r"], ["\x1b[B", "\x1b[B", "\x1b[B", "\x1b[B", "\r"], ["-renamed", "\r"], ["\x1b"], ["\x1b"]);
  await restored.session.prompt("/provider group");
  assert.equal(restored.screens.length, 0);
  assert.equal(JSON.parse(await readFile(configPath)).groups[0].name, "unrelated renamed-renamed");
  await send(restored, null);
  assert.match(restored.session.messages.at(-1).errorMessage, /被其他会话修改/);
  restored.choice = "Beta";
  await restored.session.prompt("/provider");
  await send(restored, "b.example");
  const branch = manager.getBranch.bind(manager);
  t.mock.method(manager, "getBranch", () => [...branch(), { type: "custom", customType: "provider-manager.selection", data: { version: 999 } }]);
  await restored.session.extensionRunner.emit({ type: "session_tree" });
  await send(restored, null);
  assert.match(restored.session.messages.at(-1).errorMessage, /状态无效/);
  manager.getBranch.mock.restore();
  await restored.session.extensionRunner.emit({ type: "session_tree" });
  await restored.session.setModel(restored.runtime.getModel("openai", model.id));
  await send(restored, "native.example");
  await writeProviderConfigAtomic(configPath, { ...config, groups: [ga] });
  await restored.session.setModel(restored.runtime.getModel("pm", model.id));
  await send(restored, null);
  assert.match(restored.session.messages.at(-1).errorMessage, /当前分组未配置/);
  await writeProviderConfigAtomic(configPath, config);
  async function close(state) {
    await state.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    state.session.dispose();
    sessions.splice(sessions.indexOf(state), 1);
  }
  const disk = await open(SessionManager.create(root, path.join(root, "sessions")));
  disk.choice = "Beta";
  await disk.session.prompt("/provider");
  await disk.session.setModel(disk.runtime.getModel("pm", unique.id));
  await send(disk, "b.example");
  const file = disk.manager.getSessionFile();
  assert.ok(file);
  await close(disk);
  const overrideFile = path.join(root, "native-override.jsonl");
  await writeFile(overrideFile, await readFile(file));
  const explicitNative = await open(SessionManager.open(overrideFile), model.id, false, "openai");
  assert.equal(explicitNative.session.model.provider, "openai", "valid pm history must not override explicit startup native selection");
  await send(explicitNative, "native.example");
  await close(explicitNative);
  const resumed = await open(SessionManager.open(file), null);
  assert.deepEqual([resumed.session.model.provider, resumed.session.model.id], ["pm", unique.id]);
  await send(resumed, "b.example");
  await close(resumed);
  // 当前组的模型从本地目录消失，即使另一组仍有同名入口，也不能借用。剩余有效模型仍可选。
  const retired = createManagedProvider({ name: "Retired", provider: "retired", baseUrl: "https://retired.invalid" });
  const invalid = { ...gb, routes: [route(model, b), { ...route(unique, retired), provider: retired.provider }] };
  await writeProviderConfigAtomic(configPath, { ...config, providers: [...config.providers, retired],
    groups: [{ ...ga, routes: [...ga.routes, route(unique, a)] }, invalid] });
  const recover = await open(SessionManager.open(file), null, true);
  assert.deepEqual([recover.session.model.provider, recover.session.model.id], ["pm", unique.id]);
  assert.match(recover.errors.join(" "), /当前分组未配置/);
  await send(recover, null);
  await recover.session.setModel(recover.runtime.getModel("pm", model.id));
  await send(recover, "b.example");
  await close(recover);
  await writeProviderConfigAtomic(configPath, config);
  const previous = await open(SessionManager.open(file), unique.id);
  await previous.session.setModel(previous.runtime.getModel("pm", unique.id));
  await send(previous, "b.example");
  await close(previous);
  // Open a real persisted branch without passing a model: SDK fallback must be overridden safely.
  for (const groups of [[ga], [ga, { ...gb, routes: [route(model, b)] }]]) {
    await writeProviderConfigAtomic(configPath, { ...config, groups });
    const broken = await open(SessionManager.open(file), null, true);
    assert.deepEqual([broken.session.model.provider, broken.session.model.id], ["pm", unique.id]);
    assert.match(broken.errors.join(" "), /当前分组未配置/);
    await send(broken, null);
    assert.match(broken.session.messages.at(-1).errorMessage, /当前分组未配置/);
    await broken.session.setModel(broken.runtime.getModel("openai", model.id));
    await send(broken, "native.example");
    const nativeFile = broken.manager.getSessionFile();
    await close(broken);
    const nativeRestored = await open(SessionManager.open(nativeFile), null, true);
    assert.equal(nativeRestored.session.model.provider, "openai");
    await send(nativeRestored, "native.example");
    await close(nativeRestored);
    // Use a fresh pm selection for the next removal scenario.
    await writeProviderConfigAtomic(configPath, config);
    const reset = await open(SessionManager.open(file), unique.id);
    await reset.session.setModel(reset.runtime.getModel("pm", unique.id));
    await send(reset, "b.example");
    await close(reset);
  }
  const entries = manager.getEntries().filter((e) => e.type === "custom" && e.customType === "provider-manager.selection");
  assert.ok(entries.length > 1);
  for (const e of entries) assert.deepEqual(Object.keys(e.data).sort(), ["groupId", "version"]);
});
