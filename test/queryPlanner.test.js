const assert = require("node:assert/strict");
const test = require("node:test");

const {
  createProbeRetrievalPlan,
  planRetrievalQuery
} = require("../src/server/retrieval/queryPlanner");

const smallBudget = {
  maxContextTokens: 4096,
  maxRetrievalTokens: 1200,
  modelSizeClass: "4b"
};

test("createProbeRetrievalPlan asks for candidates without injecting chunks", () => {
  const plan = createProbeRetrievalPlan({
    budget: smallBudget,
    layerConfig: {
      chunkSize: 1800,
      topK: 4
    },
    model: "qwen3:4b",
    modelOptions: {
      num_ctx: 4096
    }
  });

  assert.equal(plan.strategy, "focused");
  assert.equal(plan.finalTopK, 0);
  assert.ok(plan.candidateTopK >= 12);
  assert.ok(plan.chunkSize <= 1000);
});

test("planRetrievalQuery chooses pinpoint for concentrated high-confidence results", () => {
  const plan = planRetrievalQuery({
    budget: smallBudget,
    candidateDiagnostics: {
      candidateCount: 6,
      estimatedCandidateTokens: 600,
      fileDistribution: {
        "a.md": 5,
        "b.md": 1
      },
      filesCovered: 2,
      scoreMax: 0.62,
      scoreMean: 0.22,
      scoreStdDev: 0.16,
      topScoreGap: 0.24
    },
    layerConfig: {
      chunkSize: 900,
      topK: 4
    },
    query: "precise request"
  });

  assert.equal(plan.strategy, "pinpoint");
  assert.equal(plan.requireSourceDiversity, false);
  assert.ok(plan.querySpecificity > 0.65);
});

test("planRetrievalQuery chooses focused for relevant but narrow multi-file results", () => {
  const plan = planRetrievalQuery({
    budget: smallBudget,
    candidateDiagnostics: {
      candidateCount: 8,
      estimatedCandidateTokens: 900,
      fileDistribution: {
        "a.md": 4,
        "b.md": 4
      },
      filesCovered: 2,
      scoreMax: 0.28,
      scoreMean: 0.16,
      scoreStdDev: 0.03,
      topScoreGap: 0.04
    },
    layerConfig: {
      chunkSize: 900,
      topK: 4
    },
    query: "narrow request"
  });

  assert.equal(plan.strategy, "focused");
  assert.equal(plan.requireSourceDiversity, true);
});

test("planRetrievalQuery chooses coverage for dispersed results", () => {
  const plan = planRetrievalQuery({
    budget: smallBudget,
    candidateDiagnostics: {
      candidateCount: 16,
      estimatedCandidateTokens: 1800,
      fileDistribution: {
        "a.md": 3,
        "b.md": 3,
        "c.md": 3,
        "d.md": 3,
        "e.md": 2,
        "f.md": 2
      },
      filesCovered: 6,
      scoreMax: 0.23,
      scoreMean: 0.18,
      scoreStdDev: 0.02,
      topScoreGap: 0.015
    },
    layerConfig: {
      chunkSize: 900,
      topK: 5
    },
    query: "broad request"
  });

  assert.equal(plan.strategy, "coverage");
  assert.equal(plan.requireSourceDiversity, true);
  assert.ok(plan.maxChunksPerFile <= 2);
});

test("planRetrievalQuery avoids coverage when one dominant file is enough", () => {
  const plan = planRetrievalQuery({
    budget: smallBudget,
    candidateDiagnostics: {
      candidateCount: 14,
      estimatedCandidateTokens: 1400,
      fileDistribution: {
        "dominant.js": 7,
        "nearby.js": 3,
        "other-a.js": 1,
        "other-b.js": 1,
        "other-c.js": 1,
        "other-d.js": 1
      },
      filesCovered: 6,
      scoreMax: 0.36,
      scoreMean: 0.14,
      scoreStdDev: 0.08,
      topScoreGap: 0.09
    },
    layerConfig: {
      chunkSize: 900,
      topK: 5
    },
    query: "dominant request"
  });

  assert.notEqual(plan.strategy, "coverage");
  assert.ok(plan.finalTopK <= 3);
});

test("planRetrievalQuery documents map_reduce fallback as coverage", () => {
  const plan = planRetrievalQuery({
    budget: {
      maxContextTokens: 4096,
      maxRetrievalTokens: 700,
      modelSizeClass: "4b"
    },
    candidateDiagnostics: {
      candidateCount: 40,
      estimatedCandidateTokens: 6000,
      fileDistribution: Object.fromEntries(
        Array.from({ length: 12 }, (_, index) => [`file-${index}.md`, 3])
      ),
      filesCovered: 12,
      scoreMax: 0.2,
      scoreMean: 0.18,
      scoreStdDev: 0.01,
      topScoreGap: 0.01
    },
    layerConfig: {
      chunkSize: 900,
      topK: 5
    },
    query: "very broad request"
  });

  assert.equal(plan.strategy, "coverage");
  assert.equal(plan.mapReduceRecommended, true);
  assert.equal(plan.allowMapReduce, false);
  assert.match(plan.reason, /fallback coverage/);
});

test("planRetrievalQuery handles no-result probes with high uncertainty", () => {
  const plan = planRetrievalQuery({
    budget: smallBudget,
    candidateDiagnostics: {
      candidateCount: 0
    },
    layerConfig: {
      topK: 4
    },
    query: "no hits"
  });

  assert.equal(plan.strategy, "focused");
  assert.equal(plan.uncertainty, 1);
});
