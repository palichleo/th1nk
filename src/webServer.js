const fs = require("fs/promises");
const http = require("http");
const path = require("path");

const { runDebate } = require("./debateOrchestrator");
const {
  createDefaultLayers,
  createRuntimeFromLayers,
  normalizeLayers
} = require("./layers");
const { debugLog, errorLog } = require("./logger");
const { checkOllamaModels } = require("./ollamaClient");
const { createPresetStore } = require("./presetStore");
const {
  buildArbiterPrompt,
  buildSlaveDebatePrompt
} = require("./prompts");
const { buildRetrievalContext } = require("./retrievalLayer");
const { estimateContextBudget } = require("./server/retrieval/contextBudgeter");
const { buildConversationRetrievalContext } = require("./server/retrieval/conversationIndexer");
const {
  createProbeRetrievalPlan,
  planRetrievalQuery
} = require("./server/retrieval/queryPlanner");
const { createConversationsRoute } = require("./server/routes/conversations");
const { createRunManager } = require("./server/runs/runManager");
const { createConversationMarkdownStore } = require("./server/storage/conversationMarkdownStore");
const {
  buildTurnContext,
  prepareConversationTurn
} = require("./server/storage/turnContext");
const { createWebUi } = require("./webUi");

const STATIC_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8"
};

