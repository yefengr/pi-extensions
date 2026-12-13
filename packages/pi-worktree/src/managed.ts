import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { claim } from "./workspace-host.ts";
import { WORKTREE_MODES, type WorktreeMode } from "./worktree-types.ts";

export type ManagedWorktreeRequest =
  | { action: "list" }
  | {
    action: "create";
    name: string;
    mode: WorktreeMode;
    branch?: string;
    baseRef?: string;
    task?: string;
    provider?: string;
    model?: string;
    thinking?: string;
    setupHookBlobId?: string;
  }
  | { action: "remove"; worktreeId: string; confirmed: true; deleteBranch?: boolean };

type HostResult = { text: string; details?: Record<string, unknown> };
const listSchema = Type.Object({}, { additionalProperties: false });
const createSchema = Type.Object({
  name: Type.String({ pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$", maxLength: 40, description: "工作树名称，不是分支名" }),
  mode: Type.Enum(WORKTREE_MODES, { type: "string" }),
  branch: Type.Optional(Type.String({ description: "新建或已有本地分支；detached 模式不传" })),
  baseRef: Type.Optional(Type.String({ description: "新分支的起点，或 detached 模式所需的提交哈希；已有分支不传" })),
  task: Type.Optional(Type.String({ pattern: "\\S", description: "仅有任务时传入完整独立说明：相关背景、目标、方案、约束、可访问资料和验收要求。新会话看不到原对话和未提交文件。" })),
  provider: Type.Optional(Type.String({ description: "用户明确指定的模型供应商" })),
  model: Type.Optional(Type.String({ description: "用户明确指定的模型 ID，默认由宿主继承来源会话模型" })),
  thinking: Type.Optional(Type.String({ description: "用户明确指定的思考等级，默认由宿主继承" })),
  setupHookBlobId: Type.Optional(Type.String({ description: "仅在审查并明确批准 .pi/worktree/setup.sh 后传入已审查内容的 Git blob ID" })),
}, { additionalProperties: false });
const removeSchema = Type.Object({
  worktreeId: Type.String({ pattern: "^[0-9a-f]{64}$", description: "工作树列表返回的目标 ID，不是路径或名称" }),
  confirmed: Type.Literal(true, { description: "用户已明确要求清理该工作树" }),
  deleteBranch: Type.Optional(Type.Boolean({ description: "默认保留本地分支。仅在用户明确授权同时删除本地分支时设为 true" })),
}, { additionalProperties: false });

/** 受管入口只提交请求，不加载原生扩展，也不在未认领时自行执行。 */
export function registerManagedWorktree(pi: ExtensionAPI): void {
  async function dispatch(request: ManagedWorktreeRequest, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const receipt = claim<HostResult>(pi.events, "pi:worktree:request", { request, signal });
    if (!receipt) throw new Error("宿主未认领工作树请求，操作未执行");
    const result = await receipt;
    if (typeof result?.text !== "string" || !result.text.trim()) {
      throw new Error("未收到有效的工作树操作回执，请先核对结果，不要重复操作");
    }
    return { content: [{ type: "text" as const, text: result.text }], details: result.details };
  }

  pi.registerTool({
    name: "worktree_create",
    label: "Create Worktree",
    description: "在当前项目创建工作树和独立会话，来源会话保持在线。用户要求在独立工作空间执行任务时，必须通过 task 提供完整的任务说明，由新会话独立执行。来源会话只负责交接并汇报交接结果，不继续实施该任务。用户仅要求创建工作树时，省略 task，等待用户输入，不编造任务。依赖不可访问的资料时先说明缺口。存在 .pi/worktree/setup.sh 时须先审查并取得明确批准。",
    parameters: createSchema,
    async execute(_id, params, signal) {
      if (!Value.Check(createSchema, params)) throw new Error("创建工作树参数无效");
      return dispatch({ action: "create", ...params }, signal);
    },
  });
  pi.registerTool({
    name: "worktree_list",
    label: "List Worktrees",
    description: "查询当前项目的工作树、工作树 ID 及使用状态。",
    parameters: listSchema,
    async execute(_id, params, signal) {
      if (!Value.Check(listSchema, params)) throw new Error("查询工作树不接受参数");
      return dispatch({ action: "list" }, signal);
    },
  });
  pi.registerTool({
    name: "worktree_remove",
    label: "Remove Worktree",
    description: "仅按明确授权安全清理工作树，默认保留本地分支，不负责合并。若要求先合并再清理，须先核验合并成功。不能停止其他实例；清理当前工作树会由宿主停止当前实例，历史保留。",
    parameters: removeSchema,
    async execute(_id, params, signal) {
      if (!Value.Check(removeSchema, params)) throw new Error("清理工作树须提供工作树 ID 并明确确认");
      return dispatch({ action: "remove", ...params }, signal);
    },
  });
}
