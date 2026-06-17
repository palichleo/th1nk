const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const { CONFIG } = require("../src/config");
const { buildRetrievalContext } = require("../src/retrievalLayer");
const {
  estimateContextBudget
} = require("../src/server/retrieval/contextBudgeter");
const {
  createProbeRetrievalPlan,
  planRetrievalQuery
} = require("../src/server/retrieval/queryPlanner");

const PROJECT_ROOT = path.resolve(__dirname, "..");
const FIXTURE_PATH = path.join(PROJECT_ROOT, "benchmarks", "retrieval-fixtures.json");
const DEFAULT_LAYER_CONFIG = {
  chunkOverlap: 120,
  chunkSize: 900,
  directory: PROJECT_ROOT,
  topK: 6
};
const MODEL = CONFIG.models.slave;
const MODEL_OPTIONS = CONFIG.ollamaOptions.slave;
const MIN_AVG_FILE_RECALL = 0.85;
const MIN_AVG_FILE_PRECISION = 0.4;
const MIN_AVG_FILE_F1 = 0.55;
const MAX_ZERO_RECALL_CASES = 0;
const LOW_PRECISION_THRESHOLD = 0.25;
const MAX_LOW_PRECISION_CASES = 2;

async function main() {
  const fixtures = await readFixtures(FIXTURE_PATH);
  const dataDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "th1nk-retrieval-benchmark-"));
  const excludeRelativePaths = await collectBenchmarkExclusions(PROJECT_ROOT);

  try {
    const results = [];

    for (const [index, fixture] of fixtures.entries()) {
      const result = await runFixture({
        excludeRelativePaths,
        fixture,
        index,
        dataDirectory,
        total: fixtures.length
      });

      results.push(result);
      printFixtureResult(result);
    }

    printSummary(results);
  } finally {
    await fs.rm(dataDirectory, {
      force: true,
      recursive: true
    });
  }
}

async function runFixture({
  dataDirectory,
  excludeRelativePaths,
  fixture,
  index,
  total
}) {
  const layer = createBenchmarkLayer();
  const budget = estimateContextBudget({
    checkpoint: "",
    history: "",
    model: MODEL,
    modelOptions: MODEL_OPTIONS,
    promptTemplates: [
      "Benchmark retrieval th1nk. Repondre avec les sources pertinentes du projet."
    ],
    systemPrompts: [],
    userMessage: fixture.question
  });
  const probePlan = createProbeRetrievalPlan({
    budget,
    layerConfig: layer.config,
    model: MODEL,
    modelOptions: MODEL_OPTIONS
  });
  const probe = await buildRetrievalContext({
    analyzeOnly: true,
    dataDirectory,
    excludeRelativePaths,
    layer,
    query: fixture.question,
    retrievalPlan: probePlan
  });
  const retrievalPlan = planRetrievalQuery({
    budget,
    candidateDiagnostics: probe.diagnostics || probe.stats?.retrievalDiagnostics,
    layerConfig: layer.config,
    model: MODEL,
    modelOptions: MODEL_OPTIONS,
    query: fixture.question
  });
  const retrieval = await buildRetrievalContext({
    dataDirectory,
    excludeRelativePaths,
    layer,
    query: fixture.question,
    retrievalPlan
  });
  const injectedFiles = unique(
    (retrieval.sources || []).map((source) => normalizePortablePath(source.path))
  );
  const expectedFiles = fixture.expectedFiles.map(normalizePortablePath);
  const fileMetrics = computeFileMetrics({
    expectedFiles,
    injectedFiles
  });
  const acceptedStrategies = Array.isArray(fixture.acceptedStrategies)
    ? fixture.acceptedStrategies
    : [];
  const strategyAccepted =
    acceptedStrategies.length === 0 || acceptedStrategies.includes(retrievalPlan.strategy);
  const expectedStrategy = fixture.expectedStrategy || "";
  const strategyMatchesExpected = !expectedStrategy ||
    expectedStrategy === retrievalPlan.strategy;
  const budgetUsedTokens = Math.ceil(
    (retrieval.stats?.totalInjectedCharacters || 0) / 4
  );

  return {
    acceptedStrategies,
    budgetLimitTokens: retrievalPlan.maxRetrievalTokens,
    budgetUsedTokens,
    candidateTopK: retrievalPlan.candidateTopK,
    expectedFound: fileMetrics.expectedFound,
    expectedMissing: fileMetrics.expectedMissing,
    expectedStrategy,
    fileF1: fileMetrics.fileF1,
    filePrecision: fileMetrics.filePrecision,
    fileRecall: fileMetrics.fileRecall,
    finalTopK: retrievalPlan.finalTopK,
    index: index + 1,
    injectedFiles,
    noiseFiles: fileMetrics.noiseFiles,
    notes: fixture.notes || "",
    question: fixture.question,
    strategy: retrievalPlan.strategy,
    strategyAccepted,
    strategyMatchesExpected,
    total
  };
}