function createWebServer({ config }) {
  const publicDir = path.join(__dirname, "public");
  const devClients = new Set();
  const presetStore = createPresetStore({
    dataDirectory: config.dataDirectory
  });
  const conversationStore = createConversationMarkdownStore({
    directory: config.conversationDirectory
  });
  const runManager = createRunManager();
  const handleConversationsRoute = createConversationsRoute({
    readJsonBody,
    sendJson,
    store: conversationStore
  });

  const server = http.createServer(async (request, response) => {
    try {
      const requestUrl = new URL(request.url, "http://localhost");
      const runEventsRoute = parseRunEventsRoute(requestUrl);
      const runCancelRoute = parseRunCancelRoute(requestUrl);
      const messageRoute = parseConversationMessageRoute(requestUrl);

      if (request.method === "GET" && requestUrl.pathname === "/events") {
        handleDevEvents(request, response);
        return;
      }

      if (runEventsRoute) {
        if (request.method !== "GET") {
          sendJson(response, 405, {
            error: "Methode de stream run non supportee."
          });
          return;
        }

        handleRunEvents({
          lastEventId:
            request.headers["last-event-id"] ||
            requestUrl.searchParams.get("lastEventId"),
          request,
          response,
          runId: runEventsRoute.runId
        });
        return;
      }

      if (runCancelRoute) {
        if (request.method !== "POST") {
          sendJson(response, 405, {
            error: "Methode d'annulation run non supportee."
          });
          return;
        }

        handleRunCancel({
          response,
          runId: runCancelRoute.runId
        });
        return;
      }

      if (request.method === "POST" && requestUrl.pathname === "/api/runs") {
        await handleCreateRun(request, response);
        return;
      }

      if (request.method === "GET" && requestUrl.pathname === "/api/config") {
        sendJson(response, 200, getPublicConfig(config));
        return;
      }

      if (request.method === "GET" && requestUrl.pathname === "/api/presets") {
        await handlePresetList(requestUrl, response);
        return;
      }

      if (messageRoute) {
        if (request.method !== "POST") {
          sendJson(response, 405, {
            error: "Methode de message non supportee."
          });
          return;
        }

        await handleLegacyConversationMessage({
          conversationId: messageRoute.conversationId,
          request,
          response
        });
        return;
      }

      if (
        requestUrl.pathname === "/api/conversations" ||
        requestUrl.pathname.startsWith("/api/conversations/")
      ) {
        await handleConversationsRoute({ request, requestUrl, response });
        return;
      }

      if (requestUrl.pathname.startsWith("/api/presets/")) {
        await handlePresetMutation({ request, requestUrl, response });
        return;
      }

      if (request.method === "POST" && requestUrl.pathname === "/api/start") {
        await handleCreateRun(request, response);
        return;
      }

      if (request.method === "GET") {
        await serveStatic({ publicDir, requestUrl, response });
        return;
      }

      sendJson(response, 405, {
        error: "Methode non supportee."
      });
    } catch (error) {
      sendJson(response, getErrorStatus(error), {
        error: error.message
      });
    }
  });

  server.requestTimeout = 0;
  server.headersTimeout = 0;
  server.keepAliveTimeout = 0;
  server.broadcastEvent = broadcastDevEvent;

  function handleDevEvents(request, response) {
    response.writeHead(200, {
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "Content-Type": "text/event-stream",
      "X-Accel-Buffering": "no"
    });

    devClients.add(response);
    sendToClient(response, {
      type: "hello",
      payload: {
        running: false
      }
    });

    request.on("close", () => {
      devClients.delete(response);
    });
  }

  async function handlePresetList(requestUrl, response) {
    const kind = requestUrl.searchParams.get("kind");
    const presets = await presetStore.list(kind);

    sendJson(response, 200, {
      presets
    });
  }

  async function handlePresetMutation({ request, requestUrl, response }) {
    const pathParts = requestUrl.pathname
      .split("/")
      .filter(Boolean)
      .map((part) => decodeURIComponent(part));
    const kind = pathParts[2];
    const name = pathParts[3];

    if (request.method === "POST" && !name) {
      const preset = await readJsonBody(request);
      const savedPreset = await presetStore.save(kind, preset);

      sendJson(response, 201, savedPreset);
      return;
    }

    if (request.method === "DELETE" && name) {
      const removed = await presetStore.remove(kind, name);

      sendJson(response, removed ? 200 : 404, {
        removed
      });
      return;
    }

    sendJson(response, 405, {
      error: "Methode de preset non supportee."
    });
  }

  async function handleCreateRun(request, response) {
    const input = await readJsonBody(request);
    const prepared = await prepareRunInput(input);
    const run = runManager.createRun({
      conversationId: prepared.conversation.id,
      payload: {
        userMessage: prepared.userMessage
      }
    });
    attachRunIdToPreparedTurn(prepared, run.id);

    sendJson(response, 202, {
      conversation: prepared.conversation.summary,
      ok: true,
      run: getPublicRun(run),
      runId: run.id
    });

    executeRun(run.id, prepared).catch((error) => {
      errorLog(`[run] erreur du run ${run.id}: ${error.message || error}`);
    });
  }

  async function handleLegacyConversationMessage({ conversationId, request, response }) {
    const input = await readJsonBody(request);
    const prepared = await prepareRunInput({
      ...input,
      conversationId
    });
    const run = runManager.createRun({
      conversationId: prepared.conversation.id,
      payload: {
        userMessage: prepared.userMessage
      }
    });
    attachRunIdToPreparedTurn(prepared, run.id);

    sendJson(response, 202, {
      conversation: prepared.conversation.summary,
      ok: true,
      run: getPublicRun(run),
      runId: run.id
    });

    executeRun(run.id, prepared).catch((error) => {
      errorLog(`[run] erreur du run ${run.id}: ${error.message || error}`);
    });
  }

  async function prepareRunInput(input) {
    const conversationId = normalizeInitialRequest({
      fallback: "",
      value: input.conversationId
    });
    const userMessage = normalizeInitialRequest({
      fallback: "",
      value: input.userMessage || input.message || input.content || input.initialRequest
    });

    if (!conversationId) {
      throw new TypeError("conversationId est requis pour creer un run.");
    }
    if (!userMessage) {
      throw new TypeError("Le message utilisateur est requis pour creer un run.");
    }

    const layers = normalizeLayers({
      inputLayers: input.layers,
      sessionDefaults: config.sessionDefaults
    });
    const runtime = createRuntimeFromLayers(layers);
    validateRuntime(runtime);

    const initialConversation = await conversationStore.getConversation(conversationId);
    const shouldAppendUserMessage = shouldPersistRunUserMessage(
      initialConversation,
      userMessage
    );
    const userTurn = shouldAppendUserMessage
      ? await conversationStore.appendMessage(conversationId, {
          id: createUserMessageId(),
          role: "user",
          kind: "user",
          agentName: "Utilisateur",
          status: "complete",
          title: "Message utilisateur",
          content: userMessage
        })
      : null;
    const conversation = await conversationStore.getConversation(conversationId);
    const turn = prepareConversationTurn({
      conversation,
      rawUserMessage: userMessage,
      userTurnId: userTurn?.id || "initial-request"
    });
    const session = normalizeSession({
      config,
      input: {
        ...input,
        initialRequest: conversation.initialRequest || userMessage
      }
    });

    session.conversationId = conversation.id;
    session.conversationTitle = conversation.title;
    session.checkpointBaseIndex = Array.isArray(conversation.checkpoints)
      ? conversation.checkpoints.length
      : 0;
    session.currentTask = turn.currentTask;
    session.currentUserMessage = userMessage;
    session.rootInitialRequest = conversation.initialRequest;
    session.turn = turn;
    session.userMessageId = userTurn?.id || "";
    session.slaveCount = runtime.slaveAgents.length;
    session.arbiterCount = runtime.arbiterAgents.length;

    logTurnDebug("turn_started", {
      answerToUser: "",
      conversation,
      newCheckpointId: "",
      retrievedChunks: 0,
      session,
      turn
    });

    return {
      ...runtime,
      conversation,
      includeConversationHistory: true,
      layers,
      session,
      shouldAppendUserMessage,
      turn,
      userMessage
    };
  }

  async function executeRun(runId, prepared) {
    const run = runManager.getRun(runId);

    if (!run) {
      return;
    }

    const signal = run.abortController.signal;
    const ui = createWebUi({
      conversation: toConversationUiMetadata(prepared.conversation),
      conversationStore,
      initialTurns: prepared.conversation.turns,
      layers: prepared.layers,
      sendEvent: (event) => {
        runManager.emit(runId, event.type, event.payload);
      },
      session: prepared.session
    });

    try {
      throwIfAborted(signal);
      ui.render();

      throwIfAborted(signal);
      await runSession({
        ...prepared,
        includeConversationHistory: prepared.includeConversationHistory,
        runId,
        signal,
        ui
      });
    } catch (error) {
      if (signal.aborted) {
        debugLog(`[run] run annulé ${runId}`);
        await ui.flushPersistence();
        await ui.setConversationStatus("cancelled");
        return;
      }

      errorLog(`[run] erreur du run ${runId}: ${error.message || error}`);
      await ui.flushPersistence();
      await ui.setConversationStatus("error");
      runManager.emit(runId, "run_error", {
        message: error.message || String(error)
      });
    }
  }

  async function runSession({
    arbiterAgents,
    conversation,
    includeConversationHistory = true,
    retrievalLayers,
    runId,
    session,
    signal,
    slaveAgents,
    ui
  }) {
    try {
      throwIfAborted(signal);
      const retrievalBudget = createRetrievalBudget({
        arbiterAgents,
        config,
        conversation,
        session,
        slaveAgents
      });
      ui.setStatus("Preparation du contexte documentaire...");
      runManager.emit(runId, "retrieval_started", {
        budget: summarizeRetrievalBudget(retrievalBudget),
        message: "Preparation du contexte documentaire..."
      });

      const retrieval = await buildCombinedRetrievalContext({
        config,
          excludeConversationId: session.conversationId,
          includeConversationHistory,
          dataDirectory: config.dataDirectory,
          layers: retrievalLayers,
          model: config.models.slave,
          modelOptions: config.ollamaOptions.slave,
          retrievalBudget,
          query: buildTurnRetrievalQuery(session.turn)
        });

      throwIfAborted(signal);
      runManager.emit(runId, "retrieval_done", {
        budget: summarizeRetrievalBudget(retrievalBudget),
        chunksIndexed: retrieval.chunksIndexed,
        chunksInjected: retrieval.chunksInjected,
        chunksSelected: retrieval.chunksSelected,
        diagnostics: retrieval.diagnostics,
        errorCount: retrieval.errorCount
      });
      emitRetrievalTurns({
        retrieval,
        ui
      });

      const retrievalBlocker = getRetrievalBlocker(retrieval);
      if (retrievalBlocker) {
        ui.setStatus(retrievalBlocker.message);
        await ui.flushPersistence();
        await ui.setConversationStatus("error");
        runManager.emit(runId, "run_error", {
          message: retrievalBlocker.message,
          retrieval: {
            warnings: retrievalBlocker.warnings
          }
        });
        return;
      }

      const turnContext = buildTurnContext({
        conversation,
        retrievedChunks: retrieval,
        turn: session.turn
      });

      logTurnDebug("turn_context_ready", {
        answerToUser: "",
        conversation,
        newCheckpointId: "",
        retrievedChunks: retrieval.chunksSelected,
        session,
        turn: session.turn
      });

      ui.setStatus("Verification d'Ollama...");
      await checkOllamaModels({
        baseUrl: config.ollamaBaseUrl,
        models: getRequiredModels({
          arbiterAgents,
          config
        }),
        signal
      });
      throwIfAborted(signal);

      const stats = await runDebate({
        arbiterAgents,
        config,
        referenceContext: turnContext,
        retrieveReferenceContext: async (query) => {
          throwIfAborted(signal);
          const nextRetrieval = await buildCombinedRetrievalContext({
            config,
            excludeConversationId: session.conversationId,
            includeConversationHistory,
            dataDirectory: config.dataDirectory,
            layers: retrievalLayers,
            model: config.models.slave,
            modelOptions: config.ollamaOptions.slave,
            retrievalBudget,
            query
          });

          return buildTurnContext({
            conversation,
            retrievedChunks: nextRetrieval,
            turn: session.turn
          });
        },
        session,
        signal,
        slaveAgents,
        ui
      });

      const retrievalSummary = retrieval.chunksSelected > 0
        ? `, ${retrieval.chunksSelected} chunks documentaires`
        : "";
      const retrievalWarnings = retrieval.errorCount > 0
        ? `, ${retrieval.errorCount} avertissements retrieval`
        : "";

      ui.setStatus(
        `Debat termine. ${stats.agentResponseCount} reponses agents, ${stats.arbitrationCount} arbitrages${retrievalSummary}${retrievalWarnings}.`
      );
      await ui.flushPersistence();
      await ui.setConversationStatus("complete");

      const updatedConversation = await conversationStore.getConversation(session.conversationId);

      logTurnDebug("turn_completed", {
        answerToUser: getLatestAnswerToUser(updatedConversation),
        conversation: updatedConversation,
        newCheckpointId: getLatestCheckpointId(updatedConversation),
        retrievedChunks: retrieval.chunksSelected,
        session,
        turn: session.turn
      });

      runManager.emit(runId, "run_done", {
        conversation: updatedConversation,
        stats
      });
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }

      await ui.flushPersistence();
      await ui.setConversationStatus("error");
      throw error;
    }
  }

  function handleRunEvents({ lastEventId, request, response, runId }) {
    response.writeHead(200, {
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "Content-Type": "text/event-stream",
      "X-Accel-Buffering": "no"
    });
    response.flushHeaders?.();

    const attached = runManager.attachClient(runId, response, lastEventId);

    if (!attached) {
      response.write("event: run_error\n");
      response.write(`data: ${JSON.stringify({
        id: "0",
        type: "run_error",
        runId,
        data: {
          message: "Run introuvable."
        },
        createdAt: new Date().toISOString()
      })}\n\n`);
      response.end();
      return;
    }

    request.on("close", () => {
      runManager.detachClient(runId, response);
    });
  }

  function handleRunCancel({ response, runId }) {
    const cancelled = runManager.cancelRun(runId);

    sendJson(response, cancelled ? 200 : 404, {
      cancelled
    });
  }

  function emitRetrievalTurns({ retrieval, ui }) {
    if (
      !retrieval.layerResults.length ||
      !ui ||
      typeof ui.addRetrievalTurn !== "function"
    ) {
      return;
    }

    retrieval.layerResults.forEach(({ layer, result }, index) => {
      ui.addRetrievalTurn({
        index: index + 1,
        layer,
        result,
        total: retrieval.layerResults.length
      });
    });
  }

  function broadcastDevEvent(event) {
    for (const client of devClients) {
      sendToClient(client, event);
    }
  }

  return server;
}

