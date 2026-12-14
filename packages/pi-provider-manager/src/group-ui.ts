import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SelectItem } from "@earendil-works/pi-tui";
import type { ApplyGroup } from "./group-runtime.ts";
import { editGroupFields, selectGroupItem } from "./group-ui-components.ts";
import { isNativeOAuthModel, NATIVE_OAUTH_LABEL, safeRouteLabel, supportsApiLine, VIRTUAL_PROVIDER } from "./groups.ts";
import { isInsecureRemoteUrl, normalizeName } from "./storage.ts";
import { NATIVE_OAUTH_KIND, NATIVE_OAUTH_PROVIDER, type ModelRoute, type ProviderGroup, type ProviderManagerConfig } from "./types.ts";

type Catalog = ReturnType<ExtensionContext["modelRegistry"]["getAll"]>;
const item = (value: string, label: string, description?: string): SelectItem => ({ value, label, description });
// 编码后的模型 ID 不会与 @add 等菜单操作冲突。
const routeKey = (id: string) => JSON.stringify(id);
const needProvider = "暂无匹配的供应商，请先用 /provider list 添加 API 供应商或授权 Codex 账号。";

function findGroup(config: ProviderManagerConfig, id: string): ProviderGroup {
  const group = config.groups?.find((entry) => entry.id === id);
  if (!group) throw new Error("分组已被其他会话删除，请返回重新选择。");
  return group;
}

function routeIndex(group: ProviderGroup, modelId: string, expected?: ModelRoute): number {
  const index = group.routes.findIndex((entry) => entry.modelId === modelId);
  const current = group.routes[index];
  if (!expected) {
    if (current) throw new Error("模型已存在，请返回编辑已有条目以更换渠道。");
  } else if (!current || current.kind !== expected.kind || current.provider !== expected.provider
    || (current.kind !== NATIVE_OAUTH_KIND && expected.kind !== NATIVE_OAUTH_KIND && current.providerId !== expected.providerId)) {
    throw new Error("模型线路已被其他会话修改或移除，请返回重新选择。");
  }
  return index;
}

function assignRoute(group: ProviderGroup, route: ModelRoute, expected?: ModelRoute) {
  const index = routeIndex(group, route.modelId, expected);
  if (index >= 0) group.routes[index] = route;
  else group.routes.push(route);
}

function removeRoute(config: ProviderManagerConfig, ctx: ExtensionContext, group: ProviderGroup, expected: ModelRoute, selectedId: string | null) {
  const index = routeIndex(group, expected.modelId, expected);
  if (selectedId === group.id && ctx.model?.provider === VIRTUAL_PROVIDER && ctx.model.id === expected.modelId) {
    throw new Error("这个模型正在使用。请先用 /model 切换模型，再从当前组移除它。");
  }
  if (config.activeGroupId === group.id && group.routes.length === 1) throw new Error("新会话默认组必须保留至少一个模型。");
  group.routes.splice(index, 1);
}

function subscription(modelId: string): ModelRoute {
  return { kind: NATIVE_OAUTH_KIND, provider: NATIVE_OAUTH_PROVIDER, modelId };
}

function selectAccount(latest: ProviderManagerConfig, previous: ProviderGroup, value: string) {
  const current = findGroup(latest, previous.id);
  if (current.codexAccountId !== previous.codexAccountId) throw new Error("账号绑定已被修改，请返回重新选择。");
  if (value === "@unbind") {
    if (current.routes.some(({ kind }) => kind === NATIVE_OAUTH_KIND)) throw new Error("请先移除组内的 Codex 订阅线路。");
    delete current.codexAccountId;
  } else {
    if (!latest.codexAccounts.some(({ id }) => id === value)) throw new Error("账号已删除，请返回重新选择。");
    current.codexAccountId = value;
  }
  return current;
}

