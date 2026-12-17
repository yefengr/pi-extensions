import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { resolveRoutes } from "../src/groups.ts";
import { createManagedProvider, validateProviderConfig, writeProviderConfigAtomic } from "../src/storage.ts";

import { credentialId } from "../src/types.ts";
const sdk = process.env.PROVIDER_MANAGER_PI_SDK ?? "@earendil-works/pi-coding-agent";
const extension = new URL("../index.ts", import.meta.url).pathname;
const codexProvider = "openai-codex";
const oauthRoute = (modelId, accountId) => ({ kind: "native-oauth", provider: codexProvider, modelId, accountId });
const apiRoute = (model, line) => ({ provider: model.provider, modelId: model.id, providerId: line.id });
const group = (name, ...routes) => ({ id: randomUUID(), name, routes });

function fixtureLine(provider = "openai") {
  return createManagedProvider({ provider, name: "Test Key Line", baseUrl: "https://api-key.example/v1", apiKey: "fixture-key" });
}

test("Codex account routes accept only native Codex identity and coexist with API routes", () => {
  const codex = { provider: codexProvider, id: "fixture-codex", api: "openai-codex-responses" };
  const openai = { provider: "openai", id: "fixture-api", api: "openai-responses" };
  const line = fixtureLine();
  const account = { id: randomUUID(), name: "Fixture Codex" };
  const native = oauthRoute(codex.id, account.id);
  const api = apiRoute(openai, line);
  const mixed = group("Mixed", native, api);
  const config = { version: 4, providers: [line], codexAccounts: [account], groups: [mixed], activeGroupId: mixed.id };
  assert.equal(validateProviderConfig(config), config);
  assert.deepEqual(resolveRoutes(mixed, config, [openai, codex]), [{ route: native, model: codex }, { route: api, model: openai, supplier: line }]);
  for (const extra of [{ providerId: line.id }, { baseUrl: "https://bad.example" }, { apiKey: "fake" }, { headers: {} }, { extra: true },
    { provider: "openai" }, { modelId: "" }, { kind: "unknown", providerId: line.id }]) {
    assert.throws(() => validateProviderConfig({ ...config, groups: [{ ...mixed, routes: [{ ...native, ...extra }] }] }), /路由/);
  }
  assert.throws(() => validateProviderConfig({ ...config, groups: [{ ...mixed, routes: [native, native] }] }), /重复/);
  assert.throws(() => resolveRoutes(mixed, config, [openai, { ...codex, api: "openai-responses" }]), /API 不支持/);
  const legacy = fixtureLine(codexProvider);
  assert.throws(() => resolveRoutes({ ...mixed, routes: [apiRoute(codex, legacy)] }, { ...config, providers: [legacy] }, [codex]), /API 不支持/);
  const same = group("Same model via API", { ...api, modelId: codex.id });
  assert.doesNotThrow(() => validateProviderConfig({ ...config, groups: [mixed, same] }));
  assert.throws(() => validateProviderConfig({ ...config, groups: [{ ...mixed, routes: [native, ...same.routes] }] }), /重复配置同一模型 ID/);
});

