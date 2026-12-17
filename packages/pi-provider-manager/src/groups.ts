import type { Api, Model } from "@earendil-works/pi-ai";
import { ProviderManagerConfigError } from "./storage.ts";
import {
  NATIVE_OAUTH_KIND, NATIVE_OAUTH_PROVIDER, type ApiKeyModelRoute, type ManagedProvider,
  type NativeOAuthModelRoute, type ProviderGroup, type ProviderManagerConfig,
} from "./types.ts";

export const VIRTUAL_PROVIDER = "pm";
export const INTERNAL_PROVIDER_PREFIX = "pm-line-";
const SUPPORTED_APIS = new Set(["openai-completions", "openai-responses", "anthropic-messages"]);

export function isRouteModel(model: Model<Api>): boolean {
  return model.provider !== VIRTUAL_PROVIDER && !model.provider.startsWith(INTERNAL_PROVIDER_PREFIX)
    && SUPPORTED_APIS.has(model.api);
}

export const NATIVE_OAUTH_LABEL = "Codex 订阅";

export function isNativeOAuthModel(model: Model<Api>): boolean {
  return model.provider === NATIVE_OAUTH_PROVIDER && model.api === "openai-codex-responses";
}

export function activeGroup(config: ProviderManagerConfig): ProviderGroup | undefined {
  return config.groups?.find((group) => group.id === config.activeGroupId);
}

export interface ResolvedApiKeyRoute {
  route: ApiKeyModelRoute;
  supplier: ManagedProvider;
  model: Model<Api>;
}

export type ResolvedRoute = ResolvedApiKeyRoute | { route: NativeOAuthModelRoute; model: Model<Api> };

export function safeRouteLabel(config: ProviderManagerConfig, text: string, sensitive: readonly string[] = []): string {
  const secrets = new Set([...sensitive, ...config.providers.map((line) => line.baseUrl)]
    .flatMap((value) => [value, value.trim()]).filter(Boolean));
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) text = text.split(secret).join("[已隐藏]");
  return text.replace(/https?:\/\/[^\s「」“”"'<>]+/gi, "[地址已隐藏]")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\x00-\x1f\x7f-\x9f]/g, " ").trim();
}

export function supportsApiLine(model: Model<Api>, line: ManagedProvider): boolean {
  const auth = model.api === "anthropic-messages" ? "x-api-key" : "bearer";
  return model.provider === line.provider && (!line.auth || line.auth === auth);
}

// 运行时只安装当前目录还能解析的线路。编辑时仍由 resolveRoutes 严格拒绝错误输入。
export function catalogRoutes(group: ProviderGroup | undefined, config: ProviderManagerConfig, catalog: readonly Model<Api>[]): ResolvedRoute[] {
  if (!group) return [];
  return group.routes.flatMap((route) => {
    try { return resolveRoutes({ ...group, routes: [route] }, config, catalog); }
    catch (error) {
      if (error instanceof ProviderManagerConfigError) return [];
      throw error;
    }
  });
}

export function resolveRoutes(group: ProviderGroup | undefined, config: ProviderManagerConfig, catalog: readonly Model<Api>[]): ResolvedRoute[] {
  return (group?.routes ?? []).map((route) => {
    const matchesApi = route.kind === NATIVE_OAUTH_KIND ? isNativeOAuthModel : isRouteModel;
    const model = catalog.find((entry) => entry.provider === route.provider && entry.id === route.modelId && matchesApi(entry));
    if (!model) throw new ProviderManagerConfigError(`模型不存在或 API 不支持：${route.provider}/${route.modelId}`);
    if (route.kind === NATIVE_OAUTH_KIND) return { route, model };
    const supplier = config.providers.find((entry) => entry.id === route.providerId)!;
    if (!supportsApiLine(model, supplier)) {
      throw new ProviderManagerConfigError(`线路「${supplier.name}」的认证方式与 ${model.api} 不兼容。`);
    }
    return { route, supplier, model };
  });
}
