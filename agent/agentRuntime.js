const { matchesPlayerName, resolveOnlinePlayerName, playerNameCandidates } = require("../minecraft/playerIdentity");
const { buildContext, buildAdventureSummaryContext } = require("./contextBuilder");
const {
  TRUST_TIERS,
  resolveTrustTier,
  guardGuestReply,
  normalizeGuestMode
} = require("./trustTier");
const { CommandService } = require("./commandService");
const { parseBuildRequest } = require("../builder/requestParser");
const { ReflexClassifier } = require("../reflex/reflexClassifier");
const { ReflexWorker } = require("../reflex/reflexWorker");
const { createRuntimeState, createTaskState, updateRuntimeState } = require("./runtimeState");
const { resolveWorldIdentity } = require("../reflex/worldIdentity");
const { StateProjector } = require("./stateProjector");
const { BuildWorker } = require("../builder/buildWorker");
const { FeedbackBroker } = require("../middleware/feedbackBroker");
const { analyzeIntent } = require("./intentCoach");
const { routeBuildLane } = require("./buildLaneRouter");
const { parseLocationIntent } = require("./locationIntent");
const { PresenceController } = require("./presenceController");
const { SurvivalController } = require("../survival/survivalController");
const { RetryCoordinator } = require("./retryCoordinator");
const { buildIdentityPromptProfile, resolveIdentityPreset } = require("./identityPresets");
const {
  buildNormalizedFailureSignature,
  classifyConnectionError,
  isDuplicateLoginKick
} = require("./retrySignatures");
const { formatAnchorSummary, anchorBelongsTo } = require("../memory/anchorStore");
const {
  RETRY_DOMAINS,
  RETRY_TERMINAL_OUTCOMES,
  createNormalizedFailureSignature,
  createRetryAttemptEnvelope,
  createRetryOutcomeEnvelope
} = require("../structures/retrySchemas");
const { FirstGreet } = require("./firstGreet");
const { enqueueWelcomeHut } = require("./welcomeHut");
const { buildVoicePresence, SPEAKER_MEMORY_MS } = require("./voicePresence");
const { hasAudience: computeAudience, isServerSender } = require("./audience");
const {
  createEmbedder,
  getProviderDescriptor,
  listProviders,
  probeEmbedder,
  providerEnv
} = require("../memory/embeddings/registry");
const { EmbeddingError } = require("../memory/embeddings/base");
const { hasStoredCredential, storeCredential } = require("../memory/embeddings/credentials");
const {
  createLlmClient,
  getProviderDescriptor: getLlmProviderDescriptor,
  listProviders: listLlmProviders,
  probeLlmProvider,
  providerEnv: llmProviderEnv
} = require("../ai/providerRegistry");

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeCommandText(text, companionName) {
  const collapsed = String(text || "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.!?]+$/g, "");

  if (!collapsed) {
    return "";
  }

  return collapsed.replace(new RegExp(`^${escapeRegex(companionName.toLowerCase())}[,:\\s-]*`), "").trim();
}

// What to actually say to the player when a turn fails.
//
// This used to be one fixed sentence for every possible cause: "I lost the
// thread for a moment. Ask me again in a second." That is worse than no reply.
// It implies the problem is temporary and that repeating the request will help,
// and a child reasonably believes it — so he asks again, fails again, and
// concludes the companion is broken rather than that the build did not work.
//
// So name the actual cause, in plain language, and say whether trying again is
// worth anything. Build failures get specific, actionable wording because those
// are the ones a child will actually trigger.
function describeTurnFailure(error, companionName = "I") {
  const message = String(error?.message || error || "").toLowerCase();

  const isBuildFailure =
    message.includes("compose_structure") ||
    message.includes("build_structure") ||
    message.includes("missing materials") ||
    message.includes("no_progress") ||
    message.includes("site_obstructed") ||
    message.includes("build bounds") ||
    message.includes("target location");

  if (isBuildFailure) {
    if (message.includes("missing materials")) {
      return `I couldn't start that build — I'm out of blocks to use. Give me a sec to restock.`;
    }

    if (message.includes("site_obstructed") || message.includes("build bounds") || message.includes("target location")) {
      return `I couldn't build there — the spot isn't clear. Try somewhere with more open ground.`;
    }

    return `I tried to build but couldn't get it done. I'm still here if you want to try again somewhere else.`;
  }

  if (message.includes("permission")) {
    return `I can't do that one right now.`;
  }

  // Be honest that retrying is unlikely to help, instead of implying otherwise.
  return `That one didn't work out on my end. Ask me something else, or try that one again if you want.`;
}

function normalizeBlockPosition(position) {
  if (!position) {
    return null;
  }

  if (Array.isArray(position) && position.length >= 3) {
    return {
      x: Math.floor(Number(position[0])),
      y: Math.floor(Number(position[1])),
      z: Math.floor(Number(position[2]))
    };
  }

  if (typeof position === "object") {
    const { x, y, z } = position;
    if ([x, y, z].every((value) => Number.isFinite(Number(value)))) {
      return {
        x: Math.floor(Number(x)),
        y: Math.floor(Number(y)),
        z: Math.floor(Number(z))
      };
    }
  }

  return null;
}

class AgentRuntime {
  constructor({
    botAdapter,
    messageStore,
    eventStore,
    worldStore,
    sessionStore,
    jobStore,
    reflexStateStore,
    companionIdentityStore = null,
    anchorStore = null,
    profileStore = null,
    uiPreferenceStore = null,
    learningStore,
    llmClient,
    // Builds a client for a named provider. The runtime uses it to rebuild
    // the client when the user picks a different model in the console, so
    // the change takes effect on the next turn instead of at the next
    // restart.
    llmClientFactory = null,
    actionExecutor,
    surrealClient,
    threadId,
    llmProvider = "minimax",
    retryConfig = {},
    reconnectConfig = {},
    primaryPlayer = "Sage",
    companionName = "Guardian",
    companionRole = "AI companion for Sage",
    companionPersonality = "Warm, observant, concise, and practical.",
    memoryWindow = 12,
    eventWindow = 6,
    summaryInterval = 24,
    summaryWindow = 24,
    summaryContextLimit = 3,
    maxPendingTurns = 4,
    respondToAllPlayers = false,
    companionPlayers = [],
    guestMode = "bounded",
    reflexObservationIntervalMs = 5000,
    reflexWorkerIntervalMs = 1000,
    buildWorkerIntervalMs = 1000,
    reflexGlobalCooldownMs = 60000,
    reflexTriggerCooldownMs = 180000,
    reflexIdleThresholdMs = 90000,
    allowAutoGiveBuildMaterials = false,
    debugBuildPlans = false,
    voiceService = null,
    logger = console
  }) {
    this.botAdapter = botAdapter;
    this.messageStore = messageStore;
    this.eventStore = eventStore;
    this.worldStore = worldStore;
    this.sessionStore = sessionStore;
    this.jobStore = jobStore;
    this.reflexStateStore = reflexStateStore;
    this.companionIdentityStore = companionIdentityStore;
    this.anchorStore = anchorStore;
    this.profileStore = profileStore;
    this.learningStore = learningStore || null;
    this.llmClient = llmClient;
    this.llmClientFactory = llmClientFactory;
    // Which provider the CURRENT client belongs to, and which one the user
    // chose. They are usually the same; when they are not, the chosen one
    // could not be built and the old client is still answering.
    this.llmClientProvider = llmProvider;
    this.llmChoice = { provider: llmProvider, model: null, baseUrl: null };
    this.llmStatus = {
      ok: true,
      degraded: false,
      reason: "default",
      lastError: null
    };
    this.actionExecutor = actionExecutor;
    this.surrealClient = surrealClient;
    this.threadId = threadId;
    this.llmProvider = llmProvider;
    this.retryCoordinator = new RetryCoordinator({ ...retryConfig, logger });
    this.primaryPlayer = primaryPlayer;
    this.companionName = companionName;
    this.companionRole = companionRole;
    this.companionPersonality = companionPersonality;
    this.memoryWindow = memoryWindow;
    this.eventWindow = eventWindow;
    this.summaryInterval = summaryInterval;
    this.summaryWindow = summaryWindow;
    this.summaryContextLimit = summaryContextLimit;
    this.maxPendingTurns = maxPendingTurns;
    this.respondToAllPlayers = respondToAllPlayers;
    this.companionPlayers = Array.isArray(companionPlayers) ? companionPlayers : [];
    this.guestMode = normalizeGuestMode(guestMode);
    this.reflexObservationIntervalMs = reflexObservationIntervalMs;
    this.reflexWorkerIntervalMs = reflexWorkerIntervalMs;

    // Who Guardian has heard speak, and when.
    //
    // The server's player list is the obvious source for "who is here", and
    // it is not reliable on this stack: a player who is plainly in the world
    // talking to Guardian does not always appear on the bot's tab list.
    // A voice link that reports "nobody is here" while someone is speaking
    // to it is worse than no report at all, so the agent keeps its own
    // memory of who it has heard and the presence feed merges the two.
    this.recentSpeakers = new Map();
    this.buildWorkerIntervalMs = buildWorkerIntervalMs;
    this.reflexGlobalCooldownMs = reflexGlobalCooldownMs;
    this.reflexTriggerCooldownMs = reflexTriggerCooldownMs;
    this.reflexIdleThresholdMs = reflexIdleThresholdMs;
    this.allowAutoGiveBuildMaterials = allowAutoGiveBuildMaterials;
    this.debugBuildPlans = debugBuildPlans;
    this.logger = logger;
    this.voiceService = voiceService;
    this.feedbackBroker = new FeedbackBroker({ logger });
    this.firstGreet = new FirstGreet({
      logger,
      primaryPlayer: this.primaryPlayer,
      companionName: this.companionName
    });
    this.installVoiceHook();
    this.bound = false;
    this.readyForTurns = false;
    this.observedChatCount = 0;
    this.lastSummaryObservedChatCount = 0;
    this.pendingTurns = 0;
    this.summaryInFlight = null;
    this.turnQueue = Promise.resolve();
    this.currentWorld = null;
    this.currentSession = null;
    this.isNewWorld = false;
    this.reflexObservationTimer = null;
    this.reflexWorkerTimer = null;
    this.buildWorkerTimer = null;
    this.reflexScanInFlight = null;
    this.turnCounter = 0;
    this.latestTurnId = null;
    this.activeTurnId = null;
    this.shuttingDown = false;
    this.runtimeUnavailable = false;
    this.connectionInterrupted = false;
    this.reconnectInFlight = null;
    this.duplicateSessionHalted = false;
    this.reconnectGate = null;
    this.reconnectResolver = null;
    this.reconnectMaxAttempts = reconnectConfig.maxAttempts || 5;
    this.reconnectBaseDelayMs = reconnectConfig.baseDelayMs || 1000;
    this.reconnectMaxDelayMs = reconnectConfig.maxDelayMs || 15000;
    this.reconnectJitter = reconnectConfig.jitter ?? 0.25;
    this.turnTaskIds = new Map();
    this.runtimeState = createRuntimeState({
      threadId: this.threadId,
      primaryPlayer: this.primaryPlayer,
      llmProvider: this.llmProvider,
      companionName: this.companionName,
      minecraft: this.botAdapter.config,
      controlPlane: {
        host: process.env.GUARDIAN_CONTROL_HOST || "127.0.0.1",
        port: Number(process.env.GUARDIAN_CONTROL_PORT || 8787),
        authTokenLoaded: Boolean(process.env.GUARDIAN_CONTROL_TOKEN)
      }
    });
    this.runtimeState = updateRuntimeState(this.runtimeState, {
      liveConfig: {
        followDistance: Number(this.botAdapter.config.followDistance || 2),
        safetyConstraints: {
          ...this.runtimeState.liveConfig.safetyConstraints,
          allowAutoGiveBuildMaterials: Boolean(this.allowAutoGiveBuildMaterials)
        },
        activeIdentityPreset: "friendly_builder"
      },
      staticConfig: {
        ...this.runtimeState.staticConfig,
        startupOnly: {
          providerBootstrapConfigured: Boolean(this.llmProvider),
          surrealConfigured: Boolean(this.surrealClient)
        }
      }
    });
    this.commandService = new CommandService({
      logger: this.logger
    });

    // The embedder is a user choice, not a deployment detail.
    //
    // It is picked in the console, probed before it is believed, and
    // remembered across restarts in ui_preferences. The floor under it is
    // the deterministic provider, which cannot fail — so the memory system
    // is never dead, even if the chosen provider is.
    this.uiPreferenceStore = uiPreferenceStore;
    this.embedderChoice = { provider: "deterministic", model: null, baseUrl: null };
    this.embedder = null;
    this.embedderStatus = {
      ok: true,
      degraded: false,
      reason: "default",
      lastError: null,
      dimension: null
    };
    this.stateProjector = new StateProjector({
      getState: () => this.runtimeState,
      getLastSequence: () => this.runtimeState.lastSequence
    });

    this.presenceController = new PresenceController({
      botAdapter: this.botAdapter,
      primaryPlayer: this.primaryPlayer,
      followDistance: Number(this.botAdapter.config.followDistance || 3),
      logger: this.logger
    });

    // Self-preservation runs on its own fast loop and never waits for the
    // model. See survival/survivalController.js for why the LLM is excluded
    // from the reaction path.
    this.survivalController = new SurvivalController({
      botAdapter: this.botAdapter,
      primaryPlayer: this.primaryPlayer,
      logger: this.logger,
      enabled: this.runtimeState.liveConfig.selfPreservationEnabled !== false,
      onEvent: (event) => this.handleSurvivalEvent(event)
    });

    this.botEventHandlers = null;

    this.reflexClassifier = new ReflexClassifier({
      botAdapter: this.botAdapter,
      eventStore: this.eventStore,
      threadId: this.threadId,
      primaryPlayer: this.primaryPlayer,
      companionName: this.companionName,
      getWorldContext: () => this.getWorldContext(),
      idleThresholdMs: this.reflexIdleThresholdMs,
      logger: this.logger
    });

    this.reflexWorker = new ReflexWorker({
      botAdapter: this.botAdapter,
      eventStore: this.eventStore,
      jobStore: this.jobStore,
      reflexStateStore: this.reflexStateStore,
      threadId: this.threadId,
      companionName: this.companionName,
      getWorldContext: () => this.getWorldContext(),
      globalCooldownMs: this.reflexGlobalCooldownMs,
      perTriggerCooldownMs: this.reflexTriggerCooldownMs,
      getReflexPolicy: () => ({
        enabled: Boolean(this.runtimeState.liveConfig.narrativeReflexEnabled),
        highSalienceOnly: Boolean(this.runtimeState.liveConfig.highSalienceOnly)
      }),
      presenceController: this.presenceController,
      hasAudience: () => this.hasAudience(),
      logger: this.logger
    });

    this.buildWorker = new BuildWorker({
      botAdapter: this.botAdapter,
      jobStore: this.jobStore,
      eventStore: this.eventStore,
      threadId: this.threadId,
      primaryPlayer: this.primaryPlayer,
      companionName: this.companionName,
      getWorldContext: () => ({
        ...this.getWorldContext(),
        threadId: this.threadId
      }),
      allowAutoGiveBuildMaterials: this.allowAutoGiveBuildMaterials,
      debugBuildPlans: this.debugBuildPlans,
      presenceController: this.presenceController,
      hasAudience: () => this.hasAudience(),
      logger: this.logger
    });

    this.registerCommandHandlers();
  }

  // Mineflayer is already an event emitter — it pushes health changes, damage,
// mob spawns and deaths as they happen. The runtime previously ignored all of
// it and polled every 5 seconds instead, which is roughly three times longer
// than a creeper fuse. Subscribing here is what makes reactions feel instant.
  attachBotEventHandlers() {
    const bot = this.botAdapter?.bot;
    if (!bot || typeof bot.on !== "function") {
      return false;
    }

    this.detachBotEventHandlers();

    const react = (reason) => {
      void this.survivalController?.notify?.(reason).catch((error) => {
        this.logger.warn?.("[survival] notify failed:", error?.message || error);
      });
    };

    const handlers = {
      // Took damage — the single most urgent signal we get.
      entityHurt: (entity) => {
        if (entity === bot.entity) {
          react("hurt");
        }
      },
      // Health/food changed. Mineflayer emits this on every bar change.
      health: () => react("health"),
      // A mob appeared nearby; may or may not be hostile, the controller decides.
      entitySpawn: (entity) => {
        if (this.survivalController?.isHostileName?.(entity?.name)) {
          react("hostile_spawn");
        }
      },
      death: () => react("death"),
      spawn: () => react("resp")
    };

    for (const [event, handler] of Object.entries(handlers)) {
      bot.on(event, handler);
    }

    this.botEventHandlers = { bot, handlers };
    this.logger.info?.("[survival] subscribed to bot events (realtime reactions active)");
    return true;
  }

  detachBotEventHandlers() {
    if (!this.botEventHandlers) {
      return;
    }

    const { bot, handlers } = this.botEventHandlers;

    try {
      for (const [event, handler] of Object.entries(handlers)) {
        bot.removeListener?.(event, handler);
      }
    } catch (error) {
      this.logger.warn?.("[survival] failed to detach bot events:", error?.message || error);
    }

    this.botEventHandlers = null;
  }

  // The body acted; record it so the model can talk about it afterwards and the
  // dashboard can show it. This deliberately does NOT trigger a chat turn —
  // narrating every swing would flood the child with noise.
  async handleSurvivalEvent(event) {
    if (!event) {
      return;
    }

    try {
      const worldContext = this.getWorldContext();
      if (!worldContext?.worldId) {
        return;
      }

      const descriptions = {
        flee: `Backed off from ${event.mob || "a threat"}`,
        fight: `Fought ${event.mob || "a hostile mob"}`,
        eat: "Ate something to recover",
        died: "Died"
      };

      const description = descriptions[event.action] || `Survival: ${event.action}`;

      this.emitRuntimeEvent("survival_action", {
        action: event.action,
        reason: event.reason,
        mob: event.mob,
        outcome: event.outcome
      });

      await this.safeRecordEvent({
        threadId: this.threadId,
        type: "survival_action",
        description,
        actor: this.companionName,
        location: this.botAdapter.getSnapshot()?.position || null,
        metadata: {
          action: event.action,
          reason: event.reason,
          mob: event.mob,
          distance: event.distance,
          killed: event.outcome?.killed ?? null,
          ate: event.outcome?.ate ?? null
        }
      });
    } catch (error) {
      this.logger.warn?.("[survival] failed to record event:", error?.message || error);
    }
  }

  registerCommandHandlers() {
    this.commandService
      .register("pause", async (command) => {
        this.readyForTurns = false;
        this.setRuntimeState({
          lifecycle: "paused"
        });
        return {
          command,
          outcome: "succeeded"
        };
      })
      .register("resume", async (command) => {
        this.readyForTurns = true;
        this.setRuntimeState({
          lifecycle: this.runtimeUnavailable ? "reconnecting" : "ready"
        });
        return {
          command,
          outcome: "succeeded"
        };
      })
      .register("reconnect", async (command) => {
        void this.handleConnectionLoss(command.reason || "manual_reconnect", new Error("Manual reconnect requested."));
        return {
          command,
          outcome: "succeeded",
          deferred: true
        };
      })
      .register("what_worked", async (command) => {
        const summary = await this.queryWhatWorked({
          source: "runtime"
        });
        return {
          command,
          outcome: "succeeded",
          summary
        };
      })
      .register("create_anchor_from_player_position", async (command) => {
        const created = await this.createAnchorFromRuntime(command);
        return {
          command,
          outcome: "succeeded",
          ...created
        };
      })
      .register("create_anchor_from_look_direction", async (command) => {
        const created = await this.createAnchorFromRuntime(command);
        return {
          command,
          outcome: "succeeded",
          ...created
        };
      })
      .register("create_anchor_from_marker_block", async (command) => {
        const created = await this.createAnchorFromRuntime(command);
        return {
          command,
          outcome: "succeeded",
          ...created
        };
      })
      .register("create_area_anchor_from_corners", async (command) => {
        const created = await this.createAnchorFromRuntime(command);
        return {
          command,
          outcome: "succeeded",
          ...created
        };
      })
      .register("run_task", async (command) => {
        const turnId = this.createTurnId();
        this.latestTurnId = turnId;
        const task = this.queueTurnTask({
          turnId,
          label: command.taskText,
          commandId: command.commandId,
          anchorId: command.anchorId || null
        });

        this.turnQueue = this.turnQueue
          .then(() =>
            this.processTurn(
              {
                username: command.requestedBy || this.primaryPlayer,
                message: command.taskText,
                directMention: true
              },
              turnId,
              {
                commandId: command.commandId,
                anchorId: command.anchorId || null,
                requestedBy: command.requestedBy || this.primaryPlayer
              }
            )
          )
          .catch((error) =>
            this.handleTurnError(error, {
              username: command.requestedBy || this.primaryPlayer,
              message: command.taskText
            })
          );

        return {
          command,
          outcome: "succeeded",
          task
        };
      });
  }

  setRuntimeState(patch = {}, options = {}) {
    this.runtimeState = updateRuntimeState(this.runtimeState, patch);
    if (!options.silent) {
      this.emitRuntimeEvent("runtime_state_changed", {
        state: this.stateProjector.projectRuntimeState()
      });
    }
    return this.runtimeState;
  }

  getRuntimeState() {
    return this.stateProjector.projectRuntimeState();
  }

  getRuntimeSnapshot() {
    return this.stateProjector.projectSnapshot();
  }

  bumpRuntimeSequence() {
    this.runtimeState = updateRuntimeState(this.runtimeState, {
      lastSequence: Number(this.runtimeState.lastSequence || 0) + 1
    });

    return this.runtimeState.lastSequence;
  }

  queueTurnTask({ turnId, label, commandId = null, anchorId = null }) {
    const task = createTaskState({
      label,
      commandId,
      turnId,
      anchorId,
      status: "queued"
    });

    this.turnTaskIds.set(turnId, task.taskId);
    this.setRuntimeState({
      queuedTasks: [...this.runtimeState.queuedTasks, task]
    });

    return task;
  }

  startTurnTask(turnId) {
    const taskId = this.turnTaskIds.get(turnId);
    const queuedTasks = [];
    let activeTask = null;

    for (const task of this.runtimeState.queuedTasks) {
      if (task.taskId === taskId) {
        activeTask = {
          ...task,
          status: "running",
          updatedAt: new Date().toISOString()
        };
      } else {
        queuedTasks.push(task);
      }
    }

    if (!activeTask) {
      return null;
    }

    this.setRuntimeState({
      activeTask,
      queuedTasks
    });
    this.emitRuntimeEvent("task_started", {
      taskId: activeTask.taskId,
      label: activeTask.label,
      commandId: activeTask.commandId || undefined
    }, {
      turnId
    });

    return activeTask;
  }

  completeTurnTask(turnId, interrupted = false) {
    const taskId = this.turnTaskIds.get(turnId);
    const activeTask =
      this.runtimeState.activeTask && this.runtimeState.activeTask.taskId === taskId
        ? this.runtimeState.activeTask
        : null;

    if (interrupted && activeTask) {
      this.setRuntimeState({
        activeTask: null,
        interruptedTasks: [
          ...this.runtimeState.interruptedTasks,
          {
            ...activeTask,
            status: "interrupted",
            updatedAt: new Date().toISOString()
          }
        ]
      });
      this.emitRuntimeEvent("task_failed", {
        taskId: activeTask.taskId,
        outcome: "interrupted",
        summary: "Task interrupted by connection loss."
      }, {
        turnId
      });
    } else if (activeTask) {
      this.setRuntimeState({
        activeTask: null
      });
      this.emitRuntimeEvent("task_completed", {
        taskId: activeTask.taskId,
        outcome: "succeeded",
        summary: activeTask.label
      }, {
        turnId
      });
    }

    this.turnTaskIds.delete(turnId);
  }

  attachRuntimeEventBus(eventBus) {
    this.runtimeEventBus = eventBus;
  }

  emitRuntimeEvent(type, payload, options = {}) {
    if (!this.runtimeEventBus) {
      return null;
    }

    const envelope = this.runtimeEventBus.emitEvent(type, payload, options);
    this.runtimeState.lastSequence = envelope.sequence;
    this.runtimeState.updatedAt = new Date().toISOString();
    return envelope;
  }

  getConfigSnapshot() {
    return {
      staticConfig: this.runtimeState.staticConfig,
      liveConfig: this.runtimeState.liveConfig,
      identity: this.runtimeState.identity,
      revisions: this.runtimeState.revisions
    };
  }

  async loadActiveIdentity() {
    if (!this.companionIdentityStore) {
      return this.runtimeState.identity;
    }

    const storedIdentity = await this.companionIdentityStore.getActiveIdentity();
    if (!storedIdentity) {
      await this.companionIdentityStore.upsertActiveIdentity(this.runtimeState.identity);
      return this.runtimeState.identity;
    }

    this.setRuntimeState({
      identity: storedIdentity,
      liveConfig: {
        ...this.runtimeState.liveConfig,
        activeIdentityPreset: storedIdentity.personalityPreset
      },
      revisions: {
        ...this.runtimeState.revisions,
        identityRevision: storedIdentity.identityRevision
      }
    });

    return this.runtimeState.identity;
  }

  async ensureDefaultProfiles() {
    if (!this.profileStore) {
      return;
    }

    const profiles = [
      {
        profileId: "builder",
        name: "Builder",
        identity: {
          ...this.runtimeState.identity,
          personalityPreset: "friendly_builder"
        },
        liveConfig: {
          ...this.runtimeState.liveConfig,
          behaviorMode: "balanced",
          autonomyLevel: "balanced"
        }
      },
      {
        profileId: "explorer",
        name: "Explorer",
        identity: {
          ...this.runtimeState.identity,
          personalityPreset: "brave_explorer"
        },
        liveConfig: {
          ...this.runtimeState.liveConfig,
          behaviorMode: "creative",
          autonomyLevel: "independent"
        }
      },
      {
        profileId: "helper",
        name: "Helper",
        identity: {
          ...this.runtimeState.identity,
          personalityPreset: "calm_teacher"
        },
        liveConfig: {
          ...this.runtimeState.liveConfig,
          behaviorMode: "balanced",
          autonomyLevel: "guided"
        }
      },
      {
        profileId: "careful",
        name: "Careful",
        identity: {
          ...this.runtimeState.identity,
          personalityPreset: "quiet_genius"
        },
        liveConfig: {
          ...this.runtimeState.liveConfig,
          behaviorMode: "careful",
          autonomyLevel: "guided"
        }
      }
    ];

    for (const profile of profiles) {
      const existing = await this.profileStore.getProfile(profile.profileId);
      if (!existing) {
        await this.profileStore.saveProfile(profile);
      }
    }
  }

  getIdentityPromptProfile() {
    return buildIdentityPromptProfile(this.runtimeState.identity);
  }

  // The vetted roster: the primary player plus everyone in COMPANION_PLAYERS.
  //
  // This is the TRUST list, and it is deliberately not "whoever is online".
  //
  // On 2026-11-20 those two ideas were the same list, so any stranger who
  // joined the server became a trusted player the moment they connected. That
  // is how an unapproved guest ended up hearing "The half-finished cabin was
  // Panda's" — they were trusted, because they were online.
  //
  // Presence decides who Guardian can see and address. Trust decides what they
  // may reach. They are different questions and they have different answers.
  getApprovedPlayers() {
    const names = new Set();

    if (typeof this.primaryPlayer === "string" && this.primaryPlayer.trim()) {
      names.add(this.primaryPlayer.trim());
    }

    for (const name of Array.isArray(this.companionPlayers) ? this.companionPlayers : []) {
      if (typeof name === "string" && name.trim()) {
        names.add(name.trim());
      }
    }

    return Array.from(names);
  }

  // Everyone Guardian can see in the world: the vetted roster plus whoever is
  // online right now, so a second player joining is not invisible to the
  // prompt.
  //
  // This is a PRESENCE list. It says nothing about trust — see
  // getApprovedPlayers for that.
  getKnownPlayers() {
    const names = new Set(this.getApprovedPlayers());

    for (const name of Object.keys(this.botAdapter?.bot?.players || {})) {
      if (name && name !== this.botAdapter?.bot?.username) {
        names.add(name);
      }
    }

    return Array.from(names);
  }

  // Is this player on the family's vetted list?
  isApprovedPlayer(username) {
    if (typeof username !== "string" || !username) return false;

    if (this.isPrimaryPlayer(username)) return true;

    const accepted = new Set();
    for (const name of this.getApprovedPlayers()) {
      for (const candidate of playerNameCandidates(name)) {
        accepted.add(candidate);
      }
    }

    return accepted.has(username);
  }

  // Is this player currently talking, in either tier? Used to hold back
  // autonomous chatter while a conversation is in progress — a guest's
  // conversation counts, or Guardian would talk over them.
  isActiveSpeaker(username) {
    if (typeof username !== "string" || !username.trim()) return false;
    return this.isApprovedPlayer(username) || this.guestMode !== "ignore";
  }

  // Hook the voice onto the one place every spoken line goes through.
  //
  // Chat replies, reflex messages, build feedback and the greeting all end up
  // in botAdapter.say(). Wrapping it means the voice can never be forgotten in
  // a new code path — and it means a failure in the voice layer can never
  // break the game, because the real say() has already happened by the time
  // the audio is requested.
  installVoiceHook() {
    if (!this.voiceService) {
      return;
    }

    const adapter = this.botAdapter;
    const originalSay = adapter.say.bind(adapter);

    adapter.say = async (text) => {
      const result = await originalSay(text);

      try {
        void this.voiceService.speak(text, { reason: "say" });
      } catch (error) {
        this.logger.warn?.(`[voice] hook failed: ${error?.message || error}`);
      }

      return result;
    };
  }

  async speakLine(text, { reason = "say" } = {}) {
    if (!this.voiceService) {
      return { ok: false, skipped: "no_voice_service" };
    }

    try {
      return await this.voiceService.speak(text, { reason });
    } catch (error) {
      this.logger.warn?.(`[voice] speak failed: ${error?.message || error}`);
      return { ok: false, error: error?.message || String(error) };
    }
  }

  // A companion app heard the player speak. Treat it exactly like chat: the
  // same trust tier, the same scope rules, the same reply in game and in
  // voice. Voice is a different sensor, not a different privilege.
  async handleVoiceInput({ speaker = null, text = "" } = {}) {
    const message = String(text || "").trim();

    if (!message) {
      return { ok: false, error: "empty" };
    }

    const username = String(speaker || this.primaryPlayer).trim();

    await this.handleChat({
      username,
      message,
      directMention: true,
      source: "voice"
    });

    return { ok: true, speaker: username, message };
  }

  listSpokenLines(limit = 20) {
    return this.voiceService?.listSpoken?.(limit) || [];
  }

  // Where everyone is standing, right now.
  //
  // Voice has a spatial component: the point of a proximity voice system is
  // that Guardian's voice arrives from where Guardian is, not from nowhere.
  // A companion app that places the voice needs Guardian's coordinates and
  // the distance to each player, and it needs them fresh — a position ten
  // seconds stale is the difference between "right behind you" and "somewhere
  // over there".
  //
  // The trust tier rides along with each player because the companion app
  // shows a parent who is talking, and a guest is not the same thing as the
  // son.
  getVoicePresence() {
    const presence = buildVoicePresence({
      snapshot: this.botAdapter?.getSnapshot?.() || null,
      roster: Object.keys(this.botAdapter?.bot?.players || {}),
      guardianName: this.botAdapter?.bot?.username || "Guardian",
      speakers: this.recentSpeakers,
      isApproved: (name) => this.isApprovedPlayer(name)
    });

    return {
      ...presence,
      // Who Guardian is talking to, if anyone. A parent should be able to
      // see at a glance that it is not talking to an empty room.
      audience: this.hasAudience() ? "present" : "no_audience",
      primaryPlayer: this.primaryPlayer ?? null
    };
  }

  // Is this chat sender a person?
  //
  // Not Guardian itself, and not a plugin announcing itself in the chat
  // channel. The first one is a companion talking to itself; the second one
  // is a server component. Neither is a listener.
  isRealPlayerChatSender(username) {
    const name = String(username || "").trim();
    if (!name) {
      return false;
    }

    if (name === this.companionName) {
      return false;
    }

    if (this.botAdapter?.bot?.username && name === this.botAdapter.bot.username) {
      return false;
    }

    return !isServerSender(name);
  }

  // Remember that this player spoke, and when.
  //
  // This is recorded for every message, including the ones Guardian chooses
  // not to answer: a guest who is ignored is still a person in the world.
  #noteSpeaker(username) {
    const name = String(username || "").trim();
    if (!name || !this.isRealPlayerChatSender(name)) {
      return;
    }

    const existing = this.recentSpeakers.get(name);
    this.recentSpeakers.set(name, { at: Date.now(), count: (existing?.count || 0) + 1 });
  }

  // Is anyone in the world to hear Guardian?
  //
  // Guardian's autonomous lines — reflexes, build progress — are addressed to
  // a player. Saying them into an empty server reads as broken rather than
  // alive, and it costs a speech-provider call each time. This is the gate
  // that stops it.
  //
  // It does NOT stop Guardian from surviving, building or fleeing. Only the
  // narration goes quiet.
  hasAudience() {
    return computeAudience({
      roster: Object.keys(this.botAdapter?.bot?.players || {}),
      guardianName: this.botAdapter?.bot?.username || "Guardian",
      speakers: this.recentSpeakers
    });
  }

  // --- The embedder -------------------------------------------------------
  //
  // Which embedder Guardian's memory uses is the user's decision, made from
  // the console. Three rules make that honest:
  //
  //   1. A choice is PROBED before it is believed. Picking a provider that
  //      does not work reports why, in a sentence, instead of leaving the
  //      user to discover it later as silently empty search results.
  //   2. A choice is REMEMBERED. It lives in ui_preferences, so it survives
  //      a restart without anyone touching a dotfile.
  //   3. A broken choice degrades LOUDLY. The fallback is the deterministic
  //      provider, and the status says the fallback is in use and why.

  // The environment a provider should be built with.
  //
  // It takes the provider it is FOR. That matters: the credential store is
  // keyed per provider, so a probe of "openai" must see the OpenAI key even
  // while the active choice is something else. Reading the active choice's
  // key here would make every freshly-typed key look like "no key" the moment
  // it was most wanted.
  #embedderEnv(providerId) {
    return providerEnv(providerId, { env: process.env });
  }

  // The active embedder, built lazily and rebuilt when the choice changes.
  getEmbedder() {
    if (this.embedder && this.embedder.name === this.embedderChoice.provider) {
      return this.embedder;
    }

    try {
      this.embedder = createEmbedder(this.embedderChoice.provider, {
        env: this.#embedderEnv(this.embedderChoice.provider),
        model: this.embedderChoice.model,
        baseUrl: this.embedderChoice.baseUrl || null
      });
    } catch (error) {
      this.embedder = null;
      this.logger.warn?.(`[embedder] could not build "${this.embedderChoice.provider}":`, error?.message || error);
    }

    return this.embedder;
  }

  // What the picker needs to draw itself: the catalogue, the current
  // choice, and the health of both.
  getEmbeddingStatus() {
    const providers = listProviders(process.env).map((provider) => ({
      ...provider,
      active: provider.id === this.embedderChoice.provider,
      keyStored: hasStoredCredential(provider.id)
    }));

    return {
      current: {
        provider: this.embedderChoice.provider,
        model: this.embedderChoice.model,
        baseUrl: this.embedderChoice.baseUrl || null
      },
      status: {
        ...this.embedderStatus,
        // The floor. If the chosen provider is broken, this is what is
        // actually running, and the user is told.
        fallbackInUse: this.embedderStatus.degraded ? "deterministic" : null
      },
      providers
    };
  }

  // Test a provider without committing to it.
  async probeEmbedder({ provider, model, baseUrl, apiKey } = {}) {
    const target = String(provider || this.embedderChoice.provider || "").trim().toLowerCase();

    if (apiKey) {
      storeCredential(target, apiKey);
    }

    return probeEmbedder(target, {
      env: this.#embedderEnv(target),
      model: model || null,
      baseUrl: baseUrl || null,
      apiKey: apiKey || null
    });
  }

  // Choose a provider. Probes first; refuses to select something broken
  // unless it is the fallback that cannot break.
  async setEmbedder({ provider, model, baseUrl, apiKey, persist = true } = {}) {
    const target = String(provider || "").trim().toLowerCase();

    if (!target) {
      throw new EmbeddingError("No embedder was chosen.", { code: "not_configured" });
    }

    const descriptor = getProviderDescriptor(target, process.env);
    if (!descriptor) {
      throw new EmbeddingError(`Unknown embedder "${target}".`, {
        code: "unknown_provider",
        remedy: `Choose one of: ${listProviders(process.env).map((item) => item.id).join(", ")}.`
      });
    }

    if (apiKey) {
      storeCredential(target, apiKey);
    }

    const probe = await probeEmbedder(target, {
      env: this.#embedderEnv(target),
      model: model || null,
      baseUrl: baseUrl || null
    });

    if (!probe.ok) {
      this.embedderStatus = {
        ok: false,
        degraded: this.embedderChoice.provider !== "deterministic",
        reason: probe.code,
        lastError: probe.error,
        dimension: null
      };

      this.emitRuntimeEvent("embedder_probe_failed", {
        provider: target,
        error: probe.error,
        code: probe.code,
        remedy: probe.remedy || null
      });

      return {
        ok: false,
        selected: false,
        provider: target,
        probe,
        status: this.getEmbeddingStatus()
      };
    }

    this.embedderChoice = {
      provider: target,
      model: model || probe.model || descriptor.defaultModel || null,
      // The address travels with the choice. A Codexify backend on the
      // server is not the same address as the one on this laptop, and the
      // panel is where that difference gets settled — so the address the
      // user typed has to survive a restart along with the provider.
      baseUrl: baseUrl || null
    };
    this.embedder = null;
    this.embedderStatus = {
      ok: true,
      degraded: false,
      reason: null,
      lastError: null,
      dimension: probe.dimension
    };

    this.setRuntimeState({
      liveConfig: {
        ...this.runtimeState.liveConfig,
        embedder: { ...this.embedderChoice }
      }
    });

    if (persist && this.uiPreferenceStore) {
      try {
        await this.uiPreferenceStore.set("memory.embedder", {
          ...this.embedderChoice,
          updated_at: new Date().toISOString()
        });
      } catch (error) {
        this.logger.warn?.("[embedder] could not save the preference:", error?.message || error);
      }
    }

    this.emitRuntimeEvent("embedder_selected", {
      provider: target,
      model: this.embedderChoice.model,
      dimension: probe.dimension
    });

    return {
      ok: true,
      selected: true,
      provider: target,
      probe,
      status: this.getEmbeddingStatus()
    };
  }

  // Restore the choice from ui_preferences at startup.
  async loadEmbedderPreference() {
    if (!this.uiPreferenceStore) {
      return null;
    }

    try {
      const stored = await this.uiPreferenceStore.get("memory.embedder");
      const provider = stored?.value?.provider;

      if (!provider) {
        return null;
      }

      this.embedderChoice = {
        provider,
        model: stored?.value?.model || null,
        baseUrl: stored?.value?.baseUrl || null
      };
      this.setRuntimeState({
        liveConfig: {
          ...this.runtimeState.liveConfig,
          embedder: { ...this.embedderChoice }
        }
      });

      this.logger.info?.(`[embedder] restored "${provider}" from ui_preferences`);
      return this.embedderChoice;
    } catch (error) {
      this.logger.warn?.("[embedder] could not restore the preference:", error?.message || error);
      return null;
    }
  }

  // --- the model picker ------------------------------------------------------
  //
  // The companion's brain is a user choice, not a deployment detail.
  //
  // It is picked in the console, probed before it is believed, and
  // remembered across restarts in ui_preferences — the same three rules the
  // embedder follows, for the same reasons.
  //
  // There is one rule the embedder does NOT need, and it is the important
  // one. The embedder can fall back to a deterministic local vectoriser,
  // because "roughly right" beats "empty". A model cannot: falling back
  // would mean the companion keeps talking in a voice nobody chose, and
  // never says so. So when the chosen model cannot be built or fails, the
  // runtime KEEPS the last working client and the status says which one is
  // really running and why the choice is not in effect.

  // The environment a provider should be built with. It takes the provider
  // it is FOR, so a probe of "openai" sees the OpenAI key even while the
  // active choice is something else entirely.
  #llmEnv(providerId) {
    return llmProviderEnv(providerId, { env: process.env });
  }

  // The client in use, rebuilt when the choice changes.
  getLlmClient() {
    const target = this.llmChoice.provider;

    if (this.llmClientProvider === target) {
      return this.llmClient;
    }

    if (!this.llmClientFactory) {
      // No factory — the client was injected, and it is all there is.
      this.llmClientProvider = target;
      return this.llmClient;
    }

    try {
      const client = this.llmClientFactory(target, {
        model: this.llmChoice.model,
        baseUrl: this.llmChoice.baseUrl
      });

      this.llmClient = client;
      this.llmClientProvider = target;
      this.llmProvider = target;
      this.llmStatus = {
        ok: true,
        degraded: false,
        reason: null,
        lastError: null
      };
    } catch (error) {
      // Could not build the chosen provider. KEEP the last working client:
      // a companion that suddenly talks in a voice nobody chose is worse
      // than one that keeps talking in the old one, and the status says so.
      this.llmStatus = {
        ok: false,
        degraded: true,
        reason: "build_failed",
        lastError: error?.message || String(error)
      };

      this.logger.warn?.(
        `[model] could not build "${target}" — keeping the previous model:`,
        error?.message || error
      );
    }

    return this.llmClient;
  }

  // What the picker needs to draw itself: the catalogue, the choice, and
  // which model is REALLY answering.
  getLlmStatus() {
    const providers = listLlmProviders(process.env).map((provider) => ({
      ...provider,
      active: provider.id === this.llmChoice.provider,
      keyStored: hasStoredCredential(
        `chat:${provider.id}`,
        process.env,
        undefined,
        provider.keyEnvNames
      )
    }));

    return {
      current: {
        provider: this.llmChoice.provider,
        model: this.llmChoice.model,
        baseUrl: this.llmChoice.baseUrl || null
      },
      status: {
        ...this.llmStatus,
        // The provider whose client is actually in use. When the choice
        // could not be built, this is NOT the choice, and the panel says so
        // rather than pretending otherwise.
        runningProvider: this.llmClientProvider || this.llmProvider,
        choiceInEffect: this.llmClientProvider === this.llmChoice.provider
      },
      providers
    };
  }

  // Test a provider without committing to it.
  async probeLlmProviderChoice({ provider, model, baseUrl, apiKey } = {}) {
    const target = String(provider || this.llmChoice.provider || "").trim().toLowerCase();

    if (apiKey) {
      storeCredential(`chat:${target}`, apiKey, undefined);
    }

    return probeLlmProvider(target, {
      env: this.#llmEnv(target),
      model: model || null,
      baseUrl: baseUrl || null,
      apiKey: apiKey || null
    });
  }

  // Choose a model. Probes first; refuses to switch to something that does
  // not work, because a companion that cannot answer is worse than one
  // answering in the previous voice.
  async setLlmProvider({ provider, model, baseUrl, apiKey, persist = true } = {}) {
    const target = String(provider || "").trim().toLowerCase();

    if (!target) {
      throw new Error("No model provider was chosen.");
    }

    const descriptor = getLlmProviderDescriptor(target, process.env);
    if (!descriptor) {
      throw new Error(
        `Unknown model provider "${target}". Choose one of: ${listLlmProviders(process.env).map((item) => item.id).join(", ")}.`
      );
    }

    if (apiKey) {
      storeCredential(`chat:${target}`, apiKey, undefined);
    }

    const probe = await probeLlmProvider(target, {
      env: this.#llmEnv(target),
      model: model || null,
      baseUrl: baseUrl || null
    });

    if (!probe.ok) {
      this.llmStatus = {
        ok: false,
        degraded: this.llmClientProvider !== target,
        reason: probe.code,
        lastError: probe.error
      };

      this.emitRuntimeEvent("model_probe_failed", {
        provider: target,
        error: probe.error,
        code: probe.code,
        remedy: probe.remedy || null
      });

      return {
        ok: false,
        selected: false,
        provider: target,
        probe,
        status: this.getLlmStatus()
      };
    }

    this.llmChoice = {
      provider: target,
      model: model || probe.model || descriptor.defaultModel || null,
      // The address travels with the choice, for the same reason it does
      // for the embedder: a provider on a server is not the same address
      // as the one on this laptop, and the address the user typed has to
      // survive a restart along with the provider.
      baseUrl: baseUrl || null
    };

    // Force the client to be rebuilt on the next turn.
    this.llmClientProvider = null;

    this.setRuntimeState({
      liveConfig: {
        ...this.runtimeState.liveConfig,
        model: { ...this.llmChoice }
      }
    });

    if (persist && this.uiPreferenceStore) {
      try {
        await this.uiPreferenceStore.set("chat.model", {
          ...this.llmChoice,
          updated_at: new Date().toISOString()
        });
      } catch (error) {
        this.logger.warn?.("[model] could not remember the choice:", error?.message || error);
      }
    }

    this.emitRuntimeEvent("model_provider_selected", {
      provider: target,
      model: this.llmChoice.model
    });

    this.logger.info?.(`[model] "${target}" selected (${this.llmChoice.model})`);

    return {
      ok: true,
      selected: true,
      provider: target,
      probe,
      status: this.getLlmStatus()
    };
  }

  // Restore the chosen model after a restart.
  async loadLlmPreference() {
    if (!this.uiPreferenceStore) {
      return null;
    }

    try {
      const stored = await this.uiPreferenceStore.get("chat.model");
      const provider = stored?.value?.provider;

      if (!provider) {
        return null;
      }

      const descriptor = getLlmProviderDescriptor(provider, process.env);
      if (!descriptor) {
        this.logger.warn?.(`[model] "${provider}" is no longer a known provider — ignoring it`);
        return null;
      }

      this.llmChoice = {
        provider,
        model: stored?.value?.model || null,
        baseUrl: stored?.value?.baseUrl || null
      };

      // The client in use was built for the provider in the environment, so
      // it has to be rebuilt for the one that was chosen.
      this.llmClientProvider = null;

      this.setRuntimeState({
        liveConfig: {
          ...this.runtimeState.liveConfig,
          model: { ...this.llmChoice }
        }
      });

      this.logger.info?.(`[model] restored "${provider}" from ui_preferences`);
      return this.llmChoice;
    } catch (error) {
      this.logger.warn?.("[model] could not restore the preference:", error?.message || error);
      return null;
    }
  }

  // Who is speaking, and therefore what they are allowed to reach.
  //
  // "approved" means the player is on the family's vetted list: the primary
  // player, or one of COMPANION_PLAYERS. Everyone else is a "guest" and gets
  // the bounded tier — no family memories, no saved places, no actions beyond
  // speech, and every exchange logged for the parent to review.
  resolveSpeakerTrustTier(username) {
    return resolveTrustTier(username, {
      primaryPlayer: this.primaryPlayer,
      knownPlayers: this.getApprovedPlayers()
    });
  }

  isApprovedSpeaker(username) {
    return this.resolveSpeakerTrustTier(username) === TRUST_TIERS.APPROVED;
  }

  async applyConfigPatch(patch = {}) {
    const applied = {};
    const rejected = [];
    const requiresRestart = [];
    const nextLiveConfig = {
      ...this.runtimeState.liveConfig
    };
    let nextIdentity = {
      ...this.runtimeState.identity
    };
    let configRevision = this.runtimeState.revisions.configRevision;
    let identityRevision = this.runtimeState.revisions.identityRevision;
    let profileRevision = this.runtimeState.revisions.profileRevision;

    if (patch.profileId && this.profileStore) {
      const profile = await this.profileStore.getProfile(patch.profileId);
      if (profile) {
        nextLiveConfig.autonomyLevel = profile.live_config?.autonomyLevel || nextLiveConfig.autonomyLevel;
        nextLiveConfig.behaviorMode = profile.live_config?.behaviorMode || nextLiveConfig.behaviorMode;
        nextLiveConfig.verbosity = profile.live_config?.verbosity || nextLiveConfig.verbosity;
        nextLiveConfig.followDistance = profile.live_config?.followDistance || nextLiveConfig.followDistance;
        nextIdentity = {
          ...nextIdentity,
          ...profile.identity,
          updatedAt: new Date().toISOString()
        };
        applied.profileId = patch.profileId;
      } else {
        rejected.push({
          path: "profileId",
          reason: `Unknown profile "${patch.profileId}".`,
          requiresRestart: false
        });
      }
    }

    const updateLiveField = (path, value, apply) => {
      try {
        apply(value);
        applied.liveConfig = applied.liveConfig || {};
        applied.liveConfig[path] = value;
      } catch (error) {
        rejected.push({
          path: `liveConfig.${path}`,
          reason: error.message,
          requiresRestart: false
        });
      }
    };

    if (patch.liveConfig) {
      if (patch.liveConfig.followDistance !== undefined) {
        updateLiveField("followDistance", patch.liveConfig.followDistance, (value) => {
          const distance = Number(value);
          if (!Number.isFinite(distance) || distance < 1 || distance > 12) {
            throw new Error("followDistance must be between 1 and 12.");
          }

          nextLiveConfig.followDistance = distance;
          this.botAdapter.config.followDistance = distance;
        });
      }

      if (patch.liveConfig.autonomyLevel !== undefined) {
        updateLiveField("autonomyLevel", patch.liveConfig.autonomyLevel, (value) => {
          nextLiveConfig.autonomyLevel = String(value);
        });
      }

      if (patch.liveConfig.verbosity !== undefined) {
        updateLiveField("verbosity", patch.liveConfig.verbosity, (value) => {
          nextLiveConfig.verbosity = String(value);
        });
      }

      if (patch.liveConfig.behaviorMode !== undefined) {
        updateLiveField("behaviorMode", patch.liveConfig.behaviorMode, (value) => {
          nextLiveConfig.behaviorMode = String(value);
        });
      }

      if (patch.liveConfig.toolPermissions !== undefined) {
        updateLiveField("toolPermissions", patch.liveConfig.toolPermissions, (value) => {
          nextLiveConfig.toolPermissions = String(value);
        });
      }

      if (patch.liveConfig.buildMode !== undefined) {
        updateLiveField("buildMode", patch.liveConfig.buildMode, (value) => {
          const normalized = String(value);
          if (!["template_only", "hybrid", "emergent_only"].includes(normalized)) {
            throw new Error("buildMode must be template_only, hybrid, or emergent_only.");
          }
          nextLiveConfig.buildMode = normalized;
        });
      }

      if (patch.liveConfig.narrativeReflexEnabled !== undefined) {
        updateLiveField("narrativeReflexEnabled", patch.liveConfig.narrativeReflexEnabled, (value) => {
          nextLiveConfig.narrativeReflexEnabled = Boolean(value);
        });
      }

      if (patch.liveConfig.highSalienceOnly !== undefined) {
        updateLiveField("highSalienceOnly", patch.liveConfig.highSalienceOnly, (value) => {
          nextLiveConfig.highSalienceOnly = Boolean(value);
        });
      }

      if (patch.liveConfig.allowMutationDuringBuild !== undefined) {
        updateLiveField("allowMutationDuringBuild", patch.liveConfig.allowMutationDuringBuild, (value) => {
          nextLiveConfig.allowMutationDuringBuild = Boolean(value);
        });
      }

      if (patch.liveConfig.childFriendlyUi) {
        nextLiveConfig.childFriendlyUi = {
          ...nextLiveConfig.childFriendlyUi,
          ...patch.liveConfig.childFriendlyUi
        };
        applied.liveConfig = {
          ...applied.liveConfig,
          childFriendlyUi: nextLiveConfig.childFriendlyUi
        };
      }

      if (patch.liveConfig.safetyConstraints) {
        nextLiveConfig.safetyConstraints = {
          ...nextLiveConfig.safetyConstraints,
          ...patch.liveConfig.safetyConstraints
        };
        this.allowAutoGiveBuildMaterials = Boolean(nextLiveConfig.safetyConstraints.allowAutoGiveBuildMaterials);
        this.buildWorker.allowAutoGiveBuildMaterials = this.allowAutoGiveBuildMaterials;
        applied.liveConfig = {
          ...applied.liveConfig,
          safetyConstraints: nextLiveConfig.safetyConstraints
        };
      }

      if (patch.liveConfig.activeIdentityPreset) {
        const presetKey = patch.liveConfig.activeIdentityPreset;
        nextLiveConfig.activeIdentityPreset = presetKey;
        nextIdentity = {
          ...nextIdentity,
          personalityPreset: presetKey,
          updatedAt: new Date().toISOString()
        };
        applied.liveConfig = {
          ...applied.liveConfig,
          activeIdentityPreset: presetKey
        };
      }
    }

    if (patch.identity) {
      nextIdentity = {
        ...nextIdentity,
        ...patch.identity,
        updatedAt: new Date().toISOString()
      };
      applied.identity = patch.identity;
    }

    if (applied.liveConfig) {
      configRevision += 1;
    }

    if (applied.identity || (applied.liveConfig && applied.liveConfig.activeIdentityPreset)) {
      nextIdentity.identityRevision = identityRevision + 1;
      identityRevision = nextIdentity.identityRevision;
      if (this.companionIdentityStore) {
        await this.companionIdentityStore.upsertActiveIdentity(nextIdentity);
      }
    }

    if (patch.persistProfile && this.profileStore) {
      const profileName = patch.profileName || patch.profileId || "default";
      const saved = await this.profileStore.saveProfile({
        profileId: patch.profileId || profileName.toLowerCase().replace(/\s+/g, "_"),
        name: profileName,
        identity: nextIdentity,
        liveConfig: nextLiveConfig,
        uiDefaults: nextLiveConfig.childFriendlyUi
      });
      profileRevision = Number(profileRevision || 0) + 1;
      applied.profileId = saved.profile_id || patch.profileId || profileName;
    }

    this.setRuntimeState({
      liveConfig: nextLiveConfig,
      identity: nextIdentity,
      revisions: {
        ...this.runtimeState.revisions,
        configRevision,
        identityRevision,
        profileRevision
      }
    });

    const result = {
      applied,
      rejected,
      requiresRestart,
      revisions: {
        configRevision,
        identityRevision,
        profileRevision
      }
    };

    this.emitRuntimeEvent("config_applied", result);
    return result;
  }

  async resolveAnchorTarget(anchorId) {
    if (!anchorId || !this.anchorStore) {
      return null;
    }

    const anchor = await this.anchorStore.getAnchor(anchorId);
    if (!anchorBelongsTo(anchor, { ...this.getWorldContext(), threadId: this.threadId, primaryPlayer: this.primaryPlayer })) {
      return null;
    }

    if (anchor.type === "point") {
      return {
        anchor,
        target: anchor.payload.position
      };
    }

    if (anchor.type === "area") {
      const { cornerA, cornerB } = anchor.payload;
      return {
        anchor,
        target: {
          x: Math.floor((cornerA.x + cornerB.x) / 2),
          y: Math.floor((cornerA.y + cornerB.y) / 2),
          z: Math.floor((cornerA.z + cornerB.z) / 2)
        }
      };
    }

    if (anchor.type === "path") {
      return {
        anchor,
        target: anchor.payload.points?.[0] || null
      };
    }

    if (anchor.type === "facing") {
      return {
        anchor,
        target: anchor.payload.origin
      };
    }

    return {
      anchor,
      target: null
    };
  }

  async createAnchorFromRuntime(command) {
    if (!this.anchorStore || !this.currentWorld?.world_id) {
      throw new Error("Anchor storage is not available.");
    }

    const snapshot = this.botAdapter.getSnapshot();
    const position = snapshot.position || { x: 0, y: 0, z: 0 };
    let anchor = null;

    if (command.type === "create_anchor_from_player_position") {
      anchor = await this.anchorStore.createAnchor({
        worldId: this.currentWorld.world_id,
        label: command.label,
        type: "point",
        source: "player_position",
        payload: {
          taggedBy: this.primaryPlayer,
          threadId: this.threadId,
          dimension: this.botAdapter.bot?.game?.dimension || "overworld",
          position
        }
      });
    } else if (command.type === "create_anchor_from_look_direction") {
      anchor = await this.anchorStore.createAnchor({
        worldId: this.currentWorld.world_id,
        label: command.label,
        type: "facing",
        source: "look_direction",
        payload: {
          taggedBy: this.primaryPlayer,
          threadId: this.threadId,
          dimension: this.botAdapter.bot?.game?.dimension || "overworld",
          origin: position,
          direction: snapshot.lookVector || { x: 0, y: 0, z: 1 },
          maxDistance: command.maxDistance || null
        }
      });
    } else if (command.type === "create_anchor_from_marker_block") {
      anchor = await this.anchorStore.createAnchor({
        worldId: this.currentWorld.world_id,
        label: command.label,
        type: "point",
        source: "marker_block",
        payload: {
          taggedBy: this.primaryPlayer,
          threadId: this.threadId,
          dimension: this.botAdapter.bot?.game?.dimension || "overworld",
          position
        }
      });
    } else if (command.type === "create_area_anchor_from_corners") {
      anchor = await this.anchorStore.createAnchor({
        worldId: this.currentWorld.world_id,
        label: command.label,
        type: "area",
        source: "area_corners",
        payload: {
          taggedBy: this.primaryPlayer,
          threadId: this.threadId,
          dimension: this.botAdapter.bot?.game?.dimension || "overworld",
          cornerA: command.cornerA,
          cornerB: command.cornerB
        }
      });
    }

    if (!anchor) {
      throw new Error(`Unsupported anchor command "${command.type}".`);
    }

    const summary = formatAnchorSummary(anchor);
    this.setRuntimeState({
      activeAnchor: summary
    });

    return {
      anchor,
      summary
    };
  }

  async executeControlCommand(command) {
    const result = await this.commandService.execute(command, {
      runtime: this
    });
    return result;
  }

  async queryWhatWorked({ source = "runtime" } = {}) {
    const worldContext = this.getWorldContext();
    const fallbackSummary = {
      summary: "No recent successful recoveries recorded yet.",
      events: []
    };
    let local = fallbackSummary;
    let scope = "world_thread";

    if (this.learningStore) {
      local = await this.learningStore.getRecentOutcomeSummary({
        threadId: this.threadId,
        worldId: worldContext.worldId
      });

      if (!local.events.length) {
        local = await this.learningStore.getRecentOutcomeSummary({
          threadId: this.threadId,
          worldId: null
        });
        scope = "local_fallback";
      }
    }

    return {
      summary: local.summary,
      events: local.events.slice(0, source === "dashboard" ? 3 : 0),
      scope
    };
  }

  getBlockAtPosition(position) {
    const normalized = normalizeBlockPosition(position);
    if (!normalized || !this.botAdapter?.bot?.entity?.position) {
      return null;
    }

    const target = this.botAdapter.bot.entity.position.clone();
    target.x = normalized.x;
    target.y = normalized.y;
    target.z = normalized.z;
    return this.botAdapter.bot.blockAt(target);
  }

  isActionRetrySafe(action) {
    const actionType = String(action?.type || "none").toLowerCase();

    if (["follow_player", "stop_following", "move_to", "look_at", "chat", "inventory_status", "none"].includes(actionType)) {
      return true;
    }

    if (actionType === "dig_block") {
      const block = this.getBlockAtPosition(action.target || action.position || action.coordinates);
      return Boolean(block && !["air", "cave_air", "void_air"].includes(block.name));
    }

    if (actionType === "place_block") {
      const block = this.getBlockAtPosition(action.target || action.position || action.coordinates);
      return !block || ["air", "cave_air", "void_air"].includes(block.name);
    }

    if (["compose_structure", "build_structure"].includes(actionType)) {
      return Boolean(this.getWorldContext().worldId);
    }

    return false;
  }

  getWorldContext() {
    return {
      worldId: this.currentWorld?.world_id || null,
      sessionId: this.currentSession?.session_id || null,
      threadId: this.threadId
    };
  }

  createTurnId() {
    this.turnCounter += 1;
    return `turn-${Date.now()}-${this.turnCounter}`;
  }

  createAttemptId(turnId, attemptIndex) {
    return `${turnId}:attempt:${attemptIndex}`;
  }

  async awaitRuntimeAvailability() {
    if (!this.runtimeUnavailable) {
      return true;
    }

    if (this.reconnectGate) {
      await this.reconnectGate;
    }

    return !this.runtimeUnavailable;
  }

  computeReconnectDelay(attemptIndex) {
    const exponent = Math.max(0, attemptIndex - 1);
    const raw = this.reconnectBaseDelayMs * Math.pow(2, exponent);
    const capped = Math.min(Math.max(raw, this.reconnectBaseDelayMs), this.reconnectMaxDelayMs);
    const jitterAmount = capped * this.reconnectJitter * (Math.random() * 2 - 1);
    return Math.max(0, Math.round(capped + jitterAmount));
  }

  async handleConnectionLoss(reason, error) {
    if (this.shuttingDown) {
      return;
    }

    // A duplicate-login halt is STICKY, and this guard is what makes it so.
    //
    // Every kick fires `kicked` and then `end`. The `kicked` path carries the
    // real reason and halts correctly — but it clears `reconnectInFlight`,
    // which lets the `end` that follows immediately slip past the in-flight
    // guard below. `end` carries no reason at all, so it classifies as a
    // generic retryable disconnect and reconnects, kicking the other agent,
    // which reconnects and kicks us. The halt undid itself, and the storm ran
    // to 25,186 login cycles in one afternoon.
    //
    // Latching here means only the first, well-informed call can act. Every
    // later connection-loss is ignored until this process is restarted.
    if (this.duplicateSessionHalted) {
      this.logger.warn?.(
        "[agent] Ignoring a further connection loss: this instance already halted " +
          "because another session is using the same username. Restart only after " +
          "the other instance is stopped."
      );
      return;
    }

    this.runtimeUnavailable = true;
    this.connectionInterrupted = true;
    this.setRuntimeState({
      lifecycle: "reconnecting",
      connectionHealth: "disconnected",
      reconnectState: {
        ...this.runtimeState.reconnectState,
        status: "running",
        lastStartedAt: new Date().toISOString()
      }
    });

    if (this.activeTurnId) {
      this.completeTurnTask(this.activeTurnId, true);
    }

    if (!this.reconnectGate) {
      this.reconnectGate = new Promise((resolve) => {
        this.reconnectResolver = resolve;
      });
    }

    const classification = classifyConnectionError(error || {});

    // A duplicate-login kick means another process is using this bot's
    // username. Reconnecting is the worst possible response: it kicks the
    // other one, which reconnects and kicks us, forever. Two agents fought
    // this way for ~2200 join/leave cycles in a single run.
    //
    // So stop instead. Loudly, and with the fix in the message.
    if (isDuplicateLoginKick(error || {})) {
      this.logger.error?.(
        "[agent] Kicked: another Minecraft session is already logged in as " +
          `"${this.botAdapter?.config?.username || this.companionName}". ` +
          "Refusing to reconnect — two copies of the agent will fight forever. " +
          "Stop the other instance, then restart this one."
      );

      this.runtimeUnavailable = true;
      this.duplicateSessionHalted = true;
      this.setRuntimeState({
        lifecycle: "halted",
        connectionHealth: "duplicate_session",
        reconnectState: {
          ...this.runtimeState.reconnectState,
          status: "halted",
          lastErrorCode: "duplicate_login"
        }
      });

      await this.safeRecordEvent({
        threadId: this.threadId,
        type: "minecraft_duplicate_session",
        description:
          "Halted: another session is logged in as this bot. Reconnecting would " +
          "cause an infinite kick loop.",
        actor: this.companionName,
        metadata: {
          errorCode: "duplicate_login",
          username: this.botAdapter?.config?.username || null
        }
      });

      this.emitRuntimeEvent("minecraft_duplicate_session", {
        errorCode: "duplicate_login"
      });

      // Resolve the gate so anything awaiting a reconnect does not hang, then
      // stop the loops rather than retrying.
      if (typeof this.reconnectResolver === "function") {
        this.reconnectResolver(false);
        this.reconnectResolver = null;
      }

      this.stopBackgroundLoops();
      return;
    }

    if (this.reconnectInFlight) return this.reconnectInFlight;
    this.stopBackgroundLoops();
    // Install the guard before the first asynchronous event write. Kicked and
    // end can arrive back to back, and recording an event must not open a race.
    this.reconnectInFlight = Promise.resolve().then(async () => {
      await this.safeRecordEvent({
        threadId: this.threadId,
        type: "minecraft_reconnect_started",
        description: `Reconnect started (${reason})`,
        actor: this.companionName,
        location: this.botAdapter.getSnapshot().position,
        snapshot: this.botAdapter.getSnapshot(),
        metadata: {
          reconnect: {
            status: "started",
            reason,
            errorCode: classification.errorCode,
            errorCategory: classification.errorCategory
          }
        }
      });
      this.emitRuntimeEvent("minecraft_reconnect_started", {
        attemptCount: this.runtimeState.reconnectState.attemptCount,
        maxAttempts: this.reconnectMaxAttempts,
        reason
      });

      if (this.duplicateSessionHalted || this.shuttingDown) return false;
      return this.runReconnectLoop(reason);
    }).finally(() => {
      this.reconnectInFlight = null;
    });
    return this.reconnectInFlight;
  }

  async runReconnectLoop(reason) {
    let lastError = null;

    for (let attemptIndex = 1; attemptIndex <= this.reconnectMaxAttempts; attemptIndex += 1) {
      if (this.duplicateSessionHalted || this.shuttingDown) return false;
      try {
        await this.botAdapter.disconnect?.();
        await this.botAdapter.connect();
        if (this.duplicateSessionHalted || this.shuttingDown) return false;
        await this.initializeWorldContext();
        if (this.duplicateSessionHalted || this.shuttingDown) return false;
        this.runtimeUnavailable = false;
        this.connectionInterrupted = false;
        this.setRuntimeState({
          lifecycle: "ready",
          connectionHealth: "healthy",
          reconnectState: {
            ...this.runtimeState.reconnectState,
            status: "idle",
            attemptCount: attemptIndex,
            lastCompletedAt: new Date().toISOString(),
            lastErrorCode: null
          }
        });

        if (this.reconnectResolver) {
          this.reconnectResolver(true);
        }
        this.reconnectGate = null;
        this.reconnectResolver = null;

        await this.safeRecordEvent({
          threadId: this.threadId,
          type: "minecraft_reconnect_succeeded",
          description: `Reconnect succeeded (${reason})`,
          actor: this.companionName,
          location: this.botAdapter.getSnapshot().position,
          snapshot: this.botAdapter.getSnapshot(),
          metadata: {
            reconnect: {
              status: "succeeded",
              reason,
              attempts: attemptIndex
            }
          }
        });
        this.emitRuntimeEvent("minecraft_reconnect_succeeded", {
          attemptCount: attemptIndex
        });

        // Reconnect swaps the underlying mineflayer bot for a new object, so
        // the survival listeners were bound to a dead emitter. Re-attach or
        // the companion silently stops defending itself after any drop.
        this.startBackgroundLoops();

        return true;
      } catch (error) {
        if (isDuplicateLoginKick(error)) {
          await this.handleConnectionLoss("reconnect_kicked", error);
          return false;
        }
        if (this.duplicateSessionHalted || this.shuttingDown) return false;
        lastError = error;
        this.setRuntimeState({
          reconnectState: {
            ...this.runtimeState.reconnectState,
            status: "running",
            attemptCount: attemptIndex,
            lastErrorCode: classifyConnectionError(error).errorCode
          }
        });
        const delayMs = this.computeReconnectDelay(attemptIndex);
        if (delayMs > 0 && attemptIndex < this.reconnectMaxAttempts) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
      }
    }

    if (this.reconnectResolver) {
      this.reconnectResolver(false);
    }
    this.reconnectGate = null;
    this.reconnectResolver = null;

    const classification = classifyConnectionError(lastError || {});

    await this.safeRecordEvent({
      threadId: this.threadId,
      type: "minecraft_reconnect_failed",
      description: `Reconnect failed (${reason})`,
      actor: this.companionName,
      location: this.botAdapter.getSnapshot().position,
      snapshot: this.botAdapter.getSnapshot(),
      metadata: {
        reconnect: {
          status: "failed",
          reason,
          attempts: this.reconnectMaxAttempts,
          errorCode: classification.errorCode,
          errorCategory: classification.errorCategory
        }
      }
    });
    this.emitRuntimeEvent("minecraft_reconnect_failed", {
      attemptCount: this.reconnectMaxAttempts,
      maxAttempts: this.reconnectMaxAttempts,
      errorCode: classification.errorCode
    });

    this.setRuntimeState({
      lifecycle: "error",
      connectionHealth: "disconnected",
      reconnectState: {
        ...this.runtimeState.reconnectState,
        status: "failed",
        attemptCount: this.reconnectMaxAttempts,
        lastCompletedAt: new Date().toISOString(),
        lastErrorCode: classification.errorCode
      }
    });

    return false;
  }

  // Connect to the world, and keep trying if it is not there.
  //
  // This is the same retry budget a mid-session drop uses, reached from a
  // cold start instead. It matters for one reason: the agent has to be ALIVE
  // and REPORTING while the world is absent, because that report is the only
  // thing the pilot has to go on. An agent that exits on a failed connect
  // takes its own liveness signal with it, and a hung world then looks
  // exactly like a dead agent.
  //
  // The difference from `handleConnectionLoss` is that this one does not
  // stop the background loops — they have not started yet.
  async connectWithRetries(reason) {
    for (let attemptIndex = 1; attemptIndex <= this.reconnectMaxAttempts; attemptIndex += 1) {
      try {
        await this.botAdapter.connect();
        this.setRuntimeState({
          lifecycle: "ready",
          connectionHealth: "healthy",
          reconnectState: {
            ...this.runtimeState.reconnectState,
            status: "idle",
            attemptCount: attemptIndex,
            lastCompletedAt: new Date().toISOString(),
            lastErrorCode: null
          }
        });
        return true;
      } catch (error) {
        const classification = classifyConnectionError(error || {});

        this.setRuntimeState({
          lifecycle: attemptIndex >= this.reconnectMaxAttempts ? "error" : "reconnecting",
          connectionHealth: "disconnected",
          reconnectState: {
            ...this.runtimeState.reconnectState,
            status: attemptIndex >= this.reconnectMaxAttempts ? "failed" : "running",
            attemptCount: attemptIndex,
            lastErrorCode: classification.errorCode
          }
        });

        this.logger.warn?.(
          `[agent] could not join the world (attempt ${attemptIndex}/${this.reconnectMaxAttempts}): ${error?.message || error}`
        );

        const delayMs = this.computeReconnectDelay(attemptIndex);
        if (delayMs > 0 && attemptIndex < this.reconnectMaxAttempts) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
      }
    }

    // Out of attempts. The agent stays alive and keeps answering — it simply
    // is not in the world, and it says so.
    this.logger.error?.(
      `[agent] could not join the world after ${this.reconnectMaxAttempts} attempts. ` +
        "Staying up so the condition is visible and can be acted on."
    );
    return false;
  }

  async start() {
    this.setRuntimeState({
      lifecycle: "starting",
      connectionHealth: "degraded"
    });
    this.#bindEvents();

    // The world may not be there yet, and it may be the thing that is
    // broken.
    //
    // A failed initial connect used to be fatal: the agent exited, launchd
    // restarted it, it failed again, and the loop went on forever with the
    // agent never reaching the world and never reporting that it could not.
    //
    // That was not just noise. The pilot — the watchdog that notices a hung
    // server — watches the agent's state, and an agent that is DEAD cannot
    // report that it is locked out. So the agent has to survive the world
    // being absent, keep answering on its control plane, and go through the
    // same reconnect budget it would use for a mid-session drop.
    //
    // Only a genuine configuration fault (no .env, no database) should stop
    // the process, and that still throws.
    const joined = await this.connectWithRetries("startup");

    if (!joined) {
      // The world is not there. Everything below needs a world to talk to,
      // so the agent stops here — but it stays ALIVE, keeps answering on the
      // control plane, and reports that it is not in the world. That report
      // is what the pilot acts on.
      //
      // The background loops deliberately do NOT start: the reflex worker
      // and the build worker both need a world. The reconnect loop starts
      // them itself when it finally gets in.
      return;
    }

    await this.initializeWorldContext();
    await this.loadActiveIdentity();
    await this.ensureDefaultProfiles();

    // The embedder the user chose last time. Restored before anything can
    // ask for a vector, so the first memory written after a restart uses the
    // same provider as the last one before it.
    await this.loadEmbedderPreference();

    // The model the user chose last time. Restored before the first turn,
    // so the companion speaks with the same voice it did before the
    // restart — and if the chosen provider cannot be built, the runtime
    // keeps the one from the environment and says so.
    await this.loadLlmPreference();

    // Warm the client NOW, not on the first turn.
    //
    // Without this, the agent boots with the client the ENVIRONMENT named
    // (LLM_PROVIDER), and only rebuilds it when something asks the model
    // a question. Every model call goes through the resolver, so the wrong
    // provider is never actually used — but the console would report the
    // environment's provider as "running" until the first thing Guardian
    // said, which reads as "your choice was ignored".
    //
    // One line here, and the status tells the truth from the first breath.
    this.getLlmClient();

    const identityProfile = this.getIdentityPromptProfile();

    await this.messageStore.ensureCharacter({
      id: this.companionName.toLowerCase(),
      name: identityProfile.displayName,
      role: identityProfile.role,
      personality: identityProfile.personality
    });

    const worldContext = this.getWorldContext();
    const [observedChatCount, latestSummary] = await Promise.all([
      this.messageStore.countMessages(this.threadId, {
        worldId: worldContext.worldId,
        excludedSpeaker: this.companionName
      }),
      this.eventStore.getLatestAdventureSummary(this.threadId, {
        worldId: worldContext.worldId
      })
    ]);

    this.observedChatCount = observedChatCount;
    this.lastSummaryObservedChatCount = latestSummary?.metadata?.observedChatCount || 0;
    this.readyForTurns = true;
    this.setRuntimeState({
      lifecycle: "ready",
      connectionHealth: "healthy",
      world: {
        worldId: this.currentWorld?.world_id || null,
        sessionId: this.currentSession?.session_id || null,
        serverAddress: this.currentWorld?.server_address || this.runtimeState.world.serverAddress,
        dimension: this.currentWorld?.dimension || null
      }
    });

    const snapshot = this.botAdapter.getSnapshot();

    await this.safeRecordEvent({
      threadId: this.threadId,
      type: "session_start",
      description: `${this.companionName} connected to ${this.botAdapter.config.host}:${this.botAdapter.config.port}`,
      actor: this.companionName,
      location: snapshot.position,
      snapshot,
      metadata: {
        worldId: worldContext.worldId,
        sessionId: worldContext.sessionId
      }
    });

    await this.safeRecordEvent({
      threadId: this.threadId,
      type: this.isNewWorld ? "new_world_detected" : "world_entered",
      description: this.isNewWorld ? "Guardian detected a new world" : "Guardian returned to a known world",
      actor: this.companionName,
      location: snapshot.position,
      snapshot,
      metadata: {
        worldId: worldContext.worldId,
        sessionId: worldContext.sessionId,
        serverAddress: this.currentWorld?.server_address,
        dimension: this.currentWorld?.dimension
      }
    });

    await this.safeRecordEvent({
      threadId: this.threadId,
      type: "spawn",
      description: `${this.companionName} joined the world`,
      actor: this.companionName,
      location: snapshot.position,
      snapshot
    });

    if (this.isNewWorld) {
      void enqueueWelcomeHut({
        botAdapter: this.botAdapter,
        jobStore: this.jobStore,
        eventStore: this.eventStore,
        threadId: this.threadId,
        worldContext: this.getWorldContext(),
        primaryPlayer: this.primaryPlayer,
        companionName: this.companionName,
        logger: this.logger
      });
    }

    this.startBackgroundLoops();
    void this.runReflexScan("startup");
  }

  async initializeWorldContext() {
    const identity = resolveWorldIdentity(this.botAdapter);
    const existingWorld = await this.worldStore.getWorld(identity.worldId);

    this.currentWorld = await this.worldStore.upsertWorld({
      worldId: identity.worldId,
      serverAddress: identity.serverAddress,
      spawnLocation: identity.spawnLocation,
      dimension: identity.dimension,
      serverBrand: identity.serverBrand
    });
    this.isNewWorld = !existingWorld;

    await this.jobStore.pauseRunningJobs(identity.worldId);

    this.currentSession = await this.sessionStore.createSession({
      worldId: identity.worldId,
      threadId: this.threadId,
      primaryPlayer: this.primaryPlayer
    });
    this.setRuntimeState({
      world: {
        worldId: this.currentWorld?.world_id || null,
        sessionId: this.currentSession?.session_id || null,
        serverAddress: this.currentWorld?.server_address || null,
        dimension: this.currentWorld?.dimension || null
      }
    });
  }

  startBackgroundLoops() {
    if (!this.reflexObservationTimer) {
      this.reflexObservationTimer = setInterval(() => {
        void this.runReflexScan("interval");
      }, this.reflexObservationIntervalMs);
    }

    if (!this.reflexWorkerTimer) {
      this.reflexWorkerTimer = setInterval(() => {
        this.reflexWorker.runOnce().catch((error) => {
          this.logger.error?.("[reflex] Worker tick failed (will retry next tick):", error?.message || error);
        });
      }, this.reflexWorkerIntervalMs);
    }

    if (!this.buildWorkerTimer) {
      this.buildWorkerTimer = setInterval(() => {
        this.buildWorker.runOnce().catch((error) => {
          this.logger.error?.("[build] Worker tick failed (will retry next tick):", error?.message || error);
        });
      }, this.buildWorkerIntervalMs);
    }

    // The "shadow" loop. Presence must keep running even when the model is
    // idle, mid-build, or has failed to answer — otherwise the bot drifts off
    // and ends up standing still with no goal.
    this.presenceController?.start?.();

    // Survival loop: fast, local, and independent of every other loop.
    this.survivalController?.start?.();

    // Subscribe to mineflayer's own event stream so a hit is answered
    // immediately rather than at the next poll.
    this.attachBotEventHandlers();
  }

  stopBackgroundLoops() {
    if (this.reflexObservationTimer) {
      clearInterval(this.reflexObservationTimer);
      this.reflexObservationTimer = null;
    }

    if (this.reflexWorkerTimer) {
      clearInterval(this.reflexWorkerTimer);
      this.reflexWorkerTimer = null;
    }

    if (this.buildWorkerTimer) {
      clearInterval(this.buildWorkerTimer);
      this.buildWorkerTimer = null;
    }

    this.presenceController?.stop?.();
    this.survivalController?.stop?.();
    this.detachBotEventHandlers();
  }

  async runReflexScan(reason) {
    if (!this.readyForTurns) {
      return [];
    }

    if (this.reflexScanInFlight) {
      return this.reflexScanInFlight;
    }

    this.reflexScanInFlight = this.reflexClassifier
      .scan(reason)
      .catch((error) => {
        this.logger.error("[reflex] Classification failed:", error);
        return [];
      })
      .finally(() => {
        this.reflexScanInFlight = null;
      });

    return this.reflexScanInFlight;
  }

  #bindEvents() {
    if (this.bound) {
      return;
    }

    this.bound = true;

    this.botAdapter.on("spawn", () => {
      this.setRuntimeState({
        lifecycle: this.runtimeState.lifecycle === "reconnecting" ? "ready" : this.runtimeState.lifecycle,
        connectionHealth: "healthy"
      });
      if (this.readyForTurns) {
        void this.runReflexScan("spawn");
      }
    });

    this.botAdapter.on("chat", (payload) => {
      // Only a real player is a person.
      //
      // The server echoes the bot's own chat back to it, and plugins
      // announce themselves in the chat channel exactly the way a player
      // does. Both used to arrive here and both were treated as somebody
      // being present — Guardian's own voice came round as evidence that a
      // player was listening, which let it keep talking to an empty room on
      // a timer, forever. It also made Guardian answer the ViaVersion
      // plugin's notice.
      if (!this.isRealPlayerChatSender(payload?.username)) {
        return;
      }

      if (this.isActiveSpeaker(payload.username)) {
        this.reflexClassifier.markPrimaryActivity();
      }

      void this.handleChat(payload);
    });

    this.botAdapter.on("entityMoved", (payload) => {
      if (this.isActiveSpeaker(payload.username)) {
        this.reflexClassifier.markPrimaryActivity();
      }
    });

    this.botAdapter.on("nearbyEntityChanged", () => {
      if (this.readyForTurns) {
        void this.runReflexScan("nearby_entity_changed");
      }
    });

    this.botAdapter.on("timeUpdate", () => {
      if (this.readyForTurns) {
        void this.runReflexScan("time_update");
      }
    });

    this.botAdapter.on("botError", (error) => {
      if (this.duplicateSessionHalted) return;
      this.setRuntimeState({
        connectionHealth: "degraded"
      });
      void this.handleConnectionLoss("bot_error", error);
    });

    this.botAdapter.on("end", (lastReason) => {
      if (this.duplicateSessionHalted) return;
      this.setRuntimeState({
        lifecycle: this.shuttingDown ? this.runtimeState.lifecycle : "reconnecting",
        connectionHealth: "disconnected"
      });

      // Carry the adapter's last known reason instead of inventing a generic
      // one. A duplicate-login kick is only recognisable by its wording, and
      // this path is the one that runs after every kick.
      const detail = lastReason || "Minecraft connection ended.";
      void this.handleConnectionLoss("end", new Error(detail));
    });
  }

  async handleChat(payload) {
    try {
      // Someone spoke. That is evidence they are in the world, and it is
      // recorded before any of the decide-whether-to-answer logic — a player
      // Guardian ignores is still a player who is here.
      this.#noteSpeaker(payload?.username);

      if (!this.readyForTurns || !this.shouldObserve(payload)) {
        return;
      }

      if (this.isPrimaryPlayer(payload.username)) {
        await this.firstGreet.deliver(this.botAdapter, payload);
      }

      const observedSnapshot = this.botAdapter.getSnapshot();
      const directCommand = this.getDirectCommand(payload);
      const eligibleForReasoning = !directCommand && this.shouldRespond(payload);
      const willTriggerReasoning = eligibleForReasoning && this.pendingTurns < this.maxPendingTurns;
      const turnId = willTriggerReasoning ? this.createTurnId() : null;
      const directCommandTurnId = directCommand ? this.createTurnId() : null;
      const observedTurnId = turnId || directCommandTurnId || null;

      if (turnId) {
        this.latestTurnId = turnId;
        this.queueTurnTask({
          turnId,
          label: payload.message
        });
      }

      await this.recordObservedChat(payload, observedSnapshot, {
        directCommand: directCommand?.type || null,
        triggeredReasoning: willTriggerReasoning,
        turnId: observedTurnId
      });

      if (directCommand) {
        if (directCommand.type === "what_worked") {
          await this.executeWhatWorked(payload, observedSnapshot, directCommandTurnId);
        } else {
          await this.executeDirectCommand(payload, directCommand, observedSnapshot);
        }
        void this.maybeDistillAdventure();
        return;
      }

      if (!eligibleForReasoning) {
        void this.maybeDistillAdventure();
        return;
      }

      if (!willTriggerReasoning) {
        await this.safeRecordEvent({
          threadId: this.threadId,
          type: "backpressure",
          description: `Dropped queued message from ${payload.username}`,
          actor: this.companionName,
          location: this.botAdapter.getSnapshot().position,
          snapshot: this.botAdapter.getSnapshot(),
          metadata: {
            message: payload.message,
            directMention: payload.directMention
          }
        });

        await this.botAdapter.say("I am catching up. Give me a second.");
        void this.maybeDistillAdventure();
        return;
      }

      this.pendingTurns += 1;

      this.turnQueue = this.turnQueue
        .then(() => this.processTurn(payload, turnId))
        .catch((error) => this.handleTurnError(error, payload))
        .finally(() => {
          this.pendingTurns = Math.max(0, this.pendingTurns - 1);
        });

      return this.turnQueue;
    } catch (error) {
      await this.handleTurnError(error, payload);
    }
  }

  isPrimaryPlayer(username) {
    const matched = matchesPlayerName(this.botAdapter.bot, this.primaryPlayer, username);

    if (matched && typeof username === "string") {
      this.reportResolvedPrimaryPlayer(username);
    }

    return matched;
  }

  // The configured name may be a stem ("SageTheMage") while the server knows
  // the player as "SageTheMage1847". That resolves correctly, but it should not
  // stay a guess: say so once, loudly, so the exact name can be pinned in .env
  // and the stem fallback retired.
  reportResolvedPrimaryPlayer(observedName) {
    if (this.primaryPlayerResolved || this.shuttingDown) return;

    const { name, exact } = resolveOnlinePlayerName(this.botAdapter.bot, this.primaryPlayer);

    if (!name || exact) {
      this.primaryPlayerResolved = true;
      return;
    }

    this.primaryPlayerResolved = true;
    this.logger.warn?.(
      `[agent] Primary player "${this.primaryPlayer}" matched a numeric-suffix player: ` +
        `"${name}". Set PRIMARY_PLAYER=${name} in .env to pin the exact name.`
    );

    this.emitRuntimeEvent("primary_player_resolved", { configured: this.primaryPlayer, resolved: name });
  }

  shouldObserve(payload) {
    if (!payload?.username) {
      return false;
    }

    if (payload.username === this.companionName) {
      return false;
    }

    if (this.botAdapter.bot && payload.username === this.botAdapter.bot.username) {
      return false;
    }

    // Any known player is observed, not just the primary one. Otherwise a second
    // player's messages never entered the conversation at all.
    //
    // Guests are observed too, even when they are not replied to. The parent
    // asked for every guest conversation to be reviewable, and a conversation
    // that was never recorded cannot be reviewed.
    if (this.respondToAllPlayers) {
      return true;
    }

    return this.isApprovedPlayer(payload.username) || this.guestMode !== "ignore";
  }

  shouldRespond(payload) {
    if (!this.shouldObserve(payload)) {
      return false;
    }

    if (!this.isApprovedPlayer(payload.username)) {
      // A guest. "bounded" gets a warm reply with the family's memories
      // withheld; "ignore" gets silence but is still logged.
      return this.guestMode === "bounded";
    }

    if (this.respondToAllPlayers) {
      return true;
    }

    return this.isApprovedPlayer(payload.username) || Boolean(payload.directMention);
  }

  async getActiveBuildStatus(worldId) {
    if (!this.jobStore || !worldId) {
      return null;
    }

    const job = await this.jobStore.getActiveBuildJob(worldId);
    if (!job) {
      return null;
    }

    const payload = job.payload || {};

    return {
      // Bug 4 fix: a paused build is still an active build. Treating "paused"
      // as inactive let the mutation gate swing open the moment a build
      // stalled, so the next "build a house" queued a second competing job.
      active: job.status === "running" || job.status === "paused",
      state: job.status,
      jobId: String(job.id),
      lane: job.type === "build_emergent" ? "emergent" : "template",
      progress: job.progress || 0,
      feedbackSummary: payload.feedback_summary || null,
      designReadiness: payload.design_readiness || null,
      // Surfaced to the prompt so the model can answer "what are you doing?"
      currentIndex: Number(payload.current_index || 0),
      style: payload.plan?.style || null,
      palette: payload.plan?.paletteName || null,
      size: payload.plan?.size || null,
      origin: payload.origin || null,
      lastFailure: payload.last_failure || null,
      missingMaterials: Array.isArray(payload.missing) ? payload.missing : null,
      consecutiveNoProgressPauses: Number(payload.consecutive_no_progress_pauses || 0),
      resumeAt: payload.resume_at || null
    };
  }

  // "tag this spot as the cave" — remember where the player is standing.
  async handleTagLocation({ locationIntent, observedSnapshot, turnId }) {
    // A nameless tag ("tag this spot") asks for a name rather than inventing
    // one. A place the child named is a place the child will remember.
    if (!locationIntent.label) {
      const prompt = "What should I call this spot? Say something like \"tag this as the treehouse\".";

      await this.botAdapter.say(prompt).catch((error) => {
        this.logger.warn?.("[location] tag prompt failed:", error?.message || error);
      });

      await this.storeCompanionResponse({
        reply: { message: prompt, action: { type: "chat" } },
        execution: { ok: true, awaitingLabel: true },
        snapshot: observedSnapshot,
        eventType: "location_tag_awaiting_name",
        metadata: { trigger: "location_intent" }
      });

      this.completeTurnTask(turnId);
      return true;
    }

    const reply = {
      message: "",
      action: { type: "tag_location", label: locationIntent.label }
    };

    try {
      const execution = await this.actionExecutor.execute(reply);

      await this.storeCompanionResponse({
        reply,
        execution,
        snapshot: observedSnapshot,
        eventType: "location_tagged",
        metadata: {
          trigger: "location_intent",
          label: locationIntent.label,
          position: execution?.actionTarget || null
        }
      });
    } catch (error) {
      this.logger.warn?.("[location] tagging failed:", error?.message || error);
      await this.saySafely(`I couldn't save that spot — ${error.message}`);
    }

    this.completeTurnTask(turnId);
    return true;
  }

  // "take me back to the cave" — look the label up and move the player there.
  async handleGotoLocation({ locationIntent, observedSnapshot, turnId }) {
    const reply = {
      message: "",
      action: { type: "goto_location", label: locationIntent.label }
    };

    try {
      const execution = await this.actionExecutor.execute(reply);

      await this.storeCompanionResponse({
        reply,
        execution,
        snapshot: observedSnapshot,
        eventType: "location_recall",
        metadata: {
          trigger: "location_intent",
          query: locationIntent.label,
          found: Boolean(execution?.anchor?.found),
          resolvedLabel: execution?.anchor?.label || null,
          score: execution?.anchor?.score ?? null
        }
      });
    } catch (error) {
      this.logger.warn?.("[location] recall failed:", error?.message || error);
      await this.saySafely(`I couldn't take you there — ${error.message}`);
    }

    this.completeTurnTask(turnId);
    return true;
  }

  async saySafely(text) {
    if (!text) {
      return;
    }

    try {
      await this.botAdapter.say(text);
    } catch (error) {
      this.logger.warn?.("[agent] say failed:", error?.message || error);
    }
  }

  async handleBuildResume({ buildStatus, observedSnapshot, laneDecision, turnId }) {
    // Clear the backoff so the worker picks the job up on its very next tick.
    // Without this the bot would ignore "keep going" for up to the full
    // material-delay window (2 minutes), which reads as not listening.
    const resumed = await this.jobStore.resumeBuildJob(buildStatus.jobId);

    const message = resumed
      ? `Picking the ${buildStatus.style || "build"} back up — I'm at ${buildStatus.progress || 0}%.`
      : "I couldn't find that build to continue.";

    await this.botAdapter.say(message).catch((error) => {
      this.logger.warn?.("[build] resume say failed:", error?.message || error);
    });

    await this.storeCompanionResponse({
      reply: { message, action: { type: "resume_build" } },
      execution: { ok: Boolean(resumed) },
      snapshot: observedSnapshot,
      eventType: "build_resumed",
      metadata: {
        trigger: "lane_router",
        jobId: buildStatus.jobId,
        previousState: buildStatus.state,
        currentIndex: buildStatus.currentIndex,
        laneDecision
      }
    });

    this.completeTurnTask(turnId);
    return true;
  }

  async handleBuildPause({ buildStatus, observedSnapshot, laneDecision, turnId }) {
    await this.jobStore.pauseJob(
      buildStatus.jobId,
      {
        message: "Paused on player request.",
        diagnostic_code: "PLAYER_REQUESTED_PAUSE"
      },
      new Date(Date.now() + 300000).toISOString(),
      {}
    );

    const message = `Holding off on the ${buildStatus.style || "build"}. Say the word when you want me to continue.`;

    await this.botAdapter.say(message).catch((error) => {
      this.logger.warn?.("[build] pause say failed:", error?.message || error);
    });

    await this.storeCompanionResponse({
      reply: { message, action: { type: "pause_build" } },
      execution: { ok: true },
      snapshot: observedSnapshot,
      eventType: "build_paused",
      metadata: {
        trigger: "lane_router",
        jobId: buildStatus.jobId,
        previousState: buildStatus.state,
        laneDecision
      }
    });

    this.completeTurnTask(turnId);
    return true;
  }

  buildFeedbackPackets({ intentSignal, buildStatus } = {}) {
    const packets = [];

    if (intentSignal?.needsClarification) {
      packets.push({
        type: "intent_signal",
        priority: "medium",
        source: "chat",
        summary: intentSignal.summary || "Intent needs clarification.",
        diagnostic_code: intentSignal.diagnostic_code || null,
        speakable_summary: intentSignal.suggestedQuestion || null,
        cooldown_seconds: 0,
        metadata: {}
      });
    }

    if (buildStatus?.feedbackSummary) {
      packets.push({
        type: "build_progress",
        priority: "low",
        source: "build",
        summary: buildStatus.feedbackSummary,
        cooldown_seconds: 20,
        metadata: {
          jobId: buildStatus.jobId,
          lane: buildStatus.lane,
          progress: buildStatus.progress
        }
      });
    }

    return packets;
  }

  getDirectCommand(payload) {
    // Previously only the primary player could use direct commands, so a friend
    // saying "follow me" got no reaction at all. Any known player may issue one.
    if (!this.isApprovedPlayer(payload?.username)) {
      return null;
    }

    const normalized = normalizeCommandText(payload.message, this.companionName);

    if (normalized === "follow me") {
      return {
        message: `On your heels, ${this.primaryPlayer}.`,
        action: {
          type: "follow_player",
          player: this.primaryPlayer
        }
      };
    }

    if (normalized === "stop following") {
      return {
        message: "Stopping here.",
        action: {
          type: "stop_following",
          player: this.primaryPlayer
        }
      };
    }

    if (
      normalized === "inventory" ||
      normalized === "check inventory" ||
      normalized.includes("what do you have") ||
      normalized.includes("what are you carrying") ||
      normalized.includes("what's in your inventory")
    ) {
      return {
        message: "",
        action: {
          type: "inventory_status"
        }
      };
    }

    if (normalized === "what worked" || normalized === "what works") {
      return {
        type: "what_worked"
      };
    }

    return null;
  }

  async recordObservedChat(payload, observedSnapshot, metadata = {}) {
    const worldContext = this.getWorldContext();

    await this.messageStore.storeMessage({
      threadId: this.threadId,
      worldId: worldContext.worldId,
      sessionId: worldContext.sessionId,
      speaker: payload.username,
      content: payload.message,
      source: "minecraft",
      metadata: {
        directMention: payload.directMention,
        directCommand: metadata.directCommand || null,
        triggeredReasoning: Boolean(metadata.triggeredReasoning),
        turnId: metadata.turnId || null,
        snapshot: observedSnapshot
      }
    });

    this.observedChatCount += 1;

    await this.eventStore.recordEvent({
      threadId: this.threadId,
      worldId: worldContext.worldId,
      sessionId: worldContext.sessionId,
      type: "chat_observed",
      description: payload.message,
      actor: payload.username,
      location: observedSnapshot.position,
      snapshot: observedSnapshot,
      metadata: {
        directMention: payload.directMention,
        directCommand: metadata.directCommand || null,
        triggeredReasoning: Boolean(metadata.triggeredReasoning),
        turnId: metadata.turnId || null
      }
    });
  }

  async executeDirectCommand(payload, directCommand, observedSnapshot) {
    const directTask = createTaskState({
      label: directCommand.action?.type || directCommand.type || "direct_command",
      status: "running"
    });
    this.setRuntimeState({
      activeTask: directTask
    });

    const reply = {
      message: directCommand.message || "",
      action: directCommand.action
    };

    const execution = await this.actionExecutor.execute(reply);

    await this.storeCompanionResponse({
      reply,
      execution,
      snapshot: observedSnapshot,
      eventType: "direct_command_executed",
      metadata: {
        commandType: directCommand.action?.type || "none",
        requestedBy: payload.username,
        trigger: "direct_command"
      }
    });

    this.setRuntimeState({
      activeTask: null
    });
  }

  async executeWhatWorked(payload, observedSnapshot, turnId = null) {
    const result = await this.queryWhatWorked({
      source: "runtime"
    });
    const { summary, scope } = result;
    const isSuccessfulLearningOutcome = (event) =>
      ["succeeded", "success"].includes(event.terminal_outcome);

    await this.botAdapter.say(summary);
    this.setRuntimeState({
      latestLearningSummary: this.learningStore
        ? {
            retryDomain: "action",
            normalizedSignature: "what_worked",
            successCount: Array.isArray(result.events)
              ? result.events.filter(isSuccessfulLearningOutcome).length
              : 0,
            failureCount: Array.isArray(result.events)
              ? result.events.filter((event) => !isSuccessfulLearningOutcome(event)).length
              : 0,
            latestTimestamp: new Date().toISOString(),
            summary
          }
        : this.runtimeState.latestLearningSummary
    });

    await this.safeRecordEvent({
      threadId: this.threadId,
      type: "graph_query",
      description: "what_worked",
      actor: this.companionName,
      location: observedSnapshot.position,
      snapshot: observedSnapshot,
      metadata: {
        turnId,
        scope,
        query: "what_worked",
        requestedBy: payload?.username || null
      }
    });
    this.emitRuntimeEvent("graph_query", {
      scope,
      summaryCount: 1
    }, {
      turnId
    });
  }

  async processTurn(payload, turnId, options = {}) {
    const observedSnapshot = this.botAdapter.getSnapshot();
    const worldContext = this.getWorldContext();
    this.activeTurnId = turnId;
    this.startTurnTask(turnId);
    this.setRuntimeState({
      retryState: {
        ...this.runtimeState.retryState,
        activeTurnId: turnId,
        activeAttempt: null,
        loopDetected: false
      }
    });
    let lastFailureSignature = null;
    const identityProfile = this.getIdentityPromptProfile();
    // Who is speaking, and therefore what they are allowed to reach.
    //
    // Resolved once per turn, before any context is built. An unapproved
    // player gets the guest scope: no family memories, no saved places, no
    // actions beyond speech.
    const trustTier = this.resolveSpeakerTrustTier(payload.username);
    const resolvedAnchor = options.anchorId ? await this.resolveAnchorTarget(options.anchorId) : null;
    if (resolvedAnchor?.anchor) {
      this.setRuntimeState({
        activeAnchor: formatAnchorSummary(resolvedAnchor.anchor)
      });
    }

    try {
      const runtimeAvailable = await this.awaitRuntimeAvailability();
      if (!runtimeAvailable) {
        this.completeTurnTask(turnId, true);
        await this.safeRecordEvent({
          threadId: this.threadId,
          type: "retry_stopped",
          description: "Retry stopped: runtime unavailable",
          actor: this.companionName,
          location: observedSnapshot.position,
          snapshot: observedSnapshot,
          metadata: {
            turnId,
            stopReason: "runtime_unavailable"
          }
        });
        return;
      }

      const intentSignal = analyzeIntent(payload.message, this.primaryPlayer);
      const buildStatus = await this.getActiveBuildStatus(worldContext.worldId);
      if (buildStatus) {
        this.setRuntimeState({
          buildStatus: {
            jobId: buildStatus.jobId || null,
            lane: buildStatus.lane || null,
            state: buildStatus.state || null,
            progress: Number.isFinite(Number(buildStatus.progress)) ? Number(buildStatus.progress) : null,
            feedbackSummary: buildStatus.feedbackSummary || null,
            designReadiness: buildStatus.designReadiness || null,
            currentIndex: buildStatus.currentIndex ?? null,
            lastFailure: buildStatus.lastFailure || null,
            missingMaterials: buildStatus.missingMaterials || null,
            resumeAt: buildStatus.resumeAt || null
          }
        });
      }
      const feedbackPackets = this.buildFeedbackPackets({
        intentSignal,
        buildStatus
      });
      const feedbackSummaries = this.feedbackBroker.collectSummaries({
        packets: feedbackPackets
      });
      const laneDecision = routeBuildLane({
        message: payload.message,
        resolvedAnchor,
        intentSignal,
        buildStatus,
        buildMode: this.runtimeState.liveConfig.buildMode || "hybrid",
        mutationPolicy: {
          allowMutationDuringBuild: Boolean(this.runtimeState.liveConfig.allowMutationDuringBuild)
        }
      });

      if (laneDecision?.readiness) {
        this.setRuntimeState({
          buildStatus: {
            ...(this.runtimeState.buildStatus || {
              jobId: null,
              lane: null,
              state: null,
              progress: null,
              feedbackSummary: null,
              designReadiness: null
            }),
            designReadiness: laneDecision.readiness
          }
        });
      }

      // Tagging and recalling places runs BEFORE the model. These are explicit,
      // unambiguous requests ("tag this spot as the cave", "take me back
      // there"), and a child who asks to go home should not depend on the
      // model happening to choose the right action. No LLM call at all.
      const locationIntent = parseLocationIntent(payload.message);
      if (locationIntent.kind === "tag") {
        await this.handleTagLocation({ locationIntent, observedSnapshot, turnId });
        return;
      }

      if (locationIntent.kind === "goto") {
        await this.handleGotoLocation({ locationIntent, observedSnapshot, turnId });
        return;
      }

      // "keep going" / "finish it" must act on the job that already exists, not
      // queue a second one. The paused job keeps its current_index checkpoint,
      // so resuming picks the build up exactly where it stopped.
      if (laneDecision?.action === "resume_build" && buildStatus?.jobId) {
        await this.handleBuildResume({ buildStatus, observedSnapshot, laneDecision, turnId });
        return;
      }

      if (laneDecision?.action === "pause_build" && buildStatus?.jobId) {
        await this.handleBuildPause({ buildStatus, observedSnapshot, laneDecision, turnId });
        return;
      }

      if (laneDecision?.clarification) {
        const reply = {
          message: laneDecision.clarification,
          action: { type: "none" },
          task: {
            summary: "Clarification requested before build.",
            diagnostic_code: laneDecision.reason || "clarification_required",
            recommended_next_step: "clarify_request"
          }
        };
        const execution = await this.actionExecutor.execute(reply);
        await this.storeCompanionResponse({
          reply,
          execution,
          snapshot: observedSnapshot,
          eventType: "clarification_requested",
          metadata: {
            trigger: "lane_router",
            laneDecision
          }
        });
        this.completeTurnTask(turnId);
        return;
      }

      const parsedBuild = parseBuildRequest(payload.message, this.primaryPlayer, resolvedAnchor);
      if (parsedBuild && laneDecision?.buildLane === "template") {
        const reply = {
          message: "",
          action: parsedBuild
        };
        const execution = await this.actionExecutor.execute(reply);
        await this.storeCompanionResponse({
          reply,
          execution,
          snapshot: observedSnapshot,
          eventType: "direct_command_executed",
          metadata: {
            trigger: "lane_router",
            laneDecision
          }
        });
        this.completeTurnTask(turnId);
        return;
      }

      const feedbackSummary =
        laneDecision?.lane === "task" ? feedbackSummaries.taskSummary : feedbackSummaries.socialSummary;
      const createSuccessSignature = ({ retryDomain, actionType, provider, operationSubtype }) =>
        createNormalizedFailureSignature({
          retryDomain,
          actionType,
          errorCode: "success",
          errorCategory: "success",
          provider,
          operationSubtype,
          signatureVersion: "v1"
        });

      const isNonRetryableSignature = (signature) => {
        const nonRetryableCodes = new Set([
          "missing_required_input",
          "invalid_coordinates",
          "invalid_command",
          "unknown_structure",
          "invalid_target",
          "permission_refusal",
          "safety_refusal",
          "auth_failure",
          "bootstrap_failure"
        ]);
        return nonRetryableCodes.has(signature?.errorCode);
      };

    const recordAttemptOutcome = async ({
      attemptId,
      attemptIndex,
      retryDomain,
      signature,
      actionType,
      provider,
      operationSubtype,
      terminalOutcome,
      metadata = {}
    }) => {
      this.setRuntimeState({
        retryState: {
          ...this.runtimeState.retryState,
          activeAttempt: {
            attemptId,
            turnId,
            retryDomain,
            attemptIndex,
            signature: signature?.signature || null,
            startedAt: this.runtimeState.retryState.activeAttempt?.startedAt || new Date().toISOString(),
            lastUpdatedAt: new Date().toISOString()
          }
        }
      });

      const attemptEnvelope = createRetryAttemptEnvelope({
        turnId,
        attemptId,
        commandId: options.commandId || null,
        threadId: this.threadId,
        worldId: worldContext.worldId,
        retryDomain,
        signature,
        actionType,
        provider,
        operationSubtype,
        metadata: {
          attemptIndex,
          ...metadata
        }
      });

      const outcomeEnvelope = createRetryOutcomeEnvelope({
        turnId,
        attemptId,
        commandId: options.commandId || null,
        threadId: this.threadId,
        worldId: worldContext.worldId,
        retryDomain,
        signature,
        actionType,
        provider,
        operationSubtype,
        terminalOutcome,
        metadata: {
          attemptIndex,
          ...metadata
        }
      });

      await this.recordRetryEvents({
        attemptEnvelope,
        outcomeEnvelope,
        worldContext
      });
    };

    const runResult = await this.retryCoordinator.run({
      turnId,
      threadId: this.threadId,
      worldId: worldContext.worldId,
      provider: this.llmProvider,
      getGuidance: async () => {
        if (!this.learningStore || !lastFailureSignature) {
          return null;
        }
        const { guidance } = await this.learningStore.getOutcomeGuidance({
          threadId: this.threadId,
          worldId: worldContext.worldId,
          retryDomain: lastFailureSignature.retryDomain,
          actionType: lastFailureSignature.actionType,
          signature: lastFailureSignature
        });
        return guidance;
      },
      isSuperseded: () => this.latestTurnId && this.latestTurnId !== turnId,
      isShuttingDown: () => this.shuttingDown,
      isRuntimeUnavailable: () => this.runtimeUnavailable,
      attempt: async ({ attemptIndex, guidance }) => {
        const attemptId = this.createAttemptId(turnId, attemptIndex);
        let context = null;
        let reply = null;
        let execution = null;

        try {
          context = await buildContext({
            messageStore: this.messageStore,
            eventStore: this.eventStore,
            bot: this.botAdapter.bot,
            threadId: this.threadId,
            worldId: worldContext.worldId,
            latestMessage: payload.message,
            speakerName: payload.username,
            operatorInstruction: null,
            spatialReferences: resolvedAnchor?.anchor ? [formatAnchorSummary(resolvedAnchor.anchor)] : [],
            primaryPlayer: this.primaryPlayer,
            knownPlayers: this.getApprovedPlayers(),
            presentPlayers: this.getKnownPlayers(),
            companionName: identityProfile.displayName,
            storedCompanionName: this.companionName,
            role: identityProfile.role,
            personality: identityProfile.personality,
            memoryWindow: this.memoryWindow,
            eventWindow: this.eventWindow,
            summaryContextLimit: this.summaryContextLimit,
            retryGuidance: guidance || null,
            feedbackSummary,
            buildStatus,
            trustTier
          });
        } catch (error) {
          const signature = buildNormalizedFailureSignature({
            retryDomain: RETRY_DOMAINS.ACTION,
            actionType: "context_build",
            error
          });
          lastFailureSignature = signature;

          await recordAttemptOutcome({
            attemptId,
            attemptIndex,
            retryDomain: RETRY_DOMAINS.ACTION,
            signature,
            actionType: "context_build",
            provider: this.llmProvider,
            operationSubtype: "context",
            terminalOutcome: RETRY_TERMINAL_OUTCOMES.FAILED
          });

          return {
            ok: false,
            retryDomain: RETRY_DOMAINS.ACTION,
            actionType: "context_build",
            error,
            nonRetryable: isNonRetryableSignature(signature)
          };
        }

        try {
          reply = await this.getLlmClient().complete({
            systemPrompt: context.systemPrompt,
            userPrompt: context.userPrompt
          });
        } catch (error) {
          const signature = buildNormalizedFailureSignature({
            retryDomain: RETRY_DOMAINS.LLM,
            actionType: "chat",
            error,
            provider: this.llmProvider
          });
          lastFailureSignature = signature;

          await recordAttemptOutcome({
            attemptId,
            attemptIndex,
            retryDomain: RETRY_DOMAINS.LLM,
            signature,
            actionType: "chat",
            provider: this.llmProvider,
            operationSubtype: "request",
            terminalOutcome: RETRY_TERMINAL_OUTCOMES.FAILED
          });

          return {
            ok: false,
            retryDomain: RETRY_DOMAINS.LLM,
            actionType: "chat",
            error,
            provider: this.llmProvider,
            nonRetryable: isNonRetryableSignature(signature)
          };
        }

        try {
          if (
            trustTier !== TRUST_TIERS.GUEST &&
            resolvedAnchor?.target &&
            reply?.action &&
            !reply.action.target &&
            !reply.action.location
          ) {
            reply.action.target = resolvedAnchor.target;
            reply.action.location = resolvedAnchor.target;
            reply.action.anchorId = resolvedAnchor.anchor.id;
          }

          // Defence in depth for guest turns.
          //
          // The context scoping above means a guest's turn never receives the
          // family's memories, so there is nothing to paraphrase. This catches
          // the case where a name still reaches the reply by some path that
          // scoping missed. It is a guard, not the fix.
          if (trustTier === TRUST_TIERS.GUEST && typeof reply?.message === "string") {
            const guarded = guardGuestReply(reply.message, {
              primaryPlayer: this.primaryPlayer,
              knownPlayers: this.getApprovedPlayers()
            });

            if (guarded.redacted) {
              reply.message = guarded.message;
              reply.action = { type: "none" };
              this.logger.warn?.(
                `[trust] Guest reply mentioned ${guarded.matchedNames.join(", ")} — replaced.`
              );
            }
          }

          execution = await this.actionExecutor.execute(reply, { trustTier });

          if (trustTier === TRUST_TIERS.GUEST) {
            // Logged so the parent can review every guest conversation.
            //
            // The actor is the guest, NOT the companion. The context scope
            // accepts events written by the companion unconditionally, so
            // attributing this to Guardian would drop a stranger's words into
            // the approved players' conversation history. Attributing it to
            // the guest keeps it visible to the guest's own turns and invisible
            // to everyone else's.
            await this.safeRecordEvent({
              threadId: this.threadId,
              type: "guest_message",
              description: String(payload.message || "").slice(0, 400),
              actor: payload.username,
              location: observedSnapshot.position,
              snapshot: observedSnapshot,
              metadata: {
                speaker: payload.username,
                reply: typeof reply?.message === "string" ? reply.message.slice(0, 400) : null,
                actionType: execution.actionType,
                turnId
              }
            });
          }
        } catch (error) {
          const connectionInterrupted = this.runtimeUnavailable || this.connectionInterrupted;
          const retryDomain = connectionInterrupted ? RETRY_DOMAINS.CONNECTION : RETRY_DOMAINS.ACTION;
          const actionRetrySafe = connectionInterrupted ? false : this.isActionRetrySafe(reply?.action);
          const signature = buildNormalizedFailureSignature({
            retryDomain,
            actionType: reply?.action?.type || "none",
            error
          });
          lastFailureSignature = signature;

          await recordAttemptOutcome({
            attemptId,
            attemptIndex,
            retryDomain,
            signature,
            actionType: reply?.action?.type || "none",
            provider: this.llmProvider,
            operationSubtype: "execution",
            terminalOutcome: connectionInterrupted
              ? RETRY_TERMINAL_OUTCOMES.INTERRUPTED
              : RETRY_TERMINAL_OUTCOMES.FAILED
          });

          return {
            ok: false,
            retryDomain,
            actionType: reply?.action?.type || "none",
            error,
            nonRetryable: isNonRetryableSignature(signature) || !actionRetrySafe,
            interrupted: connectionInterrupted
          };
        }

        if (!execution.messageSent && (reply.parseMode === "suppressed_structured_leak" || reply.parseMode === "rejected")) {
          await this.botAdapter.say("I got a little tangled. Ask me again.");
          execution.messageSent = true;
          execution.fallbackMessage = "I got a little tangled. Ask me again.";
        }

        const successSignature =
          lastFailureSignature ||
          createSuccessSignature({
            retryDomain: RETRY_DOMAINS.ACTION,
            actionType: reply?.action?.type || "none",
            provider: this.llmProvider,
            operationSubtype: "execution"
          });

        await recordAttemptOutcome({
          attemptId,
          attemptIndex,
          retryDomain: successSignature.retryDomain,
          signature: successSignature,
          actionType: reply?.action?.type || "none",
          provider: this.llmProvider,
          operationSubtype: "execution",
          terminalOutcome: RETRY_TERMINAL_OUTCOMES.SUCCESS
        });

        return {
          ok: true,
          value: {
            reply,
            execution,
            context,
            attemptId
          }
        };
      }
    });

    if (!runResult.ok) {
      this.setRuntimeState({
        retryState: {
          ...this.runtimeState.retryState,
          activeAttempt: null,
          activeTurnId: null,
          loopDetected: runResult.stopReason === "loop_detected",
          lastOutcome:
            runResult.stopReason === "non_retryable"
              ? "non_retryable"
              : runResult.stopReason === "superseded"
                ? "superseded"
                : runResult.stopReason === "runtime_unavailable"
                  ? "interrupted"
                  : "failed"
        }
      });
      if (runResult.stopReason === "loop_detected") {
        this.emitRuntimeEvent("retry_loop_detected", {
          turnId,
          retryDomain: lastFailureSignature?.retryDomain || "action",
          signature: lastFailureSignature?.signature || "unknown",
          threshold: this.retryCoordinator.loopThreshold
        }, {
          turnId,
          retryDomain: lastFailureSignature?.retryDomain || "action",
          normalizedSignature: lastFailureSignature?.signature || "unknown"
        });
      }
      if (runResult.stopReason === "superseded") {
        this.emitRuntimeEvent("turn_superseded", {
          turnId,
          supersededByCommandId: options.commandId || "newer_foreground_command",
          outcome: "superseded"
        }, {
          turnId,
          correlationId: options.commandId || undefined
        });
      }

      await this.safeRecordEvent({
        threadId: this.threadId,
        type: "retry_stopped",
        description: `Retry stopped: ${runResult.stopReason || "unknown"}`,
        actor: this.companionName,
        location: observedSnapshot.position,
        snapshot: observedSnapshot,
        metadata: {
          turnId,
          attempts: runResult.attempts,
          terminalOutcome: runResult.terminalOutcome,
          stopReason: runResult.stopReason || null
        }
      });

      if (
        runResult.stopReason === "superseded" ||
        runResult.stopReason === "runtime_shutdown" ||
        runResult.stopReason === "runtime_unavailable"
      ) {
        this.completeTurnTask(turnId, runResult.stopReason === "runtime_unavailable");
        return;
      }

      this.completeTurnTask(turnId);
      await this.handleTurnError(
        new Error(`Retry stopped: ${runResult.stopReason || runResult.terminalOutcome || "unknown"}`),
        payload
      );
      return;
    }

    const { reply, execution, context, attemptId } = runResult.value;

    await this.storeCompanionResponse({
      reply,
      execution,
      snapshot: context.worldSnapshot || observedSnapshot,
      metadata: {
        trigger: "llm",
        llmProvider: this.llmProvider,
        parseMode: reply.parseMode || null,
        rawReply: reply.raw || null,
        turnId,
        attemptId
      }
    });
    this.completeTurnTask(turnId);
    this.setRuntimeState({
      retryState: {
        ...this.runtimeState.retryState,
        activeTurnId: null,
        activeAttempt: null,
        lastOutcome: "succeeded"
      }
    });

    void this.maybeDistillAdventure();
    } finally {
      if (this.activeTurnId === turnId) {
        this.activeTurnId = null;
      }
    }
  }

  async storeCompanionResponse({
    reply,
    execution,
    snapshot,
    eventType = "companion_response",
    metadata = {}
  }) {
    const worldContext = this.getWorldContext();

    await this.messageStore.storeMessage({
      threadId: this.threadId,
      worldId: worldContext.worldId,
      sessionId: worldContext.sessionId,
      speaker: this.companionName,
      content: reply.message || "",
      source: "minecraft",
      metadata: {
        action: reply.action,
        task: reply.task || null,
        execution,
        snapshot,
        ...metadata
      }
    });

    await this.eventStore.recordEvent({
      threadId: this.threadId,
      worldId: worldContext.worldId,
      sessionId: worldContext.sessionId,
      type: eventType,
      description: reply.message || execution.actionType,
      actor: this.companionName,
      location: snapshot.position,
      snapshot,
      metadata: {
        action: reply.action,
        task: reply.task || null,
        execution,
        ...metadata
      }
    });
  }

  async recordRetryEvents({ attemptEnvelope, outcomeEnvelope, worldContext }) {
    const snapshot = this.botAdapter.getSnapshot();

    let attemptEvent = null;
    let outcomeEvent = null;

    if (this.learningStore) {
      attemptEvent = await this.learningStore.recordLearningEvent({
        eventType: attemptEnvelope.kind,
        turnId: attemptEnvelope.turnId,
        attemptId: attemptEnvelope.attemptId,
        commandId: attemptEnvelope.commandId,
        threadId: attemptEnvelope.threadId,
        worldId: attemptEnvelope.worldId,
        sessionId: worldContext.sessionId,
        retryDomain: attemptEnvelope.retryDomain,
        signature: attemptEnvelope.signature,
        actionType: attemptEnvelope.actionType,
        provider: attemptEnvelope.provider,
        operationSubtype: attemptEnvelope.operationSubtype,
        status: "attempted",
        metadata: attemptEnvelope.metadata
      });

      outcomeEvent = await this.learningStore.recordLearningEvent({
        eventType: outcomeEnvelope.kind,
        turnId: outcomeEnvelope.turnId,
        attemptId: outcomeEnvelope.attemptId,
        commandId: outcomeEnvelope.commandId,
        threadId: outcomeEnvelope.threadId,
        worldId: outcomeEnvelope.worldId,
        sessionId: worldContext.sessionId,
        retryDomain: outcomeEnvelope.retryDomain,
        signature: outcomeEnvelope.signature,
        actionType: outcomeEnvelope.actionType,
        provider: outcomeEnvelope.provider,
        operationSubtype: outcomeEnvelope.operationSubtype,
        terminalOutcome: outcomeEnvelope.terminalOutcome,
        status: "outcome",
        metadata: outcomeEnvelope.metadata
      });
    }

    if (this.learningStore && attemptEvent?.id && outcomeEvent?.id) {
      await this.learningStore.relateAttemptOutcome({
        attemptId: attemptEvent.id,
        outcomeId: outcomeEvent.id,
        threadId: attemptEnvelope.threadId,
        worldId: attemptEnvelope.worldId,
        turnId: attemptEnvelope.turnId
      });
    }

    await this.safeRecordEvent({
      threadId: attemptEnvelope.threadId,
      type: "retry_attempt",
      description: `Retry attempt ${attemptEnvelope.attemptId}`,
      actor: this.companionName,
      location: snapshot.position,
      snapshot,
      metadata: {
        envelope: attemptEnvelope
      }
    });
    this.emitRuntimeEvent("retry_started", {
      turnId: attemptEnvelope.turnId,
      attemptId: attemptEnvelope.attemptId,
      attemptIndex: attemptEnvelope.metadata.attemptIndex,
      retryDomain: attemptEnvelope.retryDomain,
      signature: attemptEnvelope.signature
    }, {
      turnId: attemptEnvelope.turnId,
      attemptId: attemptEnvelope.attemptId,
      retryDomain: attemptEnvelope.retryDomain,
      normalizedSignature: attemptEnvelope.signature?.signature || undefined
    });

    await this.safeRecordEvent({
      threadId: outcomeEnvelope.threadId,
      type: "retry_outcome",
      description: `Retry outcome ${outcomeEnvelope.terminalOutcome}`,
      actor: this.companionName,
      location: snapshot.position,
      snapshot,
      metadata: {
        envelope: outcomeEnvelope
      }
    });
  }

  maybeDistillAdventure() {
    if (this.summaryInFlight) {
      return this.summaryInFlight;
    }

    const unsummarizedChats = this.observedChatCount - this.lastSummaryObservedChatCount;

    if (unsummarizedChats < this.summaryInterval) {
      return Promise.resolve(null);
    }

    this.summaryInFlight = this.distillAdventure()
      .catch((error) => {
        this.logger.error("[memory] Adventure distillation failed:", error);
        return null;
      })
      .finally(() => {
        this.summaryInFlight = null;
      });

    return this.summaryInFlight;
  }

  async distillAdventure() {
    const worldContext = this.getWorldContext();
    const coveredObservedChatCount = this.observedChatCount;
    const identityProfile = this.getIdentityPromptProfile();
    const summaryContext = await buildAdventureSummaryContext({
      messageStore: this.messageStore,
      eventStore: this.eventStore,
      threadId: this.threadId,
      worldId: worldContext.worldId,
      companionName: identityProfile.displayName,
      storedCompanionName: this.companionName,
      primaryPlayer: this.primaryPlayer,
      summaryWindow: this.summaryWindow,
      summaryEventWindow: this.eventWindow * 2
    });

    if (!summaryContext.recentMessages.length) {
      this.lastSummaryObservedChatCount = coveredObservedChatCount;
      return null;
    }

    const { summary } = await this.getLlmClient().summarizeAdventure({
      systemPrompt: summaryContext.systemPrompt,
      userPrompt: summaryContext.userPrompt
    });

    if (!summary) {
      return null;
    }

    const snapshot = this.botAdapter.getSnapshot();
    const summaryEvent = await this.eventStore.recordEvent({
      threadId: this.threadId,
      worldId: worldContext.worldId,
      sessionId: worldContext.sessionId,
      type: "adventure_summary",
      description: summary,
      actor: this.companionName,
      location: snapshot.position,
      snapshot,
      metadata: {
        observedChatCount: coveredObservedChatCount,
        summaryWindow: this.summaryWindow,
        trigger: "periodic_distillation",
        primaryPlayer: this.primaryPlayer,
        llmProvider: this.llmProvider
      }
    });

    this.lastSummaryObservedChatCount = coveredObservedChatCount;
    return summaryEvent;
  }

  async handleTurnError(error, payload) {
    this.logger.error("[agent] Turn failed:", error);
    if (this.runtimeState.activeTask) {
      this.emitRuntimeEvent("task_failed", {
        taskId: this.runtimeState.activeTask.taskId,
        outcome: "failed",
        summary: error.message
      }, {
        turnId: this.activeTurnId || undefined
      });
    }
    this.setRuntimeState({
      activeTask: null,
      retryState: {
        ...this.runtimeState.retryState,
        activeTurnId: null,
        activeAttempt: null,
        lastOutcome: "failed"
      }
    });

    await this.safeRecordEvent({
      threadId: this.threadId,
      type: "turn_error",
      description: error.message,
      actor: this.companionName,
      location: this.botAdapter.getSnapshot().position,
      snapshot: this.botAdapter.getSnapshot(),
      metadata: {
        username: payload?.username,
        message: payload?.message
      }
    });

    try {
      await this.botAdapter.say(describeTurnFailure(error, this.companionName));
    } catch (chatError) {
      this.logger.error("[agent] Failed to send fallback chat:", chatError);
    }
  }

  async safeRecordEvent(event) {
    try {
      const worldContext = this.getWorldContext();
      await this.eventStore.recordEvent({
        worldId: worldContext.worldId,
        sessionId: worldContext.sessionId,
        ...event
      });
    } catch (error) {
      this.logger.error("[memory] Failed to record event:", error);
    }
  }

  async stop() {
    this.shuttingDown = true;
    this.readyForTurns = false;
    this.stopBackgroundLoops();
    this.setRuntimeState({
      lifecycle: "stopping",
      connectionHealth: "disconnected"
    });

    try {
      await this.safeRecordEvent({
        threadId: this.threadId,
        type: "session_end",
        description: `${this.companionName} disconnected`,
        actor: this.companionName,
        location: this.botAdapter.getSnapshot().position,
        snapshot: this.botAdapter.getSnapshot()
      });

      // Shutting down must not throw.
      //
      // The database is a peer in this teardown, and it is quite possibly
      // the thing that is already gone: the machine was restarting the
      // stack, SurrealDB had been killed, and the writes below failed with
      // "fetch failed". That exception escaped stop() and became an
      // unhandled rejection, so the process died with a stack trace and a
      // non-zero exit instead of shutting down cleanly — and the launchd
      // job, which restarts after a failed exit, read that as a crash.
      //
      // A session that cannot be closed in a database that has gone away is
      // a session that is over. Say so and carry on.
      if (this.currentWorld?.world_id) {
        try {
          await this.jobStore.pauseRunningJobs(this.currentWorld.world_id);
        } catch (error) {
          this.logger.warn?.("[agent] Could not pause running jobs during shutdown:", error?.message || error);
        }
      }

      if (this.currentSession?.session_id) {
        try {
          await this.sessionStore.endSession(this.currentSession.session_id);
        } catch (error) {
          this.logger.warn?.("[agent] Could not close the session during shutdown:", error?.message || error);
        }
      }
    } finally {
      // The teardown itself must not throw either. A shutdown that dies
      // halfway leaves the bot in the world with no brain, which looks
      // exactly like a crash to whatever is supervising the process.
      try {
        await this.botAdapter.disconnect();
      } catch (error) {
        this.logger.warn?.("[agent] Error while disconnecting:", error?.message || error);
      }

      try {
        await this.surrealClient.close();
      } catch (error) {
        this.logger.warn?.("[agent] Error while closing the database connection:", error?.message || error);
      }

      this.setRuntimeState({
        lifecycle: "stopped"
      });
    }
  }
}

module.exports = {
  AgentRuntime
};
