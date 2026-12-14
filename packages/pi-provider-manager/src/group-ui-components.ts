import {
  getSelectListTheme,
  keyHint,
  rawKeyHint,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  getNativeClipboard,
  Input,
  Key,
  matchesKey,
  SelectList,
  truncateToWidth,
  wrapTextWithAnsi,
  type SelectItem,
} from "@earendil-works/pi-tui";

const MENU_RESERVED_ROWS = 10;
const MAX_MENU_ROWS = 14;
const COMPACT_WIDTH = 48;

type Feedback = { kind: "error" | "success" | "warning"; text: string };
type FormatError = (error: unknown, sensitive?: readonly string[]) => string;

interface GroupScreen {
  title: string;
  subtitle?: string;
  items: SelectItem[];
  focus?: string;
  search?: string;
  searchPlaceholder?: string;
  feedback?: Feedback;
  commit?: (value: string) => Promise<void>;
  shouldCommit?: (value: string) => boolean;
  formatError: FormatError;
}

/** 选择与保存共用一个页面；失败保留搜索、选中行及底部错误。 */
export function selectGroupItem(ctx: ExtensionContext, screen: GroupScreen): Promise<string | undefined> {
  return ctx.ui.custom<string | undefined>((tui, theme, keys, done) => {
    const input = screen.search === undefined ? undefined : new Input({ prompt: "搜索: ", placeholder: screen.searchPlaceholder ?? "模型名称或供应商" });
    const listTheme = { ...getSelectListTheme(), noMatch: () => theme.fg("muted", "  没有匹配项") };
    let list: SelectList;
    let focused = false, pending = "", inPaste = false, disposed = false;
    let feedback = screen.feedback;

    async function select(value: string) {
      if (pending) return;
      if (screen.commit && screen.shouldCommit?.(value) !== false) {
        pending = "正在保存…";
        feedback = undefined;
        tui.requestRender();
        try {
          await screen.commit(value);
        } catch (error) {
          feedback = { kind: "error", text: screen.formatError(error) };
          return;
        } finally {
          pending = "";
          if (!disposed) tui.requestRender();
        }
      }
      if (!disposed) done(value);
    }

    function refresh(focus?: string) {
      const term = (input?.getValue() ?? "").trim().toLowerCase();
      const items = screen.items.filter((entry) => `${entry.label} ${entry.description ?? ""}`.toLowerCase().includes(term));
      const rows = Math.max(3, Math.min(MAX_MENU_ROWS, tui.terminal.rows - MENU_RESERVED_ROWS));
      list = new SelectList(items, rows, listTheme, { maxPrimaryColumnWidth: 25 });
      list.onSelect = (picked) => { void select(picked.value); };
      list.onCancel = () => done(undefined);
      if (focus) list.setSelectedIndex(Math.max(0, items.findIndex((entry) => entry.value === focus)));
    }

    async function paste() {
      pending = "正在读取剪贴板…";
      tui.requestRender();
      try {
        const text = await clipboardText();
        if (disposed) return;
        input!.handleInput(asPaste(text));
        refresh();
      } catch {
        feedback = { kind: "error", text: "无法读取剪贴板，请使用终端粘贴。" };
      } finally {
        pending = "";
        if (!disposed) tui.requestRender();
      }
    }

    input?.setValue(screen.search ?? "");
    refresh(screen.focus);
    return {
      capturesViewportInput: true,
      get focused() { return focused; },
      set focused(value: boolean) { focused = value; if (input) input.focused = value; },
      render(width: number) {
        const hints = [rawKeyHint("↑/↓", "移动"), keyHint("tui.select.confirm", "确认"), keyHint("tui.select.cancel", "返回"),
          rawKeyHint("space", input ? "输入空格" : "不选择")];
        // 窄终端的原生 SelectList 会省略右列，仍需能核对当前选项的账号和线路。
        const detail = width < COMPACT_WIDTH ? list.getSelectedItem()?.description : undefined;
        return [...wrapTextWithAnsi(theme.fg("accent", theme.bold(screen.title)), width),
          ...(screen.subtitle ? wrapTextWithAnsi(theme.fg("muted", screen.subtitle), width) : []), "",
          ...(input?.render(width) ?? []), ...list.render(width), "",
          ...(detail ? wrapTextWithAnsi(theme.fg("muted", detail), width) : []),
          ...(pending ? [theme.fg("muted", pending)] : feedback ? wrapTextWithAnsi(theme.fg(feedback.kind, feedback.text), width) : []),
          ...wrapTextWithAnsi(hints.join(" · "), width)].map((line) => truncateToWidth(line, width));
      },
      invalidate() { input?.invalidate(); list.invalidate(); },
      dispose() { disposed = true; },
      handleInput(data: string) {
        if (pending) return;
        if (input && (inPaste || data.includes("\x1b[200~"))) {
          inPaste = !data.includes("\x1b[201~");
          input.handleInput(data);
          refresh();
        } else if (input && (keys.matches(data, "app.clipboard.pasteImage") || matchesKey(data, Key.ctrl("v")))) {
          void paste();
        } else {
          const navigation = ["tui.select.up", "tui.select.down", "tui.select.confirm", "tui.select.cancel"] as const;
          if (!input || navigation.some((key) => keys.matches(data, key)) || matchesKey(data, Key.pageUp) || matchesKey(data, Key.pageDown)) {
            list.handleInput(data);
          } else {
            const previous = input.getValue();
            input.handleInput(data);
            if (input.getValue() !== previous) refresh();
          }
        }
        tui.requestRender();
      },
    };
  }, { blocked: { kind: "question", message: screen.title } });
}

