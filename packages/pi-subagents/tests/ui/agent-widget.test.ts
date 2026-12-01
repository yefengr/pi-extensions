import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentTypeRegistry } from "#src/config/agent-types";
import type { Subagent } from "#src/lifecycle/subagent";
import type { SubagentManager } from "#src/lifecycle/subagent-manager";
import { SubagentSession } from "#src/lifecycle/subagent-session";
import type { SubagentOutcome, SubagentPhase } from "#src/lifecycle/subagent-state";
import type { CompactionInfo, ThinkingLevel } from "#src/types";
import { AgentWidget, assembleWidgetState, type UICtx } from "#src/ui/agent-widget";
import { makeModel } from "#test/helpers/make-model";
import { createTestSubagent, makeStubExecution } from "#test/helpers/make-subagent";
import { createMockSession, toAgentSession } from "#test/helpers/mock-session";
import { STUB_SNAPSHOT } from "#test/helpers/stub-ctx";
import { createChildLifecycleMock } from "#test/helpers/subagent-session-io";

// Minimal agent fixture — only the three fields AgentSummary requires.
function makeAgent(overrides: { id?: string; phase?: SubagentPhase; outcome?: SubagentOutcome; completedAt?: number } = {}) {
	return {
		id: "agent-1",
		phase: "terminal" as const,
		outcome: "completed" as const,
		completedAt: 5000,
		...overrides,
	};
}

// shouldShowFinished stub that always returns true (default) or a fixed value.
const alwaysShow = () => true;
const neverShow = () => false;

// Build a widget over a manager stub whose listAgents() returns a fixed list,
// plus a recording UICtx. setWidgetCalls captures the `content` arg of each
// setWidget call: a function means the widget is registered/visible; undefined
// means it was cleared (the finished agent has aged out).
// Fixtures default to a background invocation so they survive the widget's
// background-only filter; per-agent `invocation` overrides the default.
function makeWidget(
	agents: Array<{ id: string; phase: SubagentPhase; outcome?: SubagentOutcome; completedAt?: number; invocation?: { runInBackground: boolean } }>,

) {
	const manager = {
		listAgents: () => agents.map(a => ({ invocation: { runInBackground: true }, isBackground: a.invocation?.runInBackground ?? true, ...a })),
	} as unknown as SubagentManager;
	const registry = new AgentTypeRegistry(() => new Map());
	const widget = new AgentWidget(manager, registry);
	const setWidgetCalls: unknown[] = [];
	const ui: UICtx = {
		setStatus: () => {},
		setWidget: (_key, content) => {
			setWidgetCalls.push(content);
		},
	};
	widget.setUICtx(ui);
	const lastContent = () => setWidgetCalls.at(-1);
	return { widget, lastContent };
}

