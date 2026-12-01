/**
 * widget-renderer.ts — Pure rendering functions for the agent widget.
 *
 * All functions are stateless: they receive data and return formatted strings.
 * No timers, no SDK types, no side effects. Consumed by AgentWidget.
 */

import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { AgentConfigLookup } from "#src/config/agent-types";
import type { SubagentProgress } from "#src/lifecycle/progress";
import type { SessionModelConfig } from "#src/lifecycle/subagent-session";
import type { SubagentOutcome, SubagentPhase } from "#src/lifecycle/subagent-state";
import type { LifetimeUsage } from "#src/lifecycle/usage";
import { getLifetimeTotal } from "#src/lifecycle/usage";
import type { SubagentType } from "#src/types";
import {
	describeActivity,
	formatMs,
	formatObservedActivity,
	formatSessionTokens,
	formatTurns,
	getDisplayName,
	getOutcomeLabel,
	type Theme,
} from "#src/ui/display";
import { GLYPHS, SPINNER } from "#src/ui/glyphs";

// ── Data interfaces ──────────────────────────────────────────────────────────

/** Minimal agent snapshot for rendering — no class methods, no mutation surface. */
export interface WidgetAgent {
	readonly id: string;
	readonly type: SubagentType;
	readonly phase: SubagentPhase;
	readonly outcome?: SubagentOutcome;
	readonly description: string;
	readonly toolUses: number;
	readonly startedAt: number;
	readonly completedAt?: number;
	readonly error?: string;
	readonly lifetimeUsage?: Readonly<LifetimeUsage>;
	readonly compactionCount: number;
	// Live activity (folded from the former WidgetActivity — precomputed by AgentWidget)
	readonly invocationTurnCount: number;
	readonly maxTurns?: number;
	readonly activeTools: ReadonlyMap<string, string>;
	readonly responseText: string;
	/** Context-window utilisation (0–100), or null when unavailable. */
	readonly contextPercent: number | null;
	readonly modelConfig?: SessionModelConfig;
	readonly progress?: SubagentProgress;
}

// ── Per-agent rendering ──────────────────────────────────────────────────────

const DESCRIPTION_GAP = "  ";
const MIN_DESCRIPTION_WIDTH = visibleWidth(`${DESCRIPTION_GAP}x…`);

interface AgentHeader {
	leading: string;
	description: string;
	modelConfig?: SessionModelConfig;
	stats: string;
	status?: string;
	fullStatus?: string;
}

function fitEssentialHeader(header: AgentHeader, separator: string, theme: Theme, width: number): string {
	const { leading, modelConfig, status = "" } = header;
	if (modelConfig) {
		const { modelName, thinkingLevel } = modelConfig;
		const suffix = ` / ${thinkingLevel}`;
		const nameWidth = width - visibleWidth(leading + separator + suffix + status);
		if (nameWidth > 0) {
			const model = `${truncateToWidth(modelName, nameWidth, "…")}${suffix}`;
			return leading + separator + theme.fg("muted", model) + status;
		}
		// 模型名放不下时，仍优先保留思考等级和短终态。
		const compact = separator + theme.fg("muted", thinkingLevel) + status;
		const leadingWidth = width - visibleWidth(compact);
		if (leadingWidth > 0) return truncateToWidth(leading, leadingWidth, "…") + compact;
	}
	const leadingWidth = width - visibleWidth(status);
	return leadingWidth > 0 ? truncateToWidth(leading, leadingWidth, "…") + status : truncateToWidth(leading, width);
}

function renderAgentHeader(header: AgentHeader, theme: Theme, width?: number): string {
	const { leading, description, modelConfig, stats, status = "", fullStatus = status } = header;
	const separator = ` ${theme.fg("dim", "·")} `;
	const model = modelConfig ? separator + theme.fg("muted", `${modelConfig.modelName} / ${modelConfig.thinkingLevel}`) : "";
	const descriptionText = description ? DESCRIPTION_GAP + description : "";
	const tail = separator + stats;
	const full = leading + descriptionText + model + tail + fullStatus;
	if (width === undefined || visibleWidth(full) <= width) return full;

	// Reserve columns for identity, actual model and outcome before adding optional detail.
	const essential = leading + model + status;
	const spare = width - visibleWidth(essential);
	if (spare < 0) return fitEssentialHeader(header, separator, theme, width);
	if (spare === 0) return essential;
	const fittedDescription = description && spare >= MIN_DESCRIPTION_WIDTH ? truncateToWidth(descriptionText, spare) : "";
	const fittedTail = visibleWidth(fittedDescription + tail) <= spare ? tail : "";
	const fitted = leading + fittedDescription + model + fittedTail;
	return fitted + (visibleWidth(fitted + fullStatus) <= width ? fullStatus : status);
}

