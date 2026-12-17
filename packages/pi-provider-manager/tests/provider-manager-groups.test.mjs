import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { resolveRoutes } from "../src/groups.ts";
import { createEmptyProviderConfig, createManagedProvider, validateProviderConfig } from "../src/storage.ts";

const model = { provider: "openai", id: "test/model", api: "openai-responses", compat: { supportsMidConvoEffort: false } };
const line = createManagedProvider({ name: "Test", provider: "openai", baseUrl: "https://test.example" });
const route = { provider: model.provider, modelId: model.id, providerId: line.id };
const group = { id: randomUUID(), name: "A", routes: [route] };
const base = { ...createEmptyProviderConfig(), providers: [line], groups: [group], activeGroupId: group.id };

test("routing checks native identities and rejects incompatible authentication", () => {
  assert.deepEqual(resolveRoutes(group, base, [model]), [{ route, model, supplier: line }]);
  assert.throws(() => resolveRoutes(group, base, []), /不存在/);
  assert.throws(() => resolveRoutes(group, { ...base, providers: [{ ...line, auth: "x-api-key" }] }, [model]), /认证方式/);
});

test("a physical model ID is exact and unique only within its group", () => {
  const alternate = createManagedProvider({ name: "Alternate", provider: "another", baseUrl: "https://another.example" });
  const other = { ...route, provider: alternate.provider, providerId: alternate.id };
  const first = { ...group, routes: [route, { ...route, modelId: route.modelId.toUpperCase() }, { ...route, modelId: `${route.modelId} ` }] };
  const second = { id: randomUUID(), name: "B", routes: [other] };
  const config = { ...base, providers: [line, alternate], groups: [first, second] };
  assert.equal(validateProviderConfig(config), config);
  assert.throws(() => validateProviderConfig({ ...config, groups: [{ ...first, routes: [route, other] }, second] }), /重复配置同一模型 ID/);
  const otherModel = { ...model, provider: alternate.provider };
  assert.deepEqual(resolveRoutes(second, config, [model, otherModel]), [{ route: other, model: otherModel, supplier: alternate }]);
});

test("a group may bind Codex only for images; a Codex chat route requires a known account", () => {
  const account = { id: randomUUID(), name: "Images" };
  const imageGroup = { ...group, imageAccountId: account.id };
  const codex = { kind: "native-oauth", provider: "openai-codex", modelId: "codex-chat" };
  const config = { ...base, codexAccounts: [account], groups: [imageGroup] };
  assert.equal(validateProviderConfig(config), config);
  assert.throws(() => validateProviderConfig({ ...config, codexAccounts: [] }), /账号不存在/);
  assert.throws(() => validateProviderConfig({ ...config, groups: [{ ...imageGroup, routes: [codex] }] }), /订阅路由引用的 Codex 账号不存在/);
  assert.throws(() => validateProviderConfig({ ...config, groups: [{ ...group, routes: [{ ...codex, accountId: line.id }] }] }), /账号不存在/);
  const chatOnly = { ...config, groups: [{ ...group, routes: [{ ...codex, accountId: account.id }] }] };
  assert.equal(validateProviderConfig(chatOnly), chatOnly);
  assert.throws(() => validateProviderConfig({ ...config, groups: [{ ...group, routes: [{ ...route, accountId: account.id }] }] }), /路由无效/);
  assert.throws(() => validateProviderConfig({ ...base, codexAccounts: [{ ...account, id: line.id }] }), /UUID 重复/);
  assert.throws(() => validateProviderConfig({ ...base, codexAccounts: [{ ...account, access: "fixture" }] }), /账号配置无效/);
});
