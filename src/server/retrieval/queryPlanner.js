const {
  APPROX_CHARS_PER_TOKEN,
  classifyModelSize
} = require("./contextBudgeter");

const STRATEGIES = new Set(["pinpoint", "focused", "coverage", "map_reduce"]);
const DEFAULT_CHUNK_SIZE = 1200;
const DEFAULT_CHUNK_OVERLAP = 200;
const DEFAULT_TOP_K = 5;

function createProbeRetrievalPlan({
  budget = {},
  layerConfig = {},
  model = "",
  modelOptions = {}
} = {}) {
  const normalized = normalizeLayerConfig(layerConfig);
  const modelSizeClass = getModelSizeClass({ budget, model, modelOptions });
  const chunkSize = normalizeChunkSize(normalized.chunkSize, modelSizeClass);
  const finalTopK = clampInteger(
    normalized.finalTopK || normalized.topK,
    DEFAULT_TOP_K,
    1,
    getMaxFinalTopK(modelSizeClass)
  );

  return {
    allowMapReduce: false,
    candidateTopK: clampInteger(
      normalized.candidateTopK,
      Math.max(finalTopK * 3, 12),
      finalTopK,
      80
    ),
    chunkSize,
    compression: getCompressionMode(modelSizeClass),
    enabled: true,
    finalTopK: 0,
    maxChunksPerFile: finalTopK,
    maxRetrievalTokens: 0,
    maxTotalCharacters: 0,
    modelSizeClass,
    overlap: normalizeOverlap(normalized.chunkOverlap, chunkSize),
    querySpecificity: null,
    reason: "Probe leger pour mesurer les scores, la dispersion et la couverture des fichiers.",
    requireSourceDiversity: false,
    strategy: "focused",
    uncertainty: 1
  };
}

function planRetrievalQuery({
  budget = {},
  candidateDiagnostics = {},
  layerConfig = {},
  model = "",
  modelOptions = {},
  query = ""
} = {}) {
  const normalized = normalizeLayerConfig(layerConfig);
  const modelSizeClass = getModelSizeClass({ budget, model, modelOptions });
  const metrics = normalizeDiagnostics(candidateDiagnostics);
  const maxRetrievalTokens = normalizeNonNegativeInteger(
    normalized.maxRetrievalTokens,
    normalizeNonNegativeInteger(budget.maxRetrievalTokens, getFallbackRetrievalBudget(modelSizeClass))
  );
  const chunkSize = normalizeChunkSize(normalized.chunkSize, modelSizeClass);
  const overlap = normalizeOverlap(normalized.chunkOverlap, chunkSize);
  const availableByBudget = estimateChunkCapacity({
    chunkSize,
    maxRetrievalTokens
  });
  const configuredFinalTopK = clampInteger(
    normalized.finalTopK || normalized.topK,
    DEFAULT_TOP_K,
    1,
    getMaxFinalTopK(modelSizeClass)
  );
  const initialFinalTopK = Math.max(0, Math.min(configuredFinalTopK, availableByBudget));
  const specificity = estimateQuerySpecificity(metrics);
  const uncertainty = estimateUncertainty(metrics, specificity);
  const plannedStrategy = chooseStrategy({
    finalTopK: initialFinalTopK,
    metrics,
    specificity,
    uncertainty
  });
  const mapReduceRecommended = isMapReduceRecommended({
    finalTopK: initialFinalTopK,
    maxRetrievalTokens,
    metrics,
    strategy: plannedStrategy
  });
  const strategy = plannedStrategy === "map_reduce" ? "coverage" : plannedStrategy;
  const finalTopK = deriveFinalTopK({
    configuredFinalTopK,
    initialFinalTopK,
    metrics,
    modelSizeClass,
    strategy
  });
  const candidateTopK = deriveCandidateTopK({
    finalTopK,
    layerConfig: normalized,
    metrics,
    strategy
  });
  const maxChunksPerFile = deriveMaxChunksPerFile({
    finalTopK,
    layerConfig: normalized,
    strategy
  });

  return {
    allowMapReduce: false,
    candidateTopK,
    chunkSize,
    compression: getCompressionMode(modelSizeClass),
    enabled: maxRetrievalTokens > 0 && Boolean(String(query || "").trim()),
    finalTopK,
    mapReduceRecommended,
    maxChunksPerFile,
    maxRetrievalTokens,
    maxTotalCharacters: maxRetrievalTokens * APPROX_CHARS_PER_TOKEN,
    modelSizeClass,
    overlap,
    querySpecificity: roundMetric(specificity),
    reason: buildPlanReason({
      finalTopK,
      mapReduceRecommended,
      maxRetrievalTokens,
      metrics,
      strategy
    }),
    requireSourceDiversity: strategy === "coverage" || strategy === "focused",
    strategy,
    uncertainty: roundMetric(uncertainty)
  };
}

