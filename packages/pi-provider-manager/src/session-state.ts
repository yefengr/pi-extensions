import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const SELECTION_ENTRY = "provider-manager.selection";
type Selection = { version: 1; groupId: string | null };
const symbol = Symbol.for("provider-manager.session-selections");
const globals = globalThis as typeof globalThis & { [symbol]?: Map<string, { owner: object; groupId: string | null }> };
globals[symbol] ??= new Map();const live = globals[symbol];

/** 仅桥接同配置根的活跃父会话；持久状态始终以当前分支为准。 */
export function createSessionSelection(pi: ExtensionAPI, configPath: string) {
  const owner = {};
  let key: string | undefined;
  let groupId: string | null = null;
  function release() {
    if (key && live.get(key)?.owner === owner) live.delete(key);
    key = undefined;
  }
  function publish(ctx: ExtensionContext) {
    const next = JSON.stringify([configPath, ctx.sessionManager.getSessionId()]);
    if (next !== key) release();
    key = next;
    live.set(key, { owner, groupId });
  }
  function select(ctx: ExtensionContext, id: string | null) {
    groupId = id;
    pi.appendEntry(SELECTION_ENTRY, { version: 1, groupId } satisfies Selection);
    publish(ctx);
  }
  function restore(ctx: ExtensionContext, defaultId?: string) {
    const entry = ctx.sessionManager.getBranch().findLast((entry) => entry.type === "custom" && entry.customType === SELECTION_ENTRY);
    if (entry?.type === "custom") {
      const data = entry.data as Selection;
      if (data?.version !== 1 || !(data.groupId === null || typeof data.groupId === "string")) throw new Error("会话分组状态无效，已阻止自动选择线路。");
      groupId = data.groupId;
      publish(ctx);
      return;
    }
    const parent = ctx.sessionManager.getHeader()?.parentSession;
    const inherited = parent ? live.get(JSON.stringify([configPath, parent])) : undefined;
    select(ctx, inherited ? inherited.groupId : defaultId ?? null);
  }
  function beginRestore(ctx: ExtensionContext) {
    // 即使状态损坏也不能向新子会话发布上一分支的组，或让其改用全局默认。
    groupId = null;
    publish(ctx);
    const entry = ctx.sessionManager.getBranch().findLast((entry) => entry.type === "custom" && entry.customType === SELECTION_ENTRY);
    if (entry?.type !== "custom") return;
    const data = entry.data as Selection;
    if (data?.version === 1 && (data.groupId === null || typeof data.groupId === "string")) {
      groupId = data.groupId;
      publish(ctx);
    }
  }
  return { restore, beginRestore, select, release, get groupId() { return groupId; } };
}