function attachRunIdToPreparedTurn(prepared, runId) {
  if (prepared?.turn) {
    prepared.turn.runId = runId;
  }
  if (prepared?.session?.turn) {
    prepared.session.runId = runId;
    prepared.session.turn.runId = runId;
  }
}

function buildTurnRetrievalQuery(turn) {
  return normalizeInitialRequest({
    fallback: "",
    value: turn?.currentTask || turn?.rawUserMessage
  });
}

function logTurnDebug(label, {
  answerToUser,
  conversation,
  newCheckpointId,
  retrievedChunks,
  session,
  turn
}) {
  debugLog(`[context] ${label}`, {
    agentResponsesLength: Array.isArray(turn?.agentResponses)
      ? turn.agentResponses.length
      : 0,
    answerLength: getTextLength(answerToUser),
    conversationId: conversation?.id || session?.conversationId || "",
    conversationTurnIndex: turn?.conversationTurnIndex || 0,
    currentTaskLength: getTextLength(turn?.currentTask),
    initialRequestLength: getTextLength(conversation?.initialRequest || session?.initialRequest),
    latestCheckpointId: turn?.latestCheckpointId || "",
    newCheckpointId: newCheckpointId || "",
    rawUserMessageLength: getTextLength(turn?.rawUserMessage),
    retrievedChunks
  });
}

