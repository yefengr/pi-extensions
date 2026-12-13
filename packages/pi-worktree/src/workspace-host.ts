import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

export type WorkspaceEvents = Pick<ExtensionAPI["events"], "emit">;
type WithSession = NonNullable<Parameters<ExtensionCommandContext["switchSession"]>[1]>["withSession"];

/** 总线不等待处理器。只接受 emit 返回前的认领，认领后的拒绝绝不重试原生写入。 */
export function claim<T>(events: WorkspaceEvents | undefined, channel: string, request: object): Promise<T> | undefined {
  if (!events) return;
  let result: Promise<T> | undefined;
  let accepting = true;
  try {
    events.emit(channel, { ...request, claim(promise: Promise<T>) {
      if (!accepting || result) throw new Error("工作空间请求已结算或已被认领");
      result = Promise.resolve(promise);
    } });
  } finally { accepting = false; }
  return result;
}

export function requestMigration(events: WorkspaceEvents | undefined, targetCwd: string, created: boolean, withSession: NonNullable<WithSession>) {
  return claim<{ cancelled: boolean; sessionPath?: string }>(events, "pi:workspace:migrate", { targetCwd, created, withSession });
}

export function protectedRemoval<T>(events: WorkspaceEvents | undefined, targetCwd: string, remove: () => Promise<T>): Promise<T> {
  return claim<T>(events, "pi:workspace:remove", { targetCwd, remove }) ?? remove();
}
