import { lstat, open, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { validateProviderConfig, withProviderConfigLock, writeProviderConfigAtomic } from "./storage.ts";
import { credentialId, NATIVE_OAUTH_KIND, PROVIDER_MANAGER_VERSION, type ProviderManagerConfig } from "./types.ts";

// 只供停写后的独立 CLI 使用；运行时不导入迁移器，也不接受混合结构。
function record(value: unknown): asserts value is Record<string, unknown> {
  if (!value || Array.isArray(value) || typeof value !== "object") throw new Error("配置不是对象");
}

export function convertV3(input: unknown): ProviderManagerConfig {
  record(input);
  if (input.version !== 3 || !Array.isArray(input.providers)) throw new Error("预期 V3 配置");
  for (const provider of input.providers) {
    record(provider);
    if ("quotaTemplate" in provider) throw new Error("旧配置已含额度模板");
  }
  const copy = structuredClone(input);
  copy.version = PROVIDER_MANAGER_VERSION;
  if (copy.groups !== undefined) {
    if (!Array.isArray(copy.groups)) throw new Error("分组格式无效");
    for (const group of copy.groups) {
      record(group);
      if ("imageAccountId" in group || !Array.isArray(group.routes)) throw new Error("旧分组格式无效");
      const account = group.codexAccountId;
      if (account !== undefined) group.imageAccountId = account;
      delete group.codexAccountId;
      for (const route of group.routes) {
        record(route);
        if ("accountId" in route) throw new Error("旧线路已含账号");
        if (route.kind === NATIVE_OAUTH_KIND) route.accountId = account;
      }
    }
  }
  const result = validateProviderConfig(copy);
  // 去掉本次新增字段后应逐项还原原件，包括线路次序、未知元数据和 API 引用。
  const original = structuredClone(copy);
  original.version = 3;
  if (Array.isArray(original.groups)) {
    for (const group of original.groups) {
      if (group.imageAccountId !== undefined) group.codexAccountId = group.imageAccountId;
      delete group.imageAccountId;
      for (const route of group.routes) {
        if (route.kind !== NATIVE_OAUTH_KIND) continue;
        if (route.accountId !== group.codexAccountId) throw new Error("订阅账号不匹配");
        delete route.accountId;
      }
    }
  }
  if (!isDeepStrictEqual(original, input)) throw new Error("迁移前后不一致");
  return result;
}

async function checkSlots(dir: string, config: ProviderManagerConfig) {
  const slots = new Map<string, string>();
  for (const group of config.groups ?? []) {
    if (group.imageAccountId) slots.set(group.imageAccountId, "oauth");
    for (const r of group.routes) {
      if (r.kind === NATIVE_OAUTH_KIND) slots.set(r.accountId, "oauth");
      else slots.set(r.providerId, "api_key");
    }
  }
  if (!slots.size) return;
  const auth: unknown = JSON.parse(await readFile(join(dir, "auth.json"), "utf8"));
  record(auth);
  for (const [id, kind] of slots) {
    const slot = auth[credentialId(id)];
    record(slot);
    if (slot.type !== kind) throw new Error("认证槽类型不匹配");
  }
}

export async function migrateV3(dir: string, apply = false) {
  const file = join(dir, "provider-manager.json");
  const backup = `${file}.v3.bak`;
  const run = async () => {
    if (!(await lstat(file)).isFile()) throw new Error("需要普通文件");
    const bytes = await readFile(file);
    const input: unknown = JSON.parse(bytes.toString("utf8"));
    record(input);
    if (input.version === PROVIDER_MANAGER_VERSION) {
      validateProviderConfig(input);
      return "已是 V4，未改写";
    }
    const next = convertV3(input);
    await checkSlots(dir, next);
    if (!apply) return "V3 预检通过，未改写";
    const handle = await open(backup, "wx", 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (!bytes.equals(await readFile(backup)) || !bytes.equals(await readFile(file))) throw new Error("文件发生变更");
    await writeProviderConfigAtomic(file, next);
    return "已迁移至 V4；原件为 provider-manager.json.v3.bak";
  };
  return apply ? withProviderConfigLock(file, run) : run();
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [dir, mode, ...rest] = process.argv.slice(2);
  if (!dir || dir.startsWith("-") || (mode && mode !== "--apply") || rest.length) {
    console.error("用法：node dist/migrate-v3.js <Pi 配置根> [--apply]");
    process.exitCode = 2;
  } else {
    try {
      console.log(await migrateV3(resolve(dir), mode === "--apply"));
    } catch {
      console.error("未完成迁移。请核对版本、重复模型、账号与凭据引用、文件锁及已有备份。未自动回退或补写线路。");
      process.exitCode = 1;
    }
  }
}