test("Pi routes mixed groups through native Codex without exposing OAuth to managed lines", { skip: !sdk, timeout: 20000 }, async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "provider-manager-oauth-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(async () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(root, { recursive: true, force: true });
  });
  t.mock.method(process, "cwd", () => root);
  const fakeAccount = "fixture-account";
  const jwtBody = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: fakeAccount } })).toString("base64url");
  const access = `e30.${jwtBody}.fixture`;
  const calls = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    calls.push({ url: url.href, auth: request.headers.get("authorization"), account: request.headers.get("chatgpt-account-id") });
    return new Response(JSON.stringify({ error: { message: "fixture stops after observing request" } }), {
      status: 400, headers: { "Content-Type": "application/json" },
    });
  });
  const { createAgentSession, createAgentSessionServices, SettingsManager, SessionManager, ModelRuntime, initTheme } = await import(sdk);
  initTheme("dark");
  const authPath = path.join(root, "auth.json");
  const configPath = path.join(root, "provider-manager.json");
  const modelsPath = path.join(root, "models.json");
  const nativeModels = '{"providers":{}}\n';
  const account = { id: randomUUID(), name: "Fixture Codex" };
  const secondAccount = { id: randomUUID(), name: "Second Codex" };
  const writeAuth = async (patch) => writeFile(authPath, JSON.stringify({ ...JSON.parse(await readFile(authPath)), ...patch }), { mode: 0o600 });
  const writeLogin = () => writeAuth({
    [credentialId(account.id)]: { type: "oauth", accountId: fakeAccount, access, refresh: "fixture-refresh", expires: Date.now() + 24 * 60 * 60 * 1000 },
  });
  await writeFile(modelsPath, nativeModels);
  const modelRuntime = await ModelRuntime.create({ modelsPath, authPath, allowModelNetwork: false });
  const byId = new Map(modelRuntime.getModels(codexProvider).map((model) => [model.id, model]));
  const openai = modelRuntime.getModels("openai").find((model) => model.api === "openai-responses" && byId.has(model.id));
  assert.ok(openai, "the smoke test needs a physical model ID from both providers");
  const codex = byId.get(openai.id);
  const otherModel = modelRuntime.getModels("openai").find((model) => model.api === "openai-responses" && model.id !== openai.id);
  assert.ok(otherModel);
  const line = { ...fixtureLine(), name: "Test Key Line https://api-key.example/v1 fixture-key" };
  const keySlot = credentialId(line.id);
  const setKey = (key) => writeAuth({ [keySlot]: { type: "api_key", key } });
  await setKey("fixture-key");
  const native = oauthRoute(codex.id, account.id);
  const api = apiRoute(openai, line);
  const other = apiRoute(otherModel, line);
  const mixed = { ...group("Mixed", native, other), imageAccountId: account.id };
  const apiOnly = group("API only", api);
  const incomplete = group("Missing selected", other);
  const config = { version: 4, providers: [line], codexAccounts: [account, secondAccount], groups: [mixed, apiOnly, incomplete], activeGroupId: mixed.id };
  await writeProviderConfigAtomic(configPath, config);
  const settingsManager = SettingsManager.inMemory({ transport: "sse", retry: { enabled: false, provider: { maxRetries: 0 } } });
  const { resourceLoader, diagnostics } = await createAgentSessionServices({ cwd: root, agentDir: root, modelRuntime,
    settingsManager, resourceLoaderOptions: { additionalExtensionPaths: [extension] } });
  assert.deepEqual(diagnostics, []);
  const pmCodex = modelRuntime.getModel("pm", codex.id);
  const pmOther = modelRuntime.getModel("pm", otherModel.id);
  assert.ok(pmCodex && pmOther, "mixed group loads before login");
  assert.equal(modelRuntime.getModel("pm", `codex/${codex.id}`), undefined);
  assert.equal(pmCodex.name, codex.name);
  const { session, extensionsResult } = await createAgentSession({ cwd: root, agentDir: root, modelRuntime,
    settingsManager, resourceLoader, sessionManager: SessionManager.inMemory(root), model: pmCodex, noTools: "all" });
  t.after(() => session.dispose());
  assert.deepEqual(extensionsResult.errors, []);
  const errors = [];
  const notices = [];
  const statuses = [];
  const screens = [];
  let waitForFeedback;
  const theme = { fg: (_color, text) => text, bold: (text) => text };
  const enter = "\r", esc = "\x1b", down = "\x1b[B";
  const navigation = { "tui.select.up": "\x1b[A", "tui.select.down": down, "tui.select.confirm": enter, "tui.select.cancel": esc };
  function custom(factory) {
    return new Promise((resolve, reject) => {
      const next = screens.shift();
      let component;
      try {
        assert.ok(next, "unexpected TUI screen");
        component = factory({ terminal: { rows: 30 }, requestRender() {
          if (!component) return;
          const rendered = component.render(120).join("\n");
          if (waitForFeedback?.test(rendered)) {
            waitForFeedback = undefined;
            queueMicrotask(() => component.handleInput(esc));
          } else if (/请返回重新选择|已被其他会话|保存失败/.test(rendered)) {
            reject(new Error(rendered));
          }
        } }, theme, { matches: (key, binding) => navigation[binding] === key }, resolve);
        Promise.resolve(next(component)).catch(reject);
      } catch (error) { reject(error); }
    });
  }
  const screen = (title, ...input) => (component) => {
    assert.match(component.render(120)[0], title);
    for (const key of input) component.handleInput(key);
  };
  let groupChoice = "Missing selected";
  let approve = false;
  let duringConfirm;
  const confirms = [];
  await session.bindExtensions({ mode: "tui", onError: (event) => errors.push(event.error), uiContext: {
    notify: (message, level) => (level === "error" ? errors : notices).push(message),
    theme, custom, setStatus: (_key, text) => statuses.push(text),
    select: async (_title, choices) => choices.find((choice) => choice.includes(groupChoice)),
    confirm: async (title, message) => {
      confirms.push({ title, message });
      await duringConfirm?.();
      return approve;
    },
  } });
  assert.deepEqual(errors, []);
  assert.match(statuses.at(-1), /Fixture Codex/);
  assert.ok(!modelRuntime.getAvailableSnapshot().some(({ provider }) => provider === codexProvider));
  const physical = modelRuntime.getRegisteredProviderIds().filter((id) => id.startsWith("pm-line-"));
  assert.equal(physical.length, 2);
  assert.deepEqual(physical.flatMap((id) => modelRuntime.getProvider(id).getModels().map(({ api }) => api)).sort(),
    ["openai-codex-responses", "openai-responses"]);
  const physicalCodex = physical.find((id) => modelRuntime.getProvider(id).getModels().some((model) => model.api === codex.api));
  assert.ok(physicalCodex);
  async function noSend(message) {
    await session.prompt("must not send");
    assert.deepEqual(calls.splice(0), []);
    assert.match(session.messages.at(-1).errorMessage, message);
  }
  async function send(expected, provider, api) {
    await session.prompt("local fixture");
    const response = session.messages.at(-1);
    assert.deepEqual(calls.splice(0), [expected], response.errorMessage);
    if (typeof provider === "string") assert.equal(response.provider, provider);
    else assert.match(response.provider, provider);
    assert.equal(response.api, api);
  }
  await noSend(/未授权/);
  await session.prompt("/provider");
  assert.match(errors.pop(), /目标组未配置当前模型/);
  assert.equal(JSON.parse(await readFile(configPath)).activeGroupId, mixed.id);
  await session.setModel(pmOther);
  const keyRequest = { url: "https://api-key.example/v1/responses", auth: "Bearer fixture-key", account: null };
  await send(keyRequest, /^pm-line-/, "openai-responses");
  await session.setModel(pmCodex);
  const activeIdentity = () => assert.deepEqual([session.model.provider, session.model.id], ["pm", codex.id]);
  const savedConfig = async () => JSON.parse(await readFile(configPath));
  await writeLogin();
  await modelRuntime.refresh({ allowNetwork: false });
  const nativeRequest = { url: "https://chatgpt.com/backend-api/codex/responses", auth: `Bearer ${access}`, account: fakeAccount };
  await send(nativeRequest, physicalCodex, "openai-codex-responses");
  activeIdentity();

  groupChoice = "API only";
  const beforeSwitch = await readFile(configPath, "utf8");
  await session.prompt("/provider");
  const preview = confirms.at(-1);
  assert.match(preview.title, /更换模型渠道/);
  assert.ok(preview.message.startsWith(`pm/${codex.id}：Codex 订阅 · Fixture Codex → API Key`));
  assert.match(preview.message, /Test Key Line/);
  assert.doesNotMatch(preview.message, /https?:|fixture-key/);
  assert.equal(await readFile(configPath, "utf8"), beforeSwitch);
  await send(nativeRequest, physicalCodex, "openai-codex-responses");

  approve = true;
  duringConfirm = () => setKey("concurrent-key");
  await session.prompt("/provider");
  duringConfirm = undefined;
  assert.match(errors.pop(), /切换预览已失效.*重新选择/);
  assert.deepEqual(await savedConfig(), config);
  await setKey("fixture-key");
  await session.prompt("/provider");
  assert.deepEqual(errors, []);
  assert.equal((await savedConfig()).activeGroupId, mixed.id);
  activeIdentity();
  assert.match(statuses.at(-1), /API Key · Test Key Line/);
  await send(keyRequest, /^pm-line-/, "openai-responses");
  await setKey("concurrent-key");
  await writeProviderConfigAtomic(configPath, { ...config, activeGroupId: apiOnly.id });
  await noSend(/被其他会话修改/);
  await setKey("fixture-key");
  await writeProviderConfigAtomic(configPath, config);
  await send(keyRequest, /^pm-line-/, "openai-responses");
  await writeProviderConfigAtomic(configPath, { ...config, activeGroupId: apiOnly.id });
  groupChoice = "Mixed";
  await session.prompt("/provider");
  assert.match(confirms.at(-1).message, /API Key .*Test Key Line.*→ Codex 订阅/);
  assert.deepEqual(errors, []);
  activeIdentity();
  await send(nativeRequest, physicalCodex, "openai-codex-responses");

  const beforeRemoval = await readFile(configPath, "utf8");
  screens.push(screen(/管理分组/, enter), screen(/编辑分组/, enter), (component) => {
    assert.match(component.render(120).join("\n"), /从分组移除此模型/);
    waitForFeedback = /这个模型正在使用/;
    component.handleInput(down);
    component.handleInput(down);
    component.handleInput(enter);
  }, screen(/编辑分组/, esc), screen(/管理分组/, esc));
  await session.prompt("/provider group");
  assert.equal(waitForFeedback, undefined);
  assert.equal(screens.length, 0);
  assert.deepEqual(errors, []);
  assert.equal(await readFile(configPath, "utf8"), beforeRemoval);

  const singleModel = { ...config, groups: [{ ...mixed, routes: [native] }, apiOnly, incomplete] };
  await writeProviderConfigAtomic(configPath, singleModel);
  screens.push(screen(/管理分组/, enter), screen(/编辑分组/, enter), (component) => {
    const rendered = component.render(120).join("\n");
    assert.match(rendered, /Codex 订阅.*Fixture Codex.*当前线路/);
    assert.match(rendered, /API · Test Key Line/);
    assert.doesNotMatch(rendered, /从分组移除此模型|新建线路|添加供应商/);
    component.handleInput(esc);
  }, screen(/编辑分组/, esc), screen(/管理分组/, esc));
  await session.prompt("/provider group");
  assert.equal(screens.length, 0);
  assert.deepEqual(errors, []);
  assert.deepEqual(await savedConfig(), singleModel);

  await writeProviderConfigAtomic(configPath, { ...config, groups: [apiOnly, incomplete], activeGroupId: incomplete.id });
  await noSend(/当前分组未配置/);
  await writeProviderConfigAtomic(configPath, { ...config, activeGroupId: apiOnly.id });
  await send(nativeRequest, physicalCodex, "openai-codex-responses");
  await writeFile(configPath, JSON.stringify({ ...config, groups: [{ ...mixed, routes: [{ ...native, apiKey: "forbidden" }, other] }, apiOnly, incomplete] }));
  await noSend(/不能包含线路或覆盖字段/);
  await writeProviderConfigAtomic(configPath, config);

  await writeFile(modelsPath, JSON.stringify({ providers: { [codexProvider]: { baseUrl: "https://not-openai.example/backend-api" } } }));
  await modelRuntime.refresh({ allowNetwork: false });
  assert.match(modelRuntime.getModel(codexProvider, codex.id).baseUrl, /not-openai/);
  await noSend(/配置被覆盖/);
  await writeFile(modelsPath, JSON.stringify({ providers: { [codexProvider]: { apiKey: "forbidden-fallback" } } }));
  await modelRuntime.refresh({ allowNetwork: false });
  assert.ok(modelRuntime.getProvider(codexProvider).auth.apiKey);
  await noSend(/配置被覆盖/);
  await writeFile(modelsPath, nativeModels);
  await modelRuntime.refresh({ allowNetwork: false });
  const bridge = modelRuntime.getRegisteredNativeProvider(codexProvider);
  modelRuntime.registerProvider(codexProvider, { name: "Replacement" });
  await noSend(/配置被覆盖/);
  modelRuntime.unregisterProvider(codexProvider);
  modelRuntime.registerNativeProvider(bridge);
  await modelRuntime.logout(credentialId(account.id));
  await modelRuntime.refresh({ allowNetwork: false });
  await noSend(/未授权/);
  assert.ok(modelRuntime.getModel(codexProvider, codex.id), "native entry remains available in the catalog");

  screens.push(
    screen(/管理分组/, down, down, down, down, enter),
    screen(/选择要复制的分组/, enter),
    screen(/复制分组/, enter),
    screen(/编辑分组/, enter),
    screen(/选择模型线路/, down, enter),
    (component) => {
      assert.match(component.render(120).join("\n"), /Test Key Line/);
      component.handleInput(down);
      component.handleInput(down);
      component.handleInput(enter);
    },
    (component) => {
      component.handleInput(`\x1b[200~${codex.id}\x1b[201~`);
      const rendered = component.render(120).join("\n");
      // Exact ID is not offered from any provider; variants can still match the search.
      assert.ok(!rendered.split("\n").slice(4).some((row) => row.trim().split(/\s+/).includes(codex.id)));
      component.handleInput(esc);
    },
    screen(/编辑分组/, esc),
    screen(/管理分组/, esc),
  );
  await session.prompt("/provider group");
  assert.deepEqual(errors, []);
  assert.equal(screens.length, 0);
  assert.deepEqual(calls, []);
  const saved = await savedConfig();
  assert.deepEqual(saved.providers, config.providers);
  assert.deepEqual(saved.groups.slice(0, 3), config.groups);
  const copied = saved.groups[3];
  assert.equal(copied.name, "Mixed 副本");
  assert.equal(copied.imageAccountId, mixed.imageAccountId);
  assert.deepEqual(copied.routes, [api, other]);
  assert.ok(!JSON.stringify(saved).includes("fixture-refresh"));

  const replacement = { ...fixtureLine(), name: "Concurrent line", baseUrl: "https://concurrent.example/v1" };
  const updatedCopy = { ...copied, routes: [apiRoute(openai, replacement), other] };
  const concurrent = { ...saved, providers: [...saved.providers, replacement], groups: [...config.groups, updatedCopy] };
  const editCopied = () => [screen(/管理分组/, down, down, down, enter), screen(/编辑分组/, enter)];
  const up = "\x1b[A";
  screens.push(...editCopied(), async (component) => {
    assert.match(component.render(120).join("\n"), /Codex 订阅/);
    await writeProviderConfigAtomic(configPath, concurrent);
    waitForFeedback = /模型线路已被其他会话修改/;
    component.handleInput(up);
    component.handleInput(enter);
  }, screen(/模型 Codex 账号/, enter), screen(/选择模型线路/, esc), screen(/编辑分组/, esc), screen(/管理分组/, esc));
  await session.prompt("/provider group");
  assert.equal(waitForFeedback, undefined);
  assert.equal(screens.length, 0);
  assert.deepEqual(errors, []);
  assert.deepEqual(await savedConfig(), concurrent);

  screens.push(...editCopied(), screen(/选择模型线路/, up, up, enter), screen(/模型 Codex 账号/, down, enter),
    screen(/编辑分组/, esc), screen(/管理分组/, esc));
  await session.prompt("/provider group");
  assert.equal(screens.length, 0);
  assert.deepEqual(errors, []);
  assert.deepEqual((await savedConfig()).groups[3], { ...updatedCopy, routes: [oauthRoute(codex.id, secondAccount.id), other] });

  // 模型账号选择取消不保存，订阅线路也不修改生图绑定。
  const chooseSubscription = () => [screen(/管理分组/, down, enter), screen(/编辑分组/, enter), screen(/选择模型线路/, up, enter)];
  const beforeBinding = await readFile(configPath, "utf8");
  screens.push(...chooseSubscription(), screen(/模型 Codex 账号/, esc), screen(/选择模型线路/, esc), screen(/编辑分组/, esc), screen(/管理分组/, esc));
  await session.prompt("/provider group");
  assert.equal(await readFile(configPath, "utf8"), beforeBinding);
  screens.push(...chooseSubscription(), screen(/模型 Codex 账号/, enter), screen(/编辑分组/, esc), screen(/管理分组/, esc));
  await session.prompt("/provider group");
  assert.deepEqual((await savedConfig()).groups[1], { ...apiOnly, routes: [native] });

  const chooseImage = () => [screen(/管理分组/, enter), screen(/编辑分组/, down, down, down, enter)];
  screens.push(...chooseImage(), screen(/分组生图账号/, down, enter), screen(/编辑分组/, esc), screen(/管理分组/, esc));
  await session.prompt("/provider group");
  assert.deepEqual((await savedConfig()).groups[0], { ...mixed, imageAccountId: secondAccount.id });
  screens.push(...chooseImage(), screen(/分组生图账号/, down, enter), screen(/编辑分组/, esc), screen(/管理分组/, esc));
  await session.prompt("/provider group");
  assert.deepEqual((await savedConfig()).groups[0], { id: mixed.id, name: mixed.name, routes: mixed.routes });
  assert.deepEqual(errors, []);
  assert.equal(screens.length, 0);
  assert.deepEqual(calls, []);
});