function getLatestAnswerToUser(conversation) {
  const messages = Array.isArray(conversation?.messages)
    ? conversation.messages
    : Array.isArray(conversation?.turns)
      ? conversation.turns
      : [];

  return [...messages]
    .reverse()
    .find((message) => message.kind === "answer")?.content || "";
}

function getLatestCheckpointId(conversation) {
  const checkpoints = Array.isArray(conversation?.checkpoints)
    ? conversation.checkpoints
    : [];

  return checkpoints.at(-1)?.id || "";
}

function getTextLength(value) {
  const text = typeof value === "string" ? value.trim() : "";
  return text.length;
}

function createRetrievalBudget({
  arbiterAgents,
  config,
  conversation,
  session,
  slaveAgents
}) {
  const turn = session.turn || {};
  const fallbackAgent = slaveAgents[0] || {
    name: "Agent",
    persona: "Agent"
  };
  const fallbackArbiter = arbiterAgents[0] || {
    name: "Arbitre",
    persona: "Arbitre"
  };
  const initialRequest = session.rootInitialRequest ||
    conversation?.initialRequest ||
    session.initialRequest ||
    "";
  const previousState = turn.latestCheckpoint?.content || "Aucun checkpoint precedent.";
  const promptTemplates = [
    buildSlaveDebatePrompt({
      agent: fallbackAgent,
      currentTask: turn.currentTask || turn.rawUserMessage || "",
      initialRequest,
      previousState,
      recentResponses: [],
      referenceContext: "",
      turn
    })
  ];

  if (arbiterAgents.length > 0) {
    promptTemplates.push(
      buildArbiterPrompt({
        arbiter: fallbackArbiter,
        initialRequest,
        previousState,
        recentResponses: [],
        referenceContext: "",
        turn
      })
    );
  }

  return estimateContextBudget({
    checkpoint: previousState,
    history: formatBudgetHistory(turn.recentMessages),
    model: config.models.slave,
    modelOptions: config.ollamaOptions.slave,
    promptTemplates,
    systemPrompts: [
      ...slaveAgents.map((agent) => agent.systemPrompt || ""),
      ...arbiterAgents.map((agent) => agent.systemPrompt || "")
    ],
    userMessage: [
      initialRequest,
      turn.rawUserMessage || "",
      turn.currentTask || ""
    ].join("\n\n")
  });
}

