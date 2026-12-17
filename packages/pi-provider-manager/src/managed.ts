import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import providerManagerExtension, { type Controller } from './index.ts';
import type { ProviderSelection } from './management.ts';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { join, resolve } from 'node:path';
import { createCredentials } from './credentials.ts';
import { checkRevision } from './management.ts';
import { loadProviderConfig } from './storage.ts';
import type { QuotaTemplate } from './types.ts';
export * from './management.ts';
export type { ProviderBinding } from './index.ts';

// 仅在 Host 进程内按已保存的模板解析凭据。读取目录或预览时不续期，也不向客户端返回认证材料。
export async function quotaCredentials(
  dir: string, id: string, kind: 'codex' | QuotaTemplate, revision: string, signal: AbortSignal,
): Promise<{ token: string; accountId?: string } | undefined> {
  const file = join(dir, 'provider-manager.json');
  signal.throwIfAborted();
  const config = await loadProviderConfig(file);
  checkRevision(config, revision, dir);
  const codex = kind === 'codex';
  if (codex ? !config.codexAccounts.some((a) => a.id === id)
    : !config.providers.some((p) => p.id === id && p.quotaTemplate === kind)) return;
  const credentials = await createCredentials(join(dir, 'auth.json'));
  try {
    const accountId = codex ? credentials.codexIdentity(id) : undefined;
    if (codex && !accountId) return;
    const token = codex ? (await credentials.codexAuth(id, signal))?.auth.apiKey : await credentials.apiKey(id, signal);
    signal.throwIfAborted();
    checkRevision(await loadProviderConfig(file), revision, dir);
    if (!token || (codex && credentials.codexIdentity(id) !== accountId)) return;
    return { token, ...(accountId ? { accountId } : {}) };
  } finally {
    await credentials.settle();
  }
}

export function createManagedProvider(agentDir: string, initial?: ProviderSelection) {
  let controller: Controller | undefined;
  return {
    extension: async (pi: ExtensionAPI) => {
      if (resolve(agentDir) !== resolve(getAgentDir())) throw new Error('配置目录不匹配');
      controller = undefined;
      await providerManagerExtension(pi, {
        initial,
        ready: (c) => {
          controller = c;
          initial = undefined;
        },
      });
    },
    async select(s: ProviderSelection) {
      if (!controller) throw new Error('会话尚未准备好');
      await controller.select(s);
    },
    async available() {
      return controller?.available().catch(() => new Set<string>()) ?? new Set<string>();
    },
    async binding() {
      return controller?.binding() ?? { groupId: null, stale: true };
    },
  };
}
