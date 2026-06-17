const assert = require("node:assert/strict");
const test = require("node:test");

const {
  _test: {
    computeFileMetrics,
    summarizeBenchmarkResults,
    validateFixture
  }
} = require("../scripts/benchmarkRetrieval");

test("computeFileMetrics calculates precision, recall, F1 and noise files", () => {
  const metrics = computeFileMetrics({
    expectedFiles: ["src/a.js", "src/b.js"],
    injectedFiles: ["src/a.js", "src/c.js", "src/b.js", "src/d.js"]
  });

  assert.deepEqual(metrics.expectedFound, ["src/a.js", "src/b.js"]);
  assert.deepEqual(metrics.expectedMissing, []);
  assert.deepEqual(metrics.noiseFiles, ["src/c.js", "src/d.js"]);
  assert.equal(metrics.fileRecall, 1);
  assert.equal(metrics.filePrecision, 0.5);
  assert.equal(metrics.fileF1, 2 / 3);
});

test("computeFileMetrics handles no injected files", () => {
  const metrics = computeFileMetrics({
    expectedFiles: ["src/a.js"],
    injectedFiles: []
  });

  assert.deepEqual(metrics.expectedFound, []);
  assert.deepEqual(metrics.expectedMissing, ["src/a.js"]);
  assert.equal(metrics.fileRecall, 0);
  assert.equal(metrics.filePrecision, 0);
  assert.equal(metrics.fileF1, 0);
});

test("computeFileMetrics handles no expected files", () => {
  const clean = computeFileMetrics({
    expectedFiles: [],
    injectedFiles: []
  });
  const noisy = computeFileMetrics({
    expectedFiles: [],
    injectedFiles: ["src/noise.js"]
  });

  assert.equal(clean.fileRecall, 1);
  assert.equal(clean.filePrecision, 1);
  assert.equal(clean.fileF1, 1);
  assert.equal(noisy.fileRecall, 1);
  assert.equal(noisy.filePrecision, 0);
  assert.equal(noisy.fileF1, 0);
  assert.deepEqual(noisy.noiseFiles, ["src/noise.js"]);
});

test("summarizeBenchmarkResults computes strategy accuracy only for expectedStrategy fixtures", () => {
  const summary = summarizeBenchmarkResults([
    createResult({
      expectedStrategy: "pinpoint",
      index: 1,
      strategy: "pinpoint"
    }),
    createResult({
      expectedStrategy: "focused",
      index: 2,
      strategy: "coverage"
    }),
    createResult({
      expectedStrategy: "",
      index: 3,
      strategy: "coverage"
    })
  ]);

  assert.equal(summary.strategyAccuracyCases, 2);
  assert.equal(summary.strategyMatches, 1);
  assert.equal(summary.strategyAccuracy, 0.5);
  assert.deepEqual(summary.strategyMismatches.map((item) => item.index), [2]);
});

test("summarizeBenchmarkResults counts low precision despite full recall", () => {
  const summary = summarizeBenchmarkResults([
    createResult({
      fileRecall: 1,
      filePrecision: 0.2,
      fileF1: 1 / 3
    }),
    createResult({
      fileRecall: 1,
      filePrecision: 0.6,
      fileF1: 0.75
    })
  ]);

  assert.equal(summary.zeroRecallCount, 0);
  assert.equal(summary.lowPrecisionCount, 1);
  assert.equal(summary.avgFileRecall, 1);
  assert.equal(summary.avgFilePrecision, 0.4);
});

test("validateFixture keeps optional expectedStrategy", () => {
  const fixture = validateFixture({
    acceptedStrategies: ["pinpoint"],
    expectedFiles: ["src/config.js"],
    expectedStrategy: "pinpoint",
    question: "Ou est la config ?"
  }, 0);

  assert.equal(fixture.expectedStrategy, "pinpoint");
});

function createResult(overrides = {}) {
  const filePrecision = overrides.filePrecision ?? 1;
  const fileRecall = overrides.fileRecall ?? 1;

  return {
    budgetUsedTokens: 100,
    expectedStrategy: "",
    fileF1: overrides.fileF1 ?? (
      filePrecision + fileRecall > 0
        ? (2 * filePrecision * fileRecall) / (filePrecision + fileRecall)
        : 0
    ),
    filePrecision,
    fileRecall,
    index: overrides.index ?? 1,
    question: overrides.question ?? "fixture",
    strategy: "focused",
    strategyAccepted: true,
    strategyMatchesExpected: !overrides.expectedStrategy ||
      overrides.expectedStrategy === (overrides.strategy || "focused"),
    ...overrides
  };
}
