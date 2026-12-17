import { randomUUID } from "node:crypto";
import {
  link,
  mkdir,
  open,
  readFile,
  rm,
  stat,
} from "node:fs/promises";
import path from "node:path";
import { writePrivateContentAtomic } from "./models.ts";
import {
  isValidProviderTypeId,
  NATIVE_OAUTH_KIND,
  NATIVE_OAUTH_PROVIDER,
  PROVIDER_MANAGER_VERSION,
  type ManagedProvider,
  type ManagedProviderType,
  type ModelRoute,
  type ProviderManagerConfig,
  type QuotaTemplate,
} from "./types.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);
const CONFIG_LOCK_RETRY_DELAY_MS = 25;
const CONFIG_LOCK_MAX_ATTEMPTS = 120;

export class ProviderManagerConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderManagerConfigError";
  }
}

export function createEmptyProviderConfig(): ProviderManagerConfig {
  return {
    version: PROVIDER_MANAGER_VERSION,
    providers: [],
    codexAccounts: [],
  };
}

/**
 * 只读取并校验现行格式，旧版本由独立脚本迁移。
 */
export async function loadProviderConfig(
  configPath: string,
): Promise<ProviderManagerConfig> {
  let content: string;
  try {
    content = await readFile(configPath, "utf8");
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return createEmptyProviderConfig();
    throw error;
  }

  let value: unknown;
  try {
    value = JSON.parse(content) as unknown;
  } catch {
    throw new ProviderManagerConfigError("供应商配置不是有效 JSON");
  }

  return validateProviderConfig(value);
}

export async function writeProviderConfigAtomic(
  configPath: string,
  config: ProviderManagerConfig,
): Promise<void> {
  validateProviderConfig(config);
  await writePrivateContentAtomic(configPath, `${JSON.stringify(config, null, 2)}\n`);
}

/**
 * provider-manager.json 的更新锁，供账户和线路编辑及独立迁移使用。
 * 不得在 UI 交互期间持有；锁内必须重新读取最新配置。
 * 不自动回收陈旧锁；超时后失败关闭，避免误删仍存活进程的锁。
 */
export async function withProviderConfigLock<T>(
  configPath: string,
  operation: () => Promise<T>,
): Promise<T> {
  const lock = await acquireProviderConfigLock(`${configPath}.lock`);
  try {
    return await operation();
  } finally {
    await releaseProviderConfigLock(lock);
  }
}

interface ProviderConfigLock {
  path: string;
  ownerPath: string;
  token: string;
}

interface ProviderConfigLockSnapshot {
  token?: string;
}

async function acquireProviderConfigLock(lockPath: string): Promise<ProviderConfigLock> {
  await mkdir(path.dirname(lockPath), { recursive: true });
  const token = randomUUID();
  const ownerPath = `${lockPath}.owner-${process.pid}-${token}`;
  await writeProviderConfigLockOwner(ownerPath, process.pid, token);

  try {
    for (let attempt = 0; attempt < CONFIG_LOCK_MAX_ATTEMPTS; attempt += 1) {
      try {
        await link(ownerPath, lockPath);
        await assertProviderConfigLockOwned(ownerPath);
        return { path: lockPath, ownerPath, token };
      } catch (error) {
        if (!isNodeError(error, "EEXIST")) throw error;
        await delay(CONFIG_LOCK_RETRY_DELAY_MS);
      }
    }
  } catch (error) {
    await rm(ownerPath, { force: true });
    throw error;
  }

  await rm(ownerPath, { force: true });
  throw new ProviderManagerConfigError("等待供应商配置锁超时，请稍后重试");
}

