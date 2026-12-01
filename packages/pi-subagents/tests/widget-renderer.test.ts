import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { AgentTypeRegistry } from "#src/config/agent-types";
import type { Theme } from "#src/ui/display";
import type { WidgetAgent } from "#src/ui/widget-renderer";
import { renderFinishedLine, renderRunningLines, renderWidgetLines } from "#src/ui/widget-renderer";

/** Minimal theme stub — wraps text with markup tags for assertion. */
function stubTheme(): Theme {
	return {
		fg: (color: string, text: string) => `[${color}:${text}]`,
		bold: (text: string) => `**${text}**`,
	};
}

const testRegistry = new AgentTypeRegistry(() => new Map());

function makeAgent(overrides: Partial<WidgetAgent> = {}): WidgetAgent {
	return {
		id: "agent-1",
		type: "general-purpose",
		phase: "terminal", outcome: "completed",
		description: "test task",
		toolUses: 5,
		startedAt: 1000,
		completedAt: 6000,
		compactionCount: 0,
		// Activity fields (folded from the former WidgetActivity)
		invocationTurnCount: 3,
		maxTurns: 10,
		activeTools: new Map(),
		responseText: "",
		contextPercent: null,
		...overrides,
	};
}

describe("renderFinishedLine", () => {
	const theme = stubTheme();

	it("renders completed agent with success icon and stats", () => {
		const agent = makeAgent();
		const line = renderFinishedLine(agent, testRegistry, theme);

		// Success icon
		expect(line).toContain("[success:✓]");
		// Display name (general-purpose type displayName → "Agent"; tool name is now "subagent")
		expect(line).toContain("[dim:Agent]");
		// Description
		expect(line).toContain("[dim:test task]");
		// Tool uses
		expect(line).toContain("5 tool uses");
		// Duration (5000ms = 5.0s)
		expect(line).toContain("5.0s");
		// Turn count with max
		expect(line).toContain("↻3≤10");
		// No trailing status text for completed
		expect(line).not.toContain("error");
		expect(line).not.toContain("aborted");
		expect(line).not.toContain("stopped");
	});

	it("renders singular tool use", () => {
		const agent = makeAgent({ toolUses: 1 });
		const line = renderFinishedLine(agent, testRegistry, theme);

		expect(line).toContain("1 tool use");
		expect(line).not.toContain("1 tool uses");
	});

	it("omits tool uses when zero", () => {
		const agent = makeAgent({ toolUses: 0 });
		const line = renderFinishedLine(agent, testRegistry, theme);

		expect(line).not.toContain("tool use");
	});

	it("renders turn count from agent fields (always present after record migration)", () => {
		const agent = makeAgent(); // defaults: invocationTurnCount: 3, maxTurns: 10
		const line = renderFinishedLine(agent, testRegistry, theme);
		// Finished agents now always show turn count — accepted behavior change (#421)
		expect(line).toContain("↻3≤10");
	});

	it("uses Date.now() for duration when completedAt is undefined", () => {
		const now = Date.now();
		const agent = makeAgent({ startedAt: now - 2000, completedAt: undefined });
		const line = renderFinishedLine(agent, testRegistry, theme);

		// Should show ~2.0s (may vary slightly due to test execution time)
		expect(line).toMatch(/[12]\.\ds/);
	});

	it("renders error status with error icon and message", () => {
		const agent = makeAgent({ phase: "terminal", outcome: "error", error: "something broke" });
		const line = renderFinishedLine(agent, testRegistry, theme);

		expect(line).toContain("[error:✗]");
		expect(line).toContain("[error: error: something broke]");
	});

	it("renders error status without message when error is undefined", () => {
		const agent = makeAgent({ phase: "terminal", outcome: "error" });
		const line = renderFinishedLine(agent, testRegistry, theme);

		expect(line).toContain("[error:✗]");
		expect(line).toContain("[error: error]");
	});

	it("truncates long error messages to 60 chars", () => {
		const longError = "a".repeat(80);
		const agent = makeAgent({ phase: "terminal", outcome: "error", error: longError });
		const line = renderFinishedLine(agent, testRegistry, theme);

		// Error message should be sliced to 60 chars
		expect(line).toContain("a".repeat(60));
		expect(line).not.toContain("a".repeat(61));
	});

	it("renders a cancelled terminal outcome with failure styling", () => {
		const agent = makeAgent({ phase: "terminal", outcome: "cancelled" });
		const line = renderFinishedLine(agent, testRegistry, theme);

		expect(line).toContain("[error:✗]");
		expect(line).toContain("[warning: Cancelled]");
	});

	it("renders a turn limit as a terminal failure", () => {
		const agent = makeAgent({ phase: "terminal", outcome: "turn_limit" });
		const line = renderFinishedLine(agent, testRegistry, theme);

		expect(line).toContain("[error:✗]");
		expect(line).toContain("[warning: Turn limit reached]");
	});

	it("renders normal completion with its success icon", () => {
		const agent = makeAgent({ phase: "terminal", outcome: "completed" });
		const line = renderFinishedLine(agent, testRegistry, theme);

		expect(line).toContain("[success:✓]");
	});
});