function formatBudgetHistory(messages) {
  if (!Array.isArray(messages)) {
    return "";
  }

  return messages
    .map((message) => [
      message.role || message.kind || "message",
      message.content || ""
    ].join(": "))
    .join("\n\n");
}

function summarizeRetrievalBudget(budget = {}) {
  return {
    availableTokens: budget.availableTokens || 0,
    maxContextTokens: budget.maxContextTokens || 0,
    maxRetrievalCharacters: budget.maxRetrievalCharacters || 0,
    maxRetrievalTokens: budget.maxRetrievalTokens || 0,
    modelSizeClass: budget.modelSizeClass || "unknown",
    reservedResponseTokens: budget.reservedResponseTokens || 0,
    safetyMarginTokens: budget.safetyMarginTokens || 0,
    usedPromptTokens: budget.usedPromptTokens || 0
  };
}

async function buildCombinedRetrievalContext({
  config,
  dataDirectory,
  excludeConversationId,
  includeConversationHistory = true,
  layers,
  model,
  modelOptions,
  retrievalBudget,
  query
}) {
  const userLayerResults = await Promise.all(
    layers.map((layer) =>
      buildPlannedLayerRetrieval({
        dataDirectory,
        layer,
        model,
        modelOptions,
        query,
        retrievalBudget
      })
    )
  );
  const results = [...userLayerResults];
  const conversationLayerResult = includeConversationHistory
    ? await buildPlannedConversationLayerResult({
        config,
        dataDirectory,
        excludeConversationId,
        model,
        modelOptions,
        query,
        retrievalBudget
      })
    : null;

  if (conversationLayerResult) {
    results.unshift(conversationLayerResult);
  }

  const contexts = [];
  const userFailures = [];
  const userWarnings = [];
  let chunksSelected = 0;
  let chunksCandidates = 0;
  let chunksIndexed = 0;
  let chunksInjected = 0;
  let chunksDroppedByBudget = 0;
  let totalInjectedCharacters = 0;
  let errorCount = 0;
  let userChunksIndexed = 0;

  for (const { layer, result } of results) {
    const stats = result.stats || {};
    const warnings = getRetrievalWarnings(stats);

    chunksSelected += stats.chunksSelected || 0;
    chunksCandidates += stats.chunksCandidates || 0;
    chunksIndexed += stats.chunksIndexed || 0;
    chunksInjected += stats.chunksInjected || stats.chunksSelected || 0;
    chunksDroppedByBudget += stats.chunksDroppedByBudget || 0;
    totalInjectedCharacters += stats.totalInjectedCharacters || 0;
    errorCount += warnings.length;

    if (result.context) {
      contexts.push(`# ${layer.name}\n\n${result.context}`);
    }
  }

  for (const { layer, result } of userLayerResults) {
    const stats = result.stats || {};
    const layerChunksIndexed = stats.chunksIndexed || 0;
    const warnings = getRetrievalWarnings(stats);

    userChunksIndexed += layerChunksIndexed;
    userWarnings.push(
      ...warnings.map((warning) => ({
        ...warning,
        layerId: layer.id,
        layerName: layer.name
      }))
    );

    if (layerChunksIndexed === 0) {
      userFailures.push({
        layerId: layer.id,
        layerName: layer.name,
        warnings
      });
    }
  }

  const diagnostics = summarizeCombinedRetrieval({
    results,
    retrievalBudget
  });

  return {
    chunksCandidates,
    chunksDroppedByBudget,
    chunksInjected,
    chunksSelected,
    chunksIndexed,
    diagnostics,
    errorCount,
    context: contexts.join("\n\n"),
    layerResults: results,
    plan: diagnostics.plan,
    totalInjectedCharacters,
    userFailures,
    userChunksIndexed,
    userRetrievalLayerCount: userLayerResults.length,
    userWarnings
  };
}