describe("assembleWidgetState", () => {
	describe("empty list", () => {
		it("returns all-zero/false state for an empty agent list", () => {
			expect(assembleWidgetState([], alwaysShow)).toEqual({
				runningCount: 0,
				queuedCount: 0,
				hasFinished: false,
				hasActive: false,
			});
		});
	});

	describe("running agents", () => {
		it("counts a single running agent", () => {
			const state = assembleWidgetState(
				[makeAgent({ phase: "running", completedAt: undefined })],
				alwaysShow,
			);
			expect(state.runningCount).toBe(1);
			expect(state.queuedCount).toBe(0);
			expect(state.hasFinished).toBe(false);
			expect(state.hasActive).toBe(true);
		});

		it("counts multiple running agents", () => {
			const agents = [
				makeAgent({ id: "a1", phase: "running", completedAt: undefined }),
				makeAgent({ id: "a2", phase: "running", completedAt: undefined }),
				makeAgent({ id: "a3", phase: "running", completedAt: undefined }),
			];
			expect(assembleWidgetState(agents, alwaysShow).runningCount).toBe(3);
		});
	});

	describe("queued agents", () => {
		it("counts a single queued agent", () => {
			const state = assembleWidgetState(
				[makeAgent({ phase: "queued", completedAt: undefined })],
				alwaysShow,
			);
			expect(state.runningCount).toBe(0);
			expect(state.queuedCount).toBe(1);
			expect(state.hasFinished).toBe(false);
			expect(state.hasActive).toBe(true);
		});

		it("counts multiple queued agents", () => {
			const agents = [
				makeAgent({ id: "a1", phase: "queued", completedAt: undefined }),
				makeAgent({ id: "a2", phase: "queued", completedAt: undefined }),
			];
			expect(assembleWidgetState(agents, alwaysShow).queuedCount).toBe(2);
		});
	});

	describe("finished agents", () => {
		it("sets hasFinished when a completed agent has completedAt and shouldShowFinished returns true", () => {
			const state = assembleWidgetState(
				[makeAgent({ phase: "terminal", outcome: "completed", completedAt: 5000 })],
				alwaysShow,
			);
			expect(state.hasFinished).toBe(true);
			expect(state.hasActive).toBe(false);
		});

		it("does not set hasFinished when shouldShowFinished returns false", () => {
			const state = assembleWidgetState(
				[makeAgent({ phase: "terminal", outcome: "completed", completedAt: 5000 })],
				neverShow,
			);
			expect(state.hasFinished).toBe(false);
		});

		it("does not set hasFinished when completedAt is absent", () => {
			const state = assembleWidgetState(
				[makeAgent({ phase: "terminal", outcome: "error", completedAt: undefined })],
				alwaysShow,
			);
			expect(state.hasFinished).toBe(false);
		});

		it("passes agentId and outcome to shouldShowFinished", () => {
			const calls: Array<{ id: string; outcome: SubagentOutcome | undefined }> = [];
			assembleWidgetState(
				[makeAgent({ id: "agent-42", phase: "terminal", outcome: "error", completedAt: 9000 })],
				(id, outcome) => { calls.push({ id, outcome }); return true; },
			);
			expect(calls).toEqual([{ id: "agent-42", outcome: "error" }]);
		});

		it("sets hasFinished for error status agents when shouldShowFinished returns true", () => {
			const state = assembleWidgetState(
				[makeAgent({ phase: "terminal", outcome: "error", completedAt: 5000 })],
				alwaysShow,
			);
			expect(state.hasFinished).toBe(true);
		});
	});

	describe("mixed states", () => {
		it("counts running and queued independently", () => {
			const agents = [
				makeAgent({ id: "a1", phase: "running", completedAt: undefined }),
				makeAgent({ id: "a2", phase: "running", completedAt: undefined }),
				makeAgent({ id: "a3", phase: "queued", completedAt: undefined }),
			];
			const state = assembleWidgetState(agents, alwaysShow);
			expect(state.runningCount).toBe(2);
			expect(state.queuedCount).toBe(1);
			expect(state.hasActive).toBe(true);
			expect(state.hasFinished).toBe(false);
		});

		it("reports both hasActive and hasFinished when present", () => {
			const agents = [
				makeAgent({ id: "a1", phase: "running", completedAt: undefined }),
				makeAgent({ id: "a2", phase: "terminal", outcome: "completed", completedAt: 5000 }),
			];
			const state = assembleWidgetState(agents, alwaysShow);
			expect(state.hasActive).toBe(true);
			expect(state.hasFinished).toBe(true);
			expect(state.runningCount).toBe(1);
		});

		it("running agents are not counted as finished even if completedAt is set", () => {
			// Unusual but defensive: a running agent with a completedAt should
			// be counted as running, not finished.
			const state = assembleWidgetState(
				[makeAgent({ phase: "running", completedAt: 5000 })],
				alwaysShow,
			);
			expect(state.runningCount).toBe(1);
			expect(state.hasFinished).toBe(false);
		});
	});

	describe("hasActive derivation", () => {
		it("is false when only finished agents exist", () => {
			const state = assembleWidgetState(
				[makeAgent({ phase: "terminal", outcome: "completed", completedAt: 5000 })],
				alwaysShow,
			);
			expect(state.hasActive).toBe(false);
		});

		it("is true with any running agent", () => {
			const state = assembleWidgetState(
				[makeAgent({ phase: "running", completedAt: undefined })],
				neverShow,
			);
			expect(state.hasActive).toBe(true);
		});

		it("is true with any queued agent", () => {
			const state = assembleWidgetState(
				[makeAgent({ phase: "queued", completedAt: undefined })],
				neverShow,
			);
			expect(state.hasActive).toBe(true);
		});
	});
});

