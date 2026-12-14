import { createHash } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import {
  getSupportedThinkingLevels, lazyStream, type Api, type AssistantMessage, type AssistantMessageEventStream,
  type Model, type Provider, type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CodexBridge, PMCredentials } from "./credentials.ts";
import {
  INTERNAL_PROVIDER_PREFIX, isNativeOAuthModel, resolveRoutes, safeRouteLabel,
  VIRTUAL_PROVIDER, type ResolvedApiKeyRoute, type ResolvedRoute,
} from "./groups.ts";
import { loadProviderConfig, normalizeBaseUrl, validateProviderConfig, withProviderConfigLock, writeProviderConfigAtomic } from "./storage.ts";
import { NATIVE_OAUTH_KIND, type NativeOAuthModelRoute, type ProviderManagerConfig } from "./types.ts";

const STATUS = "provider-manager.group";
const STALE = "分组线路已被其他会话修改。请用 /provider 重新应用分组，或重启 Pi。";
const CODEX_OFFICIAL_BASE_URL = "https://chatgpt.com/backend-api";
type Catalog = readonly Model<Api>[];
type Keys = Map<string, string | undefined>;
export type ApplyGroup = (ctx: ExtensionContext, mutate: (latest: ProviderManagerConfig) => void | Promise<void>) => Promise<ProviderManagerConfig>;

function sameKeys(a: Keys, b: Keys) {
  return a.size === b.size && [...a].every(([id, key]) => b.has(id) && b.get(id) === key);
}

function targetOf({ route, supplier, model }: ResolvedApiKeyRoute): Model<Api> {
  const digest = createHash("sha256").update(JSON.stringify([supplier.id, route.provider, route.modelId])).digest("hex");
  return { ...model, provider: `${INTERNAL_PROVIDER_PREFIX}${digest}`, baseUrl: normalizeBaseUrl(supplier.baseUrl), headers: undefined };
}

function physicalProvider(model: Model<Api>, apiKey: string, groupName: string, lineName: string,
  readKey: (signal?: AbortSignal) => Promise<string | undefined>): Provider {
  const secrets = new Set([apiKey, JSON.stringify(apiKey).slice(1, -1)]);
  const clean = (text: string) => {
    for (const secret of secrets) text = text.replaceAll(secret, "[已隐藏]");
    return stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, " ").trim();
  };
  const label = [model.id, groupName, lineName].map((value) => clean(value).replace(/[\t\n]+/g, " "));
  const route = `${VIRTUAL_PROVIDER}/${label[0]} · ${label[1]} / ${label[2]}`;
  function formatError(message: string): string {
    const details = message.replaceAll(model.provider, "").trim();
    const status = /^(?:API error \((\d{3})\):\s*|(\d{3})(?::\s*|\s+|$))/.exec(details);
    // 保留行首状态码，Pi 以此识别 413 并触发上下文压缩。
    const reason = clean(details.slice(status?.[0].length ?? 0));
    return `${status ? `${status[1] ?? status[2]}: ` : ""}${route}${reason ? ` · ${reason}` : ""}`;
  }
  function formatResult(message: AssistantMessage): AssistantMessage {
    return message.stopReason === "error" ? { ...message, errorMessage: formatError(message.errorMessage ?? "") } : message;
  }
  function labeledStream(start: () => AssistantMessageEventStream, signal?: AbortSignal) {
    return lazyStream(model, async () => {
      const source = start();
      return {
        async *[Symbol.asyncIterator]() {
          for await (const event of source) {
            yield event.type === "error" ? { ...event, error: formatResult(event.error) } : event;
          }
        },
        async result() { return formatResult(await source.result()); },
      };
    }, undefined, signal);
  }
  function checkedOptions<T extends Pick<SimpleStreamOptions, "apiKey" | "headers">>(target: Model<Api>, options?: T): T {
    if (target.provider !== model.provider || target.id !== model.id || target.api !== model.api
      || target.baseUrl !== model.baseUrl || options?.apiKey !== apiKey) {
      throw new Error("分组线路的地址、协议或密钥不一致，已阻止请求。请重新应用分组。");
    }
    // Pi 已经运行过请求头钩子；只让原生适配器从此线路的 Key 生成认证头。
    const headers = Object.fromEntries(Object.entries(options.headers ?? {}).filter(([key]) =>
      !["authorization", "x-api-key"].includes(key.toLowerCase())));
    return { ...options, headers };
  }
  function requireApi() {
    const native = getApiProvider(model.api);
    if (!native) throw new Error("分组线路的 API 不可用。");
    return native;
  }
  return {
    id: model.provider, name: "Provider Manager", baseUrl: model.baseUrl,
    getModels: () => [model], filterModels: () => [], filterAllModels: () => [],
    auth: { apiKey: { name: "Provider Manager", check: async () => ({ type: "api_key" }),
      async resolve({ credential, signal }) {
        if (credential || await readKey(signal) !== apiKey) throw new Error(STALE);
        return { auth: { apiKey }, source: "provider-manager" };
      },
    } },
    streamSimple: (target, transcript, options) => labeledStream(
      () => requireApi().streamSimple(target, transcript, checkedOptions(target, options)), options?.signal),
    stream: (target, transcript, options) => labeledStream(
      () => requireApi().stream(target, transcript, checkedOptions(target, options)), options?.signal),
  };
}

