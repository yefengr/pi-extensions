import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isRouteModel } from "./groups.ts";

const PROVIDER_SUBCOMMANDS = [
  { value: "list", label: "list — 管理 API 供应商和 Codex 账号" },
  { value: "group", label: "group — 管理分组、模型线路和新会话默认组" },
];
export const PROVIDER_COMMAND_USAGE = `/provider [${PROVIDER_SUBCOMMANDS.map(({ value }) => value).join("|")}]`;

export async function selectProviderType(ctx: ExtensionContext) {
  const ids = new Set(ctx.modelRegistry.getAll().filter((model) =>
    isRouteModel(model) && !ctx.modelRegistry.isUsingOAuth(model)).map((model) => model.provider));
  const candidates = [...ids].sort().map((id) => ({
    id, displayName: ctx.modelRegistry.getProviderDisplayName(id), defaultBaseUrl: ctx.modelRegistry.getProvider(id)?.baseUrl,
  }));
  if (!candidates.length) {
    ctx.ui.notify("未发现支持 API Key 的 OpenAI 兼容或 Anthropic 模型。", "warning");
    return undefined;
  }
  const options = candidates.map((candidate) => `${candidate.id}（${candidate.displayName}）`);
  const selected = await ctx.ui.select("接口类型", options);
  return selected === undefined ? undefined : candidates[options.indexOf(selected)];
}

export function registerProviderCommand(pi: ExtensionAPI, handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>): void {
  pi.registerCommand("provider", {
    description: "切换当前会话分组；list 管理供应商和账号；group 管理分组和默认组",
    getArgumentCompletions: (prefix) => {
      const matches = PROVIDER_SUBCOMMANDS.filter(({ value }) => value.startsWith(prefix));
      return matches.length ? matches : null;
    },
    handler,
  });
}
