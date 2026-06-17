const DEFAULT_CONTEXT_TOKENS = 4096;
const APPROX_CHARS_PER_TOKEN = 4;
const DEFAULT_SAFETY_MARGIN_RATIO = 0.1;
const DEFAULT_EXPECTED_RESPONSE_TOKENS = 900;

function estimateTokensFromText(value) {
  const text = typeof value === "string" ? value.trim() : "";

  if (!text) {
    return 0;
  }

  return Math.ceil(text.length / APPROX_CHARS_PER_TOKEN);
}

function estimateTokensFromList(values) {
  if (!Array.isArray(values)) {
    return 0;
  }

  return values.reduce((total, value) => total + estimateTokensFromText(value), 0);
}

function estimateContextBudget({
  checkpoint = "",
  expectedResponseTokens,
  history = "",
  model = "",
  modelOptions = {},
  promptTemplates = [],
  safetyMarginTokens,
  systemPrompts = [],
  userMessage = ""
} = {}) {
  const maxContextTokens = resolveMaxContextTokens({ model, modelOptions });
  const reservedResponseTokens = normalizePositiveInteger(
    expectedResponseTokens,
    normalizePositiveInteger(modelOptions.num_predict, DEFAULT_EXPECTED_RESPONSE_TOKENS)
  );
  const normalizedSafetyMargin = normalizeNonNegativeInteger(
    safetyMarginTokens,
    Math.ceil(maxContextTokens * DEFAULT_SAFETY_MARGIN_RATIO)
  );
  const components = {
    checkpoint: estimateTokensFromText(checkpoint),
    history: estimateTokensFromText(history),
    promptTemplates: estimateTokensFromList(promptTemplates),
    systemPrompts: estimateTokensFromList(systemPrompts),
    userMessage: estimateTokensFromText(userMessage)
  };
  const usedPromptTokens = Object.values(components)
    .reduce((total, value) => total + value, 0);
  const reservedTokens =
    usedPromptTokens + reservedResponseTokens + normalizedSafetyMargin;
  const availableTokens = Math.max(0, maxContextTokens - reservedTokens);
  const modelSizeClass = classifyModelSize({ model, maxContextTokens });
  const retrievalShareCap = getRetrievalShareCap(modelSizeClass);
  const retrievalClassCap = getRetrievalClassCap(modelSizeClass, maxContextTokens);
  const shareLimitedTokens = Math.floor(maxContextTokens * retrievalShareCap);
  const maxRetrievalTokens = Math.max(
    0,
    Math.min(availableTokens, shareLimitedTokens, retrievalClassCap)
  );

  return {
    availableTokens,
    components,
    maxContextTokens,
    maxRetrievalCharacters: maxRetrievalTokens * APPROX_CHARS_PER_TOKEN,
    maxRetrievalTokens,
    modelSizeClass,
    reservedResponseTokens,
    reservedTokens,
    safetyMarginTokens: normalizedSafetyMargin,
    usedPromptTokens
  };
}

function resolveMaxContextTokens({ model = "", modelOptions = {} } = {}) {
  const configured = normalizePositiveInteger(modelOptions.num_ctx, 0);

  if (configured > 0) {
    return configured;
  }

  const lowerModel = String(model || "").toLowerCase();
  if (/32k|128k|131k|qwen.*coder|long/.test(lowerModel)) {
    return 32768;
  }

  return DEFAULT_CONTEXT_TOKENS;
}

function classifyModelSize({ model = "", maxContextTokens = DEFAULT_CONTEXT_TOKENS } = {}) {
  const parametersInBillions = extractModelParameters(model);

  if (parametersInBillions > 0) {
    if (parametersInBillions <= 4.5) {
      return "4b";
    }
    if (parametersInBillions <= 8.5) {
      return "8b";
    }
    if (parametersInBillions <= 14.5) {
      return "14b";
    }
    return "large";
  }

  if (maxContextTokens <= 4096) {
    return "4b";
  }
  if (maxContextTokens <= 8192) {
    return "8b";
  }
  if (maxContextTokens <= 16384) {
    return "14b";
  }

  return "large";
}

function extractModelParameters(model) {
  const text = String(model || "").toLowerCase();
  const match = text.match(/(?:^|[:\-_])(\d+(?:\.\d+)?)(b|m)(?:$|[^\d])/);

  if (!match) {
    return 0;
  }

  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }

  return match[2] === "m" ? value / 1000 : value;
}

function getRetrievalShareCap(modelSizeClass) {
  if (modelSizeClass === "4b") {
    return 0.32;
  }
  if (modelSizeClass === "8b") {
    return 0.38;
  }
  if (modelSizeClass === "14b") {
    return 0.45;
  }

  return 0.55;
}

function getRetrievalClassCap(modelSizeClass, maxContextTokens) {
  if (modelSizeClass === "4b") {
    return Math.min(1400, Math.floor(maxContextTokens * 0.36));
  }
  if (modelSizeClass === "8b") {
    return Math.min(2400, Math.floor(maxContextTokens * 0.42));
  }
  if (modelSizeClass === "14b") {
    return Math.min(3600, Math.floor(maxContextTokens * 0.48));
  }

  return Math.min(8000, Math.floor(maxContextTokens * 0.6));
}

function normalizePositiveInteger(value, fallback) {
  const number = Number(value);

  return Number.isFinite(number) && number >= 1 ? Math.floor(number) : fallback;
}

function normalizeNonNegativeInteger(value, fallback) {
  const number = Number(value);

  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : fallback;
}

module.exports = {
  APPROX_CHARS_PER_TOKEN,
  classifyModelSize,
  estimateContextBudget,
  estimateTokensFromText,
  resolveMaxContextTokens
};