function nativeTarget(ctx: ExtensionContext, route: NativeOAuthModelRoute, bridge: CodexBridge | undefined): Model<Api> {
  const registry = ctx.modelRegistry;
  const model = registry.find(route.provider, route.modelId);
  if (!model || !isNativeOAuthModel(model) || !bridge?.isIntact(registry)
    || model.baseUrl !== CODEX_OFFICIAL_BASE_URL) {
    throw new Error("Codex 模型不可用或原生配置被覆盖，未发送请求。");
  }
  if (!registry.isUsingOAuth(model)) {
    throw new Error("此分组的 Codex 账号未授权。请用 /provider list 选择账号并重新授权。");
  }
  return model;
}

export function createGroupRuntime(pi: ExtensionAPI, configPath: string, credentials: PMCredentials, getBridge: () => CodexBridge | undefined) {
  const installed = new Map<string, ResolvedRoute>();
  let physicalIds = new Set<string>();
  let applied: ProviderManagerConfig | undefined;
  let selectedId: string | null = null;
  const groupOf = (config: ProviderManagerConfig) => config.groups?.find((group) => group.id === selectedId);
  let blockedReason: string | undefined = "会话分组尚未恢复，请用 /provider 重新应用。";
  let appliedBinding: string | undefined;
  let appliedKeys: Keys = new Map();
  const placeholders = new Set<string>();
  function fingerprint(value: ProviderManagerConfig) {
    const group = groupOf(value);
    const identity = group?.codexAccountId && credentials.codexIdentity(group.codexAccountId);
    return JSON.stringify([group?.codexAccountId, identity, group?.routes, group?.routes.map((route) => {
      if (route.kind === NATIVE_OAUTH_KIND) return null;
      const line = value.providers.find((line) => line.id === route.providerId);
      return line && [line.id, line.provider, normalizeBaseUrl(line.baseUrl), line.auth];
    })]);
  }
  async function keysFor(config: ProviderManagerConfig): Promise<Keys> {
    const ids = new Set(groupOf(config)?.routes.flatMap((route) => route.kind === NATIVE_OAUTH_KIND ? [] : [route.providerId]));
    return new Map(await Promise.all([...ids].map(async (id) => [id, await credentials.apiKey(id)] as const)));
  }
  async function currentConfig(binding = appliedBinding) {
    if (blockedReason) throw new Error(blockedReason);
    const config = await loadProviderConfig(configPath);
    if (blockedReason) throw new Error(blockedReason);
    if (binding !== appliedBinding || fingerprint(config) !== binding) throw new Error(STALE);
    return config;
  }
  async function accountForRequest() {
    if (blockedReason) return undefined;
    const config = await currentConfig();
    return groupOf(config)?.codexAccountId;
  }
  function block(reason = "会话分组恢复失败或恢复中，请用 /provider 重新应用。") { blockedReason = reason; }
  async function ensureSelection(ctx: ExtensionContext) {
    const last = ctx.sessionManager.getBranch().findLast((entry) => entry.type === "model_change");
    if (last?.type !== "model_change" || last.provider !== VIRTUAL_PROVIDER) return;
    // 入口仍在时 SDK 能正常恢复；此时选择原生模型可能是显式 CLI 覆盖，不应改回历史 pm。
    if (ctx.modelRegistry.find(VIRTUAL_PROVIDER, last.modelId)) return;
    const id = last.modelId;
    placeholders.add(id);
    pi.registerVirtualModel({ provider: VIRTUAL_PROVIDER, id, name: id,
      input: ["text"],
      route: async () => { throw new Error(blockedReason ?? `当前分组未配置 pm/${id}，请用 /provider 重新选择。`); },
    });
    await ctx.modelRegistry.refresh({ allowNetwork: false });
    const model = ctx.modelRegistry.find(VIRTUAL_PROVIDER, last.modelId);
    if (!model || !await pi.setModel(model)) throw new Error("无法恢复会话 pm 模型，请用 /provider 或 /model 重新选择。");
  }

  function install(config: ProviderManagerConfig, routes: ResolvedRoute[], keys: Keys) {
    const groupName = groupOf(config)?.name ?? "";
    const binding = fingerprint(config);
    const nextIds = new Set<string>();
    for (const entry of routes) {
      const id = entry.route.modelId;
      const supplier = "supplier" in entry ? entry.supplier : undefined;
      const physical = "supplier" in entry ? targetOf(entry) : undefined;
      const key = supplier ? keys.get(supplier.id) : undefined;
      if (physical && supplier && key) {
        pi.registerProvider(physicalProvider(physical, key, groupName, supplier.name, async (signal) => {
          await currentConfig(binding);
          return credentials.apiKey(supplier.id, signal);
        }));
        nextIds.add(physical.provider);
      }
      pi.registerVirtualModel({
        provider: VIRTUAL_PROVIDER, id,
        name: entry.route.kind === NATIVE_OAUTH_KIND ? `${entry.model.name}（Codex 订阅）` : entry.model.name,
        thinkingLevels: getSupportedThinkingLevels(entry.model),
        input: entry.model.input, contextWindow: entry.model.contextWindow, maxTokens: entry.model.maxTokens,
        route: async ({ thinkingLevel, signal }, ctx) => {
          if (blockedReason) throw new Error(blockedReason);
          const config = await loadProviderConfig(configPath);
          if (blockedReason) throw new Error(blockedReason);
          const route = groupOf(config)?.routes.find((candidate) => candidate.modelId === id);
          if (!route) throw new Error(`当前分组未配置 pm/${id}。请切换分组，或在 /model 中选择其他模型。`);
          if (binding !== appliedBinding || fingerprint(config) !== binding || route.provider !== entry.route.provider || route.kind !== entry.route.kind) throw new Error(STALE);
          if (route.kind === NATIVE_OAUTH_KIND) return { model: nativeTarget(ctx, route, getBridge()), thinkingLevel };
          if (!physical || supplier?.id !== route.providerId) throw new Error(STALE);
          if (await credentials.apiKey(supplier.id, signal) !== key) throw new Error(STALE);
          if (!key) throw new Error("此线路没有 API Key，请用 /provider list 选择供应商并更新 API Key。");
          return { model: physical, thinkingLevel };
        },
      });
      installed.set(id, entry);
    }
    // 虚拟条目用于切换组；实际线路只在当前选用时安装。
    const currentIds = new Set(routes.map(entry=>entry.route.modelId));
    for (const id of installed.keys()) {
      if (currentIds.has(id)) continue;
      pi.unregisterVirtualModel(VIRTUAL_PROVIDER,id);
      installed.delete(id);
    }
    for (const id of physicalIds) if (!nextIds.has(id)) pi.unregisterProvider(id);
    physicalIds = nextIds;
    applied = config;
    appliedBinding = binding;
    appliedKeys = keys;
  }

  function validate(ctx: ExtensionContext, config: ProviderManagerConfig, catalog: Catalog) {
    const routes = resolveRoutes(groupOf(config), config, catalog);
    if (ctx.model?.provider === VIRTUAL_PROVIDER && !routes.some(({ route }) => route.modelId === ctx.model?.id)) {
      throw new Error("目标组未配置当前模型。请先用 /model 选择目标组也包含的模型或原生入口。");
    }
    for (const entry of routes) {
      const virtualId = entry.route.modelId;
      if (ctx.modelRegistry.find(VIRTUAL_PROVIDER, virtualId) && !installed.has(virtualId) && !placeholders.has(virtualId)) {
        throw new Error(`模型入口 pm/${virtualId} 已被占用。`);
      }
      if (!("supplier" in entry)) continue;
      const id = targetOf(entry).provider;
      if (ctx.modelRegistry.getProvider(id) && !physicalIds.has(id)) {
        throw new Error("分组内部线路入口已被占用。");
      }
    }
    return routes;
  }

  function updateStatus(ctx: ExtensionContext) {
    if (!ctx.hasUI) return;
    if (blockedReason) {
      ctx.ui.setStatus(STATUS, ctx.ui.theme.fg("dim", "会话分组不可用 · 请用 /provider 重新应用"));
      return;
    }
    const config = applied;
    const group = config && groupOf(config);
    if (!group || !config) {
      ctx.ui.setStatus(STATUS, undefined);
      return;
    }
    const entry = ctx.model?.provider === VIRTUAL_PROVIDER ? installed.get(ctx.model.id) : undefined;
    const label = (value: string) => safeRouteLabel(config, value, [...appliedKeys.values()].filter((key): key is string => !!key));
    const account = config.codexAccounts.find(({ id }) => id === group.codexAccountId);
    const sourceLabel = !entry ? "当前模型未受分组管理"
      : "supplier" in entry ? `API Key · ${label(entry.supplier.name)}` : `Codex 订阅 · ${label(account?.name ?? "未绑定")}`;
    ctx.ui.setStatus(STATUS, ctx.ui.theme.fg("dim", `${label(group.name)} · ${sourceLabel}`));
  }

  const apply = async (ctx: ExtensionContext, mutate: Parameters<ApplyGroup>[1], catalog: Catalog) => {
    if (!ctx.isIdle()) throw new Error("请等当前请求结束后再编辑或切换分组。");
    const config = await withProviderConfigLock(configPath, async () => {
      const config = await loadProviderConfig(configPath);
      const before = JSON.stringify(config);
      const beforeBinding = fingerprint(config);
      const beforeKeys = await keysFor(config);
      const canRebind = !blockedReason && beforeBinding === appliedBinding && sameKeys(beforeKeys, appliedKeys);
      await mutate(config);
      validateProviderConfig(config);
      const keys = await keysFor(config);
      const changed = fingerprint(config) !== beforeBinding || !sameKeys(keys, beforeKeys);
      const routes = canRebind && changed ? validate(ctx, config, catalog) : undefined;
      if (JSON.stringify(config) !== before) await writeProviderConfigAtomic(configPath, config);
      if (routes) install(config, routes, keys);
      else if (canRebind) applied = config;
      if (!canRebind && !blockedReason) block(STALE);
      return config;
    });
    await ctx.modelRegistry.refresh({ allowNetwork: false });
    updateStatus(ctx);
    return config;
  };

  function preview(config: ProviderManagerConfig, catalog: Catalog) {
    const routes = new Map<string, ResolvedRoute>();
    for (const group of [...(config.groups ?? [])].sort((a, b) => Number(a.id === config.activeGroupId) - Number(b.id === config.activeGroupId))) {
      for (const route of group.routes) {
        try {
          const entry = resolveRoutes({ ...group, routes: [route] }, config, catalog)[0];
          if (entry) routes.set(route.modelId, entry);
        } catch { /* 无关组的失效线路不阻断其他组。 */ }
      }
    }
    install(config, [...routes.values()], new Map());
  }

  async function select(ctx: ExtensionContext, id: string | null, catalog: Catalog, check?: (config: ProviderManagerConfig) => void | Promise<void>, restoring = false) {
    if (!ctx.isIdle()) throw new Error("请等当前请求结束后再切换分组。");
    const previous = selectedId;
    try {
      await withProviderConfigLock(configPath, async () => {
        const config = await loadProviderConfig(configPath);
        await check?.(config);
        selectedId = id;
        const routes = restoring ? resolveRoutes(groupOf(config), config, catalog) : validate(ctx, config, catalog);
        if (restoring && ctx.model?.provider === VIRTUAL_PROVIDER
          && !routes.some((entry) => entry.route.modelId === ctx.model?.id)) {
          throw new Error("当前分组未配置历史 pm 模型，请用 /provider 或 /model 重新选择。");
        }
        install(config, routes, await keysFor(config));
      });
    } catch (error) { if (!restoring) selectedId = previous; throw error; }
    blockedReason = undefined;
    await ctx.modelRegistry.refresh({ allowNetwork: false });
    updateStatus(ctx);
  }
  async function checkedConfig(){
    const config=await currentConfig();
    if(!sameKeys(await keysFor(config),appliedKeys))throw new Error(STALE);
    return config;
  }
  return { currentConfig:checkedConfig, preview, select, apply, updateStatus, block, ensureSelection, accountForRequest };
}