function printFixtureResult(result) {
  const status =
    result.fileRecall > 0 &&
    result.filePrecision >= LOW_PRECISION_THRESHOLD
      ? "ok"
      : "review";

  console.log(`\n[${result.index}/${result.total}] ${status}`);
  console.log(`Question: ${result.question}`);
  console.log(`Strategie choisie: ${result.strategy}`);
  console.log(`candidateTopK/finalTopK: ${result.candidateTopK}/${result.finalTopK}`);
  console.log(
    `Budget utilise: ${result.budgetUsedTokens}/${result.budgetLimitTokens} tokens estimes`
  );
  console.log(`Fichiers injectes: ${formatList(result.injectedFiles)}`);
  console.log(`Expected retrouves: ${formatList(result.expectedFound)}`);
  console.log(`Expected manquants: ${formatList(result.expectedMissing)}`);
  console.log(`Fichiers bruit: ${formatList(result.noiseFiles)}`);
  console.log(`fileRecall: ${formatRatio(result.fileRecall)}`);
  console.log(`filePrecision: ${formatRatio(result.filePrecision)}`);
  console.log(`fileF1: ${formatRatio(result.fileF1)}`);

  if (result.expectedStrategy && !result.strategyMatchesExpected) {
    console.log(`expectedStrategy: ${result.expectedStrategy}`);
  }
}

function printSummary(results) {
  const summary = summarizeBenchmarkResults(results);
  const thresholdResult = evaluateThresholds(summary);

  console.log("\n=== Resume benchmark retrieval ===");
  console.log(`Questions: ${summary.totalQuestions}`);
  console.log(`Recall moyen: ${formatRatio(summary.avgFileRecall)}`);
  console.log(`Precision moyenne: ${formatRatio(summary.avgFilePrecision)}`);
  console.log(`F1 moyen: ${formatRatio(summary.avgFileF1)}`);
  console.log(`Zero recall cases: ${summary.zeroRecallCount}`);
  console.log(`Low precision cases (< ${LOW_PRECISION_THRESHOLD}): ${summary.lowPrecisionCount}`);
  console.log(`Budget moyen utilise: ${summary.avgBudgetUsedTokens} tokens estimes`);
  console.log(`Budget max utilise: ${summary.maxBudgetUsedTokens} tokens estimes`);
  console.log(`Strategies utilisees: ${formatCounts(summary.strategyCounts)}`);
  console.log(
    `Strategy accuracy: ${summary.strategyAccuracyCases ? formatRatio(summary.strategyAccuracy) : "n/a"} (${summary.strategyMatches}/${summary.strategyAccuracyCases})`
  );
  console.log(
    `Seuils: recall>=${MIN_AVG_FILE_RECALL}, precision>=${MIN_AVG_FILE_PRECISION}, F1>=${MIN_AVG_FILE_F1}, zeroRecall<=${MAX_ZERO_RECALL_CASES}, lowPrecision<=${MAX_LOW_PRECISION_CASES}`
  );

  if (summary.strategyMismatches.length) {
    console.log("Mismatches expectedStrategy:");
    for (const mismatch of summary.strategyMismatches) {
      console.log(
        `- [${mismatch.index}] attendu ${mismatch.expectedStrategy}, choisi ${mismatch.strategy}: ${mismatch.question}`
      );
    }
  }

  if (summary.failed.length) {
    console.log("Questions echouees ou a inspecter:");
    for (const result of summary.failed) {
      const reasons = [
        result.fileRecall === 0 ? "recall nul" : "",
        result.filePrecision < LOW_PRECISION_THRESHOLD ? "precision faible" : ""
      ].filter(Boolean).join(", ");

      console.log(`- [${result.index}] ${reasons}: ${result.question}`);
    }
  } else {
    console.log("Questions echouees: aucune");
  }

  if (!thresholdResult.ok) {
    console.log("Seuils non atteints:");
    for (const failure of thresholdResult.failures) {
      console.log(`- ${failure}`);
    }

    process.exitCode = 1;
  }
}