function chooseStrategy({ finalTopK, metrics, specificity, uncertainty }) {
  if (!metrics.candidateCount || finalTopK === 0) {
    return "focused";
  }

  if (
    metrics.candidateCount >= 24 &&
    metrics.filesCovered >= 10 &&
    metrics.effectiveFileCount >= 7 &&
    metrics.topScoreGapRatio < 0.1 &&
    uncertainty >= 0.68
  ) {
    return "map_reduce";
  }

  if (
    metrics.scoreMax >= 0.18 &&
    (
      metrics.dominantFileRatio >= 0.55 ||
      metrics.topScoreGapRatio >= 0.2
    )
  ) {
    return "pinpoint";
  }

  if (
    metrics.filesCovered <= 5 ||
    metrics.topTwoFileRatio >= 0.5 ||
    metrics.effectiveFileCount <= 4.5
  ) {
    return "focused";
  }

  if (
    metrics.filesCovered >= 6 &&
    metrics.effectiveFileCount >= 4.5 &&
    metrics.topThreeFileRatio < 0.72 &&
    (
      metrics.topScoreGapRatio < 0.12 ||
      uncertainty >= 0.66
    )
  ) {
    return "coverage";
  }

  return uncertainty >= 0.62 ? "coverage" : "focused";
}

function estimateQuerySpecificity(metrics) {
  if (!metrics.candidateCount || metrics.scoreMax <= 0) {
    return 0;
  }

  const scoreStrength = clamp01(metrics.scoreMax / 0.45);
  const gapStrength = clamp01(metrics.topScoreGapRatio / 0.35);
  const concentrationStrength = clamp01(metrics.dominantFileRatio);
  const pairConcentrationStrength = clamp01(metrics.topTwoFileRatio);
  const fileSpreadPenalty = clamp01((metrics.filesCovered - 1) / 8);
  const dispersionPenalty = clamp01(metrics.scoreStdDev / Math.max(metrics.scoreMean, 0.01));

  return clamp01(
    (scoreStrength * 0.32) +
      (gapStrength * 0.24) +
      (concentrationStrength * 0.18) +
      (pairConcentrationStrength * 0.12) +
      ((1 - fileSpreadPenalty) * 0.09) +
      ((1 - dispersionPenalty) * 0.05)
  );
}

function estimateUncertainty(metrics, specificity) {
  if (!metrics.candidateCount) {
    return 1;
  }

  const weakScore = 1 - clamp01(metrics.scoreMax / 0.35);
  const flatScores = 1 - clamp01(metrics.topScoreGapRatio / 0.25);
  const broadFiles = clamp01((metrics.filesCovered - 2) / 8);
  const lowSpecificity = 1 - specificity;

  return clamp01(
    (weakScore * 0.28) +
      (flatScores * 0.28) +
      (broadFiles * 0.18) +
      (lowSpecificity * 0.26)
  );
}

function isMapReduceRecommended({ finalTopK, maxRetrievalTokens, metrics, strategy }) {
  if (strategy === "map_reduce") {
    return true;
  }

  if (!metrics.candidateCount || finalTopK === 0) {
    return false;
  }

  return (
    metrics.filesCovered >= 10 &&
    metrics.candidateCount >= finalTopK * 4 &&
    metrics.estimatedCandidateTokens > Math.max(maxRetrievalTokens * 2, 1)
  );
}

