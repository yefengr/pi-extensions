import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConcurrencyLimiter } from "#src/lifecycle/concurrency-limiter";
import type { CreateSubagentSessionParams } from "#src/lifecycle/create-subagent-session";
import { SubagentManager, type SubagentManagerObserver } from "#src/lifecycle/subagent-manager";
import type { SubagentSession } from "#src/lifecycle/subagent-session";
import type { WorkspaceProvider } from "#src/lifecycle/workspace";
import { NotificationManager } from "#src/observation/notification";
import type { RunConfig } from "#src/runtime";
import type { Subagent } from "#src/types";
import { createBlockingFactory, createSessionFactory } from "#test/helpers/manager-stubs";
import { createMockSession, createSubagentSessionStub, emitResumeUsageAndCompaction, toSubagentSession } from "#test/helpers/mock-session";
import { STUB_SNAPSHOT } from "#test/helpers/stub-ctx";

/** Default max concurrent background agents (matches production default). */
const DEFAULT_MAX_CONCURRENT = 4;

type SessionFactory = (params: CreateSubagentSessionParams) => Promise<SubagentSession>;

/** Default factory: resolves to a fresh SubagentSession stub on every spawn. */
function defaultFactory(): SessionFactory {
  return vi.fn(async (_params: CreateSubagentSessionParams) => toSubagentSession(createSubagentSessionStub()));
}

/** Test helper: construct an SubagentManager with injected stubs. */
function createManager(overrides?: {
  createSubagentSession?: SessionFactory;
  observer?: Partial<SubagentManagerObserver>;
  getMaxConcurrent?: () => number;
  onBackgroundChange?: (active: boolean) => void;
  getRunConfig?: () => RunConfig;
  getRetentionPolicy?: () => { consumedSessionRetentionMinutes: number; unconsumedSessionRetentionMinutes: number };
  baseCwd?: string;
}) {
  const createSubagentSession: SessionFactory = overrides?.createSubagentSession ?? defaultFactory();
  const observer: SubagentManagerObserver | undefined = overrides?.observer
    ? {
        onSubagentStarted: overrides.observer.onSubagentStarted ?? (() => {}),
        onSubagentCompleted: overrides.observer.onSubagentCompleted ?? (() => {}),
        onSubagentResumed: overrides.observer.onSubagentResumed ?? (() => {}),
        onSubagentCompacted: overrides.observer.onSubagentCompacted ?? (() => {}),
        onSubagentCreated: overrides.observer.onSubagentCreated ?? (() => {}),
      }
    : undefined;
  const limiter = new ConcurrencyLimiter(overrides?.getMaxConcurrent ?? (() => DEFAULT_MAX_CONCURRENT));
  const mgr = new SubagentManager({
    createSubagentSession,
    observer,
    limiter,
    baseCwd: overrides?.baseCwd ?? "/repo",
    getRunConfig: overrides?.getRunConfig,
    getRetentionPolicy: overrides?.getRetentionPolicy,
    onBackgroundChange: overrides?.onBackgroundChange,
  });
  return { manager: mgr, createSubagentSession, limiter };
}

/** Spawn a background agent using STUB_SNAPSHOT. */
function spawnBg(mgr: SubagentManager, prompt = "test", desc = prompt) {
  return mgr.spawn(STUB_SNAPSHOT, "general-purpose", prompt, {
    description: desc,
    isBackground: true,
  });
}

/** Spawn a foreground agent using STUB_SNAPSHOT. */
function spawnFg(mgr: SubagentManager, prompt = "test", desc = prompt) {
  return mgr.spawnAndWait(STUB_SNAPSHOT, "general-purpose", prompt, {
    description: desc,
  });
}

/** Spawn a background agent carrying a parentSession.toolCallId (notification path). */
function spawnBgWithToolCall(mgr: SubagentManager, toolCallId: string, prompt = "test", desc = prompt) {
  return mgr.spawn(STUB_SNAPSHOT, "general-purpose", prompt, {
    description: desc,
    isBackground: true,
    parentSession: { toolCallId },
  });
}

/** Arrange a manager at limit 1 with two bg agents over a blocking factory: first runs, second queues. */
function arrangeQueuedPair(observer?: Partial<SubagentManagerObserver>) {
  const factory = createBlockingFactory();
  const { manager: mgr } = createManager({ createSubagentSession: factory, getMaxConcurrent: () => 1, observer });
  const running = spawnBg(mgr, "a");
  const queued = spawnBg(mgr, "b");
  return { manager: mgr, factory, running, queued };
}

/**
 * Arrange a manager whose onSubagentCompleted observer forwards to a real
 * NotificationManager (mirroring SubagentEventsObserver's unconditional
 * sendCompletion delegation), with one background agent spawned via a tool
 * call. The act (when the record is marked consumed relative to awaiting)
 * stays in each test.
 */
function seedNotificationScenario() {
  const sendMessage = vi.fn();
  const notifications = new NotificationManager(sendMessage);
  const { manager } = createManager({
    observer: { onSubagentCompleted: (r) => notifications.sendCompletion(r) },
  });
  // The spawning tool call runs inside a parent agent run, so nudges are
  // withheld until it settles.
  notifications.onParentAgentStart();
  const id = spawnBgWithToolCall(manager, "tc-1");
  const record = manager.getRecord(id)!;
  return { manager, record, notifications, sendMessage };
}

describe("session background stop", () => {
  afterEach(() => vi.useRealTimers());

  it.each(["preparation", "turn loop"])("keeps %s active past abort grace and silences only stopped invocations", async stage => {
    vi.useFakeTimers();
    const changes: boolean[] = [];
    const send = vi.fn();
    const notifications = new NotificationManager(send);
    const gate = Promise.withResolvers<void>();
    const child = Object.assign(createSubagentSessionStub(), { abort: vi.fn() });
    if (stage === "turn loop") child.runTurnLoop.mockImplementationOnce(() => gate.promise);
    const factory = vi.fn(async () => {
      if (stage === "preparation") await gate.promise;
      return toSubagentSession(child);
    });
    const { manager } = createManager({ createSubagentSession: factory, getMaxConcurrent: () => 1,
      onBackgroundChange: active => changes.push(active),
      getRunConfig: () => ({ maxTurns: 30, wrapUpTurns: 2, maxDurationSeconds: 1800, maxQueueWaitSeconds: 60, abortGraceSeconds: 1 }),
      observer: { onSubagentCompleted: record => notifications.sendCompletion(record),
        onSubagentResumed: record => notifications.sendCompletion(record) },
    });
    try {
      const first = manager.getRecord(spawnBg(manager))!;
      const queued = manager.getRecord(spawnBg(manager))!;
      await vi.advanceTimersByTimeAsync(0);
      expect(manager.backgroundInvocations.size).toBe(2);
      notifications.silenceCurrent(manager.backgroundInvocations);
      expect(manager.abortAll()).toBe(2);
      expect(queued.outcome).toBe("cancelled");
      expect(changes).toEqual([true]);
      await vi.advanceTimersByTimeAsync(1100);
      await first.promise;
      expect(first.outcome).toBe("cancelled");
      expect(factory).toHaveBeenCalledTimes(1);
      expect(changes).toEqual([true]);
      gate.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(changes).toEqual([true, false]);
      expect(send).not.toHaveBeenCalled();
      if (stage === "turn loop") {
        await manager.resume(first.id, "again", { kind: "resume", source: "tool", toolCallId: "again" },
          undefined, undefined, { runInBackground: true });
        await first.promise;
        expect(send).toHaveBeenCalledTimes(1);
        expect(changes).toEqual([true, false, true, false]);
      }
    } finally { gate.resolve(); await manager.dispose(); }
  });
});

