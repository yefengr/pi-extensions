import type { AuthInteraction, AuthResult, Provider } from "@earendil-works/pi-ai";
import { ModelRuntime, readStoredCredential, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { credentialId, literalApiKey, NATIVE_OAUTH_PROVIDER } from "./types.ts";

export const CODEX_BASE_URL = "https://chatgpt.com/backend-api";
const API_KEY_SOURCE = "Provider Manager";
const emptyModels = () => [];

export interface PMCredentials {
  codexIdentity(id: string): string | undefined;
  savedTypes(): Promise<ReadonlyMap<string, string>>;
  apiKey(id: string, signal?: AbortSignal): Promise<string | undefined>;
  saveKey(id: string, key: string, signal?: AbortSignal): Promise<void>;
  loginCodex(id: string, interaction: AuthInteraction): Promise<void>;
  logout(id: string, signal?: AbortSignal): Promise<void>;
}

// 私有 runtime 只负责认证；槽位不会出现在会话目录、/model 或 /login 里。
export async function createCredentials(authPath: string) {
  const runtime = await ModelRuntime.create({ authPath, modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  const codex = runtime.getProvider(NATIVE_OAUTH_PROVIDER);
  if (!codex?.auth.oauth?.isSubscription || codex.baseUrl !== CODEX_BASE_URL) {
    throw new Error("Pi 原生 Codex 认证不可用，未加载供应商管理。");
  }
  const builtin = codex;
  const kinds = new Map<string, "api_key" | "oauth">();
  const apiKeyAuth = {
    name: API_KEY_SOURCE,
    async login(interaction: AuthInteraction) {
      const key = await interaction.prompt({ type: "secret", message: "API Key" });
      return { type: "api_key" as const, key };
    },
    async resolve({ credential }: { credential?: { key?: string } }) {
      return credential?.key ? { auth: { apiKey: credential.key }, source: API_KEY_SOURCE } : undefined;
    },
  };
  function slot(id: string, kind: "api_key" | "oauth") {
    const key = credentialId(id);
    if (kinds.get(key) !== kind) {
      runtime.registerNativeProvider({ ...builtin, id: key, getModels: emptyModels, getAllModels: emptyModels,
        refreshModels: undefined, auth: kind === "oauth" ? builtin.auth : { apiKey: apiKeyAuth },
      });
      kinds.set(key, kind);
    }
    return key;
  }
  return {
    builtin,
    // 账号标识只用于本地比较。续期会更换令牌，不能靠令牌判断是否换了账号。
    codexIdentity(id: string) {
      const stored = readStoredCredential(credentialId(id), authPath);
      return stored?.type === 'oauth' && typeof stored.accountId === 'string' ? stored.accountId : undefined;
    },
    // 列表只读凭据类型，不解析 Key，也不触发 OAuth 续期。
    async savedTypes() {
      const entries = await runtime.listCredentials();
      return new Map(entries.map(({ providerId, type }) => [providerId, type]));
    },
    async apiKey(id: string, signal?: AbortSignal) {
      const result = await runtime.getAuth(slot(id, "api_key"), { signal });
      return result?.source === API_KEY_SOURCE ? result.auth.apiKey : undefined;
    },
    async saveKey(id: string, key: string, signal?: AbortSignal) {
      await runtime.login(slot(id, "api_key"), "api_key", { signal, prompt: async () => literalApiKey(key), notify: () => {} });
    },
    async prepareCodex(id: string, interaction: AuthInteraction & {signal: AbortSignal}) {
      // 手机确认期间只在内存保留结果。提交前由调用方重新核对配置和运行状态。
      const result = await builtin.auth.oauth!.login(interaction);
      return async () => {
        interaction.signal.throwIfAborted();
        const key = slot(id, 'oauth');
        runtime.registerNativeProvider({ ...builtin, id: key, getModels: emptyModels, getAllModels: emptyModels,
          refreshModels: undefined, auth: {oauth: {...builtin.auth.oauth!, login: async () => result}} });
        await runtime.login(key, 'oauth', interaction);
      };
    },
    async loginCodex(id: string, interaction: AuthInteraction) {
      await runtime.login(slot(id, "oauth"), "oauth", interaction);
    },
    async logout(id: string, signal?: AbortSignal) {
      await runtime.logout(credentialId(id), { signal });
    },
    async checkCodex(id: string, signal?: AbortSignal) {
      const status = await runtime.checkAuth(slot(id, "oauth"), { signal });
      return status?.type === "oauth" ? status : undefined;
    },
    async codexAuth(id: string, signal?: AbortSignal): Promise<AuthResult | undefined> {
      const key = slot(id, "oauth");
      const result = await runtime.getAuth(key, { signal });
      if (result?.source !== "OAuth" || !result.auth.apiKey ||
        (result.auth.baseUrl && result.auth.baseUrl !== CODEX_BASE_URL)) return;
      // Pi 传输从 access 读取账号，而续期/换号可能发生在等锁期间。只接受当前槽位的同一身份。
      const stored = readStoredCredential(key, authPath);
      if (stored?.type !== "oauth" || stored.access !== result.auth.apiKey || !stored.accountId) return;
      try {
        const claims = JSON.parse(Buffer.from(stored.access.split(".")[1]!, "base64url").toString("utf8"));
        if (claims?.["https://api.openai.com/auth"]?.chatgpt_account_id === stored.accountId) return result;
      } catch { /* 不把无效的令牌或解析异常带入会话。 */ }
    },
    settle: () => runtime.settleCredentialWrites(),
  };
}

export function registerCodexBridge(pi: ExtensionAPI, credentials: Awaited<ReturnType<typeof createCredentials>>,
  accountForRequest: () => Promise<string | undefined>) {
  let registry: ExtensionContext["modelRegistry"] | undefined;
  function isIntact(current: ExtensionContext["modelRegistry"]) {
    return current.getProvider(NATIVE_OAUTH_PROVIDER) === provider && !overriddenAuth(current, NATIVE_OAUTH_PROVIDER);
  }
  function denyChat(): never {
    throw new Error("请通过 pm/ 模型使用 Codex 订阅。");
  }
  const provider: Provider = {
    ...credentials.builtin,
    // 生图工具按原生 provider id 取凭据。即使调用方绕过菜单，也绝不允许用生图账号聊天。
    filterModels: emptyModels, filterAllModels: emptyModels, refreshModels: undefined,
    stream: denyChat, streamSimple: denyChat,
    auth: { apiKey: {
      name: "当前 PM 分组的 Codex 生图账号",
      async check({ credential, signal }) {
        if (credential || !registry || !isIntact(registry)) return;
        const id = await accountForRequest().catch(() => undefined);
        if (id) return credentials.checkCodex(id, signal);
      },
      async resolve({ credential, signal }) {
        if (credential || !registry || !isIntact(registry)) return;
        const id = await accountForRequest().catch(() => undefined);
        if (!id) return;
        const result = await credentials.codexAuth(id, signal);
        if (await accountForRequest().catch(() => undefined) === id && isIntact(registry)) return result;
      },
    } },
  };
  pi.registerProvider(provider);
  return { bind: (ctx: ExtensionContext) => { registry = ctx.modelRegistry; }, isIntact };
}

export function overriddenAuth(registry: ExtensionContext["modelRegistry"], id: string) {
  const { source } = registry.getProviderAuthStatus(id);
  return source === "runtime" || source === "stored";
}

export type CodexBridge = ReturnType<typeof registerCodexBridge>;