/** Render a single finished agent line (no tree connector prefix). */
export function renderFinishedLine(
	agent: WidgetAgent,
	registry: AgentConfigLookup,
	theme: Theme,
	width?: number,
): string {
	const name = getDisplayName(agent.type, registry);
	const duration = formatMs((agent.completedAt ?? Date.now()) - agent.startedAt);

	let icon: string;
	let statusText = "";
	let fullStatus: string | undefined;
	if (agent.outcome === "completed") {
		icon = theme.fg("success", GLYPHS.success);
	} else if (agent.outcome === "error") {
		icon = theme.fg("error", GLYPHS.failure);
		statusText = theme.fg("error", " error");
		if (agent.error) fullStatus = theme.fg("error", ` error: ${agent.error.slice(0, 60)}`);
	} else {
		// Every other terminal outcome renders with failure styling.
		icon = theme.fg("error", GLYPHS.failure);
		statusText = theme.fg("warning", ` ${getOutcomeLabel(agent.outcome)}`);
	}

	const parts: string[] = [];
	parts.push(formatTurns(agent.invocationTurnCount, agent.maxTurns));
	if (agent.toolUses > 0) parts.push(`${agent.toolUses} tool use${agent.toolUses === 1 ? "" : "s"}`);
	parts.push(duration);

	return renderAgentHeader({
		leading: `${icon} ${theme.fg("dim", name)}`,
		description: agent.description ? theme.fg("dim", agent.description) : "",
		modelConfig: agent.modelConfig,
		stats: theme.fg("dim", parts.join(" · ")),
		status: statusText,
		fullStatus,
	}, theme, width);
}

/** Render a single running agent as header + activity line pair (no tree connector prefix). */
export function renderRunningLines(
	agent: WidgetAgent,
	registry: AgentConfigLookup,
	spinnerFrame: number,
	theme: Theme,
	width?: number,
): [header: string, activity: string] {
	const name = getDisplayName(agent.type, registry);
	const elapsed = formatMs(Date.now() - agent.startedAt);

	const tokens = getLifetimeTotal(agent.lifetimeUsage);
	const tokenText = tokens > 0 ? formatSessionTokens(tokens, agent.contextPercent, theme, agent.compactionCount) : "";

	const parts: string[] = [];
	parts.push(formatTurns(agent.invocationTurnCount, agent.maxTurns));
	if (agent.toolUses > 0) parts.push(`${agent.toolUses} tool use${agent.toolUses === 1 ? "" : "s"}`);
	if (tokenText) parts.push(tokenText);
	parts.push(elapsed);
	const statsText = parts.join(" · ");

	const frame = SPINNER[spinnerFrame % SPINNER.length];
	const activityText = agent.progress ? formatObservedActivity(agent.progress.activity) : describeActivity(agent.activeTools, agent.responseText);
	const progressAge = agent.progress?.sinceLastProgressMs;
	const recentProgress = progressAge === undefined ? "" : ` · 最近进展：${formatMs(progressAge)}前`;

	const header = renderAgentHeader({
		leading: `${theme.fg("accent", frame)} ${theme.bold(name)}`,
		description: agent.description ? theme.fg("muted", agent.description) : "",
		modelConfig: agent.modelConfig,
		stats: theme.fg("dim", statsText),
	}, theme, width);
	const activityLine = theme.fg("dim", `  ${GLYPHS.subLine}  ${activityText}${recentProgress}`);

	return [header, activityLine];
}

// ── Full widget rendering ────────────────────────────────────────────────────

/** Maximum number of rendered lines before overflow collapse kicks in. */
const MAX_WIDGET_LINES = 12;

interface AgentCategories {
	running: WidgetAgent[];
	queued: WidgetAgent[];
	finished: WidgetAgent[];
}

/** Partition agents into rendering buckets. */
function categorizeAgents(
	agents: readonly WidgetAgent[],
	shouldShowFinished: (agentId: string, outcome: SubagentOutcome | undefined) => boolean,
): AgentCategories {
	return {
		running: agents.filter(a => a.phase === "running"),
		queued: agents.filter(a => a.phase === "queued"),
		finished: agents.filter(
			a => a.phase === "terminal" && a.completedAt != null
				&& shouldShowFinished(a.id, a.outcome),
		),
	};
}

interface WidgetSections {
	finishedLines: string[];
	runningLines: [string, string][];
	queuedLine: string | undefined;
}

