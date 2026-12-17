import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PMCredentials } from "./credentials.ts";
import type { ApplyGroup } from "./group-runtime.ts";
import { selectGroupItem } from "./group-ui-components.ts";
import { safeRouteLabel } from "./groups.ts";
import { addLine, displayBaseUrl, editApi, editCodex, references, removeLine, type ProviderLine } from "./provider-lines.ts";
import { credentialId, type ProviderManagerConfig } from "./types.ts";

export function notifyError(ctx: ExtensionContext, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  ctx.ui.notify(message, "error");
}

function credentialLabel(line: ProviderLine, saved: ReadonlyMap<string, string>) {
  const type = saved.get(credentialId(line.id));
  if ("provider" in line) return type === "api_key" ? "已配置" : "缺少密钥";
  return type === "oauth" ? "已保存授权" : "未授权";
}

function providerDetails(config: ProviderManagerConfig, line: ProviderLine, status: string) {
  const uses = references(config, line);
  const groupNames = (entries: typeof uses) => entries.map(({ group }) => safeRouteLabel(config, group.name) || "（未命名分组）").join("、");
  const names = groupNames(uses);
  const api = "provider" in line;
  const info = api
    ? [`接口类型  ${line.provider}`, `Base URL  ${displayBaseUrl(line.baseUrl)}`, `API Key   ${status}`]
    : [`授权状态  ${status}`, `订阅模型  ${new Set(uses.flatMap(({ models }) => models)).size} 个`, `生图绑定  ${groupNames(uses.filter(({ image }) => image)) || "未绑定"}`];
  info.push(`关联分组  ${api ? names || "未使用" : `${uses.length} 个`}`);
  return {
    title: `${api ? "API 供应商" : "Codex 订阅账号"} · ${safeRouteLabel(config, line.name)}`,
    subtitle: info.join("\n"), names, uses,
    items: [
      { value: "edit", label: api ? "编辑供应商" : "重命名" },
      { value: "auth", label: api ? "更新 API Key" : "重新授权" },
      { value: "references", label: "查看关联分组及模型", description: `${uses.length} 个分组` },
      { value: "delete", label: api ? "删除供应商" : "删除账号", description: names ? "需先解除引用" : "同时删除本地凭据" },
    ],
  };
}

export async function manageProviders(ctx: ExtensionContext, config: ProviderManagerConfig,
  apply: ApplyGroup, credentials: PMCredentials) {
  if (ctx.mode !== "tui") {
    ctx.ui.notify("供应商管理需要交互式 TUI。", "warning");
    return;
  }
  const save: ApplyGroup = async (ctx, mutate) => {
    config = await apply(ctx, mutate);
    return config;
  };
  const visible = (text: string) => safeRouteLabel(config, text);
  const formatError = (error: unknown) => visible(error instanceof Error ? error.message : "保存失败，请重试。");
  const lines = (): ProviderLine[] => [...config.codexAccounts, ...config.providers];

  async function details(id: string) {
    let focus: string | undefined;
    while (true) {
      const line = lines().find((entry) => entry.id === id);
      if (!line) return;
      const screen = providerDetails(config, line, credentialLabel(line, await credentials.savedTypes()));
      const action = await selectGroupItem(ctx, { ...screen, focus, formatError });
      if (!action) return;
      focus = action;
      if (action === "references" || (action === "delete" && screen.uses.length)) {
        if (!screen.uses.length) {
          ctx.ui.notify("没有分组引用此供应商。", "info");
          continue;
        }
        await selectGroupItem(ctx, {
          title: action === "delete" ? "无法删除 · 以下分组仍在使用" : `关联分组及模型 · ${visible(line.name)}`,
          subtitle: "请用 /provider group 调整分组。", formatError,
          items: screen.uses.flatMap(({ group, image, models }) => {
            const entries = image ? [...models, "生图绑定"] : models;
            return entries.map((model, index) => ({ value: `${group.id}:${index}`, label: visible(group.name), description: visible(model) }));
          }),
        });
        continue;
      }
      if (action === "delete") {
        await removeLine(ctx, config, save, credentials, line);
        continue;
      }
      if (screen.uses.length && !await ctx.ui.confirm("修改共享供应商",
        `修改「${visible(line.name)}」会影响以下分组：${screen.names}。确认继续？`)) continue;
      if ("provider" in line) await editApi(ctx, config, save, credentials, line, action === "auth");
      else await editCodex(ctx, config, save, credentials, line, action === "auth");
    }
  }

  let focus: string | undefined;
  while (true) {
    const saved = await credentials.savedTypes();
    const items = lines().map((line) => {
      const count = references(config, line).length;
      const usage = count ? `${count} 个分组引用` : "未使用";
      const api = "provider" in line;
      return { value: line.id, label: `${api ? "API  " : "Codex"} · ${visible(line.name)}`,
        description: `${credentialLabel(line, saved)} · ${usage}${api ? ` · ${line.provider}` : ""}` };
    });
    const picked = await selectGroupItem(ctx, {
      title: `供应商管理 · 共 ${items.length} 个`,
      subtitle: `Codex 订阅账号 ${config.codexAccounts.length} · API 供应商 ${config.providers.length} · 仅显示本地凭据状态`,
      focus, search: "", searchPlaceholder: "名称、类型或状态", formatError,
      items: [...items, { value: "@add", label: "＋ 添加供应商" }],
    });
    if (!picked) return;
    focus = picked;
    if (picked === "@add") focus = await addLine(ctx, config, save, credentials) ?? picked;
    else await details(picked);
  }
}
