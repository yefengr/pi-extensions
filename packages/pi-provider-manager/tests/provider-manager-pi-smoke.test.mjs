import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { zstdDecompressSync } from "node:zlib";
import { createManagedProvider, writeProviderConfigAtomic } from "../src/storage.ts";
import { credentialId, literalApiKey } from "../src/types.ts";

const sdk = process.env.PROVIDER_MANAGER_PI_SDK ?? "@earendil-works/pi-coding-agent";
const subagentsExtension = process.env.PROVIDER_MANAGER_SUBAGENTS_EXTENSION;
const extension = new URL("../index.ts", import.meta.url).pathname;

test("Pi resolves pm before CLI selection and switches a stable model without projecting models.json", { skip: !sdk, timeout: 20000 }, async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "provider-manager-pi-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls = [];
  let responsesStatus = 502;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    assert.ok(["a.example", "b.example", "chatgpt.com"].includes(url.host), `unexpected network destination: ${url.host}`);
    const key = request.headers.get("authorization") ?? request.headers.get("x-api-key");
    const { model } = request.headers.get("content-encoding") === "zstd"
      ? JSON.parse(zstdDecompressSync(Buffer.from(await request.arrayBuffer())).toString("utf8"))
      : await request.json();
    calls.push([url.host, key, model, url.pathname]);
    if (url.pathname === "/v1/chat/completions") {
      const chunk = (delta, finish_reason) => JSON.stringify({
        id: "fixture", model, choices: [{ index: 0, delta, finish_reason }],
      });
      return new Response(`data: ${chunk({ content: "fixture answer" }, null)}\n\ndata: ${chunk({}, "stop")}\n\ndata: [DONE]\n\n`, {
        headers: { "Content-Type": "text/event-stream" },
      });
    }
    const responses = url.pathname === "/v1/responses";
    const message = responses && responsesStatus === 502
      ? `Upstream service temporarily unavailable (credential: ${key})` : "fixture stops after observing request";
    return new Response(JSON.stringify({ error: { message } }), {
      status: responses ? responsesStatus : 400, headers: { "Content-Type": "application/json" },
    });
  });
  t.mock.method(process, "cwd", () => root);
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  });
  const { createAgentSession, createAgentSessionServices, SettingsManager, SessionManager, ModelRuntime } = await import(sdk);
  const modelsPath = path.join(root, "models.json");
  const configPath = path.join(root, "provider-manager.json");
  const nativeModels = '{\n  "providers": {} // keep exact bytes\n}\n';
  await writeFile(modelsPath, nativeModels);
  const a = createManagedProvider({ name: "A", provider: "openai", baseUrl: "https://a.example/v1", apiKey: "test-a" });
  const b = createManagedProvider({ name: "B", provider: "openai", baseUrl: "https://b.example/v1", apiKey: "$test-b" });
  const authPath = path.join(root, "auth.json");
  const jwt = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" } })).toString("base64url");
  const access = `e30.${jwt}.fixture`;
  const codex = { id: randomUUID(), name: "Test Codex" };
  const modelRuntime = await ModelRuntime.create({ modelsPath, authPath, allowModelNetwork: false });
  const codexIds = new Set(modelRuntime.getModels("openai-codex").map((model) => model.id));
  const openai = modelRuntime.getModels("openai").filter((model) => model.api === "openai-responses");
  const sharedModel = openai.find((model) => codexIds.has(model.id));
  assert.ok(sharedModel, "one model ID must be available via both channels");
  const native = [sharedModel, openai.find((model) => model.id !== sharedModel.id)];
  assert.ok(native[1]);
  const anthropic = modelRuntime.getModels("anthropic").find((model) => model.api === "anthropic-messages");
  const completions = modelRuntime.getModels("deepseek").find((model) => model.api === "openai-completions");
  assert.ok(anthropic && completions);
  const claudeLine = createManagedProvider({ name: "Claude", provider: "anthropic", baseUrl: "https://a.example", apiKey: "test-claude" });
  const dsLine = createManagedProvider({ name: "DeepSeek", provider: "deepseek", baseUrl: "https://b.example/v1", apiKey: "test-ds" });
  await writeFile(authPath, JSON.stringify({
    ...Object.fromEntries([[a, "test-a"], [b, "$test-b"], [claudeLine, "test-claude"], [dsLine, "test-ds"]]
      .map(([line, key]) => [credentialId(line.id), { type: "api_key", key: literalApiKey(key) }])),
    [credentialId(codex.id)]: { type: "oauth", accountId: "fixture-account", access, refresh: "fake-refresh", expires: Date.now() + 3600_000 },
  }), { mode: 0o600 });
  const route = (model, line) => ({ provider: model.provider, modelId: model.id, providerId: line.id });
  const daily = { id: randomUUID(), name: "Daily", routes: [route(native[0], a), route(native[1], b), route(anthropic, claudeLine), route(completions, dsLine)] };
  const backup = { id: randomUUID(), name: "Backup", routes: [route(native[0], b), route(native[1], b)] };
  const incomplete = { id: randomUUID(), name: "Incomplete", routes: [route(native[1], b)] };
  const subscription = { id: randomUUID(), name: "Subscription", imageAccountId: codex.id, routes: [
    { kind: "native-oauth", provider: "openai-codex", modelId: sharedModel.id, accountId: codex.id }, route(completions, dsLine),
  ] };
  const config = { version: 4, providers: [a, b, claudeLine, dsLine], codexAccounts: [codex], groups: [daily, backup, incomplete, subscription], activeGroupId: daily.id };
  await writeProviderConfigAtomic(configPath, config);
  const settings = { retry: { enabled: false, provider: { maxRetries: 0 } }, transport: "sse" };
  const settingsManager = SettingsManager.inMemory(settings);
  const additionalExtensionPaths = [extension];
  if (subagentsExtension) {
    // Children use their own SettingsManager, not the parent's in-memory settings.
    await writeFile(path.join(root, "settings.json"), JSON.stringify(settings));
    const extensionsDir = path.join(root, "extensions");
    const agentsDir = path.join(root, "agents");
    await mkdir(extensionsDir);
    await mkdir(agentsDir);
    await symlink(path.dirname(extension), path.join(extensionsDir, "provider-manager"));
    await writeFile(path.join(agentsDir, "group-probe.md"), `---\nmodel: pm/${native[0].id}\ntools: []\n---\nReply briefly.\n`);
    additionalExtensionPaths.splice(0, 1, subagentsExtension);
  }
  const { resourceLoader, diagnostics } = await createAgentSessionServices({ cwd: root, agentDir: root, modelRuntime,
    settingsManager, resourceLoaderOptions: { additionalExtensionPaths } });
  assert.deepEqual(diagnostics, []);
  const selected = native.map((model) => modelRuntime.getModel("pm", model.id));
  assert.ok(selected.every(Boolean), JSON.stringify(resourceLoader.getExtensions().errors));
  const sessionManager = subagentsExtension ? SessionManager.create(root, path.join(root, "sessions")) : SessionManager.inMemory(root);
  const { session, extensionsResult } = await createAgentSession({ cwd: root, agentDir: root, modelRuntime,
    settingsManager, resourceLoader, sessionManager, model: selected[0], noTools: "all",
  });
  t.after(async () => {
    try { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); }
    finally { session.dispose(); }
  });
  assert.deepEqual(extensionsResult.errors, []);
  const errors = [];
  let groupChoice = "Backup";
  await session.bindExtensions({ mode: "tui", onError: (event) => errors.push(event.error), uiContext: {
    notify: (message, level) => { if (level === "error") errors.push(message); },
    theme: { fg: (_color, text) => text }, setStatus() {},
    select: async (_title, choices) => choices.find((choice) => choice.includes(groupChoice)),
    confirm: async () => true,
  } });
  assert.deepEqual(errors, []);
  assert.ok(!modelRuntime.getAvailableSnapshot().some((model) => model.provider.startsWith("pm-line-")));
  async function send(expected) {
    await session.prompt("local fixture");
    assert.deepEqual(calls.splice(0), [expected], session.messages.at(-1)?.errorMessage);
  }
  const responsesPath = "/v1/responses";
  const toA = ["a.example", "Bearer test-a", native[0].id, responsesPath];
  const toB = ["b.example", "Bearer $test-b", native[0].id, responsesPath];
  function expectReadableError(response, model, group, line) {
    assert.equal(response.stopReason, "error");
    const message = response.errorMessage;
    assert.ok(message.includes(`pm/${model} · ${group} / ${line}`), message);
    assert.match(message, /\b502\b/);
    assert.match(message, /Upstream service temporarily unavailable/);
    assert.doesNotMatch(message, /pm-line-|test-a|\$test-b/);
    assert.match(response.provider, /^pm-line-/); // Only presentation changes.
  }
  await send(toA);
  expectReadableError(session.messages.at(-1), native[0].id, "Daily", "A");
  await session.setModel(selected[1]);
  await send(["b.example", "Bearer $test-b", native[1].id, responsesPath]);
  expectReadableError(session.messages.at(-1), native[1].id, "Daily", "B");
  await session.setModel(modelRuntime.getModel("pm", anthropic.id));
  await send(["a.example", "test-claude", anthropic.id, "/v1/messages"]);
  await session.setModel(modelRuntime.getModel("pm", completions.id));
  await send(["b.example", "Bearer test-ds", completions.id, "/v1/chat/completions"]);
  assert.equal(session.messages.at(-1).stopReason, "stop");
  assert.equal(session.messages.at(-1).content.find((block) => block.type === "text")?.text, "fixture answer");
  await session.setModel(selected[0]);
  await session.prompt("/provider");
  assert.deepEqual(errors, []);
  assert.deepEqual([session.model.provider, session.model.id], ["pm", native[0].id]);
  await send(toB);
  expectReadableError(session.messages.at(-1), native[0].id, "Backup", "B");
  await session.setModel(selected[1]);
  await send(["b.example", "Bearer $test-b", native[1].id, responsesPath]);
  expectReadableError(session.messages.at(-1), native[1].id, "Backup", "B"); // Same physical line in both groups.
  await session.setModel(selected[0]);

  groupChoice = "Incomplete";
  await session.prompt("/provider");
  assert.match(errors.pop(), /未配置当前模型/);
  await writeProviderConfigAtomic(configPath, { ...config, groups: config.groups.map((group) => group.id === backup.id ? { ...group, routes: [group.routes[1]] } : group) });
  await session.prompt("must not send without a route");
  assert.deepEqual(calls, []);
  assert.match(session.messages.at(-1).errorMessage, /当前分组未配置/);
  await writeProviderConfigAtomic(configPath, config);
  await send(toB); // 恢复完全相同的共享绑定后可继续使用，会话选择仍是 Backup。
  groupChoice = "Daily";
  await session.prompt("/provider");
  assert.deepEqual(errors, []);
  await send(toA);
  assert.equal(await readFile(modelsPath, "utf8"), nativeModels);
  responsesStatus = 413;
  const overflow = await modelRuntime.streamSimple(selected[0], { messages: [{ role: "user", content: "overflow fixture", timestamp: Date.now() }] }, { maxRetries: 0 }).result();
  assert.deepEqual(calls.splice(0), [toA]);
  assert.equal(overflow.stopReason, "error");
  assert.match(overflow.errorMessage, /^413: pm\//); // Pi recognizes an otherwise bodyless 413 by its prefix.
  responsesStatus = 502;
  await t.test("fresh real subagents resolve their configured pm model and follow the active group", { skip: !subagentsExtension }, async () => {
    const service = globalThis[Symbol.for("@yefengr/pi-subagents:service")];
    assert.ok(service);
    async function spawn(expected, group, line) {
      // Use a normal parent turn to capture its structured system prompt after each switch.
      await send(expected);
      const assets = sessionManager.getSessionFile().replace(/\.jsonl$/, "");
      await mkdir(path.join(assets, "tasks"), { recursive: true });
      // 经服务直接启动时没有父模型工具轮；补发同一启动事件，让真实子代理组件接管并释放刷新计时器。
      const prompt = "local subagent fixture";
      await session.extensionRunner.emit({ type: "tool_execution_start", toolCallId: randomUUID(),
        toolName: "subagent", args: { subagent_type: "group-probe", prompt } });
      const id = service.spawn("group-probe", prompt, { foreground: true, maxTurns: 1, maxDurationSeconds: 8 });
      await service.waitForAll();
      const record = service.getRecord(id);
      assert.deepEqual(calls.splice(0), [expected], record?.error ?? "no child request");
      assert.ok(record.outputFile);
      const entries = (await readFile(record.outputFile, "utf8")).trim().split("\n").map((entry) => JSON.parse(entry));
      const response = entries.findLast((entry) => entry.type === "message" && entry.message.role === "assistant")?.message;
      assert.ok(response);
      if (line) expectReadableError(response, native[0].id, group, line);
      else {
        assert.match(response.provider, /^pm-line-/);
        assert.equal(response.api, "openai-codex-responses");
      }
    }
    await spawn(toA, "Daily", "A");
    groupChoice = "Backup";
    await session.prompt("/provider");
    await spawn(toB, "Backup", "B");
    groupChoice = "Subscription";
    await session.prompt("/provider");
    assert.deepEqual(errors, []);
    assert.deepEqual([session.model.provider, session.model.id], ["pm", sharedModel.id]);
    await spawn(["chatgpt.com", `Bearer ${access}`, sharedModel.id, "/backend-api/codex/responses"], "Subscription");
    groupChoice = "Backup";
    await session.prompt("/provider");
    assert.deepEqual(errors, []);
    await spawn(toB, "Backup", "B");
    assert.equal(await readFile(path.join(root, "agents", "group-probe.md"), "utf8"),
      `---\nmodel: pm/${sharedModel.id}\ntools: []\n---\nReply briefly.\n`);
    assert.equal(await readFile(modelsPath, "utf8"), nativeModels);
  });
});