/** Render each agent bucket into pre-formatted lines with ├─ tree connectors. */
function buildSections(
	categories: AgentCategories,
	registry: AgentConfigLookup,
	spinnerFrame: number,
	theme: Theme,
	terminalWidth: number,
	truncate: (line: string) => string,
): WidgetSections {
	const prefix = `${theme.fg("dim", "\u251C\u2500")} `;
	const rowWidth = Math.max(0, terminalWidth - visibleWidth(prefix));
	const finishedLines: string[] = [];
	for (const a of categories.finished) {
		finishedLines.push(truncate(prefix + renderFinishedLine(a, registry, theme, rowWidth)));
	}

	const runningLines: [string, string][] = [];
	for (const a of categories.running) {
		const [header, act] = renderRunningLines(a, registry, spinnerFrame, theme, rowWidth);
		runningLines.push([
			truncate(prefix + header),
			truncate(theme.fg("dim", "\u2502  ") + act),
		]);
	}

	const queuedLine = categories.queued.length > 0
		? truncate(prefix + `${theme.fg("muted", GLYPHS.queued)} ${theme.fg("dim", `${categories.queued.length} queued`)}`)
		: undefined;

	return { finishedLines, runningLines, queuedLine };
}

/**
 * Assemble widget lines when total body fits within MAX_WIDGET_LINES.
 * Fixes the last tree connector: ├─ → └─, and │ → space for the running-agent activity line.
 */
function assembleWithinBudget(heading: string, sections: WidgetSections): string[] {
	const { finishedLines, runningLines, queuedLine } = sections;
	const lines: string[] = [heading, ...finishedLines];
	for (const pair of runningLines) lines.push(...pair);
	if (queuedLine) lines.push(queuedLine);

	// Fix last connector: swap \u251C\u2500 \u2192 \u2514\u2500.
	if (lines.length > 1) {
		const last = lines.length - 1;
		lines[last] = lines[last].replace("\u251C\u2500", "\u2514\u2500");
		if (runningLines.length > 0 && !queuedLine) {
			if (last >= 2) {
				lines[last - 1] = lines[last - 1].replace("\u251C\u2500", "\u2514\u2500");
				lines[last] = lines[last].replace("\u2502  ", "   ");
			}
		}
	}
	return lines;
}

/**
 * Assemble widget lines when total body exceeds MAX_WIDGET_LINES.
 * Prioritizes running > queued > finished and appends an overflow indicator.
 */
function assembleOverflow(
	heading: string,
	sections: WidgetSections,
	maxBody: number,
	truncate: (line: string) => string,
	theme: Theme,
): string[] {
	const { finishedLines, runningLines, queuedLine } = sections;
	const lines: string[] = [heading];
	let budget = maxBody - 1;
	let hiddenRunning = 0;
	let hiddenFinished = 0;

	for (const pair of runningLines) {
		if (budget >= 2) {
			lines.push(...pair);
			budget -= 2;
		} else {
			hiddenRunning++;
		}
	}

	if (queuedLine && budget >= 1) {
		lines.push(queuedLine);
		budget--;
	}

	for (const fl of finishedLines) {
		if (budget >= 1) {
			lines.push(fl);
			budget--;
		} else {
			hiddenFinished++;
		}
	}

	const overflowParts: string[] = [];
	if (hiddenRunning > 0) overflowParts.push(`${hiddenRunning} running`);
	if (hiddenFinished > 0) overflowParts.push(`${hiddenFinished} finished`);
	const overflowText = overflowParts.join(", ");
	lines.push(truncate(theme.fg("dim", "\u2514\u2500") + ` ${theme.fg("dim", `+${hiddenRunning + hiddenFinished} more (${overflowText})`)}`));
	return lines;
}

/** Pure rendering of the widget body. Returns lines to display. */
export function renderWidgetLines(params: {
	agents: readonly WidgetAgent[];
	registry: AgentConfigLookup;
	spinnerFrame: number;
	terminalWidth: number;
	theme: Theme;
	shouldShowFinished: (agentId: string, outcome: SubagentOutcome | undefined) => boolean;
}): string[] {
	const { agents, registry, spinnerFrame, terminalWidth, theme, shouldShowFinished } = params;

	const { running, queued, finished } = categorizeAgents(agents, shouldShowFinished);

	const hasActive = running.length > 0 || queued.length > 0;
	const hasFinished = finished.length > 0;

	if (!hasActive && !hasFinished) return [];

	const truncate = (line: string) => truncateToWidth(line, terminalWidth);
	const headingColor = hasActive ? "accent" : "dim";
	const headingIcon = hasActive ? GLYPHS.agentsActive : GLYPHS.agentsIdle;

	const { finishedLines, runningLines, queuedLine } = buildSections(
		{ running, queued, finished },
		registry,
		spinnerFrame,
		theme,
		terminalWidth,
		truncate,
	);

	// Assemble with overflow cap (heading takes 1 line).
	const maxBody = MAX_WIDGET_LINES - 1;
	const totalBody = finishedLines.length + runningLines.length * 2 + (queuedLine ? 1 : 0);
	const heading = truncate(theme.fg(headingColor, headingIcon) + " " + theme.fg(headingColor, "Agents"));

	if (totalBody <= maxBody) {
		return assembleWithinBudget(heading, { finishedLines, runningLines, queuedLine });
	}
	return assembleOverflow(heading, { finishedLines, runningLines, queuedLine }, maxBody, truncate, theme);
}