function summarizeBenchmarkResults(results) {
  const totalQuestions = results.length;
  const avgFileRecall = average(results, "fileRecall");
  const avgFilePrecision = average(results, "filePrecision");
  const avgFileF1 = average(results, "fileF1");
  const avgBudgetUsedTokens = Math.round(average(results, "budgetUsedTokens"));
  const maxBudgetUsedTokens = results.reduce(
    (highest, result) => Math.max(highest, result.budgetUsedTokens || 0),
    0
  );
  const zeroRecallCount = results.filter((result) => result.fileRecall === 0).length;
  const lowPrecisionCount = results.filter(
    (result) => result.filePrecision < LOW_PRECISION_THRESHOLD
  ).length;
  const strategyCounts = countBy(results, "strategy");
  const strategyExpectedResults = results.filter((result) => result.expectedStrategy);
  const strategyMatches = strategyExpectedResults
    .filter((result) => result.strategyMatchesExpected)
    .length;
  const strategyMismatches = strategyExpectedResults
    .filter((result) => !result.strategyMatchesExpected)
    .map((result) => ({
      expectedStrategy: result.expectedStrategy,
      index: result.index,
      question: result.question,
      strategy: result.strategy
    }));
  const failed = results.filter((result) =>
    result.fileRecall === 0 ||
    result.filePrecision < LOW_PRECISION_THRESHOLD
  );

  return {
    avgBudgetUsedTokens,
    avgFileF1,
    avgFilePrecision,
    avgFileRecall,
    failed,
    lowPrecisionCount,
    maxBudgetUsedTokens,
    strategyAccuracy: strategyExpectedResults.length
      ? strategyMatches / strategyExpectedResults.length
      : 0,
    strategyAccuracyCases: strategyExpectedResults.length,
    strategyCounts,
    strategyMatches,
    strategyMismatches,
    totalQuestions,
    zeroRecallCount
  };
}

function evaluateThresholds(summary) {
  const failures = [];

  if (summary.avgFileRecall < MIN_AVG_FILE_RECALL) {
    failures.push(`recall moyen ${formatRatio(summary.avgFileRecall)} < ${MIN_AVG_FILE_RECALL}`);
  }
  if (summary.avgFilePrecision < MIN_AVG_FILE_PRECISION) {
    failures.push(`precision moyenne ${formatRatio(summary.avgFilePrecision)} < ${MIN_AVG_FILE_PRECISION}`);
  }
  if (summary.avgFileF1 < MIN_AVG_FILE_F1) {
    failures.push(`F1 moyen ${formatRatio(summary.avgFileF1)} < ${MIN_AVG_FILE_F1}`);
  }
  if (summary.zeroRecallCount > MAX_ZERO_RECALL_CASES) {
    failures.push(`zero recall cases ${summary.zeroRecallCount} > ${MAX_ZERO_RECALL_CASES}`);
  }
  if (summary.lowPrecisionCount > MAX_LOW_PRECISION_CASES) {
    failures.push(`low precision cases ${summary.lowPrecisionCount} > ${MAX_LOW_PRECISION_CASES}`);
  }

  return {
    failures,
    ok: failures.length === 0
  };
}

function computeFileMetrics({ expectedFiles = [], injectedFiles = [] } = {}) {
  const normalizedExpectedFiles = unique(expectedFiles.map(normalizePortablePath));
  const normalizedInjectedFiles = unique(injectedFiles.map(normalizePortablePath));
  const expectedFound = normalizedExpectedFiles.filter((expected) =>
    normalizedInjectedFiles.some((actual) => pathsMatch(actual, expected))
  );
  const expectedMissing = normalizedExpectedFiles.filter(
    (expected) => !expectedFound.includes(expected)
  );
  const noiseFiles = normalizedInjectedFiles.filter((actual) =>
    !normalizedExpectedFiles.some((expected) => pathsMatch(actual, expected))
  );
  const fileRecall = normalizedExpectedFiles.length
    ? expectedFound.length / normalizedExpectedFiles.length
    : 1;
  const filePrecision = normalizedInjectedFiles.length
    ? expectedFound.length / normalizedInjectedFiles.length
    : normalizedExpectedFiles.length
      ? 0
      : 1;
  const fileF1 = filePrecision + fileRecall > 0
    ? (2 * filePrecision * fileRecall) / (filePrecision + fileRecall)
    : 0;

  return {
    expectedFound,
    expectedMissing,
    fileF1,
    filePrecision,
    fileRecall,
    injectedFiles: normalizedInjectedFiles,
    noiseFiles
  };
}