function deriveCandidateTopK({ finalTopK, layerConfig, metrics, strategy }) {
  if (finalTopK <= 0) {
    return clampInteger(layerConfig.candidateTopK, 12, 1, 80);
  }

  const multiplier = strategy === "coverage"
    ? 5
    : strategy === "focused"
      ? 4
      : 3;
  const floor = strategy === "coverage" ? 18 : 10;
  const fallback = Math.max(finalTopK * multiplier, floor);
  const boosted = metrics.filesCovered >= 6
    ? Math.max(fallback, metrics.filesCovered * 2)
    : fallback;

  return clampInteger(layerConfig.candidateTopK, boosted, finalTopK, 80);
}

function deriveFinalTopK({
  configuredFinalTopK,
  initialFinalTopK,
  metrics,
  modelSizeClass,
  strategy
}) {
  if (initialFinalTopK <= 0) {
    return 0;
  }

  if (strategy === "pinpoint") {
    const cap = metrics.dominantFileRatio >= 0.55 || metrics.topScoreGapRatio >= 0.28
      ? 2
      : 3;

    return Math.max(1, Math.min(initialFinalTopK, cap));
  }

  if (strategy === "focused") {
    const modelCap = modelSizeClass === "4b" ? 3 : 4;
    const concentrationCap = metrics.topTwoFileRatio >= 0.65 || metrics.effectiveFileCount <= 3
      ? 3
      : modelCap;

    return Math.max(1, Math.min(initialFinalTopK, concentrationCap, configuredFinalTopK));
  }

  const coverageCap = modelSizeClass === "4b" ? 5 : configuredFinalTopK;

  return Math.max(1, Math.min(initialFinalTopK, coverageCap));
}

function deriveMaxChunksPerFile({ finalTopK, layerConfig, strategy }) {
  const configured = Number(layerConfig.maxChunksPerFile);

  if (Number.isInteger(configured) && configured >= 1) {
    return Math.min(configured, Math.max(finalTopK, 1));
  }

  if (strategy === "coverage") {
    return Math.max(1, Math.min(2, Math.ceil(finalTopK / 4)));
  }

  if (strategy === "focused") {
    return Math.max(1, Math.min(3, Math.ceil(finalTopK / 2)));
  }

  return Math.max(1, finalTopK);
}

function estimateChunkCapacity({ chunkSize, maxRetrievalTokens }) {
  if (maxRetrievalTokens <= 0) {
    return 0;
  }

  const approximateChunkTokens = Math.max(80, Math.ceil(chunkSize / APPROX_CHARS_PER_TOKEN));

  return Math.max(1, Math.floor(maxRetrievalTokens / approximateChunkTokens));
}

function normalizeDiagnostics(diagnostics) {
  const candidateCount = normalizeNonNegativeInteger(diagnostics.candidateCount, 0);
  const scoreMax = normalizeNumber(diagnostics.scoreMax, 0);
  const scoreMean = normalizeNumber(diagnostics.scoreMean, 0);
  const topScoreGap = normalizeNumber(diagnostics.topScoreGap, 0);
  const filesCovered = normalizeNonNegativeInteger(diagnostics.filesCovered, 0);
  const fileDistribution = diagnostics.fileDistribution &&
    typeof diagnostics.fileDistribution === "object"
    ? diagnostics.fileDistribution
    : {};
  const fileCounts = Object.values(fileDistribution)
    .map((value) => normalizeNonNegativeInteger(value, 0))
    .filter((value) => value > 0)
    .sort((left, right) => right - left);
  const dominantFileCount = fileCounts[0] || 0;
  const topTwoFileCount = fileCounts.slice(0, 2)
    .reduce((total, value) => total + value, 0);
  const topThreeFileCount = fileCounts.slice(0, 3)
    .reduce((total, value) => total + value, 0);
  const effectiveFileCount = estimateEffectiveFileCount(fileCounts);

  return {
    candidateCount,
    dominantFileRatio: candidateCount > 0 ? dominantFileCount / candidateCount : 0,
    effectiveFileCount,
    estimatedCandidateTokens: normalizeNonNegativeInteger(
      diagnostics.estimatedCandidateTokens,
      0
    ),
    fileDistribution,
    filesCovered,
    scoreMax,
    scoreMean,
    scoreStdDev: normalizeNumber(diagnostics.scoreStdDev, 0),
    topThreeFileRatio: candidateCount > 0 ? topThreeFileCount / candidateCount : 0,
    topTwoFileRatio: candidateCount > 0 ? topTwoFileCount / candidateCount : 0,
    topScoreGap,
    topScoreGapRatio: scoreMax > 0 ? topScoreGap / scoreMax : 0
  };
}

