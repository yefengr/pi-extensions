import path from "node:path";
import { getAgentDir, ModelRegistry, ModelRuntime, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { PROVIDER_COMMAND_USAGE, registerProviderCommand } from "./command.ts";
import { createCredentials, registerCodexBridge, type CodexBridge, type PMCredentials } from "./credentials.ts";
import { createGroupRuntime, type ApplyGroup } from "./group-runtime.ts";
import { createSessionSelection } from "./session-state.ts";
import { manageGroups } from "./group-ui.ts";
import { isNativeOAuthModel, isRouteModel, safeRouteLabel } from "./groups.ts";
import { getModelsJsonPath, getProviderManagerConfigPath } from "./paths.ts";
import { isInsecureRemoteUrl, loadProviderConfig } from "./storage.ts";
import { NATIVE_OAUTH_KIND, type ModelRoute, type ProviderGroup, type ProviderManagerConfig } from "./types.ts";
import { manageProviders, notifyError } from "./ui.ts";

function apiCatalogOf(registry: ExtensionContext["modelRegistry"]) {
  return registry.getAll().filter((model) => isRouteModel(model) && !registry.isUsingOAuth(model));
}

import {checkRevision,type ProviderSelection} from './management.ts';
export type ProviderBinding={groupId:string|null;groupName?:string;stale:boolean;channel?:string;imageAccount?:string};
export type Controller={available:()=>Promise<Set<string>>;select:(s:ProviderSelection)=>Promise<void>;binding:()=>Promise<ProviderBinding>};
export default async function providerManagerExtension(pi: ExtensionAPI,managed?:{initial?:ProviderSelection;ready:(controller:Controller)=>void}): Promise<void> {
  const configPath = getProviderManagerConfigPath();
  const modelsPath = getModelsJsonPath();
  const authPath = path.join(getAgentDir(), "auth.json");
  const credentials = await createCredentials(authPath);
  let bridge: CodexBridge | undefined;
  // 只有独立 Pi 注册了 /provider；共享运行时的错误也会传给没有命令入口的宿主。
  const blockedStatus = managed ? "会话分组不可用 · 请重新选择分组" : "会话分组不可用 · 请用 /provider 重新应用";
  const runtime = createGroupRuntime(pi, configPath, credentials, () => bridge, blockedStatus);
  const selection = createSessionSelection(pi, configPath);
  let initial=managed?.initial;
  bridge = registerCodexBridge(pi, credentials, runtime.accountForRequest);
  let startupError: unknown;
  try {
    const stored = await loadProviderConfig(configPath);
    // CLI 在选模型前应用工厂注册；子代理以相同 agent 根重新加载这个工厂。
    const registry = new ModelRegistry(await ModelRuntime.create({ modelsPath, authPath,
      modelsStorePath: path.join(getAgentDir(), "models-store.json"), allowModelNetwork: false }));
    if (registry.getProvider("pm")) throw new Error("原生配置已占用 pm 供应商，请改名后启用分组。");
    if(initial)stored.activeGroupId=initial.groupId;
    runtime.preview(stored, [...apiCatalogOf(registry), ...credentials.builtin.getModels().filter(isNativeOAuthModel)]);
  } catch (error) {
    startupError = error;
  }

  function sessionCatalog(ctx: ExtensionContext) {
    return [...apiCatalogOf(ctx.modelRegistry), ...credentials.builtin.getModels().filter(isNativeOAuthModel)];
  }

  async function restore(ctx: ExtensionContext) {
    runtime.block();
    try {
      selection.beginRestore(ctx);
      await runtime.ensureSelection(ctx);
      if (startupError) throw startupError;
      const config = await loadProviderConfig(configPath);
      const startup = initial;
      if (startup) checkRevision(config, startup.revision, getAgentDir());
      selection.restore(ctx, startup?.groupId ?? config.activeGroupId);
      initial = undefined;
      await runtime.select(ctx, selection.groupId, sessionCatalog(ctx),
        startup ? (latest) => checkRevision(latest, startup.revision, getAgentDir()) : undefined, true);
      if (selection.groupId === null) ctx.ui.notify(managed ? "当前会话未选择分组。" : "当前会话未选择分组，请用 /provider 选择。", "info");
    } catch (error) {
      runtime.block(error instanceof Error ? error.message : "会话分组恢复失败，请重新选择分组。");
      runtime.updateStatus(ctx);
      throw error;
    }
  }
  pi.on("session_shutdown", async (event, ctx) => {
    runtime.block();
    if (event.reason === "reload") runtime.releaseProviders(ctx);
    selection.release();
    await credentials.settle();
  });
  pi.on("session_tree", async (_event, ctx) => {
    try { await restore(ctx); } catch (error) { notifyError(ctx, error); }
  });
  pi.on("session_start", async (_event, ctx) => {
    runtime.removeInheritedLines(ctx);
    bridge?.bind(ctx);
    if (managed) {
      // 子代理创建独立 SDK 运行时。只在当前 registry 上提供同源工厂，不共享控制器或凭据。
      Object.defineProperty(ctx.modelRegistry, Symbol.for('@yefengr/pi-provider-manager:child'), {
        configurable: true,
        value: (child: ExtensionAPI) => providerManagerExtension(child, { ready() {} }),
      });
    }
    managed?.ready({
      available: async () => runtime.available(ctx, await runtime.currentConfig()),
      async select(s){
        await runtime.select(ctx,s.groupId,sessionCatalog(ctx),c=>{checkRevision(c,s.revision,getAgentDir());if(!c.groups?.some(g=>g.id===s.groupId&&g.routes.length))throw new Error('分组不可用')});
        selection.select(ctx,s.groupId);
        // 同名模型切换渠道时，Pi 需要重新读取模型能力和思考档位。
        if (ctx.model?.provider === 'pm') {
          const model = ctx.modelRegistry.find('pm', ctx.model.id);
          if (model) await pi.setModel(model);
        }
      },
      async binding() {
        const groupId = selection.groupId;
        try {
          const config = await runtime.currentConfig();
          const group = config.groups?.find((g) => g.id === groupId);
          const model = ctx.model;
          const route = model?.provider === 'pm' ? group?.routes.find((r) => r.modelId === model.id) : undefined;
          const account = (id?: string) => config.codexAccounts.find((a) => a.id === id)?.name;
          const channel = route?.kind === NATIVE_OAUTH_KIND ? account(route.accountId)
            : config.providers.find((p) => p.id === route?.providerId)?.name;
          const missing = model?.provider === 'pm' && (!route || !(await runtime.available(ctx, config)).has(model.id));
          return { groupId, groupName: group?.name, stale: !!groupId && !group || missing,
            imageAccount: account(group?.imageAccountId), channel };
        } catch { return { groupId, stale: true }; }
      },
    });
    try { await restore(ctx); } catch (error) { notifyError(ctx, error); }
    runtime.updateStatus(ctx);
  });
  pi.on("tool_call", async ({ toolName }, ctx) => {
    if (toolName !== "image_gen") return;
    const account = await runtime.accountForRequest().catch(() => undefined);
    if (!account || !bridge?.isIntact(ctx.modelRegistry) || !await credentials.checkCodex(account).catch(() => undefined)) {
      return { block: true, reason: "当前分组没有可用的 Codex 生图授权，请检查绑定的账号及其授权状态。" };
    }
  });
  pi.on("model_select", (_event, ctx) => runtime.updateStatus(ctx));
  if (managed) return;
  registerProviderCommand(pi, async (args, ctx) => {
    if (!ctx.hasUI) {
      ctx.ui.notify("供应商管理需要交互式界面。", "warning");
      return;
    }
    try {
      if (startupError) throw startupError;
      const config = await loadProviderConfig(configPath);
      const catalog = sessionCatalog(ctx);
      const apply: ApplyGroup = (ctx, mutate) => runtime.apply(ctx, mutate, catalog);
      switch (args.trim()) {
        case "": return await switchGroup(ctx, config, selection.groupId, credentials, async (id, check) => {
          await runtime.select(ctx, id, catalog, check);
          selection.select(ctx, id);
        });
        case "list": return await manageProviders(ctx, config, apply, credentials);
        case "group": return await manageGroups(ctx, config, apply, catalog, selection.groupId);
        default: ctx.ui.notify(`用法：${PROVIDER_COMMAND_USAGE}`, "warning");
      }
    } catch (error) {
      notifyError(ctx, error);
    }
  });
}

function channelLabel(config: ProviderManagerConfig, route: ModelRoute, keys: string[]): string {
  if (route.kind === NATIVE_OAUTH_KIND) {
    const name = config.codexAccounts.find(({ id }) => id === route.accountId)?.name;
    return name ? `Codex 订阅 · ${safeRouteLabel(config, name, keys)}` : "Codex 订阅";
  }
  const line = config.providers.find((entry) => entry.id === route.providerId)!;
  return `API Key · ${safeRouteLabel(config, route.provider, keys)} / ${safeRouteLabel(config, line.name, keys)}`;
}

function channelChanges(config: ProviderManagerConfig, target: ProviderGroup, groupId: string | null, keys: string[]): string[] {
  const group = config.groups?.find((group) => group.id === groupId);
  const before = new Map(group?.routes.map((route) => [route.modelId, route]));
  return target.routes.flatMap((route) => {
    const previous = before.get(route.modelId);
    // 同为订阅时切换账号是切分组的常规操作，只有渠道类型变化才二次确认。
    if (!previous || (previous.kind === route.kind && previous.provider === route.provider)) return [];
    return [`pm/${safeRouteLabel(config, route.modelId)}：${channelLabel(config, previous, keys)} → ${channelLabel(config, route, keys)}`];
  });
}

async function switchSnapshot(config: ProviderManagerConfig, targetId: string, groupId: string | null, credentials: PMCredentials) {
  const groups = [config.groups?.find((group) => group.id === groupId), config.groups?.find((group) => group.id === targetId)];
  const lineIds = new Set(groups.flatMap((group) => (group?.routes ?? []).flatMap((route) =>
    route.kind === NATIVE_OAUTH_KIND ? [] : [route.providerId])));
  // 凭据只比较或用于遮蔽文案，不写入预览与会话。
  const keys = await Promise.all([...lineIds].map((id) => credentials.apiKey(id)));
  const accounts = new Set(groups.flatMap((group) => group ? [group.imageAccountId, ...chatAccounts(group)] : []));
  const identities = config.codexAccounts.filter(({ id }) => accounts.has(id)).map((account) => [account, credentials.codexIdentity(account.id)]);
  return { stamp: JSON.stringify([groups, config.providers.filter(({ id }) => lineIds.has(id)), identities, keys]),
    keys: keys.filter((key): key is string => !!key) };
}

function chatAccounts(group: ProviderGroup) {
  return new Set(group.routes.flatMap((route) => route.kind === NATIVE_OAUTH_KIND ? [route.accountId] : []));
}

async function switchGroup(ctx: ExtensionContext, config: ProviderManagerConfig, groupId: string | null, credentials: PMCredentials,
  select: (id: string, check: (config: ProviderManagerConfig) => Promise<void>) => Promise<void>) {
  const groups = config.groups?.filter((group) => group.routes.length) ?? [];
  if (!groups.length) {
    const setup = config.providers.length || config.codexAccounts.length ? "" : "先用 /provider list 添加供应商，再";
    ctx.ui.notify(`请${setup}用 /provider group 创建分组并添加模型线路。`, "info");
    return;
  }
  const labels = groups.map((group, index) => {
    const chat = chatAccounts(group);
    const names = config.codexAccounts.filter(({ id }) => chat.has(id)).map(({ name }) => safeRouteLabel(config, name));
    const image = config.codexAccounts.find(({ id }) => id === group.imageAccountId);
    return [`${index + 1}. ${safeRouteLabel(config, group.name)}`, names.length && `Codex · ${names.join("、")}`,
      group.routes.some((route) => route.kind !== NATIVE_OAUTH_KIND) && "API Key",
      image && `生图：${safeRouteLabel(config, image.name)}`, `${group.routes.length} 个模型`,
      group.id === groupId && "当前会话", group.id === config.activeGroupId && "新会话默认"].filter(Boolean).join(" · ");
  });
  const choice = await ctx.ui.select("选择当前会话分组", labels);
  const picked = choice === undefined ? undefined : groups[labels.indexOf(choice)];
  if (!picked) return;
  const snapshot = await switchSnapshot(config, picked.id, groupId, credentials);
  const changes = channelChanges(config, picked, groupId, snapshot.keys);
  if (changes.length && !await ctx.ui.confirm("切换分组会更换模型渠道", changes.join("\n"))) return;
  await select(picked.id, async (latest) => {
    if ((await switchSnapshot(latest, picked.id, groupId, credentials)).stamp !== snapshot.stamp) {
      throw new Error("分组或线路已被其他会话修改，切换预览已失效。请用 /provider 重新选择。");
    }
  });
  const next = await loadProviderConfig(getProviderManagerConfigPath());
  const active = next.groups!.find((group) => group.id === picked.id)!;
  if (active.routes.some((route) => route.kind !== NATIVE_OAUTH_KIND
    && next.providers.some((line) => line.id === route.providerId && isInsecureRemoteUrl(line.baseUrl)))) {
    ctx.ui.notify("该组含未使用 HTTPS 的远程线路，API Key 可能以明文传输。", "warning");
  }
  ctx.ui.notify(`已应用分组：${safeRouteLabel(next, active.name)}。在 /model 中选择 pm/ 开头的模型。`, "info");
}