function average(items, key) {
  if (!items.length) {
    return 0;
  }

  return items.reduce((total, item) => total + (Number(item[key]) || 0), 0) / items.length;
}

async function readFixtures(filePath) {
  const fixtures = JSON.parse(await fs.readFile(filePath, "utf8"));

  if (!Array.isArray(fixtures) || fixtures.length === 0) {
    throw new Error("Le fichier de fixtures retrieval est vide ou invalide.");
  }

  return fixtures.map((fixture, index) => validateFixture(fixture, index));
}

function validateFixture(fixture, index) {
  if (!fixture || typeof fixture !== "object") {
    throw new Error(`Fixture ${index + 1}: objet attendu.`);
  }

  if (typeof fixture.question !== "string" || !fixture.question.trim()) {
    throw new Error(`Fixture ${index + 1}: question manquante.`);
  }

  if (!Array.isArray(fixture.expectedFiles) || fixture.expectedFiles.length === 0) {
    throw new Error(`Fixture ${index + 1}: expectedFiles doit contenir au moins un fichier.`);
  }

  return {
    acceptedStrategies: Array.isArray(fixture.acceptedStrategies)
      ? fixture.acceptedStrategies.map(String)
      : [],
    expectedFiles: fixture.expectedFiles.map(String),
    expectedStrategy: typeof fixture.expectedStrategy === "string"
      ? fixture.expectedStrategy.trim()
      : "",
    notes: typeof fixture.notes === "string" ? fixture.notes : "",
    question: fixture.question.trim()
  };
}

function createBenchmarkLayer() {
  return {
    bots: [],
    config: { ...DEFAULT_LAYER_CONFIG },
    enabled: true,
    id: "benchmark-retrieval",
    name: "Benchmark retrieval",
    type: "retrieval"
  };
}

async function collectBenchmarkExclusions(rootDirectory) {
  const directories = ["benchmarks", "data", "scripts", "test"];
  const excluded = [
    "AUDIT_PROJET.md",
    "package-lock.json"
  ];

  for (const directory of directories) {
    excluded.push(...await collectRelativeFiles(path.join(rootDirectory, directory), rootDirectory));
  }

  return unique(excluded.map(normalizePortablePath));
}

async function collectRelativeFiles(directory, rootDirectory) {
  const files = [];

  try {
    const entries = await fs.readdir(directory, { withFileTypes: true });

    for (const entry of entries) {
      const absolutePath = path.join(directory, entry.name);

      if (entry.isDirectory()) {
        files.push(...await collectRelativeFiles(absolutePath, rootDirectory));
        continue;
      }

      if (entry.isFile()) {
        files.push(path.relative(rootDirectory, absolutePath));
      }
    }
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error;
    }
  }

  return files;
}

function pathsMatch(actual, expected) {
  return actual === expected || actual.endsWith(`/${expected}`);
}

function countBy(items, key) {
  return items.reduce((counts, item) => {
    const value = item[key] || "unknown";
    counts[value] = (counts[value] || 0) + 1;
    return counts;
  }, {});
}

function formatCounts(counts) {
  const entries = Object.entries(counts)
    .sort(([left], [right]) => left.localeCompare(right));

  return entries.length
    ? entries.map(([key, count]) => `${key}: ${count}`).join(", ")
    : "aucune";
}

function formatList(items) {
  return items.length ? items.join(", ") : "aucun";
}

function formatRatio(value) {
  return Number(value || 0).toFixed(2);
}

function unique(items) {
  return [...new Set(items)];
}

function normalizePortablePath(filePath) {
  return String(filePath || "").replace(/\\/g, "/").replace(/^\.\//, "");
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.stack || error.message || String(error));
    process.exitCode = 1;
  });
}

module.exports = {
  _test: {
    computeFileMetrics,
    evaluateThresholds,
    summarizeBenchmarkResults,
    validateFixture
  }
};
