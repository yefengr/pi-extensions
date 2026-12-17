import { lazyStream, type Api, type AssistantMessageEventStream, type Model, type Provider, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { CODEX_BASE_URL, type createCredentials } from "./credentials.ts";

export const CODEX_OVERRIDE = "Codex 模型不可用或原生配置被覆盖，未发送请求。";
export const CODEX_MISSING = "此分组的 Codex 账号未授权，请重新授权或更换绑定的账号。";

// Pi 的 auth.resolve 只收到 provider，不收到目标模型。每条线路持有自己的账号，绝不借用生图桥的凭据。
export function codexLine(model: Model<Api>, accountId: string, credentials: Awaited<ReturnType<typeof createCredentials>>,
  assertCurrent: () => Promise<void>): Provider {
  async function resolve(signal?: AbortSignal) {
    await assertCurrent();
    const auth = await credentials.codexAuth(accountId, signal);
    if (!auth) throw new Error(CODEX_MISSING);
    await assertCurrent();
    return auth;
  }
  function dispatch(target: Model<Api>, options: Pick<SimpleStreamOptions, "apiKey" | "signal"> | undefined, start: () => AssistantMessageEventStream) {
    return lazyStream(model, async () => {
      // Pi 在鉴权后仍可异步改写请求头；此时账号可能已撤销、换号或被切组。
      if (target !== model || target.baseUrl !== CODEX_BASE_URL || !options?.apiKey ||
        options.apiKey !== (await resolve(options.signal)).auth.apiKey) throw new Error(CODEX_OVERRIDE);
      return start();
    }, undefined, options?.signal);
  }
  return {
    id: model.provider, name: "Provider Manager", baseUrl: CODEX_BASE_URL,
    getModels: () => [model], filterModels: () => [], filterAllModels: () => [],
    auth: { apiKey: {
      name: "Codex 订阅",
      async check({ credential, signal }) {
        if (!credential) return credentials.checkCodex(accountId, signal);
      },
      async resolve({ credential, signal }) {
        if (credential) throw new Error(CODEX_OVERRIDE);
        return resolve(signal);
      },
    } },
    streamSimple: (target, transcript, options) => dispatch(target, options,
      () => credentials.builtin.streamSimple(target, transcript, options)),
    stream: (target, transcript, options) => dispatch(target, options,
      () => credentials.builtin.stream(target, transcript, options)),
  };
}