describe("AgentWidget — projection reads activity off Subagent records", () => {
	it("surfaces turnCount, activeTools, and responseText from the record via renderWidget", () => {
		const record = createTestSubagent({
			phase: "running",
			completedAt: undefined,
			startedAt: Date.now() - 100,
			invocationTurnCount: 3,
			activeTools: ["read"],
			invocation: { runInBackground: true },
		});
		const manager = { listAgents: () => [record] } as unknown as SubagentManager;
		const registry = new AgentTypeRegistry(() => new Map());
		const widget = new AgentWidget(manager, registry);

		let renderFn: ((tui: unknown, theme: unknown) => { render(): string[] }) | undefined;
		const ui: UICtx = {
			setStatus: () => {},
			setWidget: (_key, content) => {
				if (typeof content === "function") renderFn = content as typeof renderFn;
			},
		};
		widget.setUICtx(ui);
		widget.update();

		expect(renderFn).toBeDefined();
		const stubTui = { terminal: { columns: 200 }, requestRender: () => {} };
		const stubTheme = { fg: (_: string, t: string) => t, bold: (t: string) => t };
		const lines = renderFn!(stubTui, stubTheme).render();
		const allText = lines.join("\n");
		// Turn 3 from the record should appear
		expect(allText).toContain("↻3");
		// The shared progress projection preserves the observed tool name.
		expect(allText).toContain("正在执行工具：read");
	});
});

describe("AgentWidget.update self-seeds finished agents", () => {
	it("seeds a completed agent so it ages out after one turn", () => {
		const { widget, lastContent } = makeWidget([{ id: "a1", phase: "terminal", outcome: "completed", completedAt: 5000 }]);
		widget.update();
		// Registered/visible: the last setWidget content is a render callback.
		expect(typeof lastContent()).toBe("function");
		// One turn ages the seeded entry to 1; completed agents linger only 1 turn.
		widget.onTurnStart();
		expect(lastContent()).toBeUndefined();
	});

	it("lingers an error agent for two turns before aging out", () => {
		const { widget, lastContent } = makeWidget([{ id: "a1", phase: "terminal", outcome: "error", completedAt: 5000 }]);
		widget.update();
		expect(typeof lastContent()).toBe("function");
		// Error agents linger 2 turns: still visible after the first.
		widget.onTurnStart();
		expect(typeof lastContent()).toBe("function");
		// Cleared after the second.
		widget.onTurnStart();
		expect(lastContent()).toBeUndefined();
	});

	it("does not advance the linger age on repeated update() without a turn", () => {
		const { widget, lastContent } = makeWidget([{ id: "a1", phase: "terminal", outcome: "completed", completedAt: 5000 }]);
		widget.update();
		widget.update();
		widget.update();
		// update() seeds at most once and never ages — the agent is still visible.
		expect(typeof lastContent()).toBe("function");
		widget.onTurnStart();
		expect(lastContent()).toBeUndefined();
	});
});

describe("AgentWidget — self-drives from lifecycle notifications", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	const COMPACTION: CompactionInfo = { reason: "threshold", tokensBefore: 1000 };

	it("starts the update timer and renders on onSubagentStarted", () => {
		const { widget, lastContent } = makeWidget([{ id: "a1", phase: "running" }]);
		expect(vi.getTimerCount()).toBe(0);

		widget.onSubagentStarted(createTestSubagent({ id: "a1", phase: "running" }));

		expect(vi.getTimerCount()).toBe(1);
		expect(typeof lastContent()).toBe("function");
	});

	it("starts the update timer and renders on onSubagentCreated", () => {
		const { widget, lastContent } = makeWidget([{ id: "a1", phase: "queued" }]);
		expect(vi.getTimerCount()).toBe(0);

		widget.onSubagentCreated(createTestSubagent({ id: "a1", phase: "queued" }));

		expect(vi.getTimerCount()).toBe(1);
		expect(typeof lastContent()).toBe("function");
	});

	it("renders the finished agent on onSubagentCompleted", () => {
		const { widget, lastContent } = makeWidget([{ id: "a1", phase: "terminal", outcome: "completed", completedAt: 5000 }]);

		widget.onSubagentCompleted(createTestSubagent({ id: "a1", phase: "terminal", outcome: "completed" }));

		expect(typeof lastContent()).toBe("function");
	});

	it("renders on onSubagentCompacted", () => {
		const { widget, lastContent } = makeWidget([{ id: "a1", phase: "running" }]);

		widget.onSubagentCompacted(createTestSubagent({ id: "a1", phase: "running" }), COMPACTION);

		expect(typeof lastContent()).toBe("function");
	});
});

