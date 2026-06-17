const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { buildRetrievalContext } = require("../src/retrievalLayer");

test("coverage respects maxChunksPerFile when many candidates come from one file", async (t) => {
  const corpus = await createTempCorpus({
    "a.md": repeatLines("alpha needle dominant source", 28),
    "b.md": repeatLines("alpha needle secondary source", 6),
    "c.md": repeatLines("alpha needle tertiary source", 6)
  });
  t.after(() => fs.rm(corpus.root, { force: true, recursive: true }));

  const result = await buildRetrievalContext({
    dataDirectory: corpus.dataDirectory,
    layer: createLayer(corpus.root),
    query: "alpha needle source",
    retrievalPlan: createPlan({
      finalTopK: 3,
      maxChunksPerFile: 1,
      strategy: "coverage"
    })
  });

  const distribution = result.stats.retrievalDiagnostics.injectedFileDistribution;

  assert.equal(result.stats.chunksInjected, 3);
  assert.ok(Object.keys(distribution).length >= 2);
  assert.ok(Object.values(distribution).every((count) => count <= 1));
});

test("budget caps injected characters even when finalTopK is higher", async (t) => {
  const corpus = await createTempCorpus({
    "a.md": repeatLines("alpha needle long budget constrained source", 20),
    "b.md": repeatLines("alpha needle another budget constrained source", 20)
  });
  t.after(() => fs.rm(corpus.root, { force: true, recursive: true }));

  const result = await buildRetrievalContext({
    dataDirectory: corpus.dataDirectory,
    layer: createLayer(corpus.root),
    query: "alpha needle budget",
    retrievalPlan: createPlan({
      finalTopK: 5,
      maxRetrievalTokens: 15,
      maxTotalCharacters: 60,
      strategy: "focused"
    })
  });

  assert.ok(result.stats.chunksInjected >= 1);
  assert.ok(result.stats.totalInjectedCharacters <= 60);
  assert.ok(result.context.includes("Budget retrieval estimé : 15 tokens"));
});

test("no matching result returns diagnostics without injected chunks", async (t) => {
  const corpus = await createTempCorpus({
    "a.md": "alpha beta gamma",
    "b.md": "delta epsilon zeta"
  });
  t.after(() => fs.rm(corpus.root, { force: true, recursive: true }));

  const result = await buildRetrievalContext({
    dataDirectory: corpus.dataDirectory,
    layer: createLayer(corpus.root),
    query: "unmatchedterm",
    retrievalPlan: createPlan({
      finalTopK: 4,
      strategy: "focused"
    })
  });

  assert.equal(result.stats.chunksCandidates, 0);
  assert.equal(result.stats.chunksInjected, 0);
  assert.equal(result.context, "");
  assert.equal(result.sources.length, 0);
});

test("pinpoint may concentrate on the best file while coverage diversifies", async (t) => {
  const corpus = await createTempCorpus({
    "a.md": repeatLines("alpha needle exact exact exact dominant", 24),
    "b.md": repeatLines("alpha needle exact secondary", 4),
    "c.md": repeatLines("alpha needle exact tertiary", 4)
  });
  t.after(() => fs.rm(corpus.root, { force: true, recursive: true }));

  const pinpoint = await buildRetrievalContext({
    dataDirectory: corpus.dataDirectory,
    layer: createLayer(corpus.root),
    query: "alpha needle exact",
    retrievalPlan: createPlan({
      finalTopK: 3,
      maxChunksPerFile: 3,
      strategy: "pinpoint"
    })
  });
  const coverage = await buildRetrievalContext({
    dataDirectory: corpus.dataDirectory,
    layer: createLayer(corpus.root),
    query: "alpha needle exact",
    retrievalPlan: createPlan({
      finalTopK: 3,
      maxChunksPerFile: 1,
      strategy: "coverage"
    })
  });

  const pinpointDistribution = pinpoint.stats.retrievalDiagnostics.injectedFileDistribution;
  const coverageDistribution = coverage.stats.retrievalDiagnostics.injectedFileDistribution;

  assert.ok((pinpointDistribution["a.md"] || 0) > 1);
  assert.ok(Object.values(coverageDistribution).every((count) => count <= 1));
  assert.ok(Object.keys(coverageDistribution).length >= 2);
});

function createLayer(directory) {
  return {
    id: "test-retrieval",
    name: "Test retrieval",
    type: "retrieval",
    enabled: true,
    config: {
      chunkOverlap: 0,
      chunkSize: 90,
      directory,
      topK: 4
    },
    bots: []
  };
}

function createPlan(overrides = {}) {
  return {
    allowMapReduce: false,
    candidateTopK: 20,
    chunkSize: 90,
    compression: "none",
    enabled: true,
    finalTopK: 4,
    maxChunksPerFile: 2,
    maxRetrievalTokens: 500,
    maxTotalCharacters: 2000,
    modelSizeClass: "4b",
    overlap: 0,
    querySpecificity: 0.5,
    reason: "test plan",
    requireSourceDiversity: overrides.strategy === "coverage",
    strategy: "focused",
    uncertainty: 0.5,
    ...overrides
  };
}

async function createTempCorpus(files) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "th1nk-retrieval-test-"));
  const dataDirectory = path.join(root, ".data");

  for (const [relativePath, content] of Object.entries(files)) {
    const filePath = path.join(root, relativePath);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, content, "utf8");
  }

  return {
    dataDirectory,
    root
  };
}

function repeatLines(line, count) {
  return Array.from({ length: count }, (_, index) => `${line} ${index}`).join("\n");
}
