import { createHash } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import {
  getSupportedThinkingLevels, lazyStream, type Api, type AssistantMessage, type AssistantMessageEventStream,
  type Model, type Provider, type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CODEX_MISSING, CODEX_OVERRIDE, codexLine } from "./codex-line.ts";
import { CODEX_BASE_URL, overriddenAuth, type CodexBridge, type createCredentials } from "./credentials.ts";
import {
  catalogRoutes, INTERNAL_PROVIDER_PREFIX, isNativeOAuthModel, safeRouteLabel,
  VIRTUAL_PROVIDER, type ResolvedRoute,
} from "./groups.ts";
import { loadProviderConfig, normalizeBaseUrl, validateProviderConfig, withProviderConfigLock, writeProviderConfigAtomic } from "./storage.ts";
import { NATIVE_OAUTH_KIND, type ModelRoute, type ProviderManagerConfig } from "./types.ts";

const STATUS = "provider-manager.group";
const INTERNAL_LINE = Symbol.for("@yefengr/pi-provider-manager:physical-line");
const STALE = "分组线路已被其他会话修改，请重新选择分组。";
const missingModel = (id: string) => `当前分组未配置 pm/${id}，请切换模型或分组。`;
type Catalog = readonly Model<Api>[];
type Keys = Map<string, string | undefined>;
export type ApplyGroup = (ctx: ExtensionContext, mutate: (latest: ProviderManagerConfig) => void | Promise<void>) => Promise<ProviderManagerConfig>;

function sameKeys(a: Keys, b: Keys) {
  return a.size === b.size && [...a].every(([id, key]) => b.has(id) && b.get(id) === key);
}

function targetOf(entry: ResolvedRoute): Model<Api> {
  const { route, model } = entry;
  const source = route.kind === NATIVE_OAUTH_KIND ? route.accountId : route.providerId;
  const digest = createHash("sha256").update(JSON.stringify([source, route.provider, route.modelId])).digest("hex");
  const baseUrl = "supplier" in entry ? normalizeBaseUrl(entry.supplier.baseUrl) : CODEX_BASE_URL;
  return Object.freeze({ ...model, provider: `${INTERNAL_PROVIDER_PREFIX}${digest}`, baseUrl, headers: undefined });
}

function formatFor(model: Model<Api>, groupName: string, lineName: string, apiKey?: string) {
  const secrets = new Set(apiKey ? [apiKey, JSON.stringify(apiKey).slice(1, -1)] : []);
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
  return (message: AssistantMessage): AssistantMessage =>
    message.stopReason === "error" ? { ...message, errorMessage: formatError(message.errorMessage ?? "") } : message;
}

function labeledProvider(model: Model<Api>, groupName: string, lineName: string, provider: Provider): Provider {
  function labeledStream(start: () => AssistantMessageEventStream, options?: Pick<SimpleStreamOptions, "apiKey" | "signal">) {
    const formatResult = formatFor(model, groupName, lineName, options?.apiKey);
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
    }, undefined, options?.signal);
  }
  return {
    ...provider,
    streamSimple: (target, transcript, options) => labeledStream(() => provider.streamSimple(target, transcript, options), options),
    stream: (target, transcript, options) => labeledStream(() => provider.stream(target, transcript, options), options),
  };
}

function apiProvider(model: Model<Api>, apiKey: string, readKey: (signal?: AbortSignal) => Promise<string | undefined>): Provider {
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
    streamSimple: (target, transcript, options) => requireApi().streamSimple(target, transcript, checkedOptions(target, options)),
    stream: (target, transcript, options) => requireApi().stream(target, transcript, checkedOptions(target, options)),
  };
}

function routeBinding(config: ProviderManagerConfig, route: ModelRoute) {
  if (route.kind === NATIVE_OAUTH_KIND) return [route.provider, route.modelId, route.accountId];
  const line = config.providers.find((line) => line.id === route.providerId);
  return [route.provider, route.modelId, route.providerId, line?.provider, line && normalizeBaseUrl(line.baseUrl), line?.auth];
}

