import { createHash, randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { createCredentials } from './credentials.ts';
import { catalogRoutes, isNativeOAuthModel, isRouteModel, resolveRoutes } from './groups.ts';
import { assertUnique, references, restoreKey } from './provider-lines.ts';
import {
  createManagedProvider,
  loadProviderConfig,
  normalizeName,
  normalizeApiKey,
  normalizeBaseUrl,
  validateProviderConfig,
  withProviderConfigLock,
  writeProviderConfigAtomic,
} from './storage.ts';
import { credentialId, NATIVE_OAUTH_KIND, NATIVE_OAUTH_PROVIDER, type ModelRoute, type ProviderGroup, type ProviderManagerConfig, type QuotaTemplate } from './types.ts';
export type ProviderSelection = { groupId: string; revision: string };
type RouteSource = { provider: string; providerId?: string; accountId?: string };
export type ProviderMutation =
  | { kind: 'add_provider'; name: string; provider: string; baseUrl: string; apiKey: string; quotaTemplate?: QuotaTemplate }
  | { kind: 'edit_provider'; id: string; name: string; baseUrl: string; quotaTemplate?: QuotaTemplate }
  | { kind: 'set_key'; id: string; apiKey: string }
  | { kind: 'delete_provider' | 'delete_account' | 'delete_group' | 'default_group'; id: string }
  | { kind: 'rename_account' | 'rename_group'; id: string; name: string }
  | { kind: 'add_group'; name: string; copyId?: string }
  | { kind: 'bind_image'; id: string; accountId: string | null }
  | ({ kind: 'set_route'; id: string; modelId: string } & RouteSource)
  | ({ kind: 'add_routes'; id: string; modelIds: string[] } & RouteSource)
  | { kind: 'remove_route'; id: string; modelId: string };
export type Protection = { groupId: string; modelId: string; running: boolean };
const file = (dir: string) => join(dir, 'provider-manager.json');
const MAX_ADD_ROUTES = 100;
async function resources(dir: string) {
  const authPath = join(dir, 'auth.json');
  const credentials = await createCredentials(authPath);
  const registry = new ModelRegistry(
    await ModelRuntime.create({
      authPath,
      modelsPath: join(dir, 'models.json'),
      modelsStorePath: join(dir, 'models-store.json'),
      allowModelNetwork: false,
      refreshOnCreate: false,
    }),
  );
  const catalog = [
    ...registry.getAll().filter((m) => isRouteModel(m) && !registry.isUsingOAuth(m)),
    ...credentials.builtin.getModels().filter(isNativeOAuthModel),
  ];
  return { credentials, catalog };
}
// 相同内容的原子替换（仅更新密钥）也必须使旧编辑失效。版本不派生自密钥。
function revision(config: ProviderManagerConfig, dir: string) {
  const info = statSync(file(dir), { bigint: true, throwIfNoEntry: false });
  return createHash('sha256')
    .update(`${info?.ino}:${info?.mtimeNs}:${JSON.stringify(config)}`)
    .digest('hex');
}
export async function readProviders(dir: string) {
  const { credentials, catalog } = await resources(dir);
  const types = await credentials.savedTypes();
  const config = await loadProviderConfig(file(dir));
  return {
    revision: revision(config, dir),
    activeGroupId: config.activeGroupId,
    providers: config.providers.map(({ id, name, provider, baseUrl, quotaTemplate }) => ({
      id,
      name,
      provider,
      baseUrl,
      ...(quotaTemplate === undefined ? {} : { quotaTemplate }),
      configured: types.get(credentialId(id)) === 'api_key',
    })),
    codexAccounts: config.codexAccounts.map(({ id, name }) => ({
      id,
      name,
      configured: types.get(credentialId(id)) === 'oauth',
    })),
    groups: (config.groups ?? []).map(({ id, name, imageAccountId, routes }) => ({
      id,
      name,
      ...(imageAccountId === undefined ? {} : { imageAccountId }),
      routes: routes.map(({ provider, modelId, ...route }) => ({
        provider,
        modelId,
        ...(route.kind === NATIVE_OAUTH_KIND ? { accountId: route.accountId } : { providerId: route.providerId }),
      })),
    })),
    catalog: catalog.map(({ provider, id, name }) => ({ provider, modelId: id, name: name || id })),
  };
}
export type ProviderSnapshot = Awaited<ReturnType<typeof readProviders>>;
function requireItem<T>(item: T | undefined): T {
  if (!item) throw new Error('配置已变化，请刷新');
  return item;
}
export function checkRevision(config: ProviderManagerConfig, expected: string, dir: string) {
  if (revision(config, dir) !== expected) throw new Error('配置已变化，请刷新');
}
export async function previewProviders(dir: string, runtime: ModelRuntime, selection?: ProviderSelection) {
  const config = await loadProviderConfig(file(dir));
  if (selection) checkRevision(config, selection.revision, dir);
  const group = config.groups?.find((g) => g.id === (selection?.groupId ?? config.activeGroupId));
  if (selection && !group?.routes.length) throw new Error('分组不可用');
  if (!group) return { models: [], selection: undefined };
  const registry = new ModelRegistry(runtime);
  const catalog = [
    ...registry.getAll().filter((m) => isRouteModel(m) && !registry.isUsingOAuth(m)),
    ...(runtime.getProvider(NATIVE_OAUTH_PROVIDER)?.getModels().filter(isNativeOAuthModel) ?? []),
  ];
  const types = new Map((await runtime.listCredentials()).map(({ providerId, type }) => [providerId, type]));
  const models = catalogRoutes(group, config, catalog)
    .filter(({ route }) => route.kind === NATIVE_OAUTH_KIND
      ? types.get(credentialId(route.accountId)) === 'oauth'
      : types.get(credentialId(route.providerId)) === 'api_key')
    .map(({ model }) => ({ ...model, provider: 'pm' }));
  return { models, selection: { groupId: group.id, revision: revision(config, dir) } };
}

function modelRoute(source: RouteSource, modelId: string): ModelRoute {
  const { provider, providerId, accountId } = source;
  if (provider === NATIVE_OAUTH_PROVIDER) {
    if (typeof accountId !== 'string' || providerId !== undefined) throw new Error('订阅路由须仅指定 Codex 账号');
    return { kind: NATIVE_OAUTH_KIND, provider, modelId, accountId };
  }
  if (typeof providerId !== 'string' || accountId !== undefined) throw new Error('API 路由须仅指定供应商');
  return { provider, modelId, providerId };
}

function addRoutes(group: ProviderGroup, source: RouteSource, modelIds: string[]) {
  if (!Array.isArray(modelIds) || !modelIds.length || modelIds.length > MAX_ADD_ROUTES) {
    throw new Error(`单次须添加 1–${MAX_ADD_ROUTES} 个模型`);
  }
  const seen = new Set(group.routes.map(({ modelId }) => modelId));
  const routes: ModelRoute[] = [];
  for (const modelId of modelIds) {
    if (seen.has(modelId)) throw new Error('同一分组不能重复配置同一模型 ID，请编辑已有条目以更换渠道');
    seen.add(modelId);
    routes.push(modelRoute(source, modelId));
  }
  return routes;
}

function editRoutes(group: ProviderGroup, mutation: Extract<ProviderMutation, { kind: 'set_route' | 'add_routes' }>) {
  if (mutation.kind === 'add_routes') {
    const routes = addRoutes(group, mutation, mutation.modelIds);
    group.routes.push(...routes);
    return { ...group, routes };
  }
  const index = group.routes.findIndex((route) => route.modelId === mutation.modelId);
  if (index < 0) throw new Error('模型线路不存在，请先添加模型');
  const route = modelRoute(mutation, mutation.modelId);
  group.routes[index] = route;
  return { ...group, routes: [route] };
}

export async function updateProviders(
  dir: string,
  expected: string,
  m: ProviderMutation,
  protection: () => Protection[] = () => [],
) {
  await withProviderConfigLock(file(dir), async () => {
    const c = await loadProviderConfig(file(dir));
    checkRevision(c, expected, dir);
    const { credentials, catalog } = await resources(dir);
    c.groups ??= [];
    const groups = c.groups;
    const group = (id: string) => requireItem(groups.find((g) => g.id === id));
    const provider = (id: string) => requireItem(c.providers.find((p) => p.id === id));
    let remove: string | undefined;
    let add: string | undefined;
    let changedRoutes: ProviderGroup | undefined;
    // 引用关系以编辑前的配置为准，运行状态在锁内、提交前读取。
    const affected = new Set(groups.filter((g) => 'id' in m &&
      (g.id === m.id || g.imageAccountId === m.id || g.routes.some((r) =>
        (r.kind === NATIVE_OAUTH_KIND ? r.accountId : r.providerId) === m.id))
    ).map((g) => g.id));
    function checkCommit() {
      for (const p of protection()) {
        if (p.running && affected.has(p.groupId)) throw new Error('线路使用中');
        if ((m.kind === 'delete_group' || (m.kind === 'remove_route' && m.modelId === p.modelId)) &&
            p.modelId && p.groupId === m.id) throw new Error('线路使用中');
      }
    }
    switch (m.kind) {
      case 'add_provider': {
        if (!catalog.some((x) => x.provider === m.provider && isRouteModel(x))) throw new Error('类型不可用');
        const p = createManagedProvider(m);
        add = p.id;
        c.providers.push(p);
        break;
      }
      case 'edit_provider': {
        const p = provider(m.id);
        Object.assign(p, { name: normalizeName(m.name), baseUrl: normalizeBaseUrl(m.baseUrl) });
        if (m.quotaTemplate === undefined) delete p.quotaTemplate;
        else p.quotaTemplate = m.quotaTemplate;
        break;
      }
      case 'set_key':
        provider(m.id);
        break;
      case 'delete_provider':
      case 'delete_account': {
        const line = m.kind === 'delete_provider' ? provider(m.id) : requireItem(c.codexAccounts.find((a) => a.id === m.id));
        if (references(c, line).length) throw new Error('不能删除，请先解除关联分组的聊天线路或生图绑定');
        if (m.kind === 'delete_provider') c.providers = c.providers.filter((p) => p.id !== m.id);
        else c.codexAccounts = c.codexAccounts.filter((a) => a.id !== m.id);
        remove = m.id;
        break;
      }
      case 'rename_account':
        requireItem(c.codexAccounts.find((a) => a.id === m.id)).name = normalizeName(m.name);
        break;
      case 'add_group':
        groups.push({
          ...(m.copyId ? structuredClone(group(m.copyId)) : { routes: [] }),
          id: randomUUID(),
          name: normalizeName(m.name),
        });
        break;
      case 'rename_group':
        group(m.id).name = normalizeName(m.name);
        break;
      case 'default_group':
        c.activeGroupId = m.id;
        break;
      case 'delete_group':
        group(m.id);
        c.groups = groups.filter((g) => g.id !== m.id);
        break;
      case 'bind_image':
        if (m.accountId === null) delete group(m.id).imageAccountId;
        else {
          if (typeof m.accountId !== 'string') throw new Error('生图绑定须指定 Codex 账号');
          group(m.id).imageAccountId = m.accountId;
        }
        break;
      case 'remove_route': {
        const g = group(m.id);
        g.routes = g.routes.filter((r) => r.modelId !== m.modelId);
        break;
      }
      case 'set_route':
      case 'add_routes':
        changedRoutes = editRoutes(group(m.id), m);
        break;
      default:
        throw new Error('不支持的供应商配置操作');
    }
    validateProviderConfig(c);
    if (changedRoutes) resolveRoutes(changedRoutes, c, catalog);
    if (m.kind === 'set_key' || m.kind === 'add_provider') {
      const id = m.kind === 'set_key' ? m.id : requireItem(add);
      const key = normalizeApiKey(m.apiKey);
      const previous = add ? undefined : await credentials.apiKey(id);
      await assertUnique(c, credentials, provider(id), key);
      checkCommit();
      try {
        await credentials.saveKey(id, key);
        checkCommit();
        await writeProviderConfigAtomic(file(dir), c);
      } catch (error) {
        await restoreKey(credentials, id, key, previous);
        throw error;
      }
      return;
    }
    if (m.kind === 'edit_provider') {
      const key = await credentials.apiKey(m.id);
      if (key) await assertUnique(c, credentials, provider(m.id), key);
    }
    checkCommit();
    await writeProviderConfigAtomic(file(dir), c);
    if (remove) await credentials.logout(remove);
  });
  return readProviders(dir);
}
export async function authorizeProvider(
  dir: string,
  expected: string,
  account: { name: string; id?: string },
  onCode: (code: string, url: string) => void,
  signal: AbortSignal,
  canCommit = () => true,
  awaitInitiator?: () => Promise<void>,
) {
  const name = normalizeName(account.name);
  const id = account.id ?? randomUUID();
  const credentials = await createCredentials(join(dir, 'auth.json'));
  async function candidate() {
    const c = await loadProviderConfig(file(dir));
    checkRevision(c, expected, dir);
    if (account.id) requireItem(c.codexAccounts.find((a) => a.id === id));
    else c.codexAccounts.push({ id, name });
    validateProviderConfig(c);
    signal.throwIfAborted();
    return c;
  }
  await candidate();
  const commit = await credentials.prepareCodex(id, {
    signal,
    prompt: async (p) => {
      if (p.type !== 'select' || !p.options.some((o) => o.id === 'device_code')) throw new Error('设备授权不可用');
      return 'device_code';
    },
    notify: (e) => {
      if (e.type === 'device_code') onCode(e.userCode, e.verificationUri);
    },
  });
  // 授权完成后由发起页面下一次轮询确认仍在等待，期间不占用配置锁。
  await awaitInitiator?.();
  signal.throwIfAborted();
  await withProviderConfigLock(file(dir), async () => {
    const c = await candidate();
    if (!canCommit()) throw new Error('线路使用中');
    try {
      await commit();
      if (!account.id) signal.throwIfAborted();
      await writeProviderConfigAtomic(file(dir), c);
    } catch (e) {
      if (!account.id) await credentials.logout(id);
      throw e;
    }
  });
  return readProviders(dir);
}