describe("renderRunningLines", () => {
	const theme = stubTheme();

	it("returns header and activity lines", () => {
		const agent = makeAgent({
			phase: "running",
			completedAt: undefined,
			activeTools: new Map([["read_1", "read"]]),
			invocationTurnCount: 2,
			maxTurns: 10,
		});
		const [header, activityLine] = renderRunningLines(agent, testRegistry, 0, theme);

		// Header contains spinner frame, bold name, description
		expect(header).toContain("[accent:⠋]");
		expect(header).toContain("**Agent**");
		expect(header).toContain("[muted:test task]");
		// Stats: turn count
		expect(header).toContain("↻2≤10");
		// Tool uses
		expect(header).toContain("5 tool uses");

		// Activity line shows what the agent is doing
		expect(activityLine).toContain("reading");
	});

	it("shows thinking when activeTools is empty and responseText is blank", () => {
		// Default makeAgent has activeTools: new Map() and responseText: ""
		const agent = makeAgent({ phase: "running", completedAt: undefined });
		const [, activityLine] = renderRunningLines(agent, testRegistry, 0, theme);

		expect(activityLine).toContain("thinking…");
	});

	it("advances spinner frame", () => {
		const agent = makeAgent({ phase: "running", completedAt: undefined });
		const [header0] = renderRunningLines(agent, testRegistry, 0, theme);
		const [header1] = renderRunningLines(agent, testRegistry, 1, theme);

		expect(header0).toContain("[accent:⠋]");
		expect(header1).toContain("[accent:⠙]");
	});

	it("includes token display when lifetimeUsage has tokens", () => {
		const agent = makeAgent({
			phase: "running",
			completedAt: undefined,
			lifetimeUsage: { input: 5000, output: 2000, cacheWrite: 1000 },
			compactionCount: 1,
			contextPercent: 45,
		});
		const [header] = renderRunningLines(agent, testRegistry, 0, theme);

		// 5000 + 2000 + 1000 = 8000 → "8.0k token"
		expect(header).toContain("8.0k token");
		// Context percent
		expect(header).toContain("45%");
		// Compaction count
		expect(header).toContain("⇊1");
	});

	it("omits token display when lifetimeUsage totals zero", () => {
		const agent = makeAgent({
			phase: "running",
			completedAt: undefined,
			lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
		});
		const [header] = renderRunningLines(agent, testRegistry, 0, theme);

		expect(header).not.toContain("token");
	});
});

