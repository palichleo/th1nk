const assert = require("node:assert/strict");
const test = require("node:test");

const {
  estimateContextBudget,
  estimateTokensFromText,
  resolveMaxContextTokens
} = require("../src/server/retrieval/contextBudgeter");

test("estimateTokensFromText uses the shared approximate ratio", () => {
  assert.equal(estimateTokensFromText("abcd"), 1);
  assert.equal(estimateTokensFromText("abcdefghi"), 3);
  assert.equal(estimateTokensFromText(""), 0);
});

test("estimateContextBudget reserves prompt, response and safety tokens for small models", () => {
  const budget = estimateContextBudget({
    checkpoint: "decision ".repeat(80),
    history: "previous message ".repeat(80),
    model: "qwen3:4b",
    modelOptions: {
      num_ctx: 4096,
      num_predict: 900
    },
    promptTemplates: ["template ".repeat(120)],
    systemPrompts: ["system ".repeat(80)],
    userMessage: "current task"
  });

  assert.equal(budget.maxContextTokens, 4096);
  assert.equal(budget.modelSizeClass, "4b");
  assert.ok(budget.usedPromptTokens > 0);
  assert.ok(budget.maxRetrievalTokens > 0);
  assert.ok(budget.maxRetrievalTokens <= 1400);
});

test("estimateContextBudget returns zero retrieval budget when prompts consume the context", () => {
  const budget = estimateContextBudget({
    history: "x".repeat(20000),
    model: "local:4b",
    modelOptions: {
      num_ctx: 2048,
      num_predict: 900
    },
    safetyMarginTokens: 300,
    userMessage: "short"
  });

  assert.equal(budget.maxRetrievalTokens, 0);
});

test("resolveMaxContextTokens prefers Ollama num_ctx and falls back predictably", () => {
  assert.equal(resolveMaxContextTokens({ modelOptions: { num_ctx: 8192 } }), 8192);
  assert.equal(resolveMaxContextTokens({ model: "unknown" }), 4096);
});