describe("SubagentManager — background resume admission", () => {
  let manager: SubagentManager;
  let release: (() => void) | undefined;
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(async () => { release?.(); await manager?.dispose(); vi.useRealTimers(); });

  async function arrangeResumes() {
    const firstSession = createSubagentSessionStub();
    const secondSession = createSubagentSessionStub();
    const resumed = vi.fn();
    const completed = vi.fn();
    const factory = vi.fn().mockResolvedValueOnce(toSubagentSession(firstSession)).mockResolvedValueOnce(toSubagentSession(secondSession));
    const setup = createManager({ createSubagentSession: factory, getMaxConcurrent: () => 1,
      observer: { onSubagentResumed: resumed, onSubagentCompleted: completed },
      getRunConfig: () => ({ maxTurns: 30, wrapUpTurns: 2, maxDurationSeconds: 1800, maxQueueWaitSeconds: 1, abortGraceSeconds: 1 }),
    });
    manager = setup.manager;
    const first = await spawnFg(manager, "first");
    const second = await spawnFg(manager, "second");
    const gate = Promise.withResolvers<void>();
    release = gate.resolve;
    void setup.limiter.schedule(() => gate.promise);
    return { first, second, firstSession, secondSession, resumed, completed };
  }
  const invocation = { kind: "resume", source: "tool", toolCallId: "background-resume" } as const;
  const background = { runInBackground: true };

  it("reserves synchronously, runs FIFO after admission, detaches signal and retains identity/lifetime", async () => {
    const { first, second, firstSession, secondSession, resumed, completed } = await arrangeResumes();
    const order: string[] = [];
    firstSession.resumeTurnLoop.mockImplementation(async (prompt: string) => {
      order.push(prompt);
      return { responseText: prompt, outcome: "completed", wrappedUp: false };
    });
    secondSession.resumeTurnLoop.mockImplementation(async (prompt: string) => {
      order.push(prompt);
      return { responseText: prompt, outcome: "completed", wrappedUp: false };
    });
    const signal = new AbortController();
    const identity = { id: first.id, session: first.sessionId, file: first.outputFile, tools: first.toolUses };
    expect(manager.backgroundInvocations.size).toBe(0);
    const admitted = manager.resume(first.id, "one", invocation, { maxTurns: 4 }, signal.signal, background);
    expect(manager.backgroundInvocations.has(first)).toBe(true);
    expect(first.phase).toBe("queued");
    expect(first.invocationIndex).toBe(2);
    expect(first.invocationToolUses).toBe(0);
    expect(first.invocationTurnCount).toBe(0);
    expect(first.invocationUsage).toEqual({ input: 0, output: 0, cacheWrite: 0 });
    expect(first.lastProgressAt).toBeUndefined();
    expect(first.maxTurns).toBe(4);
    expect(firstSession.resumeTurnLoop).not.toHaveBeenCalled();
    expect(await admitted).toBe(first);
    await expect(manager.resume(first.id, "duplicate", invocation, undefined, undefined, background)).rejects.toThrow(/active/);
    await manager.resume(second.id, "two", invocation, undefined, undefined, background);
    signal.abort();
    expect(first.phase).toBe("queued");
    release!();
    await manager.waitForAll();
    await Promise.all([first.promise, second.promise]);
    expect(manager.backgroundInvocations.size).toBe(0);
    expect(order).toEqual(["one", "two"]);
    expect({ id: first.id, session: first.sessionId, file: first.outputFile, tools: first.toolUses }).toEqual(identity);
    expect(first.isBackground).toBe(true);
    expect(first.consumed).toBe(false);
    expect(resumed).toHaveBeenCalledTimes(2);
    expect(completed).toHaveBeenCalledTimes(2);
  });

  it("ignores both an old queued thunk and its timeout after cancellation and another resume", async () => {
    const { first, firstSession, resumed } = await arrangeResumes();
    await manager.resume(first.id, "old", invocation, undefined, undefined, background);
    const old = first.promise;
    expect(manager.abort(first.id)).toBe(true);
    expect(first.outcome).toBe("cancelled");
    expect(resumed).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(500);
    await manager.resume(first.id, "new", invocation, undefined, undefined, background);
    await vi.advanceTimersByTimeAsync(500);
    expect(first.phase).toBe("queued");
    expect(first.invocationIndex).toBe(3);
    expect(resumed).toHaveBeenCalledTimes(1);
    release!();
    await manager.waitForAll();
    await old;
    expect(firstSession.resumeTurnLoop).toHaveBeenCalledOnce();
    expect(firstSession.resumeTurnLoop.mock.calls[0][0]).toBe("new");
    expect(resumed).toHaveBeenCalledTimes(2);
    expect(first.startedAt).toBe(Date.now());
  });

  it("does not run a cancelled old thunk even when its slot frees before its timeout", async () => {
    const { first, firstSession, resumed } = await arrangeResumes();
    await manager.resume(first.id, "old", invocation, undefined, undefined, background);
    manager.abort(first.id);
    await manager.resume(first.id, "new", invocation, undefined, undefined, background);
    release!();
    await manager.waitForAll();
    expect(firstSession.resumeTurnLoop).toHaveBeenCalledOnce();
    expect(firstSession.resumeTurnLoop.mock.calls[0][0]).toBe("new");
    expect(resumed).toHaveBeenCalledTimes(2);
  });

  it("publishes queue timeout exactly once without prompting or consuming", async () => {
    const { first, firstSession, resumed } = await arrangeResumes();
    await manager.resume(first.id, "never", invocation, undefined, undefined, background);
    await vi.advanceTimersByTimeAsync(1000);
    await first.promise;
    expect(first.outcome).toBe("queue_timeout");
    expect(first.stoppedWhileQueued).toBe(true);
    expect(first.consumed).toBe(false);
    expect(resumed).toHaveBeenCalledTimes(1);
    expect(firstSession.resumeTurnLoop).not.toHaveBeenCalled();
    expect(manager.abort(first.id)).toBe(false);
  });

  it("refuses an already aborted signal without reserving or incrementing", async () => {
    const { first, firstSession, resumed } = await arrangeResumes();
    const controller = new AbortController();
    controller.abort();
    await expect(manager.resume(first.id, "never", invocation, undefined, controller.signal, background)).rejects.toThrow();
    expect(first.invocationIndex).toBe(1);
    expect(first.outcome).toBe("completed");
    expect(resumed).not.toHaveBeenCalled();
    expect(firstSession.resumeTurnLoop).not.toHaveBeenCalled();
  });
});

