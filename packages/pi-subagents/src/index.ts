/**
 * pi-agents — A pi extension providing focused, in-process autonomous sub-agents.
 *
 * Tools:
 *   Agent             — LLM-callable: spawn a sub-agent
 *   get_subagent_result  — LLM-callable: check background agent status/result
 *   steer_subagent       — LLM-callable: send a steering message to a running agent
 *
 * Commands:
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionAPI,
  getAgentDir,
  ModelRuntime,
  ProjectTrustStore,
  type ResourceLoader,
  ModelRegistry as SdkModelRegistry,
  SettingsManager as SdkSettingsManager,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { AgentEnablementSettings } from "#src/config/agent-enablement";
import { AgentTypeRegistry } from "#src/config/agent-types";
import { loadCustomAgents } from "#src/config/custom-agents";
import { InterruptHandler, SessionLifecycleHandler, ToolStartHandler } from "#src/handlers/index";
import { createChildLifecyclePublisher } from "#src/lifecycle/child-lifecycle";
import { ConcurrencyLimiter } from "#src/lifecycle/concurrency-limiter";
import { createSubagentSession, type SubagentSessionDeps } from "#src/lifecycle/create-subagent-session";
import { SubagentManager } from "#src/lifecycle/subagent-manager";
import { CompositeSubagentObserver } from "#src/observation/composite-subagent-observer";
import { type NotificationDetails, NotificationManager } from "#src/observation/notification";
import { createNotificationRenderer } from "#src/observation/renderer";
import { SubagentEventsObserver } from "#src/observation/subagent-events-observer";
import { createSubagentRuntime } from "#src/runtime";
import { publishSubagentsService, unpublishSubagentsService } from "#src/service/service";
import { SubagentsServiceAdapter } from "#src/service/service-adapter";
import { detectEnv } from "#src/session/env";

import { resolveModel } from "#src/session/model-resolver";
import { createExcludedPackagesStorage } from "#src/session/package-exclusions";
import { type HistoryParent, PersistedSubagentStore } from "#src/session/persisted-records";
import { buildAgentPrompt } from "#src/session/prompts";
import { inheritRegisteredProviders } from "#src/session/provider-inheritance";
import { deriveSubagentSessionDir } from "#src/session/session-dir";
import { acquireSessionLease } from "#src/session/session-lease";
import { SettingsManager } from "#src/settings";
import { AgentTool } from "#src/tools/agent-tool";
import { GetResultTool } from "#src/tools/get-result-tool";
import { SteerTool } from "#src/tools/steer-tool";
import { AgentWidget } from "#src/ui/agent-widget";
import { SessionNavigatorHandler } from "#src/ui/session-navigator";
import { SubagentsAgentsHandler } from "#src/ui/subagents-agents";
import { SubagentsSettingsHandler } from "#src/ui/subagents-settings";

export default function (pi: ExtensionAPI) {
  // ---- Register custom notification renderer ----
  pi.registerMessageRenderer<NotificationDetails>("subagent-notification", createNotificationRenderer());

  const agentEnablement = new AgentEnablementSettings({
    agentDir: getAgentDir(),
    cwd: process.cwd(),
  });
  const registry = new AgentTypeRegistry(
    () => loadCustomAgents(process.cwd()),
    agentEnablement,
  );

  // ---- Runtime: all mutable extension state in one place ----
  const runtime = createSubagentRuntime(() => pi.getAllTools().map((tool) => tool.name));
  pi.on("before_agent_start", (event) => runtime.capturePrompt(event));
  pi.on("agent_start", (_event, ctx) => runtime.confirmPrompt(ctx));
  const getParent = (): HistoryParent | undefined => {
    const ctx = runtime.currentCtx;
    const file = ctx?.sessionManager.getSessionFile();
    return ctx && file ? { id: ctx.sessionManager.getSessionId(), file, entries: ctx.sessionManager.getBranch() } : undefined;
  };
  const persisted = new PersistedSubagentStore(getParent);

  // ---- Notification system ----
  // Owns completion nudges and live-activity cleanup. The widget detects finished
  // agents itself (AgentWidget.update self-seeds), so NotificationManager has no
  // widget dependency — keeping the construction graph a cycle-free DAG.
  const notifications = new NotificationManager(
    (msg, opts) => pi.sendMessage(msg, opts),
  );

  // Gate nudge delivery on the parent's agent run. agent_settled fires exactly
  // once per run (from a finally block, so it also covers error and abort),
  // whereas agent_end fires once per run segment — retries, auto-compaction and
  // followUp continuations each emit one.
  pi.on("agent_start", () => notifications.onParentAgentStart());
  pi.on("agent_settled", () => notifications.onParentAgentSettled());

  // Settings: owns all three in-memory values and handles load/save/emit.
  // onMaxConcurrentChanged is wired to the limiter directly (closure captures by reference).
  const settings = new SettingsManager({
    emit: (event, payload) => pi.events.emit(event, payload),
    cwd: process.cwd(),
    agentDir: getAgentDir(),
    onMaxConcurrentChanged: () => limiter.recheck(),
  });
  settings.load();

  // Observer: receives agent lifecycle notifications and dispatches events/notifications.
  const eventsObserver = new SubagentEventsObserver({
    emit: (channel, data) => pi.events.emit(channel, data),
    appendEntry: (customType, data) => pi.appendEntry(customType, data),
    getParent,
    notifications,
  });

  // Fan-out observer: lets the widget subscribe as a second lifecycle consumer
  // while the manager keeps its single-observer contract. The widget is added
  // after construction (it needs the manager); the manager consults the observer
  // only at spawn time, so registering late is safe.
  const observer = new CompositeSubagentObserver([eventsObserver]);

  const subagentSessionDeps: SubagentSessionDeps = {
    io: {
      acquireSessionLease,
      getProjectTrust: (cwd, agentDir) => new ProjectTrustStore(agentDir).get(cwd) === true,
      detectEnv,
      getAgentDir,
      createResourceLoader: (opts) => new DefaultResourceLoader(opts),
      deriveSessionDir: deriveSubagentSessionDir,
      createSessionManager: (cwd, dir) => SessionManager.create(cwd, dir),
      createSettingsManager: (cwd, dir, projectTrusted) => SdkSettingsManager.create(cwd, dir, { projectTrusted }),
      // The exclusion policy is resolved here, at the composition root, so the
      // assembly factory stays free of it and gets a ready-made settings view.
      createLoaderSettingsManager: (parent, managedProvider) => {
        const excluded = new Set(settings.excludedExtensionPackages);
        if (managedProvider) {
          for (const view of [parent.getGlobalSettings(), parent.getProjectSettings()]) {
            for (const pkg of view.packages ?? []) {
              const source = typeof pkg === 'string' ? pkg : pkg.source;
              if (/^npm:@yefengr\/pi-provider-manager(?:@|$)/.test(source)) excluded.add(source);
            }
          }
        }
        if (excluded.size === 0) return parent;
        return SdkSettingsManager.fromStorage(createExcludedPackagesStorage(parent, excluded), {
          projectTrusted: parent.isProjectTrusted(),
        });
      },
      // Pi 0.85 creates a fresh ModelRuntime for a child session. Runtime
      // provider registrations live on the parent runtime rather than in
      // models.json, so replay them onto the child before session creation.
      createSession: async ({ sessionManager, resourceLoader, modelRegistry, ...rest }) => {
        const childRuntime = await ModelRuntime.create({
          authPath: join(rest.agentDir, "auth.json"),
          modelsPath: join(rest.agentDir, "models.json"),
        });
        const childRegistry = new SdkModelRegistry(childRuntime);
        inheritRegisteredProviders(modelRegistry as SdkModelRegistry, {
          registerNative: (provider) => {
            childRegistry.registerProvider(provider);
          },
          registerConfigured: (id, config) => {
            childRegistry.registerProvider(id, config);
          },
        });
        return createAgentSession({
          ...rest,
          sessionManager: sessionManager as SessionManager,
          resourceLoader: resourceLoader as ResourceLoader,
          modelRuntime: childRuntime,
        });
      },
      assemblerIO: {
        buildAgentPrompt,
      },
    },
    exec: (cmd, args, opts) => pi.exec(cmd, args, opts),
    registry,
    lifecycle: createChildLifecyclePublisher((channel, data) => pi.events.emit(channel, data)),
  };

  // ConcurrencyLimiter: schedules background run thunks FIFO against the limit.
  // It knows nothing about agents or the manager — dependency direction is strictly manager → limiter.
  const limiter = new ConcurrencyLimiter(() => settings.maxConcurrent);

  let closed = false;
  const manager = new SubagentManager({
    onBackgroundChange: (active) => {
      if (!closed) pi.events.emit("pi:background:state", { source: "pi-subagents", active });
    },
    createSubagentSession: (params) => createSubagentSession(params, subagentSessionDeps),
    coldResume: {
      store: persisted, acquireLease: acquireSessionLease,
      open: (file) => SessionManager.open(file),
      isEnabled: (type) => { registry.reload(); return registry.isValidType(type); },
    },
    baseCwd: process.cwd(),
    observer,
    limiter,
    getRunConfig: () => settings,
    getRetentionPolicy: () => settings,
  });

  // Typed service published via Symbol.for() for cross-extension access.
  // Consumers: const { getSubagentsService } = await import("@yefengr/pi-subagents");
  const service = new SubagentsServiceAdapter(manager, resolveModel, runtime, registry);
  publishSubagentsService(service);

  const lifecycle = new SessionLifecycleHandler(
    runtime,
    manager,
    () => {
      closed = true;
      unsubscribeStop();
      notifications.dispose();
    },
    unpublishSubagentsService,
  );

  pi.on("session_start", (event, ctx) => lifecycle.handleSessionStart(event, ctx));
  pi.on("session_before_switch", () => lifecycle.handleSessionBeforeSwitch());
  pi.on("session_shutdown", () => lifecycle.handleSessionShutdown());

  // Live widget: constructed after the manager (it polls listAgents()) and
  // registered as a lifecycle observer so it self-drives its update timer.
  const widget = new AgentWidget(manager, registry);
  observer.add(widget);

  // Grab UI context from first tool execution + clear lingering widget on new turn
  const toolStart = new ToolStartHandler(widget);
  pi.on("tool_execution_start", (event, ctx) => toolStart.handleToolExecutionStart(event, ctx));

  // Abort all subagents when the parent agent loop is interrupted (ESC), unless
  // the user has turned that policy off. The predicate is read at abort time.
  const interrupt = new InterruptHandler(manager, () => settings.abortAllOnInterrupt);
  pi.on("turn_start", (_event, ctx) => interrupt.handleTurnStart(ctx));
  const unsubscribeStop = pi.events.on("pi:background:stop", () => {
    // Silence queued completions before abortAll fires them synchronously. The parent
    // may keep running and start more work that should still follow its Esc policy.
    notifications.silenceCurrent(manager.backgroundInvocations);
    manager.abortAll();
  });

  // ---- Agent tool ----

  pi.registerTool(new AgentTool(manager, runtime, settings, registry, getAgentDir()).toToolDefinition());

  // ---- get_subagent_result tool ----

  pi.registerTool(new GetResultTool(manager, registry, persisted).toToolDefinition());

  // ---- steer_subagent tool ----

  pi.registerTool(new SteerTool(manager, pi.events).toToolDefinition());

  // ---- /subagents:settings command ----

  const subagentsSettings = new SubagentsSettingsHandler(settings);

  pi.registerCommand("subagents:settings", {
    description: "Configure subagent settings (concurrency, turn limits, retention, interrupt policy)",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) return;
      await subagentsSettings.handle({ ui: ctx.ui });
    },
  });

  // ---- /subagents:agents command ----

  const subagentsAgents = new SubagentsAgentsHandler(
    registry,
    agentEnablement,
    () => registry.reload(),
  );

  pi.registerCommand("subagents:agents", {
    description: "List and enable or disable subagent types for the project or globally",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) return;
      await subagentsAgents.handle({ ui: ctx.ui });
    },
  });

  // ---- /subagents:sessions command ----

  const sessionNavigator = new SessionNavigatorHandler();

  pi.registerCommand("subagents:sessions", {
    description: "View a subagent's session transcript (read-only)",
    handler: async (_args, ctx) => {
      // The reader mounts a custom overlay and reads session files from disk;
      // RPC/print have no such surface, so answer with text instead.
      if (ctx.mode !== "tui") {
        ctx.ui.notify("查看子代理会话仅支持 TUI 终端模式。", "warning");
        return;
      }
      await sessionNavigator.handle({
        ui: ctx.ui,
        outputPad: pi.getSettings().outputPad ?? 1,
        agents: manager.listAgents(),
        persisted: persisted.list(),
        registry,
        cwd: ctx.cwd,
        readFile: (path) => readFileSync(path, "utf8"),
      });
    },
  });
}