/** 只通过 apply 返回的配置更新视图；交互期间不获取配置锁。 */
export async function manageGroups(ctx: ExtensionContext, config: ProviderManagerConfig,
  apply: ApplyGroup, catalog: Catalog, selectedId: string | null): Promise<void> {
  if (ctx.mode !== "tui") {
    ctx.ui.notify("分组管理需要交互式 TUI。", "warning");
    return;
  }
  const models = Map.groupBy(catalog, (model) => model.id);
  const save = async (mutate: Parameters<ApplyGroup>[1]) => {
    config = await apply(ctx, mutate);
  };
  const visible = (text: string, sensitive: readonly string[] = []) => safeRouteLabel(config, text, sensitive);
  const formatError = (error: unknown, sensitive: readonly string[] = []) =>
    visible(error instanceof Error ? error.message : "保存失败，请重试。", sensitive);
  const accountLabel = (group: ProviderGroup) => visible(config.codexAccounts.find(({ id }) => id === group.codexAccountId)?.name ?? "未绑定");
  const summary = (group: ProviderGroup) => [`${group.routes.length} 个模型`, `Codex：${accountLabel(group)}`,
    group.id === selectedId && "当前会话", group.id === config.activeGroupId && "新会话默认"].filter(Boolean).join(" · ");
  const groupItems = () => (config.groups ?? []).map((group) => item(group.id, visible(group.name), summary(group)));

  async function nameGroup(action: "create" | "copy" | "rename", source?: ProviderGroup) {
    const id = action === "rename" ? source!.id : randomUUID();
    const title = action === "create" ? "新建分组" : `${action === "copy" ? "复制" : "重命名"}分组 · ${visible(source!.name)}`;
    const saved = await editGroupFields(ctx, {
      title, formatError,
      fields: [{ label: "分组名称", placeholder: "例如：周末备用", normalize: normalizeName,
        value: action === "copy" ? `${source!.name} 副本` : source?.name }],
      save: async ([name]) => save((latest) => {
        if (latest.groups?.some((group) => group.id !== id && group.name.trim() === name)) {
          throw new Error("已有同名分组，请使用其他名称。");
        }
        if (action === "rename") {
          findGroup(latest, id).name = name;
          return;
        }
        const original = source && findGroup(latest, source.id);
        latest.groups ??= [];latest.groups.push({ id, name, routes: structuredClone(original?.routes ?? []), codexAccountId: original?.codexAccountId });
      }),
    });
    return saved ? id : undefined;
  }

  async function deleteGroup(group: ProviderGroup) {
    return selectGroupItem(ctx, {
      title: `删除分组 · ${visible(group.name)}`, subtitle: "仅删除此分组，供应商和本地凭据仍会保留。",
      items: [item("@delete", "确认删除分组")], formatError,
      commit: async () => save((latest) => {
        findGroup(latest, group.id);
        if (latest.activeGroupId === group.id) throw new Error("不能删除新会话默认组，请先更换默认组。");
        if (selectedId === group.id && ctx.model?.provider === VIRTUAL_PROVIDER) throw new Error("当前模型正在使用此组，请先切换模型或会话分组。");
        latest.groups = latest.groups!.filter((entry) => entry.id !== group.id);
      }),
    });
  }

  async function bindAccount(group: ProviderGroup, modelId?: string, expected?: ModelRoute) {
    if (!config.codexAccounts.length) {
      ctx.ui.notify("还没有可选的 Codex 账号，请先用 /provider list 添加并授权。", "info");
      return;
    }
    const mayUnbind = !modelId && group.codexAccountId && !group.routes.some(({ kind }) => kind === NATIVE_OAUTH_KIND);
    return selectGroupItem(ctx, {
      title: "分组 Codex 账号", formatError, focus: group.codexAccountId,
      subtitle: modelId ? `绑定账号并为 ${visible(modelId)} 使用订阅。` : "组内订阅模型和生图共用此账号，也可以只用于生图。",
      items: [...config.codexAccounts.map(({ id, name }) => item(id, visible(name), id === group.codexAccountId ? "当前账号" : undefined)),
        ...(mayUnbind ? [item("@unbind", "取消绑定")] : [])],
      commit: async (value) => save((latest) => {
        const current = selectAccount(latest, group, value);
        // 首次配置订阅时一次保存绑定和线路，取消或并发冲突不会留下半次修改。
        if (modelId) assignRoute(current, subscription(modelId), expected);
      }),
    });
  }

  function optionsFor(modelId: string) {
    const candidates = models.get(modelId) ?? [];
    const codex = config.codexAccounts.length > 0 && candidates.some(isNativeOAuthModel);
    const lines = config.providers.filter((line) => candidates.some((model) => supportsApiLine(model, line)));
    return { codex, lines };
  }

  async function pickRoute(group: ProviderGroup, modelId: string, expected?: ModelRoute): Promise<boolean> {
    const { codex, lines } = optionsFor(modelId);
    const focus = expected?.kind === NATIVE_OAUTH_KIND ? "@codex" : expected?.providerId;
    const items: SelectItem[] = [];
    if (codex) items.push(item("@codex", NATIVE_OAUTH_LABEL,
      `${group.codexAccountId ? accountLabel(group) : "选择分组账号"}${focus === "@codex" ? " · 当前线路" : ""}`));
    for (const line of lines) items.push(item(line.id, `API · ${visible(line.name)}`, `${line.provider}${focus === line.id ? " · 当前线路" : ""}`));
    if (expected && (config.activeGroupId !== group.id || group.routes.length > 1)) items.push(item("@remove", "从分组移除此模型"));
    if (!items.length) {
      ctx.ui.notify(needProvider, "info");
      return false;
    }
    const needsAccount = (value: string) => value === "@codex" && !group.codexAccountId;
    while (true) {
      const picked = await selectGroupItem(ctx, {
        title: `选择模型线路 · ${visible(modelId)}`, items, focus, formatError,
        subtitle: !codex && !lines.length ? needProvider : undefined,
        feedback: lines.some((line) => isInsecureRemoteUrl(line.baseUrl))
          ? { kind: "warning", text: "HTTP 线路可能明文传输 API Key，请仅在可信网络中使用。" } : undefined,
        shouldCommit: (value) => !needsAccount(value),
        commit: async (value) => save((latest) => {
          const current = findGroup(latest, group.id);
          if (value === "@remove" && expected) return removeRoute(latest, ctx, current, expected, selectedId);
          if (value === "@codex") {
            selectAccount(latest, group, group.codexAccountId!);
            return assignRoute(current, subscription(modelId), expected);
          }
          const selected = lines.find(({ id }) => id === value);
          const line = latest.providers.find(({ id }) => id === value);
          if (!line || JSON.stringify(line) !== JSON.stringify(selected)) throw new Error("线路已被其他会话修改，请返回重新选择。");
          assignRoute(current, { provider: line.provider, modelId, providerId: line.id }, expected);
        }),
      });
      if (!picked) return false;
      if (!needsAccount(picked) || await bindAccount(group, modelId, expected)) return true;
    }
  }

  async function addModel(group: ProviderGroup) {
    const existing = new Set(group.routes.map((route) => route.modelId));
    const choices = [...models.keys()].filter((id) => !existing.has(id)).flatMap((id) => {
      const { codex, lines } = optionsFor(id);
      const labels = [...(codex ? [NATIVE_OAUTH_LABEL] : []), ...lines.map((line) => `API · ${visible(line.name)}`)];
      return labels.length ? [item(id, visible(id), labels.join("、"))] : [];
    });
    if (!choices.length) {
      ctx.ui.notify("没有可添加的模型。可编辑组内已有模型，或用 /provider list 添加供应商。", "info");
      return;
    }
    while (true) {
      const modelId = await selectGroupItem(ctx, { title: "添加模型", search: "", formatError, items: choices,
        subtitle: "仅显示已有供应商支持且尚未入组的模型。缺少供应商请用 /provider list 添加。" });
      if (!modelId) return;
      if (await pickRoute(group, modelId)) return routeKey(modelId);
    }
  }

  async function editGroup(groupId: string) {
    let focus: string | undefined;
    while (true) {
      const group = findGroup(config, groupId);
      const isDefault = config.activeGroupId === groupId;
      const picked = await selectGroupItem(ctx, {
        title: `编辑分组 · ${visible(group.name)}`, subtitle: summary(group), focus, formatError,
        items: [...group.routes.map((route) => {
          const line = route.kind === NATIVE_OAUTH_KIND ? `${NATIVE_OAUTH_LABEL} · ${accountLabel(group)}`
            : `API · ${visible(config.providers.find((entry) => entry.id === route.providerId)!.name)}`;
          return item(routeKey(route.modelId), visible(route.modelId), line);
        }), item("@add", "＋ 添加模型"), item("@codex", group.codexAccountId ? "更换 Codex 账号" : "绑定 Codex 账号", accountLabel(group)),
        ...(!isDefault && group.routes.length ? [item("@default", "设为默认分组", "仅影响新会话")] : []), item("@rename", "重命名分组"),
        ...(!isDefault ? [item("@delete", "删除分组")] : [])],
        shouldCommit: (value) => value === "@default",
        commit: async () => save((latest) => {
          if (!findGroup(latest, group.id).routes.length) throw new Error("不能将空分组设为默认分组。");
          latest.activeGroupId = group.id;
        }),
      });
      if (!picked) return;
      focus = picked;
      if (picked === "@add") focus = await addModel(group) ?? picked;
      else if (picked === "@codex") await bindAccount(group);
      else if (picked === "@default") {
        ctx.ui.notify("已更新新会话默认组；已有会话保持原选择。", "info");
        focus = "@codex";
      } else if (picked === "@rename") await nameGroup("rename", group);
      else if (picked === "@delete") {
        if (await deleteGroup(group)) return;
      } else {
        const route = group.routes.find((entry) => routeKey(entry.modelId) === picked)!;
        await pickRoute(group, route.modelId, route);
        if (!findGroup(config, groupId).routes.some((entry) => routeKey(entry.modelId) === picked)) focus = "@add";
      }
    }
  }

  let focus = selectedId ?? config.activeGroupId;
  while (true) {
    const picked = await selectGroupItem(ctx, {
      title: `管理分组 · 共 ${config.groups?.length ?? 0} 个`, focus, formatError,
      subtitle: "每次确认立即保存；Esc 逐级返回。",
      items: [...groupItems(), item("@new", "＋ 新建分组"), ...(config.groups?.length ? [item("@copy", "复制分组")] : [])],
    });
    if (!picked) return;
    focus = picked;
    if (picked === "@new") {
      const id = await nameGroup("create");
      if (id) { focus = id; await editGroup(id); }
    } else if (picked === "@copy") {
      const sourceId = await selectGroupItem(ctx, { title: "选择要复制的分组", items: groupItems(), formatError });
      const id = sourceId && await nameGroup("copy", findGroup(config, sourceId));
      if (id) { focus = id; await editGroup(id); }
    } else await editGroup(picked);
  }
}