/**
 * 所有输入、光标、撤销和分段粘贴均由真实 Input 处理。
 * 渲染时只把等长掩码交给原生渲染器，finally 恢复真实缓冲；不读取私有光标，
 * 不生成任何包含密钥原文的渲染字符串，也不维护第二份可编辑密钥状态。
 */
class MaskedInput extends Input {
  override render(width: number): string[] {
    const value = this.getValue();
    this.setValue("*".repeat(value.length));
    try {
      return super.render(width);
    } finally {
      this.setValue(value);
    }
  }
}

export interface GroupFormField {
  label: string;
  placeholder?: string;
  value?: string;
  secret?: boolean;
  normalize: (value: string) => string;
}

interface GroupForm {
  title: string;
  subtitle?: string;
  fields: GroupFormField[];
  warning?: (values: string[]) => string | undefined;
  save: (values: string[]) => Promise<void>;
  formatError: FormatError;
}

export function editGroupFields(ctx: ExtensionContext, form: GroupForm): Promise<boolean> {
  return ctx.ui.custom<boolean>((tui, theme, keys, done) => {
    const fields = form.fields.map((field) => {
      const input = field.secret ? new MaskedInput({ placeholder: field.placeholder }) : new Input({ placeholder: field.placeholder });
      input.setValue(field.value ?? "");
      input.handleInput("\x05");
      return input;
    });
    let focused = false, pos = 0, error = "", pending = "", disposed = false;
    let pasteTarget: Input | undefined;

    function focus(index: number) {
      pos = index;
      fields.forEach((field, i) => { field.focused = focused && i === pos; });
    }

    async function submit(index: number) {
      if (pending) return;
      const values: string[] = [];
      for (let i = 0; i <= index; i += 1) {
        try {
          if (!fields[i].getValue().trim()) throw new Error(`请输入${form.fields[i].label}。`);
          values.push(form.fields[i].normalize(fields[i].getValue()));
        } catch (caught) {
          error = form.formatError(caught, fields.map((field) => field.getValue()));
          focus(i);
          tui.requestRender();
          return;
        }
      }
      error = "";
      if (index < fields.length - 1) {
        focus(index + 1);
        tui.requestRender();
        return;
      }
      pending = "正在保存…";
      tui.requestRender();
      try {
        await form.save(values);
        if (!disposed) done(true);
      } catch (caught) {
        error = form.formatError(caught, fields.filter((_field, i) => form.fields[i].secret || form.fields[i].label === "Base URL")
          .map((field) => field.getValue()));
      } finally {
        pending = "";
        if (!disposed) tui.requestRender();
      }
    }

    async function paste() {
      const target = fields[pos];
      pending = "正在读取剪贴板…";
      tui.requestRender();
      try {
        const text = await clipboardText();
        if (!disposed) target.handleInput(asPaste(text));
      } catch {
        error = "无法读取剪贴板，请使用终端粘贴。";
      } finally {
        pending = "";
        if (!disposed) tui.requestRender();
      }
    }

    fields.forEach((field, i) => {
      field.onSubmit = () => { void submit(i); };
      field.onEscape = () => done(false);
    });
    return {
      capturesViewportInput: true,
      get focused() { return focused; },
      set focused(value: boolean) { focused = value; focus(pos); },
      render(width: number) {
        const inputs = fields.flatMap((field, i) => {
          const label = i === pos ? theme.fg("accent", theme.bold(`→ ${form.fields[i].label}`)) : theme.fg("muted", `  ${form.fields[i].label}`);
          return [label, ...field.render(Math.max(1, width - 4)).map((line) => `    ${line}`)];
        });
        const warning = form.warning?.(fields.map((field) => field.getValue()));
        const hints = [keyHint("tui.input.submit", pos < fields.length - 1 ? "下一项" : "保存"),
          rawKeyHint("tab/↑/↓", "切换字段"), rawKeyHint("space", "输入空格"), keyHint("tui.select.cancel", "返回")];
        return [theme.fg("accent", theme.bold(form.title)), ...(form.subtitle ? [theme.fg("muted", form.subtitle)] : []), "", ...inputs, "",
          ...(warning ? wrapTextWithAnsi(theme.fg("warning", warning), width) : []),
          ...(pending ? [theme.fg("muted", pending)] : error ? wrapTextWithAnsi(theme.fg("error", error), width) : []),
          ...wrapTextWithAnsi(hints.join(" · "), width)].map((line) => truncateToWidth(line, width));
      },
      invalidate() { fields.forEach((field) => {field.invalidate()}); },
      dispose() { disposed = true; },
      handleInput(data: string) {
        if (pending) return;
        if (pasteTarget || data.includes("\x1b[200~")) {
          const target = pasteTarget ?? fields[pos];
          pasteTarget = data.includes("\x1b[201~") ? undefined : target;
          target.handleInput(data);
        } else if (keys.matches(data, "app.clipboard.pasteImage") || matchesKey(data, Key.ctrl("v"))) {
          void paste();
        } else {
          const backwards = matchesKey(data, Key.shift("tab")) || keys.matches(data, "tui.select.up");
          const forwards = matchesKey(data, Key.tab) || keys.matches(data, "tui.select.down");
          if (backwards || forwards) focus((pos + fields.length + (backwards ? -1 : 1)) % fields.length);
          else fields[pos].handleInput(data);
        }
        tui.requestRender();
      },
    };
  }, { blocked: { kind: "question", message: form.title } });
}

async function clipboardText(): Promise<string> {
  const text = await getNativeClipboard()?.getText();
  if (text === undefined || text === null) throw new Error("剪贴板文本不可用");
  return text;
}

function asPaste(text: string): string {
  return `\x1b[200~${text.replace(/\x1b\[(?:200|201)~/g, "")}\x1b[201~`;
}