describe("renderWidgetLines", () => {
	it("keeps role, model and status when resizing, restoring optional details at full width", () => {
		const description = "查找认证模块中的文件并核对角色配置🔎";
		const running = makeAgent({
			id: "running", phase: "running", completedAt: undefined, description,
			modelConfig: { modelName: "GPT-5.4", thinkingLevel: "high" },
			lifetimeUsage: { input: 1000, output: 500, cacheWrite: 0 },
		});
		const finished = makeAgent({
			id: "finished", outcome: "error", description, error: "Request failed",
			modelConfig: { modelName: "GPT-5.4", thinkingLevel: "off" },
		});
		const queued = makeAgent({
			id: "queued", phase: "queued", description: "queued task",
			modelConfig: { modelName: "Queued Model", thinkingLevel: "medium" },
		});
		const ansiTheme: Theme = {
			fg: (_color, text) => `\x1b[32m${text}\x1b[39m`,
			bold: text => `\x1b[1m${text}\x1b[22m`,
		};
		const render = (terminalWidth: number) => {
			const lines = renderWidgetLines({ agents: [running, finished, queued], registry: testRegistry,
				spinnerFrame: 0, terminalWidth, theme: ansiTheme, shouldShowFinished: () => true });
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(terminalWidth);
			return lines.map(stripTerminalSequences);
		};

		const narrow = render(40);
		expect(narrow[1]).toMatch(/✗ Agent.* · GPT-5\.4 \/ off error$/);
		expect(narrow[2]).toMatch(/⠋ Agent.* · GPT-5\.4 \/ high$/);
		expect(narrow[2]).not.toContain(description);
		expect(narrow[4]).toContain("1 queued");
		expect(narrow.join("\n")).not.toMatch(/twin|Queued Model|queued task|Request failed/);

		const wide = render(140);
		expect(wide[1]).toContain(`Agent  ${description} · GPT-5.4 / off · ↻3≤10 · 5 tool uses · 5.0s error: Request failed`);
		expect(wide[2]).toContain(`Agent  ${description} · GPT-5.4 / high · ↻3≤10 · 5 tool uses · 1.5k token`);
		expect(wide.join("\n")).not.toContain("(twin)");
		expect(render(4)).toHaveLength(5);
	});

	it("shortens a long model name before hiding thinking or the terminal outcome", () => {
		const modelConfig = { modelName: "Claude Opus 5.5 (Thinking)", thinkingLevel: "xhigh" } as const;
		const finished = makeAgent({ id: "finished", outcome: "timeout", modelConfig });
		const running = makeAgent({ id: "running", phase: "running", completedAt: undefined, modelConfig });
		const theme: Theme = { fg: (_color, text) => `\x1b[32m${text}\x1b[39m`, bold: text => text };
		const render = (terminalWidth: number) => {
			const lines = renderWidgetLines({ agents: [finished, running], registry: testRegistry,
				spinnerFrame: 0, terminalWidth, theme, shouldShowFinished: () => true });
			for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(terminalWidth);
			return lines.map(stripTerminalSequences);
		};

		const narrow = render(40);
		expect(narrow[1]).toMatch(/✗ Agent · Claude.* \/ xhigh Timed out$/);
		expect(narrow[2]).toMatch(/⠋ Agent · Claude.* \/ xhigh$/);
		expect(narrow[1]).not.toContain(modelConfig.modelName);
		expect(render(25)[1]).toMatch(/xhigh Timed out$/);
		expect(render(140)[1]).toContain(modelConfig.modelName);
	});

	it.each([24, 40, 100])("keeps observed progress labels within %s terminal columns", (terminalWidth) => {
		const agent = makeAgent({ phase: "running", completedAt: undefined,
			progress: { activity: "Running tools: read, bash", invocationTurnCount: 3, maxTurns: 10,
				lastProgressAt: 1000, sinceLastProgressMs: 60_000 } });
		const lines = renderWidgetLines({ agents: [agent], registry: testRegistry, spinnerFrame: 0,
			terminalWidth, theme: { fg: (_color, text) => text, bold: text => text }, shouldShowFinished: () => true });
		expect(lines).toHaveLength(3);
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(terminalWidth);
		if (terminalWidth === 100) expect(lines[2]).toContain("最近进展");
	});
	const theme = stubTheme();

	it("renders a single running agent with heading and tree connectors", () => {
		const agent = makeAgent({ phase: "running", completedAt: undefined, invocationTurnCount: 1 });

		const lines = renderWidgetLines({
			agents: [agent],
			registry: testRegistry,
			spinnerFrame: 0,
			terminalWidth: 200,
			theme,
			shouldShowFinished: () => true,
		});

		// Heading with active indicator
		expect(lines[0]).toContain("●");
		expect(lines[0]).toContain("Agents");
		// Header line with └─ (last item uses └─ not ├─)
		expect(lines[1]).toContain("└─");
		expect(lines[1]).toContain("**Agent**");
		// Activity line — uses space indent (not │) since it's the last agent
		expect(lines[2]).not.toContain("│");
		expect(lines[2]).toContain("⎿");
		// Total: 3 lines (heading + header + activity)
		expect(lines).toHaveLength(3);
	});

	it("renders mixed running + finished + queued agents", () => {
		const running = makeAgent({ id: "r1", phase: "running", completedAt: undefined });
		const finished = makeAgent({ id: "f1", phase: "terminal", outcome: "completed", completedAt: 6000, invocationTurnCount: 5 });
		const queued = makeAgent({ id: "q1", phase: "queued", completedAt: undefined });

		const lines = renderWidgetLines({
			agents: [running, finished, queued],
			registry: testRegistry,
			spinnerFrame: 0,
			terminalWidth: 200,
			theme,
			shouldShowFinished: () => true,
		});

		// Heading (active because running+queued exist)
		expect(lines[0]).toContain("[accent:\u25cf]");
		// Finished first, then running, then queued
		// finished line (1 line)
		expect(lines[1]).toContain("[success:\u2713]");
		// running header (1 line) + activity (1 line)
		expect(lines[2]).toContain("**Agent**");
		expect(lines[3]).toContain("\u23bf");
		// queued line (last item, uses \u2514\u2500)
		expect(lines[4]).toContain("\u2514\u2500");
		expect(lines[4]).toContain("1 queued");
		// Total: 5 lines
		expect(lines).toHaveLength(5);
	});

	it("filters finished agents via shouldShowFinished", () => {
		const finished1 = makeAgent({ id: "f1", phase: "terminal", outcome: "completed", completedAt: 6000 });
		const finished2 = makeAgent({ id: "f2", phase: "terminal", outcome: "error", completedAt: 6000 });

		const lines = renderWidgetLines({
			agents: [finished1, finished2],
			registry: testRegistry,
			spinnerFrame: 0,
			terminalWidth: 200,
			theme,
			// Only show f1, filter out f2
			shouldShowFinished: (id) => id === "f1",
		});

		// Heading + 1 finished line
		expect(lines).toHaveLength(2);
		expect(lines[1]).toContain("[success:\u2713]");
		expect(lines[1]).not.toContain("error");
	});

	it("overflows when too many agents, prioritizing running > queued > finished", () => {
		// MAX_WIDGET_LINES = 12: heading takes 1, max body = 11.
		// 6 running agents = 12 body lines, which exceeds maxBody (11).
		// With 1 line reserved for overflow indicator, budget = 10.
		// 5 running agents fit (10 lines), 1 hidden.
		const agents: WidgetAgent[] = [];
		for (let i = 0; i < 6; i++) {
			agents.push(makeAgent({ id: `r${i}`, phase: "running", completedAt: undefined }));
		}
		// Add a finished agent — should be hidden since running takes priority
		agents.push(makeAgent({ id: "f1", phase: "terminal", outcome: "completed", completedAt: 6000 }));

		const lines = renderWidgetLines({
			agents,
			registry: testRegistry,
			spinnerFrame: 0,
			terminalWidth: 200,
			theme,
			shouldShowFinished: () => true,
		});

		// heading(1) + 5 running*2(10) + overflow(1) = 12
		expect(lines).toHaveLength(12);
		// Last line is overflow indicator
		const lastLine = lines[lines.length - 1];
		expect(lastLine).toContain("+2 more");
		expect(lastLine).toContain("1 running");
		expect(lastLine).toContain("1 finished");
	});

	it("returns empty array when no agents to show", () => {
		const lines = renderWidgetLines({
			agents: [],
			registry: testRegistry,
			spinnerFrame: 0,
			terminalWidth: 200,
			theme,
			shouldShowFinished: () => true,
		});

		expect(lines).toEqual([]);
	});

	it("returns empty when all finished agents are filtered out", () => {
		const agent = makeAgent({ phase: "terminal", outcome: "completed", completedAt: 6000 });

		const lines = renderWidgetLines({
			agents: [agent],
			registry: testRegistry,
			spinnerFrame: 0,
			terminalWidth: 200,
			theme,
			shouldShowFinished: () => false,
		});

		expect(lines).toEqual([]);
	});

	it("uses dim heading when only finished agents are visible", () => {
		const agent = makeAgent({ phase: "terminal", outcome: "completed", completedAt: 6000 });

		const lines = renderWidgetLines({
			agents: [agent],
			registry: testRegistry,
			spinnerFrame: 0,
			terminalWidth: 200,
			theme,
			shouldShowFinished: () => true,
		});

		// Dim heading with open circle
		expect(lines[0]).toContain("[dim:\u25cb]");
		expect(lines[0]).toContain("[dim:Agents]");
	});
});
