import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("#src/lifecycle/create-subagent-session", async () => {
  const actual = await vi.importActual<typeof import("#src/lifecycle/create-subagent-session")>(
    "#src/lifecycle/create-subagent-session",
  );
  return {
    ...actual,
    createSubagentSession: vi.fn(),
  };
});

import subagentsExtension from "#src/index";
import { createSubagentSession } from "#src/lifecycle/create-subagent-session";
import { SubagentManager } from "#src/lifecycle/subagent-manager";
import { createMockSession, createSubagentSessionStub, toSubagentSession } from "./helpers/mock-session";

function makePi() {
  const tools = new Map<string, any>();
  const handlers = new Map<string, any>();
  const eventHandlers = new Map<string, any>();

  return {
    pi: {
      registerMessageRenderer: vi.fn(),
      registerTool: vi.fn((tool: any) => {
        tools.set(tool.name, tool);
      }),
      registerCommand: vi.fn(),
      getAllTools: vi.fn(() => [...tools.values()]),
      on: vi.fn((event: string, handler: any) => {
        const previous = handlers.get(event);
        handlers.set(event, async (...args: any[]) => {
          await previous?.(...args);
          return handler(...args);
        });
      }),
      events: {
        emit: vi.fn(),
        on: vi.fn((event: string, handler: any) => {
          eventHandlers.set(event, handler);
          return vi.fn();
        }),
      },
      appendEntry: vi.fn(),
      sendMessage: vi.fn(() => {
        throw new Error("stale extension context");
      }),
    } as any,
    tools,
    handlers,
    eventHandlers,
  };
}

function makeHeadlessCtx() {
  return {
    hasUI: false,
    ui: {
      setStatus: vi.fn(),
      setWidget: vi.fn(),
    },
    cwd: "/tmp",
    model: undefined,
    modelRegistry: {
      find: vi.fn(),
      getAvailable: vi.fn(() => []),
    },
    sessionManager: {
      getSessionId: vi.fn(() => "session-1"),
      getSessionFile: vi.fn(() => "/sessions/parent.jsonl"),
      getBranch: vi.fn(() => []),
    },
    getSystemPrompt: vi.fn(() => "parent prompt"),
    isProjectTrusted: () => false,
    thinkingLevel: "off",
  } as any;
}

describe("print mode background notifications", () => {
  let isolatedAgentDir: string | undefined;

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    if (isolatedAgentDir) rmSync(isolatedAgentDir, { recursive: true, force: true });
    isolatedAgentDir = undefined;
  });

  it("keeps Esc wired for later work in the same turn after an explicit background stop", async () => {
    isolatedAgentDir = mkdtempSync(join(tmpdir(), "subagents-print-mode-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", isolatedAgentDir);
    const { pi, handlers, eventHandlers } = makePi();
    const abortAll = vi.spyOn(SubagentManager.prototype, "abortAll");
    subagentsExtension(pi);
    const parent = new AbortController();
    await handlers.get("turn_start")({}, { ...makeHeadlessCtx(), signal: parent.signal });
    eventHandlers.get("pi:background:stop")({});
    expect(abortAll).toHaveBeenCalledOnce();
    abortAll.mockClear();
    parent.abort();
    expect(abortAll).toHaveBeenCalledOnce();
    await handlers.get("session_shutdown")({}, makeHeadlessCtx());
  });

  it.each([false, true])("persists completion and drops withheld nudges only on explicit stop (%s)", async stop => {
    // Do not inherit a user's global agent definitions: they may disable or
    // override the built-in general-purpose type the test deliberately uses.
    isolatedAgentDir = mkdtempSync(join(tmpdir(), "subagents-print-mode-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", isolatedAgentDir);
    vi.mocked(createSubagentSession).mockResolvedValue(
      toSubagentSession(createSubagentSessionStub(createMockSession(), "/sessions/child.jsonl")),
    );

    const { pi, tools, handlers, eventHandlers } = makePi();
    subagentsExtension(pi);
    expect(pi.registerCommand.mock.calls.map(([name]: [string]) => name)).toEqual([
      "subagents:settings",
      "subagents:agents",
      "subagents:sessions",
    ]);
    expect([...tools.keys()]).toEqual(["subagent", "get_subagent_result", "steer_subagent"]);
    vi.useFakeTimers();

    // Fire session_start so runtime.currentCtx is populated for buildSnapshot
    const ctx = makeHeadlessCtx();
    await handlers.get("session_start")?.({}, ctx);
    await handlers.get("before_agent_start")?.({
      systemPrompt: "parent prompt",
      systemPromptOptions: { cwd: "/tmp" },
    }, ctx);
    await handlers.get("agent_start")?.({}, ctx);

    const agentTool = tools.get("subagent");
    const launch = await agentTool.execute(
      "tool-call-1",
      {
        prompt: "reply done",
        description: "tiny child",
        subagent_type: "general-purpose",
        run_in_background: true,
      },
      undefined,
      undefined,
      makeHeadlessCtx(),
    );

    expect(launch.content[0]?.text).toContain("Agent started in background.");
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(100); // allow the scheduled background run to settle
    expect(pi.events.emit.mock.calls.filter(([name]: string[]) => name === "pi:background:state")).toEqual([
      ["pi:background:state", { source: "pi-subagents", active: true }],
      ["pi:background:state", { source: "pi-subagents", active: false }],
    ]);
    expect(pi.sendMessage).not.toHaveBeenCalled();
    if (stop) eventHandlers.get("pi:background:stop")({});
    await handlers.get("agent_settled")?.({}, ctx);

    expect(createSubagentSession).toHaveBeenCalled();
    expect(pi.events.emit).toHaveBeenCalledWith("subagents:completed", expect.anything());
    expect(pi.appendEntry).toHaveBeenCalledWith("subagents:record", expect.anything());
    expect(pi.sendMessage).toHaveBeenCalledTimes(stop ? 0 : 1);

    await handlers.get("session_shutdown")?.({}, makeHeadlessCtx());
  });
});