function getRetrievalBlocker(retrieval) {
  const failures = Array.isArray(retrieval.userFailures)
    ? retrieval.userFailures
    : [];

  if (!retrieval.userRetrievalLayerCount || failures.length === 0) {
    return null;
  }

  const warnings = failures.flatMap((failure) =>
    failure.warnings.map((warning) => ({
      ...warning,
      layerId: failure.layerId,
      layerName: failure.layerName
    }))
  );
  const warningSummary = summarizeRetrievalWarnings(warnings);
  const failedLayers = failures
    .map((failure) => normalizeInitialRequest({
      fallback: "retriever utilisateur",
      value: failure.layerName
    }))
    .join(", ");
  const message = [
    `Debat bloque : aucun chunk n'a ete indexe par ${failedLayers}.`,
    warningSummary ? `Avertissements : ${warningSummary}.` : ""
  ].filter(Boolean).join(" ");

  return {
    message,
    warnings
  };
}

async function buildPlannedLayerRetrieval({
  dataDirectory,
  excludeRelativePaths = [],
  layer,
  model,
  modelOptions,
  query,
  retrievalBudget
}) {
  const probePlan = createProbeRetrievalPlan({
    budget: retrievalBudget,
    layerConfig: layer.config,
    model,
    modelOptions
  });
  const probe = await buildRetrievalContext({
    analyzeOnly: true,
    dataDirectory,
    excludeRelativePaths,
    layer,
    query,
    retrievalPlan: probePlan
  });
  const retrievalPlan = planRetrievalQuery({
    budget: retrievalBudget,
    candidateDiagnostics: probe.diagnostics || probe.stats?.retrievalDiagnostics,
    layerConfig: layer.config,
    model,
    modelOptions,
    query
  });
  const result = await buildRetrievalContext({
    dataDirectory,
    excludeRelativePaths,
    layer,
    query,
    retrievalPlan
  });

  debugLog("[retrieval] planned layer", {
    diagnostics: summarizeLayerDiagnosticsForLog(result.diagnostics),
    layerId: layer.id,
    layerName: layer.name,
    plan: retrievalPlan
  });

  return {
    layer,
    result
  };
}

async function buildPlannedConversationLayerResult({
  config,
  dataDirectory,
  excludeConversationId,
  model,
  modelOptions,
  query,
  retrievalBudget
}) {
  if (!config.conversationHistory || config.conversationHistory.enabled === false) {
    return null;
  }

  const layerConfig = config.conversationHistory;
  const probePlan = createProbeRetrievalPlan({
    budget: retrievalBudget,
    layerConfig,
    model,
    modelOptions
  });
  const probe = await buildConversationRetrievalContext({
    analyzeOnly: true,
    conversationDirectory: config.conversationDirectory,
    dataDirectory,
    excludeConversationId,
    options: layerConfig,
    query,
    retrievalPlan: probePlan
  });
  const retrievalPlan = planRetrievalQuery({
    budget: retrievalBudget,
    candidateDiagnostics: probe.result?.diagnostics || probe.result?.stats?.retrievalDiagnostics,
    layerConfig,
    model,
    modelOptions,
    query
  });
  const result = await buildConversationRetrievalContext({
    conversationDirectory: config.conversationDirectory,
    dataDirectory,
    excludeConversationId,
    options: layerConfig,
    query,
    retrievalPlan
  });
  const stats = result.result.stats || {};
  const hasSignal =
    stats.filesIndexed > 0 ||
    stats.chunksIndexed > 0 ||
    stats.chunksSelected > 0 ||
    (Array.isArray(stats.errors) && stats.errors.length > 0);

  debugLog("[retrieval] planned conversation history", {
    diagnostics: summarizeLayerDiagnosticsForLog(result.result.diagnostics),
    plan: retrievalPlan
  });

  return hasSignal ? result : null;
}

