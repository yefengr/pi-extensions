import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import providerManagerExtension, { type Controller } from './index.ts';
import type { ProviderSelection } from './management.ts';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { resolve } from 'node:path';
export * from './management.ts';
export type { ProviderBinding } from './index.ts';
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