async function writeProviderConfigLockOwner(
  ownerPath: string,
  pid: number,
  token: string,
): Promise<void> {
  const handle = await open(ownerPath, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify({ pid, token })}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function releaseProviderConfigLock(lock: ProviderConfigLock): Promise<void> {
  const snapshot = await readProviderConfigLockSnapshot(lock.path);
  if (snapshot?.token === lock.token) await rm(lock.path, { force: true });
  await rm(lock.ownerPath, { force: true });
}

async function assertProviderConfigLockOwned(ownerPath: string): Promise<void> {
  const metadata = await stat(ownerPath);
  if (metadata.nlink >= 2) return;
  throw new ProviderManagerConfigError("供应商配置锁在获取过程中失效，请重试");
}

async function readProviderConfigLockSnapshot(
  lockPath: string,
): Promise<ProviderConfigLockSnapshot | undefined> {
  try {
    await stat(lockPath);
    let token: string | undefined;
    try {
      const value = JSON.parse(await readFile(lockPath, "utf8")) as unknown;
      if (isRecord(value) && typeof value.token === "string") {
        token = value.token;
      }
    } catch {
      token = undefined;
    }
    return { token };
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return undefined;
    throw error;
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export function createManagedProvider(input: {
  name: string;
  provider: ManagedProviderType;
  baseUrl: string;
  quotaTemplate?: QuotaTemplate;
}): ManagedProvider {
  if (!isValidProviderTypeId(input.provider)) {
    throw new ProviderManagerConfigError(`供应商类型无效：${input.provider}`);
  }
  return {
    id: randomUUID(),
    name: normalizeName(input.name),
    provider: input.provider,
    baseUrl: normalizeBaseUrl(input.baseUrl),
    ...(input.quotaTemplate === undefined ? {} : { quotaTemplate: input.quotaTemplate }),
  };
}

export function normalizeName(name: string): string {
  const normalized = name.trim();
  if (!normalized) throw new ProviderManagerConfigError("供应商名称不能为空");
  return normalized;
}

export function normalizeApiKey(apiKey: string): string {
  const normalized = apiKey.trim();
  if (!normalized) throw new ProviderManagerConfigError("API Key 不能为空");
  return normalized;
}

export function normalizeBaseUrl(baseUrl: string): string {
  const normalized = baseUrl.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new ProviderManagerConfigError("Base URL 必须是绝对 URL");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ProviderManagerConfigError("Base URL 只支持 http 或 https");
  }
  if (!parsed.hostname) {
    throw new ProviderManagerConfigError("Base URL 缺少主机名");
  }
  return normalized;
}

export function isInsecureRemoteUrl(baseUrl: string): boolean {
  const parsed = new URL(baseUrl);
  return parsed.protocol === "http:" && !LOCAL_HOSTS.has(parsed.hostname.toLowerCase());
}

export function validateProviderConfig(value: unknown): ProviderManagerConfig {
  if (!isRecord(value)) {
    throw new ProviderManagerConfigError("供应商配置根节点必须是对象");
  }
  if (value.version !== PROVIDER_MANAGER_VERSION) {
    throw new ProviderManagerConfigError(`不支持的供应商配置版本：${String(value.version)}`);
  }
  if ("defaults" in value || "lastUsed" in value) {
    throw new ProviderManagerConfigError("供应商配置包含旧格式字段");
  }
  const providers = validateProviders(value.providers);
  const ids = new Set(providers.map(({ id }) => id));
  if (!Array.isArray(value.codexAccounts)) throw new ProviderManagerConfigError("供应商配置缺少 codexAccounts 数组");
  const accountIds = new Set<string>();
  for (const account of value.codexAccounts) {
    if (!isRecord(account) || typeof account.id !== "string" || !UUID_PATTERN.test(account.id)
      || typeof account.name !== "string" || !account.name.trim()
      || Object.keys(account).some((field) => field !== "id" && field !== "name")) {
      throw new ProviderManagerConfigError("Codex 账号配置无效");
    }
    if (ids.has(account.id) || accountIds.has(account.id)) throw new ProviderManagerConfigError("供应商 UUID 重复");
    accountIds.add(account.id);
  }
  validateProviderGroups(value, providers, accountIds);
  return value as ProviderManagerConfig;
}

function validateProviderGroups(
  config: Record<string, unknown>,
  providers: ManagedProvider[],
  accountIds: ReadonlySet<string>,
): void {
  if (config.groups === undefined) {
    if (config.activeGroupId !== undefined) {
      throw new ProviderManagerConfigError("激活分组不存在");
    }
    return;
  }
  if (!Array.isArray(config.groups)) {
    throw new ProviderManagerConfigError("供应商配置的 groups 必须是数组");
  }
  const providerById = new Map(providers.map((provider) => [provider.id, provider]));
  const ids = new Set<string>();
  for (const group of config.groups) {
    if (!isRecord(group) || typeof group.id !== "string" || !UUID_PATTERN.test(group.id)) {
      throw new ProviderManagerConfigError("分组 UUID 无效");
    }
    if (ids.has(group.id)) throw new ProviderManagerConfigError("分组 UUID 重复");
    ids.add(group.id);
    if (typeof group.name !== "string" || !group.name.trim()) {
      throw new ProviderManagerConfigError("分组名称不能为空");
    }
    if (!Array.isArray(group.routes)) {
      throw new ProviderManagerConfigError("分组 routes 必须是数组");
    }
    if ("codexAccountId" in group) throw new ProviderManagerConfigError("分组包含旧格式字段 codexAccountId");
    if (Object.keys(group).some((key) => key !== "id" && key !== "name" && key !== "routes" && key !== "imageAccountId")) {
      throw new ProviderManagerConfigError("分组包含未知字段");
    }
    if (group.imageAccountId !== undefined && (typeof group.imageAccountId !== "string" || !accountIds.has(group.imageAccountId))) {
      throw new ProviderManagerConfigError("生图绑定的 Codex 账号不存在");
    }
    const modelIds = new Set<string>();
    for (const route of group.routes) {
      validateModelRoute(route, providerById, accountIds);
      if (modelIds.has(route.modelId)) {
        throw new ProviderManagerConfigError("同一分组不能重复配置同一模型 ID，请编辑已有条目以更换渠道");
      }
      modelIds.add(route.modelId);
    }
  }
  if (config.activeGroupId === undefined) return;
  if (typeof config.activeGroupId !== "string" || !ids.has(config.activeGroupId)) {
    throw new ProviderManagerConfigError("激活分组不存在");
  }
  const active = config.groups.find((group) => group.id === config.activeGroupId);
  if (active.routes.length === 0) {
    throw new ProviderManagerConfigError("不能激活空分组，激活分组也不能编辑为空");
  }
}

function validateModelRoute(
  route: unknown,
  providerById: ReadonlyMap<string, ManagedProvider>,
  accountIds: ReadonlySet<string>,
): asserts route is ModelRoute {
  if (!isRecord(route)
    || typeof route.provider !== "string" || !isValidProviderTypeId(route.provider)
    || typeof route.modelId !== "string" || !route.modelId.trim()) {
    throw new ProviderManagerConfigError("分组模型路由无效");
  }
  if (route.kind === NATIVE_OAUTH_KIND) {
    if (route.provider !== NATIVE_OAUTH_PROVIDER
      || Object.keys(route).some((key) => key !== "kind" && key !== "provider" && key !== "modelId" && key !== "accountId")) {
      throw new ProviderManagerConfigError("Pi 原生登录路由仅支持 openai-codex，且不能包含线路或覆盖字段");
    }
    if (typeof route.accountId !== "string" || !accountIds.has(route.accountId)) {
      throw new ProviderManagerConfigError("订阅路由引用的 Codex 账号不存在");
    }
    return;
  }
  if (typeof route.providerId !== "string" || !UUID_PATTERN.test(route.providerId)
    || Object.keys(route).some((key) => key !== "provider" && key !== "modelId" && key !== "providerId")) {
    throw new ProviderManagerConfigError("分组模型路由无效");
  }
  if (providerById.get(route.providerId)?.provider !== route.provider) {
    throw new ProviderManagerConfigError("分组路由引用的供应商不存在或类型不匹配");
  }
}

function validateProviders(value: unknown): ManagedProvider[] {
  if (!Array.isArray(value)) {
    throw new ProviderManagerConfigError("供应商配置缺少 providers 数组");
  }

  const ids = new Set<string>();
  for (const item of value) {
    validateManagedProvider(item);
    if (ids.has(item.id)) throw new ProviderManagerConfigError("供应商配置包含重复 UUID");
    ids.add(item.id);
  }
  return value as ManagedProvider[];
}

function validateManagedProvider(value: unknown): asserts value is ManagedProvider {
  if (!isRecord(value)) {
    throw new ProviderManagerConfigError("供应商条目必须是对象");
  }
  if (typeof value.id !== "string" || !UUID_PATTERN.test(value.id)) {
    throw new ProviderManagerConfigError("供应商 UUID 无效");
  }
  if (typeof value.name !== "string" || !value.name.trim()) {
    throw new ProviderManagerConfigError("供应商名称无效");
  }
  if (typeof value.provider !== "string" || !isValidProviderTypeId(value.provider) || value.provider === NATIVE_OAUTH_PROVIDER) {
    throw new ProviderManagerConfigError(`供应商类型无效：${String(value.provider)}`);
  }
  if (value.auth !== undefined && value.auth !== "bearer" && value.auth !== "x-api-key") {
    throw new ProviderManagerConfigError(
      `供应商认证方式无效：${String(value.auth)}（只支持 bearer 或 x-api-key）`,
    );
  }
  if (value.quotaTemplate !== undefined && value.quotaTemplate !== "deepseek" && value.quotaTemplate !== "sub2api") {
    throw new ProviderManagerConfigError("供应商额度模板无效");
  }
  if (typeof value.baseUrl !== "string") {
    throw new ProviderManagerConfigError("供应商 Base URL 无效");
  }
  normalizeBaseUrl(value.baseUrl);
  if ("apiKey" in value) throw new ProviderManagerConfigError("API Key 必须保存在 Pi 的认证存储中");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === code;
}

export { writePrivateContentAtomic } from "./models.ts";
export * from "./types.ts";