export function createGroupRuntime(pi: ExtensionAPI, configPath: string, credentials: Awaited<ReturnType<typeof createCredentials>>,
  getBridge: () => CodexBridge | undefined, blockedStatus: string) {
  const installed = new Map<string, ResolvedRoute>();
  let providers = new Map<string, Provider>();
  const accountIdentities = new Map<string, string>();
  let imageAccountId: string | undefined;
  let applied: ProviderManagerConfig | undefined;
  let selectedId: string | null = null;
  const groupOf = (config: ProviderManagerConfig) => config.groups?.find((group) => group.id === selectedId);
  let blockedReason: string | undefined = "会话分组尚未恢复，请稍后重试。";
  let appliedBinding: string | undefined;
  let appliedKeys: Keys = new Map();
  const placeholders = new Set<string>();
  function fingerprint(value: ProviderManagerConfig) {
    const group = groupOf(value);
    return JSON.stringify([group?.id, group?.routes.map((route) => routeBinding(value, route))]);
  }
  async function keysFor(config: ProviderManagerConfig): Promise<Keys> {
    const ids = new Set(groupOf(config)?.routes.flatMap((route) => route.kind === NATIVE_OAUTH_KIND ? [] : [route.providerId]));
    return new Map(await Promise.all([...ids].map(async (id) => [id, await credentials.apiKey(id)] as const)));
  }
  async function currentConfig() {
    const snapshot = applied;
    if (blockedReason) throw new Error(blockedReason);
    const config = await loadProviderConfig(configPath);
    if (blockedReason) throw new Error(blockedReason);
    if (snapshot !== applied) throw new Error(STALE);
    return config;
  }
  function pinAccount(id: string) {
    const identity = credentials.codexIdentity(id);
    if (identity && !accountIdentities.has(id)) accountIdentities.set(id, identity);
    return identity;
  }
  function assertAccount(id: string) {
    const identity = pinAccount(id);
    if (!identity) throw new Error(CODEX_MISSING);
    if (identity !== accountIdentities.get(id)) throw new Error(STALE);
  }
  async function accountForRequest() {
    if (blockedReason || !imageAccountId) return undefined;
    const config = await currentConfig();
    if (groupOf(config)?.imageAccountId !== imageAccountId) throw new Error(STALE);
    assertAccount(imageAccountId);
    return imageAccountId;
  }
  function block(reason = "会话分组暂不可用，请稍后重试或重新选择分组。") { blockedReason = reason; }
  function placeholder(id: string) {
    placeholders.add(id);
    pi.registerVirtualModel({ provider: VIRTUAL_PROVIDER, id, name: id,
      input: ["text"],
      route: async () => { throw new Error(blockedReason ?? missingModel(id)); },
    });
  }
  async function ensureSelection(ctx: ExtensionContext) {
    const last = ctx.sessionManager.getBranch().findLast((entry) => entry.type === "model_change");
    if (last?.type !== "model_change" || last.provider !== VIRTUAL_PROVIDER) return;
    // 入口仍在时 SDK 能正常恢复；此时选择原生模型可能是显式 CLI 覆盖，不应改回历史 pm。
    if (ctx.modelRegistry.find(VIRTUAL_PROVIDER, last.modelId)) return;
    placeholder(last.modelId);
    await ctx.modelRegistry.refresh({ allowNetwork: false });
    const model = ctx.modelRegistry.find(VIRTUAL_PROVIDER, last.modelId);
    if (!model || !await pi.setModel(model)) throw new Error("无法恢复会话模型，请重新选择模型或分组。");
  }

  function assertRoute(ctx: ExtensionContext, config: ProviderManagerConfig, entry: ResolvedRoute, target: Model<Api>) {
    const id = entry.route.modelId;
    const route = groupOf(config)?.routes.find((candidate) => candidate.modelId === id);
    if (!route) throw new Error(missingModel(id));
    if (!applied || installed.get(id) !== entry || JSON.stringify(routeBinding(config, route)) !== JSON.stringify(routeBinding(applied, entry.route))) {
      throw new Error(STALE);
    }
    const registry = ctx.modelRegistry;
    const physical = providers.get(target.provider);
    if (route.kind !== NATIVE_OAUTH_KIND) {
      if (!appliedKeys.get(route.providerId)) throw new Error("此线路没有 API Key，请更新对应供应商的 API Key。");
      if (!physical || registry.getProvider(target.provider) !== physical) throw new Error(STALE);
      return;
    }
    const native = registry.find(route.provider, id);
    if (!native || !isNativeOAuthModel(native) || native.baseUrl !== CODEX_BASE_URL || !getBridge()?.isIntact(registry)
      || !physical || registry.getProvider(target.provider) !== physical || overriddenAuth(registry, target.provider)) {
      throw new Error(CODEX_OVERRIDE);
    }
    assertAccount(route.accountId);
  }

  function install(config: ProviderManagerConfig, routes: ResolvedRoute[], keys: Keys, ctx?: ExtensionContext) {
    const groupName = groupOf(config)?.name ?? "";
    const next = new Map<string, Provider>();
    for (const entry of routes) {
      const id = entry.route.modelId;
      const physical = targetOf(entry);
      const check = async () => {
        const latest = await currentConfig();
        if (!ctx) throw new Error(STALE);
        assertRoute(ctx, latest, entry, physical);
      };
      let provider: Provider | undefined;
      if (ctx && "supplier" in entry) {
        const key = keys.get(entry.supplier.id);
        if (key) provider = apiProvider(physical, key, async (signal) => {
          await check();
          return credentials.apiKey(entry.supplier.id, signal);
        });
      } else if (ctx && entry.route.kind === NATIVE_OAUTH_KIND) {
        pinAccount(entry.route.accountId);
        provider = codexLine(physical, entry.route.accountId, credentials, async () => {
          if (ctx.model?.provider.startsWith(INTERNAL_PROVIDER_PREFIX)) throw new Error("请通过 pm/ 模型使用 Codex 订阅。");
          await check();
        });
      }
      if (provider) {
        const accountId = entry.route.kind === NATIVE_OAUTH_KIND ? entry.route.accountId : undefined;
        const name = "supplier" in entry ? entry.supplier.name : config.codexAccounts.find((a) => a.id === accountId)!.name;
        const labeled = labeledProvider(physical, groupName, name, provider);
        Object.defineProperty(labeled, INTERNAL_LINE, { value: true });
        pi.registerProvider(labeled);
        next.set(physical.provider, labeled);
      }
      pi.registerVirtualModel({
        provider: VIRTUAL_PROVIDER, id,
        name: entry.model.name,
        thinkingLevels: getSupportedThinkingLevels(entry.model),
        input: entry.model.input, contextWindow: entry.model.contextWindow, maxTokens: entry.model.maxTokens,
        route: async ({ thinkingLevel, signal }) => {
          await check();
          if ("supplier" in entry && await credentials.apiKey(entry.supplier.id, signal) !== keys.get(entry.supplier.id)) throw new Error(STALE);
          return { model: physical, thinkingLevel };
        },
      });
      installed.set(id, entry);
    }
    // 虚拟条目用于切换组；实际线路只在当前选用时安装。
    const currentIds = new Set(routes.map((entry) => entry.route.modelId));
    for (const id of placeholders) {
      if (!currentIds.has(id)) pi.unregisterVirtualModel(VIRTUAL_PROVIDER, id);
    }
    placeholders.clear();
    for (const id of installed.keys()) {
      if (currentIds.has(id)) continue;
      pi.unregisterVirtualModel(VIRTUAL_PROVIDER, id);
      installed.delete(id);
    }
    for (const id of providers.keys()) if (!next.has(id)) pi.unregisterProvider(id);
    providers = next;
    applied = config;
    appliedBinding = fingerprint(config);
    appliedKeys = keys;
  }

  function validate(ctx: ExtensionContext, config: ProviderManagerConfig, catalog: Catalog, restoring = false) {
    const routes = catalogRoutes(groupOf(config), config, catalog);
    if (!restoring && ctx.model?.provider === VIRTUAL_PROVIDER && !routes.some(({ route }) => route.modelId === ctx.model?.id)) {
      throw new Error("目标组未配置当前模型。请先切换到两组共有的模型或原生模型。");
    }
    for (const entry of routes) {
      const virtualId = entry.route.modelId;
      if (ctx.modelRegistry.find(VIRTUAL_PROVIDER, virtualId) && !installed.has(virtualId) && !placeholders.has(virtualId)) {
        throw new Error(`模型入口 pm/${virtualId} 已被占用。`);
      }
      const id = targetOf(entry).provider;
      const existing = ctx.modelRegistry.getProvider(id);
      if (existing && existing !== providers.get(id)) {
        throw new Error("分组内部线路入口已被占用。");
      }
    }
    return routes;
  }

  function updateStatus(ctx: ExtensionContext) {
    if (!ctx.hasUI) return;
    if (blockedReason) {
      ctx.ui.setStatus(STATUS, ctx.ui.theme.fg("dim", blockedStatus));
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
    const accountId = entry?.route.kind === NATIVE_OAUTH_KIND ? entry.route.accountId : undefined;
    const account = config.codexAccounts.find(({ id }) => id === accountId);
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
      const beforeImage = groupOf(config)?.imageAccountId;
      const beforeKeys = await keysFor(config);
      const canRebind = !blockedReason && beforeBinding === appliedBinding && sameKeys(beforeKeys, appliedKeys);
      await mutate(config);
      validateProviderConfig(config);
      const keys = await keysFor(config);
      const changed = fingerprint(config) !== beforeBinding || !sameKeys(keys, beforeKeys);
      const routes = canRebind && changed ? validate(ctx, config, catalog) : undefined;
      if (JSON.stringify(config) !== before) await writeProviderConfigAtomic(configPath, config);
      if (beforeImage !== groupOf(config)?.imageAccountId) {
        imageAccountId = groupOf(config)?.imageAccountId;
        if (imageAccountId) pinAccount(imageAccountId);
      }
      if (routes) install(config, routes, keys, ctx);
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
      for (const entry of catalogRoutes(group, config, catalog)) routes.set(entry.route.modelId, entry);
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
        const routes = validate(ctx, config, catalog, restoring);
        const keys = await keysFor(config);
        accountIdentities.clear();
        imageAccountId = groupOf(config)?.imageAccountId;
        if (imageAccountId) pinAccount(imageAccountId);
        install(config, routes, keys, ctx);
        if (restoring && ctx.model?.provider === VIRTUAL_PROVIDER && !installed.has(ctx.model.id)) {
          // 保留失效的历史选择，但让同组其他有效入口仍可手动选择。
          placeholder(ctx.model.id);
          ctx.ui.notify(missingModel(ctx.model.id), "error");
        }
      });
    } catch (error) { if (!restoring) selectedId = previous; throw error; }
    blockedReason = undefined;
    await ctx.modelRegistry.refresh({ allowNetwork: false });
    updateStatus(ctx);
  }
  async function available(ctx: ExtensionContext, config: ProviderManagerConfig) {
    const keys = await keysFor(config);
    const ids = new Set<string>();
    for (const [id, entry] of installed) {
      const target = targetOf(entry);
      if (!ctx.modelRegistry.hasConfiguredAuth(target)) continue;
      if ("supplier" in entry && keys.get(entry.supplier.id) !== appliedKeys.get(entry.supplier.id)) continue;
      try {
        assertRoute(ctx, config, entry, target);
        ids.add(id);
      } catch { /* 只隐藏失效线路，不替当前模型挑选备用账号。 */ }
    }
    return ids;
  }
  function removeInheritedLines(ctx: ExtensionContext) {
    // 子代理会把父注册表复制到独立 runtime。丢弃父会话的鉴权闭包，再按子分支重新安装。
    for (const id of ctx.modelRegistry.getRegisteredProviderIds()) {
      if (!id.startsWith(INTERNAL_PROVIDER_PREFIX)) continue;
      const native = ctx.modelRegistry.getRegisteredNativeProvider(id);
      if (native && native !== providers.get(id) && Reflect.get(native, INTERNAL_LINE) === true) pi.unregisterProvider(id);
    }
  }
  function releaseProviders(ctx: ExtensionContext) {
    // reload 会复用同一个注册表；只移除仍属于当前实例的内部入口。
    for (const [id, provider] of providers) {
      if (ctx.modelRegistry.getProvider(id) === provider) pi.unregisterProvider(id);
    }
    providers.clear();
  }
  return { currentConfig, available, preview, select, apply, updateStatus, block, ensureSelection, accountForRequest, releaseProviders, removeInheritedLines };
}
