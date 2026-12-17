import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { registerProviderCommand } from "../src/command.ts";
import { stripJsonComments } from "../src/jsonc.ts";
import { loadModelsJsonSnapshot } from "../src/models.ts";
import {
  createEmptyProviderConfig, createManagedProvider, isInsecureRemoteUrl,
  loadProviderConfig, validateProviderConfig, withProviderConfigLock, writeProviderConfigAtomic,
} from "../src/storage.ts";

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), "provider-manager-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const line = (name, provider = "openai") => createManagedProvider({
  name, provider, baseUrl: "https://gateway.example/v1/",
});

test("JSONC preserves URLs and quoted comment delimiters", () => {
  const source = '{\n // provider comment\n "url": "https://example.com/v1//path", "key": "a/*b*/c" /* inline */\n}';
  assert.deepEqual(JSON.parse(stripJsonComments(source)), { url: "https://example.com/v1//path", key: "a/*b*/c" });
});

test("provider config round trips atomically with private permissions", async (t) => {
  const root = await fixture(t);
  const configPath = path.join(root, "nested", "provider-manager.json");
  const provider = line("Gateway A");
  const config = { ...createEmptyProviderConfig(), providers: [provider] };
  await writeProviderConfigAtomic(configPath, config);
  assert.deepEqual(await loadProviderConfig(configPath), config);
  assert.equal(provider.baseUrl, "https://gateway.example/v1");
  assert.ok(!Object.hasOwn(provider, "apiKey"));
  assert.equal((await stat(configPath)).mode & 0o777, 0o600);
});

test("invalid and older configs are rejected without repairing or rewriting them", async (t) => {
  const configPath = path.join(await fixture(t), "provider-manager.json");
  const legacyGroup = { id: line("Fixture").id, name: "Fixture", routes: [], codexAccountId: line("Account").id };
  for (const content of ['{ invalid', '{"version":1,"providers":[],"lastUsed":{}}', '{"version":1,"providers":[]}', '{"version":2,"providers":[]}',
    '{"version":3,"providers":[],"codexAccounts":[]}', JSON.stringify({ ...createEmptyProviderConfig(), groups: [legacyGroup] })]) {
    await writeFile(configPath, content);
    await assert.rejects(loadProviderConfig(configPath));
    assert.equal(await readFile(configPath, "utf8"), content);
  }
});

test("models.json inspection does not repair invalid native configuration", async (t) => {
  const modelsPath = path.join(await fixture(t), "models.json");
  assert.deepEqual((await loadModelsJsonSnapshot(modelsPath)).document, { providers: {} });
  for (const content of ['{"providers": {"openai": null}}', '{invalid']) {
    await writeFile(modelsPath, content);
    await assert.rejects(loadModelsJsonSnapshot(modelsPath), /models\.json/);
    assert.equal(await readFile(modelsPath, "utf8"), content);
  }
});

test("line validation permits API provider IDs but does not allow credentials in the configuration", () => {
  const candidate = line("Gateway", "zai-coding-cn");
  const config = createEmptyProviderConfig();
  assert.deepEqual(validateProviderConfig({ ...config, providers: [candidate] }).providers, [candidate]);
  assert.throws(() => line("Gateway", "openai/test"), /类型无效/);
  assert.throws(() => validateProviderConfig({ ...config, providers: [{ ...candidate, apiKey: "fixture" }] }), /Key/);
  assert.throws(() => validateProviderConfig({ ...config, providers: [{ ...candidate, provider: "openai-codex" }] }), /类型无效/);
  assert.throws(() => validateProviderConfig({ ...config, providers: [{ ...candidate, auth: "oauth" }] }), /认证方式/);
  assert.throws(() => validateProviderConfig({ ...config, providers: [{ ...candidate, quotaTemplate: "custom" }] }), /额度模板无效/);
  assert.equal(isInsecureRemoteUrl("http://localhost/v1"), false);
  assert.equal(isInsecureRemoteUrl("http://gateway.example/v1"), true);
});

test("cross-process lock serializes updates while configuration roots are independent", async (t) => {
  const root = await fixture(t);
  const host = path.join(root, "provider-manager.json");
  const pix = path.join(root, "pix", "provider-manager.json");
  await mkdir(path.dirname(pix));
  async function add(configPath, name) {
    await withProviderConfigLock(configPath, async () => {
      const config = await loadProviderConfig(configPath);
      config.providers.push(line(name));
      await writeProviderConfigAtomic(configPath, config);
    });
  }
  await Promise.all([add(host, "A"), add(host, "B"), add(pix, "Pix")]);
  assert.deepEqual((await loadProviderConfig(host)).providers.map((entry) => entry.name).sort(), ["A", "B"]);
  assert.deepEqual((await loadProviderConfig(pix)).providers.map((entry) => entry.name), ["Pix"]);
});

test("provider command exposes management subcommand completions", () => {
  registerProviderCommand({ registerCommand(name, command) {
    assert.equal(name, "provider");
    assert.deepEqual(command.getArgumentCompletions("").map(({ value }) => value), ["list", "group"]);
    assert.match(command.getArgumentCompletions("li")[0].label, /供应商.*Codex/);
    assert.match(command.getArgumentCompletions("g")[0].label, /默认组/);
    assert.equal(command.getArgumentCompletions("zzz"), null);
  } }, async () => {});
});