describe("AgentWidget — background rendering", () => {
	function setup(records: Subagent[]) {
		const manager = { listAgents: () => records } as unknown as SubagentManager;
		const registry = new AgentTypeRegistry(() => new Map());
		const widget = new AgentWidget(manager, registry);
		const setWidgetCalls: unknown[] = [];
		let renderFn: ((tui: unknown, theme: unknown) => { render(): string[] }) | undefined;
		const ui: UICtx = {
			setStatus: () => {},
			setWidget: (_key, content) => {
				setWidgetCalls.push(content);
				if (typeof content === "function") renderFn = content as typeof renderFn;
			},
		};
		widget.setUICtx(ui);
		const lastContent = () => setWidgetCalls.at(-1);
		const renderLines = () => {
			const stubTui = { terminal: { columns: 200 }, requestRender: () => {} };
			const stubTheme = { fg: (_: string, t: string) => t, bold: (t: string) => t };
			return renderFn!(stubTui, stubTheme).render();
		};
		return { widget, lastContent, renderLines };
	}

	it("renders the live inherited SDK model and thinking level through completion", async () => {
		const inheritedModel = makeModel({ id: "gpt-5.4", name: "GPT-5.4" });
		const record = createTestSubagent({
			phase: "running",
			sessionCreated: false,
			execution: makeStubExecution({ snapshot: { ...STUB_SNAPSHOT, model: inheritedModel, thinkingLevel: "high" } }),
		});
		const { widget, renderLines } = setup([record]);
		widget.update();
		expect(renderLines()[1]).not.toContain("GPT-5.4");

		let thinking: ThinkingLevel = "high";
		const sdk = {
			...createMockSession(),
			get model() { return inheritedModel; },
			get thinkingLevel() { return thinking; },
		};
		record.subagentSession = new SubagentSession(toAgentSession(sdk), {
			outputFile: undefined, sessionId: "child-id", sessionDir: "child-dir",
			agentName: "general-purpose", parentContext: undefined, lifecycle: createChildLifecycleMock(),
		});
		expect(renderLines()[1]).toContain("Agent  Test task · GPT-5.4 / high · ↻");
		thinking = "off";
		expect(renderLines()[1]).toContain("GPT-5.4 / off");
		record.markCompleted("done");
		widget.onSubagentCompleted(record);
		expect(renderLines()[1]).toContain("✓ Agent  Test task · GPT-5.4 / off · ↻");
		await record.releaseSession();
		expect(renderLines()[1]).not.toContain("GPT-5.4");
		widget.dispose();
	});

	it("does not guess a model from the invocation before a child session exists", () => {
		const record = createTestSubagent({
			phase: "running", sessionCreated: false, invocation: { modelName: "Requested Model", thinking: "medium" },
		});
		const { widget, renderLines } = setup([record]);
		widget.update();
		expect(renderLines()[1]).toContain("Agent  Test task · ↻");
		expect(renderLines()[1]).not.toContain("Requested Model");
		widget.dispose();
	});

	it("does not register the widget when only foreground agents exist", () => {
		const { widget, lastContent } = setup([
			createTestSubagent({
				id: "fg1",
				phase: "running",
				completedAt: undefined,
				isBackground: false,
				invocation: { runInBackground: false },
			}),
		]);
		widget.update();
		expect(lastContent()).toBeUndefined();
	});

	it("uses the current invocation mode after foreground/background resumes", () => {
		const { widget, renderLines } = setup([
			createTestSubagent({ id: "resumed-bg", phase: "running", completedAt: undefined,
				description: "background resume", isBackground: true, invocation: { runInBackground: false } }),
			createTestSubagent({ id: "resumed-fg", phase: "running", completedAt: undefined,
				description: "foreground resume", isBackground: false, invocation: { runInBackground: true } }),
		]);
		widget.update();
		const text = renderLines().join("\n");
		expect(text).toContain("background resume");
		expect(text).not.toContain("foreground resume");
	});

	it("renders only background agents when foreground and background agents are mixed", () => {
		const { widget, renderLines } = setup([
			createTestSubagent({
				id: "bg1",
				phase: "running",
				completedAt: undefined,
				description: "background task",
				invocation: { runInBackground: true },
			}),
			createTestSubagent({
				id: "fg1",
				phase: "running",
				completedAt: undefined,
				description: "foreground task",
				isBackground: false,
				invocation: { runInBackground: false },
			}),
		]);
		widget.update();
		const text = renderLines().join("\n");
		expect(text).toContain("background task");
		expect(text).not.toContain("foreground task");
	});
});