function estimateEffectiveFileCount(fileCounts) {
  const total = fileCounts.reduce((sum, value) => sum + value, 0);

  if (total <= 0) {
    return 0;
  }

  const concentration = fileCounts.reduce((sum, value) => {
    const share = value / total;
    return sum + (share * share);
  }, 0);

  return concentration > 0 ? 1 / concentration : 0;
}

function buildPlanReason({
  finalTopK,
  mapReduceRecommended,
  maxRetrievalTokens,
  metrics,
  strategy
}) {
  if (!metrics.candidateCount) {
    return "Aucun candidat mesurable dans le probe; retrieval final conserve mais n'injectera rien sans score positif.";
  }

  const parts = [
    `strategie ${strategy} choisie via scores et dispersion`,
    `${metrics.candidateCount} candidats mesures`,
    `${metrics.filesCovered} fichier(s) couverts`,
    `budget ${maxRetrievalTokens} tokens`,
    `finalTopK ${finalTopK}`
  ];

  if (mapReduceRecommended) {
    parts.push("map_reduce serait preferable mais le fallback coverage est utilise car la synthese intermediaire n'est pas encore implementee");
  }

  return `${parts.join(", ")}.`;
}

function getModelSizeClass({ budget = {}, model = "", modelOptions = {} } = {}) {
  return budget.modelSizeClass ||
    classifyModelSize({
      model,
      maxContextTokens: budget.maxContextTokens || modelOptions.num_ctx
    });
}

function normalizeLayerConfig(config) {
  return config && typeof config === "object" ? config : {};
}

function normalizeChunkSize(value, modelSizeClass) {
  const fallback = modelSizeClass === "4b"
    ? 900
    : modelSizeClass === "8b"
      ? 1100
      : DEFAULT_CHUNK_SIZE;
  const max = modelSizeClass === "4b"
    ? 1000
    : modelSizeClass === "8b"
      ? 1400
      : 2200;

  return clampInteger(value, fallback, 200, max);
}

function normalizeOverlap(value, chunkSize) {
  const fallback = Math.min(DEFAULT_CHUNK_OVERLAP, Math.floor(chunkSize / 5));

  return clampInteger(value, fallback, 0, Math.max(0, chunkSize - 1));
}

function getCompressionMode(modelSizeClass) {
  return modelSizeClass === "4b" || modelSizeClass === "8b"
    ? "budgeted_excerpts"
    : "none";
}

function getMaxFinalTopK(modelSizeClass) {
  if (modelSizeClass === "4b") {
    return 5;
  }
  if (modelSizeClass === "8b") {
    return 8;
  }
  if (modelSizeClass === "14b") {
    return 12;
  }

  return 20;
}

function getFallbackRetrievalBudget(modelSizeClass) {
  if (modelSizeClass === "4b") {
    return 900;
  }
  if (modelSizeClass === "8b") {
    return 1600;
  }
  if (modelSizeClass === "14b") {
    return 2600;
  }

  return 4200;
}

function normalizeNumber(value, fallback) {
  const number = Number(value);

  return Number.isFinite(number) ? number : fallback;
}

function normalizeNonNegativeInteger(value, fallback) {
  const number = Number(value);

  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : fallback;
}

function clampInteger(value, fallback, min, max) {
  const number = Number(value);
  const normalized = Number.isInteger(number) ? number : fallback;

  return Math.min(max, Math.max(min, normalized));
}

function clamp01(value) {
  return Math.max(0, Math.min(1, value));
}

function roundMetric(value) {
  return Number(value.toFixed(3));
}

module.exports = {
  STRATEGIES,
  createProbeRetrievalPlan,
  planRetrievalQuery
};