function summarizeCombinedRetrieval({ results, retrievalBudget }) {
  const layers = results.map(({ layer, result }) => {
    const stats = result.stats || {};
    const diagnostics = result.diagnostics || stats.retrievalDiagnostics || {};
    const plan = result.retrievalPlan || stats.retrievalPlan || {};

    return {
      candidateTopK: plan.candidateTopK || stats.candidateTopK || 0,
      chunksCandidates: diagnostics.candidateCount || stats.chunksCandidates || 0,
      chunksInjected: diagnostics.chunksInjected || stats.chunksInjected || 0,
      filesCovered: diagnostics.injectedFilesCovered || stats.filesCovered || 0,
      finalTopK: plan.finalTopK || stats.finalTopK || 0,
      layerId: layer.id,
      layerName: layer.name,
      maxRetrievalTokens: plan.maxRetrievalTokens || stats.maxRetrievalTokens || 0,
      sourcesInjected: diagnostics.sourcesInjected || stats.sourcesInjected || [],
      strategy: plan.strategy || stats.strategy || "focused",
      topFiles: diagnostics.topFiles || []
    };
  });
  const sources = layers.flatMap((layer) =>
    layer.sourcesInjected.map((source) => ({
      ...source,
      layerId: layer.layerId,
      layerName: layer.layerName
    }))
  );
  const fileDistribution = {};

  for (const source of sources) {
    const key = `${source.layerName}: ${source.path}`;
    fileDistribution[key] = (fileDistribution[key] || 0) + 1;
  }

  const strategies = [...new Set(layers.map((layer) => layer.strategy).filter(Boolean))];
  const strategy = strategies.length === 1 ? strategies[0] : strategies.length ? "mixed" : "none";
  const plan = {
    candidateTopK: layers.reduce((total, layer) => total + layer.candidateTopK, 0),
    finalTopK: layers.reduce((total, layer) => total + layer.finalTopK, 0),
    maxRetrievalTokens: retrievalBudget?.maxRetrievalTokens || 0,
    strategy
  };

  return {
    budget: summarizeRetrievalBudget(retrievalBudget),
    chunksCandidates: layers.reduce((total, layer) => total + layer.chunksCandidates, 0),
    chunksInjected: layers.reduce((total, layer) => total + layer.chunksInjected, 0),
    fileDistribution,
    filesCovered: Object.keys(fileDistribution).length,
    layers,
    plan,
    sourcesInjected: sources,
    strategy,
    topFiles: Object.entries(fileDistribution)
      .map(([pathName, count]) => ({
        count,
        path: pathName
      }))
      .sort((left, right) => right.count - left.count || compareStrings(left.path, right.path))
      .slice(0, 8)
  };
}

function summarizeLayerDiagnosticsForLog(diagnostics = {}) {
  return {
    candidateCount: diagnostics.candidateCount || 0,
    chunksInjected: diagnostics.chunksInjected || 0,
    filesCovered: diagnostics.injectedFilesCovered || diagnostics.filesCovered || 0,
    scoreMax: diagnostics.scoreMax || 0,
    scoreMean: diagnostics.scoreMean || 0,
    topScoreGap: diagnostics.topScoreGap || 0
  };
}

function summarizeRetrievalWarnings(warnings) {
  const labels = [];
  const seen = new Set();

  for (const warning of warnings) {
    const layerName = normalizeInitialRequest({
      fallback: "",
      value: warning.layerName
    });
    const label = normalizeInitialRequest({
      fallback: "Avertissement retrieval",
      value: warning.label
    });
    const key = `${layerName}\0${label}`;

    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    labels.push(layerName ? `${layerName}: ${label}` : label);
  }

  return labels.slice(0, 5).join(", ");
}

function getRetrievalWarnings(stats) {
  if (Array.isArray(stats?.warnings) && stats.warnings.length) {
    return stats.warnings
      .filter((warning) => warning && typeof warning === "object")
      .map((warning) => ({
        label: normalizeInitialRequest({
          fallback: "Avertissement retrieval",
          value: warning.label
        }),
        message: normalizeInitialRequest({
          fallback: "",
          value: warning.message
        }),
        target: normalizeInitialRequest({
          fallback: "",
          value: warning.target
        }),
        type: normalizeInitialRequest({
          fallback: "retrieval_warning",
          value: warning.type
        })
      }));
  }

  if (Array.isArray(stats?.errors)) {
    return stats.errors
      .filter((error) => typeof error === "string" && error.trim())
      .map((error) => ({
        label: "Avertissement retrieval",
        message: error.trim(),
        target: "",
        type: "retrieval_warning"
      }));
  }

  return [];
}

async function serveStatic({ publicDir, requestUrl, response }) {
  const pathname = requestUrl.pathname === "/" ? "/index.html" : requestUrl.pathname;
  const normalizedPathname = path.normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, "");
  const filePath = path.join(publicDir, normalizedPathname);
  const resolvedPublicDir = path.resolve(publicDir);
  const resolvedFilePath = path.resolve(filePath);

  if (!resolvedFilePath.startsWith(resolvedPublicDir)) {
    sendJson(response, 403, {
      error: "Chemin interdit."
    });
    return;
  }

  try {
    const content = await fs.readFile(resolvedFilePath);
    const contentType = STATIC_TYPES[path.extname(resolvedFilePath)] || "application/octet-stream";

    response.writeHead(200, {
      "Content-Type": contentType
    });
    response.end(content);
  } catch (error) {
    if (error.code === "ENOENT") {
      sendJson(response, 404, {
        error: "Fichier introuvable."
      });
      return;
    }

    throw error;
  }
}

