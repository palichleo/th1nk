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
  const foundExpectedFiles = expectedFiles.filter((expected) =>
    injectedFiles.some((actual) => pathsMatch(actual, expected))
  );
  const missingExpectedFiles = expectedFiles.filter(
    (expected) => !foundExpectedFiles.includes(expected)
  );
  const acceptedStrategies = Array.isArray(fixture.acceptedStrategies)
    ? fixture.acceptedStrategies
    : [];
  const strategyAccepted =
    acceptedStrategies.length === 0 || acceptedStrategies.includes(retrievalPlan.strategy);
  const fileRecall = expectedFiles.length
    ? foundExpectedFiles.length / expectedFiles.length
    : 1;
  const budgetUsedTokens = Math.ceil(
    (retrieval.stats?.totalInjectedCharacters || 0) / 4
  );

  return {
    acceptedStrategies,
    budgetLimitTokens: retrievalPlan.maxRetrievalTokens,
    budgetUsedTokens,
    candidateTopK: retrievalPlan.candidateTopK,
    fileRecall,
    finalTopK: retrievalPlan.finalTopK,
    foundExpectedFiles,
    index: index + 1,
    injectedFiles,
    missingExpectedFiles,
    notes: fixture.notes || "",
    question: fixture.question,
    strategy: retrievalPlan.strategy,
    strategyAccepted,
    total
  };
}

function printFixtureResult(result) {
  const status = result.fileRecall > 0 && result.strategyAccepted ? "ok" : "review";

  console.log(`\n[${result.index}/${result.total}] ${status}`);
  console.log(`Question: ${result.question}`);
  console.log(`Strategie choisie: ${result.strategy}`);
  console.log(`candidateTopK/finalTopK: ${result.candidateTopK}/${result.finalTopK}`);
  console.log(
    `Budget utilise: ${result.budgetUsedTokens}/${result.budgetLimitTokens} tokens estimes`
  );
  console.log(`Fichiers injectes: ${formatList(result.injectedFiles)}`);
  console.log(`Expected retrouves: ${formatList(result.foundExpectedFiles)}`);
  console.log(`Expected manquants: ${formatList(result.missingExpectedFiles)}`);
  console.log(`fileRecall: ${formatRatio(result.fileRecall)}`);

  if (!result.strategyAccepted) {
    console.log(`Strategie attendue: ${formatList(result.acceptedStrategies)}`);
  }
}

function printSummary(results) {
  const meanRecall = results.length
    ? results.reduce((total, result) => total + result.fileRecall, 0) / results.length
    : 0;
  const strategyCounts = countBy(results, "strategy");
  const failed = results.filter((result) =>
    result.fileRecall === 0 || !result.strategyAccepted
  );

  console.log("\n=== Resume benchmark retrieval ===");
  console.log(`Questions: ${results.length}`);
  console.log(`Recall moyen: ${formatRatio(meanRecall)}`);
  console.log(`Strategies utilisees: ${formatCounts(strategyCounts)}`);

  if (!failed.length) {
    console.log("Questions echouees: aucune");
    return;
  }

  console.log("Questions echouees ou a inspecter:");
  for (const result of failed) {
    const reasons = [
      result.fileRecall === 0 ? "recall nul" : "",
      !result.strategyAccepted ? "strategie hors fixture" : ""
    ].filter(Boolean).join(", ");

    console.log(`- [${result.index}] ${reasons}: ${result.question}`);
  }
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
  return value.toFixed(2);
}

function unique(items) {
  return [...new Set(items)];
}

function normalizePortablePath(filePath) {
  return String(filePath || "").replace(/\\/g, "/").replace(/^\.\//, "");
}

main().catch((error) => {
  console.error(error.stack || error.message || String(error));
  process.exitCode = 1;
});
