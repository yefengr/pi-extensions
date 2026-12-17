import { randomUUID } from "node:crypto";
import type { AuthInteraction } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { selectProviderType } from "./command.ts";
import type { PMCredentials } from "./credentials.ts";
import type { ApplyGroup } from "./group-runtime.ts";
import { safeRouteLabel } from "./groups.ts";
import { createManagedProvider, isInsecureRemoteUrl, normalizeApiKey, normalizeBaseUrl, normalizeName, validateProviderConfig } from "./storage.ts";
import { NATIVE_OAUTH_KIND, type CodexAccount, type ManagedProvider, type ProviderManagerConfig } from "./types.ts";
import { editGroupFields } from "./group-ui-components.ts";

export type ProviderLine = ManagedProvider | CodexAccount;

const AUTH_WIDGET = "provider-manager.codex-login";
const CANCELLED = Symbol("cancelled");

async function authorize(ctx: ExtensionContext, credentials: PMCredentials, id: string) {
  let instructions: string[] = [];
  const local = new AbortController();
  const waitDialog = new AbortController();
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, local.signal]) : local.signal;
  const interaction: AuthInteraction = {
    signal,
    async prompt(request) {
      const promptSignal = request.signal ? AbortSignal.any([signal, request.signal]) : signal;
      if (request.type === "select") {
        const labels = request.options.map(({ label }) => label);
        const choice = await ctx.ui.select(request.message, labels, { signal: promptSignal });
        const option = choice === undefined ? undefined : request.options[labels.indexOf(choice)];
        if (option) return option.id;
      } else {
        const result = await ctx.ui.input(request.message, request.placeholder, { signal: promptSignal });
        if (result !== undefined) return result;
      }
      // 原生回调完成后也会撤销等待中的手动输入，不应撤销已经成功的登录。
      if (!promptSignal.aborted) local.abort(CANCELLED);
      throw promptSignal.reason ?? new Error("已取消登录");
    },
    notify(event) {
      if (event.type === "auth_url") instructions = ["在浏览器打开以下 Pi 原生授权地址：", event.url];
      else if (event.type === "device_code") {
        instructions = ["在浏览器打开以下地址并输入设备码：", event.verificationUri, event.userCode];
        const waiting = AbortSignal.any([signal, waitDialog.signal]);
        void ctx.ui.select("等待浏览器授权（Esc 取消）", ["取消授权"], { signal: waiting }).then(() => {
          if (!waiting.aborted) local.abort(CANCELLED);
        }, () => { if (!waiting.aborted) local.abort(CANCELLED); });
      }
      else if (event.type === "info" && !instructions.length) instructions = [event.message];
      if (instructions.length) ctx.ui.setWidget(AUTH_WIDGET, instructions);
    },
  };
  try {
    await credentials.loginCodex(id, interaction);
    return true;
  } catch {
    if (signal.aborted) return false;
    throw new Error("Codex 授权未完成，请重试。");
  } finally {
    waitDialog.abort();
    ctx.ui.setWidget(AUTH_WIDGET, undefined);
  }
}

export async function assertUnique(config: ProviderManagerConfig, credentials: PMCredentials, line: ManagedProvider, key: string) {
  for (const existing of config.providers) {
    if (existing.id !== line.id && existing.provider === line.provider && normalizeBaseUrl(existing.baseUrl) === line.baseUrl
      && await credentials.apiKey(existing.id) === key) throw new Error("已存在相同类型、地址和 Key 的线路。");
  }
}

export async function restoreKey(credentials: PMCredentials, id: string, attempted: string, previous?: string) {
  if (await credentials.apiKey(id) !== attempted) return;
  if (previous === undefined) await credentials.logout(id);
  else await credentials.saveKey(id, previous);
}

async function addApiLine(ctx: ExtensionContext, apply: ApplyGroup, credentials: PMCredentials,
  line: ManagedProvider, key: string) {
  let attempted = false;
  try {
    return await apply(ctx, async (latest) => {
      await assertUnique(latest, credentials, line, key);
      latest.providers.push(line);
      validateProviderConfig(latest);
      attempted = true;
      await credentials.saveKey(line.id, key);
    });
  } catch (error) {
    if (attempted) {
      try { await restoreKey(credentials, line.id, key); }
      catch { throw new Error("线路未保存，新凭据未能清理，请检查 Pi 的认证存储。"); }
    }
    throw error;
  }
}

