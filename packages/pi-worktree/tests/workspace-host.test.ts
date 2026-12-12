import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import test from "node:test";
import { migratePersistentSession } from "../src/session.ts";
import { protectedRemoval, type WorkspaceEvents } from "../src/workspace-host.ts";
import { removeWorktree } from "../src/worktree-remove.ts";

const target = realpathSync.native(tmpdir());
const source = { sessionManager: { getSessionFile: () => "source.jsonl" }, switchSession() { assert.fail("不得再次切换"); } };
const forker = { forkFrom(): never { assert.fail("不得绕过已认领的宿主写入"); } };

test("同步认领后等待异步迁移结果，自动继续只使用新上下文一次", async () => {
  let count = 0;
  const events: WorkspaceEvents = { emit(channel, data) {
    assert.equal(channel, "pi:workspace:migrate");
    const request = data as any;
    assert.equal(request.targetCwd, target);
    assert.equal(request.created, true);
    request.claim(Promise.resolve().then(async () => {
      await request.withSession({ cwd: target, ui: { notify() {} }, sendMessage: async () => { count++; } });
      return { cancelled: false, sessionPath: "next.jsonl" };
    }));
  } };
  const result = await migratePersistentSession(source as never, target, forker, "ok", true, { events, created: true });
  assert.equal(result.migratedSessionFile, "next.jsonl");
  assert.equal(count, 1);
});

test("认领后拒绝和取消都不能回落到原生 fork", async () => {
  for (const cancelled of [false, true]) {
    const events: WorkspaceEvents = { emit(_name, data) {
      (data as any).claim(cancelled ? Promise.resolve({ cancelled }) : Promise.reject(new Error("denied")));
    } };
    await assert.rejects(migratePersistentSession(source as never, target, forker, "ok", false, { events, created: false }),
      cancelled ? /取消/ : /denied/);
  }
});

test("清理认领覆盖共享执行层：拒绝不执行 Git，成功透传原结果，不允许迟到认领", async () => {
  const events: WorkspaceEvents = { emit(channel, data) {
    assert.equal(channel, "pi:workspace:remove");
    assert.equal((data as any).targetCwd, target);
    (data as any).claim(Promise.reject(new Error("occupied")));
  } };
  await assert.rejects(removeWorktree({ confirmed: true, repoPath: target, worktreePath: `@${target}`, currentCwd: target }, {
    events, runner: { run(): never { assert.fail("拒绝后不得执行移除"); } },
  }), /occupied/);
  let calls = 0;
  const remove = async () => ++calls;
  assert.equal(await protectedRemoval({ emit(_, data) {
    const request = data as any;
    request.claim(Promise.resolve().then(request.remove));
  } }, target, remove), 1);
  let late: any;
  assert.equal(await protectedRemoval({ emit(_, data) { late = data; } }, target, remove), 2);
  assert.throws(() => late.claim(Promise.resolve(0)), /已结算/);
  assert.equal(calls, 2);
});
