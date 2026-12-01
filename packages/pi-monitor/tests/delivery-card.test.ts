import assert from "node:assert/strict";
import { it } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { renderDeliveryCard } from "../src/delivery-card.ts";
import type { DeliveryCard } from "../src/types.ts";

const theme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as Theme;

const paused: DeliveryCard = {
  tasks: [{ name: "同步检查", eventCount: 0, summaries: [], warnings: ["暂停：连续失败"] }],
  expanded: "### 同步检查\n\n**暂停**：连续失败\n\n```json\n{\"batchId\":\"batch-123\"}\n```",
};

it("折叠显示零事件状态与注入的快捷键，不显示批次或 JSON", () => {
  const card = renderDeliveryCard(paused, "旧内容", {
    expanded: false,
    keyHint(binding, description) {
      assert.equal(binding, "app.tools.expand");
      return `alt+w ${description}`;
    },
  }, theme);
  const text = card.render(44).join("\n");
  assert.match(text, /监听结果/);
  assert.match(text, /同步检查/);
  assert.match(text, /0 个事件/);
  assert.match(text, /! 暂停：连续失败/);
  assert.match(text, /alt\+w 展开详情/);
  assert.doesNotMatch(text, /batch-123|json|旧内容/i);
});

it("多任务时优先显示状态、限制可见行与摘要列数，报告省略数量", () => {
  const tasks = Array.from({ length: 10 }, (_, i) => ({
    name: `监听 ${i}`,
    eventCount: 20,
    summaries: [`新事件\n${"长摘要😊".repeat(120)}`, "第二条摘要"],
    warnings: [],
  }));
  const many = renderDeliveryCard({
    tasks: [...tasks, { name: "到期监听", eventCount: 0, summaries: [], warnings: ["已到期：时限达到"] }],
    expanded: "批次详情",
  }, undefined, { expanded: false, outputPad: 0 }, theme);
  const rows = many.render(200).map((line) => stripVTControlCharacters(line).trimEnd());
  assert.ok(rows.length <= 12);
  assert.ok(rows.every((row) => visibleWidth(row) <= 96));
  const text = rows.join("\n");
  assert.match(text, /200 个事件/);
  assert.match(text, /到期监听/);
  assert.match(text, /! 已到期/);
  assert.match(text, /新事件 长摘要😊.*…/);
  assert.match(text, /另有 8 个监听/);
  assert.match(text, /198 个事件未预览/);
  assert.doesNotMatch(text, /第二条摘要|监听 9|批次详情/);
});

it("同一实例支持窄宽重排、中文和 ANSI 样式，遵循 outputPad", () => {
  const colorTheme = {
    ...theme,
    fg: (_color: string, text: string) => `\u001b[31m${text}\u001b[39m`,
  } as Theme;
  const options = { expanded: false };
  const padded = renderDeliveryCard(paused, undefined, options, colorTheme);
  const plain = renderDeliveryCard(paused, undefined, { ...options, outputPad: 0 }, colorTheme);
  for (const width of [60, 14, 4, 3, 2, 1, 60]) {
    assert.ok(padded.render(width).every((row) => visibleWidth(row) <= width), `width=${width}`);
  }
  const narrow = padded.render(14).map(stripVTControlCharacters);
  assert.match(narrow.join("\n"), /同步检查/);
  assert.match(narrow.join("\n"), /! 暂停/);
  assert.ok(narrow.every((line) => line.startsWith(" ") && line.endsWith(" ")));
  assert.match(stripVTControlCharacters(plain.render(14)[0]), /^监听结果/);
  assert.deepEqual(padded.render(0), []);
});

it("没绑定时不显示虚构快捷键，且 invalidate 后重新着色", () => {
  let color = 31;
  const changingTheme = {
    ...theme,
    fg: (_color: string, text: string) => `\u001b[${color}m${text}\u001b[39m`,
  } as Theme;
  const card = renderDeliveryCard(undefined, "旧内容", {
    expanded: false,
    keyHint: (_binding, description) => `\u001b[2m ${description}\u001b[22m`,
  }, changingTheme);
  const initial = card.render(50).join("\n");
  assert.match(initial, /\u001b\[31m/);
  assert.equal(stripVTControlCharacters(initial).trim(), "监听结果");
  color = 32;
  card.invalidate();
  const refreshed = card.render(50).join("\n");
  assert.match(refreshed, /\u001b\[32m/);
  assert.doesNotMatch(refreshed, /\u001b\[31m/);
});

it("展开原生 Markdown；历史字符串和文本块可以安全回落", () => {
  initTheme("dark", false);
  const card = renderDeliveryCard(paused, "旧内容", { expanded: true }, theme);
  const text = card.render(60).map(stripVTControlCharacters).join("\n");
  assert.match(text, /暂停：连续失败/);
  assert.match(text, /batch-123/);
  assert.doesNotMatch(text, /\*\*|旧内容/);
  for (const width of [18, 4, 2, 1, 60]) {
    assert.ok(card.render(width).every((row) => visibleWidth(row) <= width), `width=${width}`);
  }

  const fallback = [null, { type: "image", data: "隐藏" }, { type: "text", text: 1 },
    { type: "text", text: "**历史正文**" }, { type: "text", text: "\n第二段" }];
  const historical = renderDeliveryCard(undefined, fallback, {
    expanded: false,
    keyHint: (_binding, description) => `ctrl+e ${description}`,
  }, theme).render(50).join("\n");
  assert.match(historical, /监听结果/);
  assert.match(historical, /ctrl\+e 展开详情/);
  assert.doesNotMatch(historical, /历史正文|隐藏|第二段/);
  const expandedFallback = (value: unknown) => renderDeliveryCard(undefined, value, {
    expanded: true,
  }, theme).render(50).map(stripVTControlCharacters).join("\n");
  assert.match(expandedFallback("**旧字符串**"), /旧字符串/);
  assert.match(expandedFallback(fallback), /历史正文[\s\S]*第二段/);
  assert.doesNotMatch(expandedFallback(fallback), /\*\*|隐藏/);
  assert.match(expandedFallback({ text: "未知结构" }), /监听结果/);
});
