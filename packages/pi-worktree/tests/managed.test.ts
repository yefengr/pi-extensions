import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { registerManagedWorktree, type ManagedWorktreeRequest } from "../src/managed.ts";

type Receipt = { text: string; details?: Record<string, unknown> };
type RequestEvent = {
  request: ManagedWorktreeRequest;
  signal?: AbortSignal;
  claim: (result: Promise<Receipt>) => void;
};

function toolsFor(handle: (event: RequestEvent) => void) {
  const tools = new Map<string, ToolDefinition>();
  const pi = {
    registerTool(tool: ToolDefinition) {
      assert.ok(!tools.has(tool.name));
      tools.set(tool.name, tool);
    },
    events: { emit(name: string, event: RequestEvent) {
      assert.equal(name, "pi:worktree:request");
      assert.deepEqual(Object.keys(event).sort(), ["claim", "request", "signal"]);
      handle(event);
    } },
  };
  registerManagedWorktree(pi as unknown as ExtensionAPI);
  assert.deepEqual([...tools.keys()].sort(), ["worktree_create", "worktree_list", "worktree_remove"]);
  return (name: string, params: object, signal?: AbortSignal) =>
    tools.get(`worktree_${name}`)!.execute("test", params, signal, undefined, {} as never);
}

const create = { name: "independent", mode: "new-branch", baseRef: "main", branch: "topic" } as const;
const remove = { worktreeId: "a".repeat(64), confirmed: true } as const;

test("受管入口仅转发三种请求和取消信号，未指派任务时不补任务或模型，原样返回宿主回执", async () => {
  const signal = new AbortController().signal;
  const calls: ManagedWorktreeRequest[] = [];
  const receipt = { text: "来自宿主的结果", details: { stage: "created" } };
  const invoke = toolsFor((event) => {
    assert.equal(event.signal, signal);
    calls.push(event.request);
    event.claim(Promise.resolve(receipt));
    assert.throws(() => event.claim(Promise.resolve(receipt)), /已被认领/);
  });
  const cases: ManagedWorktreeRequest[] = [
    { action: "list" },
    { action: "create", ...create },
    { action: "create", ...create, task: "按已确认的方案完成排版并验收窄屏。", provider: "fake", model: "test", thinking: "high", setupHookBlobId: "a".repeat(40) },
    { action: "remove", ...remove },
    { action: "remove", ...remove, deleteBranch: true },
  ];
  for (const { action, ...params } of cases) {
    assert.deepEqual(await invoke(action, params, signal), { content: [{ type: "text", text: receipt.text }], details: receipt.details });
  }
  assert.deepEqual(calls, cases);
});

test("无认领、迟到认领、拒绝和无效回执都不重放请求、不回到原生执行", async () => {
  let late: RequestEvent | undefined;
  let calls = 0;
  const invoke = toolsFor((event) => {
    calls++;
    if (event.request.action === "create") late = event;
    if (event.request.action === "remove") event.claim(Promise.reject(new Error("目标仍在使用中")));
    if (event.request.action === "list") event.claim(Promise.resolve({ text: "" }));
  });
  await assert.rejects(invoke("create", create), /未认领/);
  assert.ok(late);
  const lateClaim = late.claim;
  assert.throws(() => lateClaim(Promise.resolve({ text: "late" })), /已结算/);
  await assert.rejects(invoke("remove", remove), /仍在使用中/);
  await assert.rejects(invoke("list", {}), /回执/);
  assert.equal(calls, 3);
});

test("受管请求不接受任意路径、自报身份、空任务、未确认清理或非布尔删除指令，取消后不发送", async () => {
  let calls = 0;
  const invoke = toolsFor(() => { calls++; });
  for (const [name, params] of [
    ["list", { repoPath: "/other" }], ["create", { ...create, repoPath: "/other" }],
    ["create", { ...create, owner: "other" }], ["create", { ...create, task: "   " }],
    ["create", { ...create, mode: "invalid" }], ["remove", { ...remove, worktreePath: "/other" }],
    ["remove", { ...remove, worktreeId: "/other" }], ["remove", { ...remove, confirmed: false }],
    ["remove", { ...remove, deleteBranch: "true" }],
  ] as const) await assert.rejects(invoke(name, params));
  await assert.rejects(invoke("create", create, AbortSignal.abort()), { name: "AbortError" });
  assert.equal(calls, 0);
});
