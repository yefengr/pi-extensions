export const PROVIDER_MANAGER_VERSION = 4 as const;
export type QuotaTemplate = "deepseek" | "sub2api";
export const credentialId = (id: string) => `pm-${id}`;
// PM 的 Key 是字面量，不能被 Pi 解释成环境变量或命令。
export const literalApiKey = (key: string) => key.replaceAll("$", () => "$$").replace(/^!/, () => "$!");
export const NATIVE_OAUTH_KIND = "native-oauth";
export const NATIVE_OAUTH_PROVIDER = "openai-codex";

/**
 * 受管理的供应商类型即 pi 原生 provider id（如 openai、anthropic、zai、kimi-coding）。
 * 不在此处封闭枚举：结构合法性由 isValidProviderTypeId 校验，
 * 语义合法性（pi 原生注册且认证方式受支持）在运行时经 modelRegistry 判断。
 */
export type ManagedProviderType = string;

/** 认证注入方式：bearer → Authorization: Bearer，x-api-key → x-api-key 头。 */
export type ProviderAuthMode = "bearer" | "x-api-key";

export interface ManagedProvider extends Record<string, unknown> {
  id: string;
  name: string;
  provider: ManagedProviderType;
  baseUrl: string;
  /** 可选覆盖；分组按模型 API 校验该认证模式。 */
  auth?: ProviderAuthMode;
  quotaTemplate?: QuotaTemplate;
}

const PROVIDER_TYPE_PATTERN = /^[a-z0-9][a-z0-9_-]*$/i;

export function isValidProviderTypeId(value: string): boolean {
  return PROVIDER_TYPE_PATTERN.test(value);
}

export interface ApiKeyModelRoute {
  kind?: never;
  provider: ManagedProviderType;
  modelId: string;
  providerId: string;
}

export interface NativeOAuthModelRoute {
  kind: typeof NATIVE_OAUTH_KIND;
  provider: typeof NATIVE_OAUTH_PROVIDER;
  modelId: string;
  accountId: string;
}

export type ModelRoute = ApiKeyModelRoute | NativeOAuthModelRoute;

export interface CodexAccount {
  id: string;
  name: string;
}

export interface ProviderGroup {
  id: string;
  name: string;
  imageAccountId?: string;
  routes: ModelRoute[];
}

export interface ProviderManagerConfig extends Record<string, unknown> {
  version: typeof PROVIDER_MANAGER_VERSION;
  providers: ManagedProvider[];
  codexAccounts: CodexAccount[];
  groups?: ProviderGroup[];
  activeGroupId?: string;
}

export interface ModelsJsonProvider extends Record<string, unknown> {
  baseUrl?: unknown;
  apiKey?: unknown;
}

export interface ModelsJsonDocument extends Record<string, unknown> {
  providers: Record<string, ModelsJsonProvider>;
}
