import { stripVTControlCharacters } from "node:util";
import { getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Markdown, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { oneLineText, safeText } from "./presentation.ts";
import type { DeliveryCard } from "./types.ts";

interface DeliveryCardOptions {
  expanded: boolean;
  outputPad?: number;
  keyHint?: (binding: "app.tools.expand", description: string) => string;
}

const MAX_TASKS = 3;
const MAX_PREVIEW_COLUMNS = 96;
const TITLE = "监听结果";
const EXPAND_DESCRIPTION = "展开详情";

function fallbackText(fallback: unknown): string {
  if (typeof fallback === "string") return fallback;
  if (!Array.isArray(fallback)) return "";
  return fallback.flatMap((part: unknown) => (
    part && typeof part === "object" && "type" in part && part.type === "text"
      && "text" in part && typeof part.text === "string" ? [part.text] : []
  )).join("\n");
}

function collapsedRows(card: DeliveryCard | undefined, options: DeliveryCardOptions, theme: Theme): string[] {
  const rows = [theme.fg("accent", theme.bold(TITLE))];
  if (card) {
    const { tasks } = card;
    const events = tasks.reduce((sum, task) => sum + task.eventCount, 0);
    const warnings = tasks.reduce((sum, task) => sum + task.warnings.length, 0);
    const shown = [
      ...tasks.filter((task) => task.warnings.length > 0),
      ...tasks.filter((task) => task.warnings.length === 0),
    ].slice(0, MAX_TASKS);
    let shownEvents = 0;
    let shownWarnings = 0;
    rows.push(theme.fg("muted", `${events} 个事件`));
    for (const task of shown) {
      rows.push(theme.fg("text", `· ${oneLineText(task.name)}`));
      const warning = task.warnings.at(-1);
      if (warning) {
        rows.push(theme.fg("warning", `! ${oneLineText(warning)}`));
        shownWarnings++;
      }
      const summary = task.summaries[0];
      if (summary) {
        rows.push(theme.fg("muted", `  ${oneLineText(summary)}`));
        shownEvents++;
      }
    }
    if (shown.length < tasks.length) rows.push(theme.fg("muted", `另有 ${tasks.length - shown.length} 个监听`));
    if (shownEvents < events) rows.push(theme.fg("muted", `${events - shownEvents} 个事件未预览`));
    if (shownWarnings < warnings) rows.push(theme.fg("warning", `! 另有 ${warnings - shownWarnings} 条警告`));
  }

  const hint = options.keyHint?.("app.tools.expand", EXPAND_DESCRIPTION);
  const plainHint = hint && stripVTControlCharacters(hint).trim();
  // Pi 在解绑时仍会返回着色的说明文字，但不带实际快捷键。
  if (hint && plainHint && plainHint !== EXPAND_DESCRIPTION) rows.push(hint);
  return rows;
}

export function renderDeliveryCard(
  card: DeliveryCard | undefined,
  fallback: unknown,
  options: DeliveryCardOptions,
  theme: Theme,
): Component {
  const markdown = options.expanded
    ? safeText((card?.expanded || fallbackText(fallback) || TITLE).replace(/\r\n/g, "\n"))
    : undefined;
  const shortText = new Text("", 0, 0);
  let detail: Markdown | undefined;
  let detailPad: number | undefined;

  return {
    render(width) {
      if (width < 1) return [];
      // Markdown 不会主动缩减留白；极窄时给 CJK 字留出两列。
      const padding = (options.outputPad ?? 1) === 1 && width >= 4 ? 1 : 0;
      if (markdown !== undefined) {
        if (!detail || detailPad !== padding) {
          detail = new Markdown(markdown, padding, 0, getMarkdownTheme(), { color: (text) => theme.fg("text", text) });
          detailPad = padding;
        }
        return detail.render(width).map((line) => visibleWidth(line) > width ? truncateToWidth(line, width, "…") : line);
      }
      const columns = Math.min(MAX_PREVIEW_COLUMNS, width - 2 * padding);
      const space = " ".repeat(padding);
      shortText.setText(collapsedRows(card, options, theme)
        .map((line) => `${space}${truncateToWidth(line, columns, "…")}${space}`).join("\n"));
      return shortText.render(width);
    },
    invalidate() {
      shortText.invalidate();
      detail?.invalidate();
    },
  };
}
