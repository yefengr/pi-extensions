import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const { FIXTURE: requestedFixture, EXTENSION: extensionPath, PI_PACKAGE: piPackage } = process.env;
if (!extensionPath || !piPackage) throw new Error("缺少 EXTENSION 或 PI_PACKAGE");
const fixture = requestedFixture ?? mkdtempSync(path.join(tmpdir(), "switch-smoke-"));
try {
const { discoverAndLoadExtensions } = await import(pathToFileURL(piPackage).href);
const repo = path.join(fixture, "repo");
const agentDir = path.join(repo, ".pi", "agent");
const sourceSession = path.join(fixture, "source.jsonl");
mkdirSync(repo, { recursive: true });
mkdirSync(agentDir, { recursive: true });
git(repo, "init", "-q", "-b", "main");
git(repo, "config", "user.name", "tester");
git(repo, "config", "user.email", "tester@example.com");
writeFileSync(path.join(repo, "README.md"), "fixture\n");
git(repo, "add", "README.md");
git(repo, "commit", "-qm", "init");
const main = realpathSync.native(repo);
writeFileSync(sourceSession, `${JSON.stringify({ type: "session", version: 3, id: "33333333-3333-7333-8333-333333333333", timestamp: "2026-08-12T00:00:00.000Z", cwd: main })}\n`);
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_CODING_AGENT_SESSION_DIR = path.join(fixture, "sessions");
const loaded = await discoverAndLoadExtensions([extensionPath], main, path.join(fixture, "empty-agent"));
assert.deepEqual(loaded.errors, []);
const extension = loaded.extensions[0];
const command = extension.commands.get("worktree:switch");
const shortcut = extension.shortcuts.get("ctrl+alt+w");
assert.ok(command);
assert.equal(shortcut, undefined);
const messages = [];
const dispatches = [];
const notices = [];
loaded.runtime.sendMessage = (message) => messages.push(message.content);
loaded.runtime.sendUserMessage = (...args) => dispatches.push(args);
let switches = 0;
let offered = [];
let select = () => undefined;
const statuses = new Map();
const progress = [];
let currentFile = sourceSession;
const ctx = {
  hasUI: true,
  cwd: main, mode: "tui", isIdle: () => true, waitForIdle: async () => {},
  sessionManager: { getSessionFile: () => currentFile, getSessionDir: () => fixture,
    getHeader: () => JSON.parse(readFileSync(currentFile, "utf8").split("\n")[0]),
    getSessionId: () => JSON.parse(readFileSync(currentFile, "utf8").split("\n")[0]).id },
  ui: {
    setStatus(key, text) {
      if (text === undefined) statuses.delete(key);
      else { statuses.set(key, text); progress.push(text); }
    },
    notify: (text) => notices.push(text),
    select: async (_title, options) => {
      assert.equal(statuses.size, 0, "选择器打开前加载状态应结束");
      offered = options; return select(options);
    },
  },
  async switchSession(file, options) {
    switches++;
    assert.ok([...statuses.values()].some((text) => /正在切换到/.test(text)));
    const header = JSON.parse(readFileSync(file, "utf8").split("\n")[0]);
    assert.equal(header.parentSession, undefined);
    const expected = header.cwd === main ? sourceSession : path.join(fixture, `${path.basename(header.cwd)}.jsonl`);
    assert.equal(file, realpathSync.native(expected));
    currentFile = file;
    await options.withSession({ cwd: header.cwd, ui: ctx.ui, sessionManager: ctx.sessionManager,
      sendMessage: () => { throw new Error("手动切换不能续跑"); } });
    ctx.cwd = header.cwd;
    return { cancelled: false };
  },
};
// 尚无 Pi worktrees 根目录时仍能显示主工作区。
await command.handler("", ctx);
assert.equal(offered.length, 1);
assert.match(offered[0], /\[当前\].*主工作区.*main/);
const managed = addWorktree("managed", true);
const detached = addWorktree("detached", true, true);
const foreign = addWorktree("foreign", false);
await command.handler("", ctx);
assert.equal(offered.length, 3);
assert.ok(offered.some((text) => text.includes("managed | feat/managed")));
assert.ok(offered.some((text) => text.includes("detached HEAD")));
assert.ok(offered.every((text) => !text.includes(foreign)));
assert.equal(switches, 0);
select = (options) => options.find((text) => text.includes("[当前]"));
await command.handler("", ctx);
assert.equal(switches, 0);
select = (options) => options.find((text) => text.includes(managed));
await command.handler("", ctx);
assert.equal(switches, 1);
assert.equal(ctx.cwd, managed);
select = () => undefined;
await command.handler("", ctx);
assert.equal(offered.filter((text) => text.includes("[当前]")).length, 1);
assert.ok(offered.find((text) => text.includes("[当前]")).includes(managed));
await command.handler(JSON.stringify({ repoPath: main, worktreePath: main }), ctx);
assert.equal(switches, 2);
assert.equal(ctx.cwd, main);
await command.handler(JSON.stringify({ worktreePath: detached }), ctx);
assert.equal(switches, 3);
await command.handler(JSON.stringify({ worktreePath: foreign }), ctx);
assert.equal(switches, 3);
assert.match(messages.pop(), /所有权标记/);
await extension.commands.get("worktree:migrate").handler(JSON.stringify({ repoPath: main, worktreePath: main }), ctx);
assert.equal(switches, 3);
assert.match(messages.pop(), /主工作区/);
ctx.isIdle = () => false;
await command.handler("", ctx);
assert.equal(dispatches.length, 0);
assert.equal(switches, 3);
assert.match(notices.at(-1), /本轮结束后/);
ctx.isIdle = () => true;
assert.deepEqual(dispatches, []);
ctx.mode = "rpc";
await command.handler("", ctx);
assert.match(messages.pop(), /选择列表/);
assert.deepEqual(messages, []);
for (const target of [main, managed]) {
  mkdirSync(path.join(target, "src"), { recursive: true });
  ctx.cwd = path.join(target, "src");
  const before = switches;
  await command.handler(JSON.stringify({ worktreePath: target }), ctx);
  assert.equal(switches, before + 1);
  assert.equal(ctx.cwd, target);
  await command.handler(JSON.stringify({ worktreePath: target }), ctx);
  assert.equal(switches, before + 1);
}
assert.deepEqual(messages, []);
// 即使存在父文件，也不能借返回命令进入另一个仓库。
const unrelated = path.join(fixture, "unrelated");
mkdirSync(unrelated);
git(unrelated, "init", "-q", "-b", "main");
const otherParent = path.join(fixture, "unrelated.jsonl");
writeFileSync(otherParent, JSON.stringify({ type: "session", id: "other", cwd: unrelated }));
ctx.sessionManager.getHeader = () => ({ parentSession: otherParent });
const beforeReturn = switches;
await assert.rejects(extension.commands.get("worktree:return").handler("", ctx), /来源会话恢复失败/);
assert.equal(switches, beforeReturn);
assert.match(messages.pop(), /只能返回当前仓库/);
assert.equal(statuses.size, 0);
for (const phase of ["正在加载工作树", "正在检查切换目标", "正在切换到", "正在检查迁移目标"]) {
  assert.ok(progress.some((text) => text.includes(phase)), phase);
}
console.log(JSON.stringify({ choices: offered, switches, shortcut: "absent", notices }, null, 2));

function addWorktree(name, owned, detached = false) {
  const target = path.join(repo, ".pi", "worktrees", name);
  git(repo, "worktree", "add", ...(detached ? ["--detach"] : ["-b", `feat/${name}`]), target, "main");
  if (owned) {
    const gitDir = git(target, "rev-parse", "--absolute-git-dir").trim();
    writeFileSync(path.join(gitDir, "pi-worktree-manager.json"), JSON.stringify({ schemaVersion: 1, createdAt: new Date().toISOString() }));
  }
  const canonical = realpathSync.native(target);
  writeFileSync(path.join(fixture, `${name}.jsonl`), `${JSON.stringify({
    type: "session", version: 3, id: `33333333-3333-7333-8333-${name.padEnd(12, "0")}`,
    timestamp: "2026-08-12T00:00:00.000Z", cwd: canonical,
  })}\n`);
  return canonical;
}
function git(cwd, ...args) { return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }); }
} finally {
  if (!requestedFixture) rmSync(fixture, { recursive: true, force: true });
}
