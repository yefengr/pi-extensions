import { createHash, randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { assertUnique, restoreKey } from './provider-lines.ts';
import { join } from 'node:path';
import { ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { createCredentials } from './credentials.ts';
import { isNativeOAuthModel, isRouteModel, resolveRoutes } from './groups.ts';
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
import { credentialId, type ProviderManagerConfig, type ModelRoute } from './types.ts';
export type ProviderSelection = { groupId: string; revision: string };
export type ProviderMutation =
  | { kind: 'add_provider'; name: string; provider: string; baseUrl: string; apiKey: string }
  | { kind: 'edit_provider'; id: string; name: string; baseUrl: string }
  | { kind: 'set_key'; id: string; apiKey: string }
  | { kind: 'delete_provider' | 'delete_account' | 'delete_group' | 'default_group'; id: string }
  | { kind: 'rename_account' | 'rename_group'; id: string; name: string }
  | { kind: 'add_group'; name: string; copyId?: string }
  | { kind: 'bind_account'; id: string; accountId: string | null }
  | { kind: 'set_route'; id: string; modelId: string; provider: string; providerId?: string; accountId?: string }
  | { kind: 'remove_route'; id: string; modelId: string };
export type Protection = { groupId: string; modelId: string; running: boolean };
const file = (dir: string) => join(dir, 'provider-manager.json');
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
    providers: config.providers.map(({ id, name, provider, baseUrl }) => ({
      id,
      name,
      provider,
      baseUrl,
      configured: types.get(credentialId(id)) === 'api_key',
    })),
    codexAccounts: config.codexAccounts.map(({ id, name }) => ({
      id,
      name,
      configured: types.get(credentialId(id)) === 'oauth',
    })),
    groups: (config.groups ?? []).map(({ id, name, codexAccountId, routes }) => ({
      id,
      name,
      codexAccountId,
      routes: routes.map(({ provider, modelId, ...r }) => ({
        provider,
        modelId,
        providerId: 'providerId' in r ? r.providerId : undefined,
      })),
    })),
    catalog: catalog.map(({ provider, id }) => ({ provider, modelId: id })),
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
    ...(runtime.getProvider('openai-codex')?.getModels().filter(isNativeOAuthModel) ?? []),
  ];
  const types = new Map((await runtime.listCredentials()).map(({providerId,type}) => [providerId,type]));
  const models = resolveRoutes(group, config, catalog)
    .filter(({ route }) =>
      route.kind === 'native-oauth'
        ? group.codexAccountId && types.get(credentialId(group.codexAccountId)) === 'oauth'
        : types.get(credentialId(route.providerId)) === 'api_key',
    )
    .map(({ model }) => ({ ...model, provider: 'pm' }));
  return { models, selection: {groupId:group.id, revision:revision(config,dir)} };
}
export async function updateProviders(
  dir: string,
  expected: string,
  m: ProviderMutation,
  protection: () => Protection[] = () => [],
) {
  const { credentials, catalog } = await resources(dir);
  await withProviderConfigLock(file(dir), async () => {
    const c = await loadProviderConfig(file(dir));
    checkRevision(c, expected, dir);
    c.groups ??= [];
    const groups = c.groups;
    const group = (id: string) => requireItem(groups.find((g) => g.id === id));
    const provider = (id: string) => requireItem(c.providers.find((p) => p.id === id));
    let remove: string | undefined;
    let add: string | undefined;
    // 引用关系以编辑前的配置为准，运行状态在锁内、提交前读取。
    const affected = new Set(groups.filter((g) => 'id' in m &&
      (g.id === m.id || g.codexAccountId === m.id || g.routes.some((r) => !r.kind && r.providerId === m.id))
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
        const p = createManagedProvider({ name: m.name, provider: m.provider, baseUrl: m.baseUrl });
        add = p.id;
        c.providers.push(p);
        break;
      }
      case 'edit_provider':
        Object.assign(provider(m.id), { name: normalizeName(m.name), baseUrl: normalizeBaseUrl(m.baseUrl) });
        break;
      case 'set_key':
        provider(m.id);
        break;
      case 'delete_provider':
        provider(m.id);
        c.providers = c.providers.filter((p) => p.id !== m.id);
        remove = m.id;
        break;
      case 'delete_account':
        requireItem(c.codexAccounts.find((a) => a.id === m.id));
        c.codexAccounts = c.codexAccounts.filter((a) => a.id !== m.id);
        remove = m.id;
        break;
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
      case 'bind_account':
        if (m.accountId) group(m.id).codexAccountId = m.accountId;
        else delete group(m.id).codexAccountId;
        break;
      case 'remove_route': {
        const g = group(m.id);
        g.routes = g.routes.filter((r) => r.modelId !== m.modelId);
        break;
      }
      case 'set_route': {
        const g = group(m.id);
        const route: ModelRoute =
          m.provider === 'openai-codex'
            ? { kind: 'native-oauth', provider: m.provider, modelId: m.modelId }
            : { provider: m.provider, modelId: m.modelId, providerId: requireItem(m.providerId) };
        if (m.accountId) g.codexAccountId = m.accountId;
        g.routes = [...g.routes.filter((r) => r.modelId !== m.modelId), route];
        validateProviderConfig(c);
        resolveRoutes(g, c, catalog);
        break;
      }
    }
    validateProviderConfig(c);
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