function unchanged<T extends { id: string }>(entries: T[], expected: T) {
  const index = entries.findIndex(({ id }) => id === expected.id);
  if (index < 0 || JSON.stringify(entries[index]) !== JSON.stringify(expected)) {
    throw new Error("供应商已被其他会话修改或删除，请重新选择。");
  }
  return index;
}

export function displayBaseUrl(value: string) {
  const url = new URL(value);
  // 只在详情中展示接口地址，不回显 URL 中的用户信息、查询参数或片段。
  return `${url.origin}${url.pathname === "/" ? "" : url.pathname}`;
}

const keyField = { label: "API Key", placeholder: "输入或粘贴密钥（仅显示掩码）", secret: true, normalize: normalizeApiKey };
const formError = (config: ProviderManagerConfig) => (error: unknown, sensitive?: readonly string[]) =>
  safeRouteLabel(config, error instanceof Error ? error.message : "保存失败，请重试。", sensitive);

export async function addLine(ctx: ExtensionContext, config: ProviderManagerConfig, apply: ApplyGroup, credentials: PMCredentials) {
  const kind = await ctx.ui.select("添加供应商", ["API 供应商", "Codex 订阅账号"]);
  if (kind === "Codex 订阅账号") {
    const name = await ctx.ui.input("Codex 账号名称");
    if (name === undefined) return;
    const account = { id: randomUUID(), name: normalizeName(name) };
    try {
      if (!await authorize(ctx, credentials, account.id)) {
        await credentials.logout(account.id);
        return;
      }
      await apply(ctx, (latest) => { latest.codexAccounts.push(account); });
    } catch (error) {
      try { await credentials.logout(account.id); }
      catch { throw new Error("账号未保存，新凭据未能清理，请检查 Pi 的认证存储。"); }
      throw error;
    }
    ctx.ui.notify("Codex 账号已授权，可用 /provider group 绑定。", "info");
    return account.id;
  }
  if (kind !== "API 供应商") return;
  const type = await selectProviderType(ctx);
  if (!type) return;
  let added: string | undefined;
  await editGroupFields(ctx, {
    title: `添加 API 供应商 · ${type.id}`,
    fields: [
      { label: "供应商名称", normalize: normalizeName },
      { label: "Base URL", placeholder: type.defaultBaseUrl && URL.canParse(type.defaultBaseUrl) ? displayBaseUrl(type.defaultBaseUrl) : "https://api.example.com/v1", normalize: normalizeBaseUrl },
      keyField,
    ],
    warning: ([, url]) => URL.canParse(url) && isInsecureRemoteUrl(url) ? "HTTP 可能明文传输 API Key，请确认网络可信。" : undefined,
    formatError: formError(config),
    save: async ([name, baseUrl, key]) => {
      const line = createManagedProvider({ name, provider: type.id, baseUrl });
      await addApiLine(ctx, apply, credentials, line, key);
      added = line.id;
      notifySaved(ctx, line);
    },
  });
  return added;
}

function notifySaved(ctx: ExtensionContext, line: ManagedProvider) {
  if (isInsecureRemoteUrl(line.baseUrl)) ctx.ui.notify("该远程地址未使用 HTTPS，API Key 可能以明文传输。", "warning");
  ctx.ui.notify("已保存 API 线路。", "info");
}