describe("SubagentManager — Bug 1 race condition (consumed state vs onComplete)", () => {
  let manager: SubagentManager;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(async () => {
    await manager.dispose();
    vi.useRealTimers();
  });

  it("marking consumed after awaiting still suppresses the nudge (flush-time re-check)", async () => {
    const seeded = seedNotificationScenario();
    manager = seeded.manager;
    const { record, sendMessage } = seeded;

    // onSubagentCompleted already withheld the nudge by the time this await
    // resumes (it fires synchronously inside record.promise's resolution
    // chain). The parent pulls the result (markConsumed) later in the same
    // run; the notification manager re-reads record.consumed when the run
    // settles and drops the nudge — no separate cancel call needed.
    await record.promise;
    record.markConsumed();

    seeded.notifications.onParentAgentSettled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("marking consumed before await suppresses the nudge (schedule-time guard)", async () => {
    const seeded = seedNotificationScenario();
    manager = seeded.manager;
    const { record, sendMessage } = seeded;

    // The parent already holds the result: sendCompletion sees record.consumed
    // at enqueue time and never withholds a nudge to flush.
    record.markConsumed();
    await record.promise;

    seeded.notifications.onParentAgentSettled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("onComplete is called for foreground lifecycle persistence", async () => {
    let onCompleteCalled = false;
    ({ manager } = createManager({ observer: { onSubagentCompleted: () => {
      onCompleteCalled = true;
    } } }));

    await spawnFg(manager);

    expect(onCompleteCalled).toBe(true);
  });
});

describe("SubagentManager — completion callbacks", () => {
  let manager: SubagentManager;

  afterEach(async () => {
    await manager.dispose();
  });

  it("does not let onComplete errors turn a completed agent into a failed run", async () => {
    ({ manager } = createManager({ observer: { onSubagentCompleted: () => {
      throw new Error("stale extension context");
    } } }));

    const id = spawnBg(manager);
    await expect(manager.getRecord(id)!.promise).resolves.toBeUndefined();

    expect(manager.getRecord(id)!.phase).toBe("terminal");
    expect(manager.getRecord(id)!.outcome).toBe("completed");
  });
});

describe("SubagentManager — cleanup timer", () => {
  let manager: SubagentManager;

  afterEach(async () => {
    await manager.dispose();
  });

  it("does not keep the process alive on its own", () => {
    ({ manager } = createManager());

    expect((manager as any).sweepInterval.hasRef()).toBe(false);
  });
});

describe("SubagentManager — Bug 3 clearCompleted", () => {
  let manager: SubagentManager;

  afterEach(async () => {
    await manager.dispose();
  });

  it("clearCompleted removes completed records", async () => {
    ({ manager } = createManager());

    const id = spawnBg(manager);
    await manager.getRecord(id)!.promise;

    expect(manager.listAgents()).toHaveLength(1);
    await manager.clearCompleted();
    expect(manager.listAgents()).toHaveLength(0);
  });

  it("clearCompleted does not remove running or queued agents", async () => {
    // Use maxConcurrent=1 to keep second agent queued; factory never resolves
    ({ manager } = createManager({ getMaxConcurrent: () => 1, createSubagentSession: createBlockingFactory() }));

    const id1 = spawnBg(manager, "test1", "running agent");
    // Second agent should be queued (limit=1)
    const id2 = spawnBg(manager, "test2", "queued agent");

    expect(manager.getRecord(id1)!.phase).toBe("running");
    expect(manager.getRecord(id2)!.phase).toBe("queued");

    await manager.clearCompleted();

    // Both should still be present
    expect(manager.getRecord(id1)).toBeDefined();
    expect(manager.getRecord(id2)).toBeDefined();

    // Abort to allow cleanup
    manager.abort(id1);
    manager.abort(id2);
  });

  it("clearCompleted calls dispose on sessions of removed records", async () => {
    const disposeSpy = vi.fn();
    const sess = createMockSession({ dispose: disposeSpy });
    const { factory } = createSessionFactory(sess);
    ({ manager } = createManager({ createSubagentSession: factory }));

    const id = spawnBg(manager);
    await manager.getRecord(id)!.promise;

    await manager.clearCompleted();

    expect(disposeSpy).toHaveBeenCalledOnce();
  });

  it("clearCompleted removes error and stopped records", async () => {
    const { factory, stub } = createSessionFactory();
    stub.runTurnLoop.mockRejectedValue(new Error("boom"));
    ({ manager } = createManager({ createSubagentSession: factory }));

    const id = spawnBg(manager);
    await manager.getRecord(id)!.promise;
    expect(manager.getRecord(id)!.phase).toBe("terminal");
    expect(manager.getRecord(id)!.outcome).toBe("error");

    await manager.clearCompleted();
    expect(manager.getRecord(id)).toBeUndefined();
  });
});

describe("SubagentManager — teardown awaits each child's shutdown", () => {
  let manager: SubagentManager;

  /** A manager holding one completed agent whose teardown the test controls. */
  async function seedGatedTeardown() {
    const { factory, stub } = createSessionFactory();
    const teardown = Promise.withResolvers<void>(); // eslint-disable-line @typescript-eslint/no-invalid-void-type -- Promise.withResolvers<void> is valid; rule does not allow void in generic fn call type args
    stub.dispose = vi.fn((): Promise<void> => teardown.promise);
    ({ manager } = createManager({ createSubagentSession: factory }));
    const id = spawnBg(manager);
    await manager.getRecord(id)!.promise;
    return { id, teardown, stub };
  }

  it("clearCompleted resolves only after the removed record's teardown settles", async () => {
    const { teardown } = await seedGatedTeardown();

    let settled = false;
    const pending = manager.clearCompleted().then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    teardown.resolve();
    await pending;
    expect(settled).toBe(true);
  });

  it("clearCompleted drops the record before awaiting its teardown", async () => {
    const { id, teardown } = await seedGatedTeardown();

    const pending = manager.clearCompleted();
    expect(manager.getRecord(id)).toBeUndefined();

    teardown.resolve();
    await pending;
  });

  it("dispose resolves only after every record's teardown settles", async () => {
    const { teardown } = await seedGatedTeardown();

    let settled = false;
    const pending = manager.dispose().then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    teardown.resolve();
    await pending;
    expect(settled).toBe(true);
  });

  it("dispose tears down every record even when one teardown rejects", async () => {
    const failing = createSessionFactory();
    failing.stub.dispose = vi.fn((): Promise<void> => Promise.reject(new Error("teardown failed")));
    const healthy = createSessionFactory();
    const factories = [failing.factory, healthy.factory];
    ({ manager } = createManager({
      createSubagentSession: vi.fn(async (params: CreateSubagentSessionParams) =>
        (factories.shift() ?? healthy.factory)(params),
      ),
    }));

    const first = spawnBg(manager, "test1", "first");
    const second = spawnBg(manager, "test2", "second");
    await manager.getRecord(first)!.promise;
    await manager.getRecord(second)!.promise;

    await expect(manager.dispose()).resolves.toBeUndefined();
    expect(failing.stub.dispose).toHaveBeenCalledOnce();
    expect(healthy.stub.dispose).toHaveBeenCalledOnce();
    expect(manager.listAgents()).toHaveLength(0);
  });
});

describe("SubagentManager — consumption-aware session release sweep", () => {
  let manager: SubagentManager;

  afterEach(async () => {
    vi.restoreAllMocks();
    await manager.dispose();
  });

  /** Spawn a background agent over a session factory and await its completion. */
  async function spawnCompleted(
    outputFile: string | undefined = "/tasks/agent.jsonl",
    getRetentionPolicy?: () => { consumedSessionRetentionMinutes: number; unconsumedSessionRetentionMinutes: number },
  ): Promise<string> {
    const { factory } = createSessionFactory(createMockSession(), outputFile);
    ({ manager } = createManager({ createSubagentSession: factory, getRetentionPolicy }));
    const id = spawnBg(manager, "test", "investigate the bug");
    await manager.getRecord(id)!.promise;
    return id;
  }

  it("releases a consumed agent's session 10 min after consumption but keeps the record", async () => {
    const id = await spawnCompleted("/tasks/agent.jsonl");
    const record = manager.getRecord(id)!;
    const completedAt = record.completedAt!;
    record.markConsumed(completedAt + 5 * 60_000); // consumed 5 min after completion
    const nowSpy = vi.spyOn(Date, "now");

    // 10 min after completion is only 5 min after consumption → still retained.
    nowSpy.mockReturnValue(completedAt + 10 * 60_000);
    (manager as any).sweep();
    expect(manager.getRecord(id)!.isSessionReady()).toBe(true);

    // 10 min after consumption → session released, record survives.
    nowSpy.mockReturnValue(completedAt + 15 * 60_000);
    (manager as any).sweep();
    const swept = manager.getRecord(id)!;
    expect(swept).toBeDefined();
    await vi.waitFor(() => expect(swept.isSessionReady()).toBe(false));
    expect(swept.outputFile).toBe("/tasks/agent.jsonl");
  });

  it("holds an unconsumed agent's session past 10 min and releases it at the cap", async () => {
    const id = await spawnCompleted("/tasks/agent.jsonl");
    const completedAt = manager.getRecord(id)!.completedAt!;
    const nowSpy = vi.spyOn(Date, "now");

    nowSpy.mockReturnValue(completedAt + 11 * 60_000); // past the consumed window
    (manager as any).sweep();
    expect(manager.getRecord(id)!.isSessionReady()).toBe(true); // unconsumed → held

    nowSpy.mockReturnValue(completedAt + 721 * 60_000); // past the 12h cap
    (manager as any).sweep();
    await vi.waitFor(() => expect(manager.getRecord(id)!.isSessionReady()).toBe(false));
  });

  it("never releases a running or queued agent's session", async () => {
    ({ manager } = createManager({ getMaxConcurrent: () => 1, createSubagentSession: createBlockingFactory() }));
    const runningId = spawnBg(manager, "t1");
    const queuedId = spawnBg(manager, "t2");
    expect(manager.getRecord(runningId)!.phase).toBe("running");
    expect(manager.getRecord(queuedId)!.phase).toBe("queued");
    const runRelease = vi.spyOn(manager.getRecord(runningId)!, "releaseSession");
    const queueRelease = vi.spyOn(manager.getRecord(queuedId)!, "releaseSession");

    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10_000 * 60_000);
    (manager as any).sweep();

    expect(runRelease).not.toHaveBeenCalled();
    expect(queueRelease).not.toHaveBeenCalled();
    manager.abort(runningId);
    manager.abort(queuedId);
  });

  it("honors a custom retention policy from getRetentionPolicy", async () => {
    const id = await spawnCompleted("/t.jsonl", () => ({
      consumedSessionRetentionMinutes: 1,
      unconsumedSessionRetentionMinutes: 2,
    }));
    const record = manager.getRecord(id)!;
    const completedAt = record.completedAt!;
    record.markConsumed(completedAt);
    vi.spyOn(Date, "now").mockReturnValue(completedAt + 2 * 60_000); // 2 min > 1 min window
    (manager as any).sweep();
    await vi.waitFor(() => expect(manager.getRecord(id)!.isSessionReady()).toBe(false));
  });

  it("leaves records in place after release (getRecord still resolves them)", async () => {
    const id = await spawnCompleted("/tasks/agent.jsonl");
    const completedAt = manager.getRecord(id)!.completedAt!;
    vi.spyOn(Date, "now").mockReturnValue(completedAt + 721 * 60_000);
    (manager as any).sweep();
    expect(manager.listAgents()).toHaveLength(1);
    expect(manager.getRecord(id)).toBeDefined();
  });
});

// Eager init removes the optional/required asymmetry that previously required
// `??=` defaults at the callback sites and `?? 0` / `?? 1` at the read sites.
describe("SubagentManager — lifetime usage + compaction count are eagerly initialized", () => {
  let manager: SubagentManager;

  afterEach(async () => {
    await manager.dispose();
  });

  it("spawn initializes lifetimeUsage to zeros and compactionCount to 0", () => {
    // Factory never resolves — we just want to inspect the record at spawn time.
    ({ manager } = createManager({ createSubagentSession: createBlockingFactory() }));

    const id = spawnBg(manager);
    const record = manager.getRecord(id)!;

    expect(record.lifetimeUsage).toEqual({ input: 0, output: 0, cacheWrite: 0 });
    expect(record.compactionCount).toBe(0);

    manager.abort(id);
  });

  it("record observer accumulates assistant usage into record.lifetimeUsage", async () => {
    // The record observer subscribes to session events via the wired subagentSession.
    // Emitting message_end events from runTurnLoop drives stats.
    const session = createMockSession();
    const { factory, stub } = createSessionFactory(session);
    stub.runTurnLoop.mockImplementation(async () => {
      session.emit({ type: "message_end", message: { role: "assistant", usage: { input: 100, output: 50, cacheWrite: 10 } } });
      session.emit({ type: "message_end", message: { role: "assistant", usage: { input: 200, output: 80, cacheWrite: 20 } } });
      return { responseText: "done", outcome: "completed", wrappedUp: false };
    });
    ({ manager } = createManager({ createSubagentSession: factory }));

    const id = spawnBg(manager);
    await manager.getRecord(id)!.promise;

    expect(manager.getRecord(id)!.lifetimeUsage).toEqual({
      input: 300, output: 130, cacheWrite: 30,
    });
  });

  it("record observer increments compactionCount on compaction_end events", async () => {
    const compactSeen: any[] = [];

    const session = createMockSession();
    const { factory, stub } = createSessionFactory(session);
    stub.runTurnLoop.mockImplementation(async () => {
      // Compaction fires while the agent is still running — the record passed to
      // onCompact should reflect the just-incremented count.
      session.emit({ type: "compaction_end", aborted: false, result: { tokensBefore: 12345 }, reason: "threshold" });
      session.emit({ type: "compaction_end", aborted: false, result: { tokensBefore: 22222 }, reason: "manual" });
      return { responseText: "done", outcome: "completed", wrappedUp: false };
    });

    ({ manager } = createManager({ createSubagentSession: factory, observer: { onSubagentCompacted: (record, info) => {
      compactSeen.push({ count: record.compactionCount, reason: info.reason });
    } } }));

    const id = spawnBg(manager);
    await manager.getRecord(id)!.promise;

    expect(compactSeen).toEqual([
      { count: 1, reason: "threshold" },
      { count: 2, reason: "manual" },
    ]);
    expect(manager.getRecord(id)!.compactionCount).toBe(2);
  });

  it("resume() also accumulates usage and increments compactions on the same record", async () => {
    // Spawn with a subscribable session that resume can latch onto.
    const session = createMockSession();
    const { factory, stub } = createSessionFactory(session);
    stub.resumeTurnLoop.mockImplementation(async () => {
      // Emit events through the session — the record observer subscribed by
      // SubagentManager.resume() will pick them up.
      emitResumeUsageAndCompaction(session);
      return { responseText: "second", outcome: "completed", wrappedUp: false };
    });
    ({ manager } = createManager({ createSubagentSession: factory }));

    const id = spawnBg(manager);
    await manager.getRecord(id)!.promise;

    // Pre-resume: lifetimeUsage from spawn was zero (run did not emit usage events)
    expect(manager.getRecord(id)!.lifetimeUsage).toEqual({ input: 0, output: 0, cacheWrite: 0 });
    expect(manager.getRecord(id)!.compactionCount).toBe(0);

    await manager.resume(
      id,
      "more",
      { kind: "resume", source: "tool", toolCallId: "resume-usage-call" },
    );

    expect(manager.getRecord(id)!.lifetimeUsage).toEqual({ input: 70, output: 30, cacheWrite: 5 });
    expect(manager.getRecord(id)!.invocationUsage).toEqual({ input: 70, output: 30, cacheWrite: 5 });
    expect(manager.getRecord(id)!.lifecycleInvocation).toEqual({
      kind: "resume",
      source: "tool",
      toolCallId: "resume-usage-call",
    });
    expect(manager.getRecord(id)!.invocationIndex).toBe(2);
    expect(manager.getRecord(id)!.compactionCount).toBe(1);
  });
});

describe("SubagentManager — getRunConfig threads maxTurns and wrapUpTurns into the turn loop", () => {
  let manager: SubagentManager;

  const runConfig: RunConfig = {
    maxTurns: 10,
    wrapUpTurns: 3,
    maxDurationSeconds: 1800,
    maxQueueWaitSeconds: 900,
    abortGraceSeconds: 5,
  };

  afterEach(async () => {
    await manager.dispose();
  });

  it("passes maxTurns and wrapUpTurns from getRunConfig to runTurnLoop", async () => {
    const getRunConfig = vi.fn((): RunConfig => runConfig);
    const { factory, stub } = createSessionFactory();
    ({ manager } = createManager({ getRunConfig, createSubagentSession: factory }));

    const id = spawnBg(manager);
    await manager.getRecord(id)!.promise;

    const turnOpts = stub.runTurnLoop.mock.calls[0][1];
    expect(turnOpts.maxTurns).toBe(10);
    expect(turnOpts.wrapUpTurns).toBe(3);
  });

  it("gives every resume a freshly resolved budget, not the previous invocation's remainder", async () => {
    const getRunConfig = vi.fn((): RunConfig => runConfig);
    const { factory, stub } = createSessionFactory();
    ({ manager } = createManager({ getRunConfig, createSubagentSession: factory }));

    const id = spawnBg(manager);
    await manager.getRecord(id)!.promise;
    await manager.resume(
      id,
      "more",
      { kind: "resume", source: "tool", toolCallId: "resume-budget-1" },
      { maxTurns: 4, wrapUpTurns: 1 },
    );
    await manager.resume(
      id,
      "once more",
      { kind: "resume", source: "tool", toolCallId: "resume-budget-2" },
    );

    // The override applies only to its own invocation; the next resume resolves
    // the full getRunConfig budget again.
    expect(stub.resumeTurnLoop.mock.calls[0][1]).toEqual({
      maxTurns: 4,
      wrapUpTurns: 1,
      signal: expect.any(AbortSignal),
    });
    expect(stub.resumeTurnLoop.mock.calls[1][1]).toEqual({
      maxTurns: 10,
      wrapUpTurns: 3,
      signal: expect.any(AbortSignal),
    });
  });

  it("falls back to the frozen RunConfig defaults when no getRunConfig is provided", async () => {
    const { factory, stub } = createSessionFactory();
    ({ manager } = createManager({ createSubagentSession: factory }));

    const id = spawnBg(manager);
    await manager.getRecord(id)!.promise;

    const turnOpts = stub.runTurnLoop.mock.calls[0][1];
    expect(turnOpts.maxTurns).toBe(30);
    expect(turnOpts.wrapUpTurns).toBe(2);
  });
});

describe("SubagentManager — parent session threading", () => {
  let manager: SubagentManager;

  afterEach(async () => {
    await manager.dispose();
  });

  it("threads parentSession from AgentSpawnConfig to the factory params", async () => {
    const { factory } = createSessionFactory();
    ({ manager } = createManager({ createSubagentSession: factory }));

    manager.spawn(STUB_SNAPSHOT, "general-purpose", "test", {
      description: "test",
      isBackground: true,
      parentSession: { parentSessionFile: "/sessions/parent.jsonl", parentSessionId: "parent-session-123" },
    });

    await vi.waitFor(() => expect(factory).toHaveBeenCalled());

    const params = vi.mocked(factory).mock.calls[0][0];
    expect(params.parentSession?.parentSessionFile).toBe("/sessions/parent.jsonl");
    expect(params.parentSession?.parentSessionId).toBe("parent-session-123");
  });

  it("captures fresh tool invocation identity on the record", async () => {
    const { factory } = createSessionFactory();
    ({ manager } = createManager({ createSubagentSession: factory }));

    const id = spawnBgWithToolCall(manager, "fresh-tool-call");
    await manager.getRecord(id)!.promise;

    expect(manager.getRecord(id)!.lifecycleInvocation).toEqual({
      kind: "fresh",
      source: "tool",
      toolCallId: "fresh-tool-call",
    });
    expect(manager.getRecord(id)!.invocationIndex).toBe(1);
  });
});

describe("SubagentManager — dependency injection via options bag", () => {
  let manager: SubagentManager;

  afterEach(async () => {
    await manager.dispose();
  });

  it("calls the injected factory when spawning an agent", async () => {
    const { factory } = createSessionFactory();
    ({ manager } = createManager({ createSubagentSession: factory }));

    const id = spawnBg(manager);
    await manager.getRecord(id)!.promise;

    expect(factory).toHaveBeenCalledOnce();
    expect(manager.getRecord(id)!.result).toBe("done");
  });

  it("calls resumeTurnLoop on the SubagentSession when resuming an agent", async () => {
    const { factory, stub } = createSessionFactory();
    stub.resumeTurnLoop.mockResolvedValue({ responseText: "second", outcome: "completed", wrappedUp: false });
    ({ manager } = createManager({ createSubagentSession: factory }));

    const id = spawnBg(manager);
    await manager.getRecord(id)!.promise;

    await manager.resume(
      id,
      "continue",
      { kind: "resume", source: "tool", toolCallId: "resume-call-1" },
    );

    expect(stub.resumeTurnLoop).toHaveBeenCalledOnce();
    expect(manager.getRecord(id)!.result).toBe("second");
  });

  it("fires onSubagentResumed when a background agent is resumed", async () => {
    const onSubagentResumed = vi.fn();
    const { factory, stub } = createSessionFactory();
    stub.resumeTurnLoop.mockResolvedValue({ responseText: "second", outcome: "completed", wrappedUp: false });
    ({ manager } = createManager({ createSubagentSession: factory, observer: { onSubagentResumed } }));

    const id = spawnBg(manager);
    await manager.getRecord(id)!.promise;
    await manager.resume(
      id,
      "continue",
      { kind: "resume", source: "tool", toolCallId: "resume-call-2" },
    );

    expect(onSubagentResumed).toHaveBeenCalledExactlyOnceWith(manager.getRecord(id));
  });

  it("fires onSubagentResumed for foreground lifecycle persistence too", async () => {
    const onSubagentResumed = vi.fn();
    const { factory, stub } = createSessionFactory();
    stub.resumeTurnLoop.mockResolvedValue({ responseText: "second", outcome: "completed", wrappedUp: false });
    ({ manager } = createManager({ createSubagentSession: factory, observer: { onSubagentResumed } }));

    const record = await spawnFg(manager);
    await manager.resume(
      record.id,
      "continue",
      { kind: "resume", source: "tool", toolCallId: "resume-call-3" },
    );

    expect(onSubagentResumed).toHaveBeenCalledExactlyOnceWith(record);
  });

});

describe("SubagentManager — queueing and concurrency with injected stubs", () => {
  let manager: SubagentManager;

  afterEach(async () => {
    await manager.dispose();
  });

  it("queues excess background agents and drains them in order", async () => {
    const startOrder: string[] = [];
    const { promise: gate1, resolve: resolve1 } = Promise.withResolvers<void>(); // eslint-disable-line @typescript-eslint/no-invalid-void-type -- Promise.withResolvers<void> is valid; rule does not allow void in generic fn call type args
    const { promise: gate2, resolve: resolve2 } = Promise.withResolvers<void>(); // eslint-disable-line @typescript-eslint/no-invalid-void-type -- Promise.withResolvers<void> is valid; rule does not allow void in generic fn call type args

    let callCount = 0;
    const factory: SessionFactory = vi.fn(async () => {
      callCount++;
      const n = callCount;
      startOrder.push(`start-${n}`);
      const stub = createSubagentSessionStub();
      stub.runTurnLoop.mockImplementation(async () => {
        if (n === 1) await gate1;
        if (n === 2) await gate2;
        return { responseText: `result-${n}`, outcome: "completed", wrappedUp: false };
      });
      return toSubagentSession(stub);
    });
    ({ manager } = createManager({ createSubagentSession: factory, getMaxConcurrent: () => 1 }));

    // Spawn two background agents — first runs, second queues
    const id1 = spawnBg(manager, "test1", "first");
    const id2 = spawnBg(manager, "test2", "second");

    expect(manager.getRecord(id1)!.phase).toBe("running");
    expect(manager.getRecord(id2)!.phase).toBe("queued");

    // Complete first agent — second should start
    resolve1();
    await manager.getRecord(id1)!.promise;

    // Wait for the second to start
    await vi.waitFor(() => expect(manager.getRecord(id2)!.phase).toBe("running"));

    resolve2();
    await manager.getRecord(id2)!.promise;

    expect(startOrder).toEqual(["start-1", "start-2"]);
    expect(manager.getRecord(id1)!.result).toBe("result-1");
    expect(manager.getRecord(id2)!.result).toBe("result-2");
  });

  it("gives a queued agent an awaitable promise at spawn (before its slot opens)", () => {
    const { manager: mgr, running, queued } = arrangeQueuedPair();
    manager = mgr;

    // A still-queued agent must already expose a settle-on-completion promise,
    // so waitForAll can await it without relying on a re-poll. (Regression
    // guard: #374 made the promise lazy; the limiter handle is captured eagerly.)
    expect(manager.getRecord(queued)!.phase).toBe("queued");
    expect(manager.getRecord(queued)!.promise).toBeInstanceOf(Promise);

    manager.abort(running);
    manager.abort(queued);
  });

  it("abort removes a queued agent without ever running it", () => {
    const { manager: mgr, factory, running, queued } = arrangeQueuedPair();
    manager = mgr;

    expect(manager.getRecord(queued)!.phase).toBe("queued");

    // Abort the queued agent
    expect(manager.abort(queued)).toBe(true);
    expect(manager.getRecord(queued)!.phase).toBe("terminal");
    expect(manager.getRecord(queued)!.outcome).toBe("cancelled");

    // factory was called once (for the first agent), never for the aborted one
    expect(factory).toHaveBeenCalledOnce();

    manager.abort(running);
  });

  it("onStart fires when agent transitions from queued to running", async () => {
    const startedIds: string[] = [];
    const { promise: gate, resolve } = Promise.withResolvers<void>(); // eslint-disable-line @typescript-eslint/no-invalid-void-type -- Promise.withResolvers<void> is valid; rule does not allow void in generic fn call type args

    let callCount = 0;
    const factory: SessionFactory = vi.fn(async () => {
      callCount++;
      const n = callCount;
      const stub = createSubagentSessionStub();
      stub.runTurnLoop.mockImplementation(async () => {
        if (n === 1) await gate;
        return { responseText: "ok", outcome: "completed", wrappedUp: false };
      });
      return toSubagentSession(stub);
    });
    ({ manager } = createManager({
      createSubagentSession: factory,
      getMaxConcurrent: () => 1,
      observer: { onSubagentStarted: (record) => { startedIds.push(record.id); } },
    }));

    const id1 = spawnBg(manager, "a");
    const id2 = spawnBg(manager, "b");

    // First agent started immediately
    expect(startedIds).toEqual([id1]);

    // Complete first — second should start and fire onStart
    resolve();
    await manager.getRecord(id1)!.promise;
    await vi.waitFor(() => expect(startedIds).toHaveLength(2));

    expect(startedIds).toEqual([id1, id2]);

    await manager.getRecord(id2)!.promise;
  });
});

// Diagnosis, boundary, and these three cases contributed by @daoguademeng in #665.
describe("SubagentManager — stopping a queued agent", () => {
  let manager: SubagentManager;

  afterEach(async () => {
    await manager.dispose();
  });

  it("abort() on a queued agent notifies onSubagentCompleted", () => {
    const completed: Subagent[] = [];
    const { manager: mgr, running, queued } = arrangeQueuedPair({
      onSubagentCompleted: (record) => completed.push(record),
    });
    manager = mgr;

    expect(manager.abort(queued)).toBe(true);

    expect(completed).toHaveLength(1);
    expect(completed[0]).toBe(manager.getRecord(queued));
    expect(manager.getRecord(queued)!.phase).toBe("terminal");
    expect(manager.getRecord(queued)!.outcome).toBe("cancelled");
    expect(manager.getRecord(queued)!.stoppedWhileQueued).toBe(true);

    manager.abort(running);
  });

  it("abortAll() notifies onSubagentCompleted for queued agents", () => {
    const completed: Subagent[] = [];
    const { manager: mgr, queued } = arrangeQueuedPair({
      onSubagentCompleted: (record) => completed.push(record),
    });
    manager = mgr;

    expect(manager.abortAll()).toBe(2);

    // Only the queued agent notifies here: the running one's session creation
    // never resolves, so its run never reaches completeRun/failRun.
    expect(completed).toHaveLength(1);
    expect(completed[0]).toBe(manager.getRecord(queued));
    expect(manager.getRecord(queued)!.stoppedWhileQueued).toBe(true);
  });

  it("notifies exactly once, even after the stopped agent's slot frees", async () => {
    const completed: Subagent[] = [];
    const { promise: gate, resolve } = Promise.withResolvers<void>(); // eslint-disable-line @typescript-eslint/no-invalid-void-type -- Promise.withResolvers<void> is valid; rule does not allow void in generic fn call type args

    let callCount = 0;
    const factory: SessionFactory = vi.fn(async () => {
      callCount++;
      const n = callCount;
      const stub = createSubagentSessionStub();
      stub.runTurnLoop.mockImplementation(async () => {
        if (n === 1) await gate;
        return { responseText: `result-${n}`, outcome: "completed", wrappedUp: false };
      });
      return toSubagentSession(stub);
    });
    ({ manager } = createManager({
      createSubagentSession: factory,
      getMaxConcurrent: () => 1,
      observer: { onSubagentCompleted: (record) => completed.push(record) },
    }));

    const running = spawnBg(manager, "a");
    const queued = spawnBg(manager, "b");
    expect(manager.getRecord(queued)!.phase).toBe("queued");

    manager.abort(queued);
    const notificationsFor = (id: string) => completed.filter((record) => record.id === id);
    expect(notificationsFor(queued)).toHaveLength(1);

    // Free the slot. The limiter runs the stopped agent's thunk, which must
    // no-op on guardedRun()'s active guard rather than run and notify again.
    resolve();
    await manager.getRecord(running)!.promise;
    await manager.getRecord(queued)!.promise;

    expect(notificationsFor(queued)).toHaveLength(1);
    expect(factory).toHaveBeenCalledOnce();
  });
});

describe("SubagentManager — subagent session state", () => {
  let manager: SubagentManager;

  afterEach(async () => {
    await manager.dispose();
  });

  it("sets record.subagentSession with session and outputFile after session creation", async () => {
    const session = createMockSession();
    const { factory } = createSessionFactory(session, "/tmp/session.jsonl");
    ({ manager } = createManager({ createSubagentSession: factory }));

    const id = spawnBg(manager);
    await manager.getRecord(id)!.promise;

    const record = manager.getRecord(id)!;
    expect(record.subagentSession).toBeDefined();
    expect(record.subagentSession!.session).toBe(session);
    expect(record.subagentSession!.outputFile).toBe("/tmp/session.jsonl");
  });

  it("record.subagentSession is undefined before the session is created", () => {
    ({ manager } = createManager({ createSubagentSession: createBlockingFactory() }));

    const id = spawnBg(manager);
    const record = manager.getRecord(id)!;
    expect(record.subagentSession).toBeUndefined();
    manager.abort(id);
  });
});


describe("SubagentManager — onSubagentCreated observer", () => {
  let manager: SubagentManager;

  afterEach(async () => {
    await manager.dispose();
  });

  it("fires onSubagentCreated when a background agent is spawned", () => {
    const onCreated = vi.fn();
    ({ manager } = createManager({ observer: { onSubagentCreated: onCreated } }));

    const id = manager.spawn(STUB_SNAPSHOT, "general-purpose", "test", {
      description: "test agent",
      isBackground: true,
    });

    expect(onCreated).toHaveBeenCalledOnce();
    expect(onCreated).toHaveBeenCalledWith(manager.getRecord(id));

    manager.abort(id);
  });

  it("does not fire onSubagentCreated for foreground agents", async () => {
    const onCreated = vi.fn();
    ({ manager } = createManager({ observer: { onSubagentCreated: onCreated } }));

    await manager.spawnAndWait(STUB_SNAPSHOT, "general-purpose", "test", {
      description: "foreground agent",
    });

    expect(onCreated).not.toHaveBeenCalled();
  });

  it("fires onSubagentCreated before onSubagentStarted for background agents", async () => {
    const callOrder: string[] = [];
    ({ manager } = createManager({
      observer: {
        onSubagentCreated: () => { callOrder.push("created"); },
        onSubagentStarted: () => { callOrder.push("started"); },
      },
    }));

    const id = manager.spawn(STUB_SNAPSHOT, "general-purpose", "test", {
      description: "bg agent",
      isBackground: true,
    });
    await manager.getRecord(id)!.promise;

    expect(callOrder).toEqual(["created", "started"]);
  });
});

describe("SubagentManager — lifecycle observer forwarding", () => {
  let manager: SubagentManager;

  beforeEach(() => {
    const { factory } = createSessionFactory(createMockSession());
    ({ manager } = createManager({ createSubagentSession: factory }));
  });

  afterEach(async () => {
    await manager.dispose();
  });

  it("forwards onSessionCreated from spawn options observer to Agent", async () => {
    const received: { agent: Subagent | undefined } = { agent: undefined };

    const id = manager.spawn(STUB_SNAPSHOT, "general-purpose", "test", {
      description: "test",
      isBackground: true,
      observer: {
        onSessionCreated: (agent) => {
          received.agent = agent;
        },
      },
    });
    await manager.getRecord(id)!.promise;

    expect(received.agent).toBe(manager.getRecord(id));
    expect(received.agent!.id).toBe(id);
  });

  it("forwards onSessionCreated for foreground agents", async () => {
    const received: { agent: Subagent | undefined } = { agent: undefined };

    await manager.spawnAndWait(STUB_SNAPSHOT, "general-purpose", "test", {
      description: "fg",
      observer: {
        onSessionCreated: (agent) => {
          received.agent = agent;
        },
      },
    });

    expect(received.agent).toBeDefined();
    expect(received.agent!.type).toBe("general-purpose");
  });
});

describe("SubagentManager — toolCallId notification wiring", () => {
  let manager: SubagentManager;

  afterEach(async () => {
    await manager.dispose();
  });

  it("wires toolCallId on spawn when provided", () => {
    ({ manager } = createManager());

    const id = spawnBgWithToolCall(manager, "tc-42", "test", "bg");
    const record = manager.getRecord(id)!;

    expect(record.toolCallId).toBe("tc-42");
    manager.abort(id);
  });

  it("toolCallId is undefined when absent", () => {
    ({ manager } = createManager());

    const id = manager.spawn(STUB_SNAPSHOT, "general-purpose", "test", {
      description: "bg",
      isBackground: true,
    });
    const record = manager.getRecord(id)!;

    expect(record.toolCallId).toBeUndefined();
    manager.abort(id);
  });
});

describe("SubagentManager — bounded shutdown settling", () => {
  it("waits through the abort grace, blocks new invocations, and leaves unconfirmed work leased", async () => {
    vi.useFakeTimers();
    const { factory, stub } = createSessionFactory();
    stub.runTurnLoop.mockImplementation(() => new Promise<never>(() => {}));
    const { manager } = createManager({ createSubagentSession: factory });
    try {
      const id = spawnBg(manager);
      await vi.advanceTimersByTimeAsync(0);
      expect(stub.runTurnLoop).toHaveBeenCalledOnce();
      manager.abortAll();
      let settled = false;
      const pending = manager.settleInvocations().then(() => { settled = true; });
      expect(() => spawnBg(manager, "new work")).toThrow("shutting down");
      await vi.advanceTimersByTimeAsync(4_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(manager.getRecord(id)!.sessionReleased).toBe(false);
      expect(stub.dispose).not.toHaveBeenCalled();
    } finally {
      await manager.dispose();
      vi.useRealTimers();
    }
  });
});

describe("SubagentManager — registerWorkspaceProvider", () => {
  let manager: SubagentManager;

  afterEach(async () => {
    await manager.dispose();
  });

  function makeProvider(): WorkspaceProvider {
    return { prepare: vi.fn(async () => undefined) };
  }

  it("returns a disposer and exposes the registered provider via getter", () => {
    ({ manager } = createManager());
    const provider = makeProvider();

    const dispose = manager.registerWorkspaceProvider(provider);

    expect(typeof dispose).toBe("function");
    expect(manager.workspaceProvider).toBe(provider);
  });

  it("throws when a provider is already registered", () => {
    ({ manager } = createManager());
    manager.registerWorkspaceProvider(makeProvider());

    expect(() => manager.registerWorkspaceProvider(makeProvider())).toThrow(
      /already registered/i,
    );
  });

  it("disposer clears the slot, allowing re-registration", () => {
    ({ manager } = createManager());
    const first = makeProvider();
    const dispose = manager.registerWorkspaceProvider(first);

    dispose();

    expect(manager.workspaceProvider).toBeUndefined();
    const second = makeProvider();
    manager.registerWorkspaceProvider(second);
    expect(manager.workspaceProvider).toBe(second);
  });

  it("stale disposer does not evict a later provider", () => {
    ({ manager } = createManager());
    const first = makeProvider();
    const disposeFirst = manager.registerWorkspaceProvider(first);
    disposeFirst();
    const second = makeProvider();
    manager.registerWorkspaceProvider(second);

    // Calling the first disposer again must not clear the second provider.
    disposeFirst();

    expect(manager.workspaceProvider).toBe(second);
  });
});