function parseRunEventsRoute(requestUrl) {
  const pathParts = splitPath(requestUrl);

  if (
    pathParts.length === 4 &&
    pathParts[0] === "api" &&
    pathParts[1] === "runs" &&
    pathParts[3] === "events"
  ) {
    return {
      runId: pathParts[2]
    };
  }

  return null;
}

function parseRunCancelRoute(requestUrl) {
  const pathParts = splitPath(requestUrl);

  if (
    pathParts.length === 4 &&
    pathParts[0] === "api" &&
    pathParts[1] === "runs" &&
    pathParts[3] === "cancel"
  ) {
    return {
      runId: pathParts[2]
    };
  }

  return null;
}

function parseConversationMessageRoute(requestUrl) {
  const pathParts = splitPath(requestUrl);

  if (
    pathParts.length === 4 &&
    pathParts[0] === "api" &&
    pathParts[1] === "conversations" &&
    pathParts[3] === "messages"
  ) {
    return {
      conversationId: pathParts[2]
    };
  }

  return null;
}

function splitPath(requestUrl) {
  return requestUrl.pathname
    .split("/")
    .filter(Boolean)
    .map((part) => decodeURIComponent(part));
}

function shouldPersistRunUserMessage(conversation, userMessage) {
  const hasUserMessage = conversation.messages.some(
    (message) => message.role === "user" || message.kind === "user"
  );
  const normalizedInitialRequest = normalizeInitialRequest({
    fallback: "",
    value: conversation.initialRequest
  });
  const normalizedUserMessage = normalizeInitialRequest({
    fallback: "",
    value: userMessage
  });

  return hasUserMessage || normalizedInitialRequest !== normalizedUserMessage;
}

function compareStrings(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function createUserMessageId() {
  return `user-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

function toConversationUiMetadata(conversation) {
  return {
    ...conversation.summary,
    checkpoints: conversation.checkpoints,
    initialRequest: conversation.initialRequest
  };
}

function getPublicRun(run) {
  return {
    id: run.id,
    conversationId: run.conversationId,
    status: run.status,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt
  };
}

function throwIfAborted(signal) {
  if (!signal?.aborted) {
    return;
  }

  const error = new Error("Run annulé.");
  error.name = "AbortError";
  throw error;
}

function getPublicConfig(config) {
  return {
    defaultLayers: createDefaultLayers({
      arbiterCount: config.sessionDefaults.arbiterCount,
      slaveCount: config.sessionDefaults.slaveCount
    }),
    limits: config.limits,
    models: config.models,
    sessionDefaults: config.sessionDefaults
  };
}

function normalizeSession({ config, input }) {
  return {
    agentRoundsPerArbitration: clampInteger({
      fallback: config.sessionDefaults.agentRoundsPerArbitration,
      max: config.limits.maxRoundsPerArbitration,
      min: config.limits.minRoundsPerArbitration,
      value: input.agentRoundsPerArbitration
    }),
    initialRequest: normalizeInitialRequest({
      fallback: config.sessionDefaults.initialRequest,
      value: input.initialRequest
    }),
    maxArbitrations: clampInteger({
      fallback: config.sessionDefaults.maxArbitrations,
      max: config.limits.maxArbitrations,
      min: config.limits.minArbitrations,
      value: input.maxArbitrations
    })
  };
}

function normalizeInitialRequest({ fallback, value }) {
  if (typeof value !== "string") {
    return fallback;
  }

  const trimmed = value.trim();

  return trimmed || fallback;
}

function validateRuntime({ arbiterAgents, slaveAgents }) {
  if (slaveAgents.length === 0) {
    throw new TypeError(
      "Ajoute au moins un bot actif dans un layer chatbots de fonction Debat."
    );
  }
}

function getRequiredModels({ arbiterAgents, config }) {
  const models = [config.models.slave];

  if (arbiterAgents.length > 0) {
    models.push(config.models.arbiter);
  }

  return [...new Set(models.filter(Boolean))];
}

function clampInteger({ fallback, max, min, value }) {
  const number = Number(value);

  if (!Number.isInteger(number)) {
    return fallback;
  }

  return Math.min(max, Math.max(min, number));
}

async function readJsonBody(request) {
  let body = "";

  for await (const chunk of request) {
    body += chunk;

    if (body.length > 1024 * 1024) {
      throw new Error("Payload trop volumineux.");
    }
  }

  if (!body.trim()) {
    return {};
  }

  return JSON.parse(body);
}

function getErrorStatus(error) {
  if (error && error.code === "ENOENT") {
    return 404;
  }

  if (error instanceof SyntaxError || error instanceof TypeError) {
    return 400;
  }

  return 500;
}

function sendJson(response, statusCode, payload) {
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8"
  });
  response.end(JSON.stringify(payload));
}

function sendToClient(client, event) {
  client.write(`data: ${JSON.stringify(event)}\n\n`);
}

module.exports = {
  createWebServer
};