export async function editApi(ctx: ExtensionContext, config: ProviderManagerConfig, apply: ApplyGroup, credentials: PMCredentials,
  line: ManagedProvider, updateKey: boolean) {
  const previous = await credentials.apiKey(line.id);
  if (updateKey) {
    await editGroupFields(ctx, {
      title: `更新 API Key · ${safeRouteLabel(config, line.name)}`, fields: [keyField], formatError: formError(config),
      save: ([key]) => saveApi(ctx, apply, credentials, line, line, previous, key),
    });
    return;
  }
  const name = await ctx.ui.input("供应商名称（留空保持不变）", safeRouteLabel(config, line.name));
  if (name === undefined) return;
  const baseUrl = await ctx.ui.input("Base URL（留空保持不变）", displayBaseUrl(line.baseUrl));
  if (baseUrl === undefined) return;
  const updated = { ...line, name: normalizeName(name || line.name), baseUrl: normalizeBaseUrl(baseUrl || line.baseUrl) };
  if (updated.baseUrl !== line.baseUrl && previous && !await ctx.ui.confirm("更换接口地址",
    `之后会将现有 API Key 发送到 ${displayBaseUrl(updated.baseUrl)}，确认更换？`)) return;
  await saveApi(ctx, apply, credentials, line, updated, previous, previous);
}

async function saveApi(ctx: ExtensionContext, apply: ApplyGroup, credentials: PMCredentials,
  line: ManagedProvider, updated: ManagedProvider, previous?: string, key?: string) {
  let attempted = false;
  try {
    await apply(ctx, async (latest) => {
      const index = unchanged(latest.providers, line);
      if (await credentials.apiKey(line.id) !== previous) throw new Error("API Key 已被修改，请重新选择。");
      if (key) await assertUnique(latest, credentials, updated, key);
      latest.providers[index] = updated;
      if (key !== undefined && key !== previous) {
        attempted = true;
        await credentials.saveKey(line.id, key);
      }
    });
  } catch (error) {
    if (attempted && key !== undefined) {
      try { await restoreKey(credentials, line.id, key, previous); }
      catch { throw new Error("线路未保存，旧 API Key 未能恢复，请重新设置。"); }
    }
    throw error;
  }
  notifySaved(ctx, updated);
}

export async function editCodex(ctx: ExtensionContext, config: ProviderManagerConfig, apply: ApplyGroup, credentials: PMCredentials,
  account: CodexAccount, reauthorize: boolean) {
  if (!reauthorize) {
    const name = await ctx.ui.input("Codex 账号名称", safeRouteLabel(config, account.name));
    if (name === undefined) return;
    await apply(ctx, (latest) => { latest.codexAccounts[unchanged(latest.codexAccounts, account)] = { ...account, name: normalizeName(name) }; });
  } else {
    if (!await authorize(ctx, credentials, account.id)) return;
    await apply(ctx, async (latest) => {
      if (latest.codexAccounts.some(({ id }) => id === account.id)) return;
      await credentials.logout(account.id);
      throw new Error("账号已被其他会话删除，请重新添加。");
    });
    ctx.ui.notify("Codex 账号已重新授权。", "info");
  }
}

export function references(config: ProviderManagerConfig, line: ProviderLine) {
  const api = "provider" in line;
  return (config.groups ?? []).flatMap((group) => {
    const image = !api && group.imageAccountId === line.id;
    const models = group.routes.filter((route) => route.kind === NATIVE_OAUTH_KIND
      ? !api && route.accountId === line.id : api && route.providerId === line.id);
    return image || models.length ? [{ group, image, models: models.map(({ modelId }) => modelId) }] : [];
  });
}

export async function removeLine(ctx: ExtensionContext, config: ProviderManagerConfig, apply: ApplyGroup,
  credentials: PMCredentials, line: ProviderLine) {
  if (!await ctx.ui.confirm("删除供应商", `删除「${safeRouteLabel(config, line.name)}」及其本地认证？`)) return;
  await apply(ctx, (latest) => {
    const used = references(latest, line);
    if (used.length) throw new Error(`不能删除，请先调整关联分组：${used.map(({ group }) => safeRouteLabel(latest, group.name)).join("、")}。`);
    if ("provider" in line) latest.providers.splice(unchanged(latest.providers, line), 1);
    else latest.codexAccounts.splice(unchanged(latest.codexAccounts, line), 1);
  });
  try { await credentials.logout(line.id); }
  catch { throw new Error("供应商已移除，但本地凭据未能清理，请检查 Pi 的认证存储。"); }
  ctx.ui.notify("已删除供应商及本地凭据。", "info");
}
