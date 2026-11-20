import assert from "node:assert/strict";
import test from "node:test";
import { createExecutionBudget, ExecutionBudgetManager, progressFromToolResult } from "../src/background/executionBudget.js";
import { compactToolResult, serializePageToolResult } from "../src/background/toolObservation.js";
import { executionDisplay } from "../src/common/executionDisplay.js";

const record = (manager, name, result) => {
  manager.consumeAgentRound();
  const changed = manager.recordProgress(progressFromToolResult(result, manager.progress || {}, name));
  manager.finishAgentRound({ progressChanged: changed });
  return changed;
};

test("new discovery keeps a page workflow running, but paging through the same controls does not", () => {
  const manager = new ExecutionBudgetManager({ budget: createExecutionBudget({ softAgentRounds: 2 }) });
  const read = (page, target) => record(manager, "list_targets", {
    ok: true, page, targets: [{ id: `t${page}-1`, kind: "radio", logicalKey: target }]
  });

  assert.equal(read(1, "one"), true);
  assert.equal(read(2, "one"), false);
  assert.equal(manager.shouldPause(), "");
  assert.equal(read(3, "two"), true);
  assert.equal(manager.usage.noProgressRounds, 0);
  assert.equal(read(1, "one"), false);
  assert.equal(read(4, "two"), false);
  assert.equal(read(5, "one"), false);
  assert.equal(manager.shouldPause(), "no_progress");
});

test("checked options contribute progress once without marking an entire multi-select group complete", () => {
  const manager = new ExecutionBudgetManager();
  const read = (id, optionKey) => record(manager, "set_checked", {
    verified: true, actionExecuted: false, status: "already_checked",
    target: { id, optionKey, questionKey: "multi", questionType: "multiple", checked: true }
  });
  assert.equal(read("t1-1", "A"), true);
  assert.equal(read("t2-1", "A"), false);
  assert.equal(read("t2-2", "B"), true);
  assert.equal(manager.progress.verifiedItems, 0);
});

test("structured discovery still advances after a generic snapshot reported all group keys", () => {
  const manager = new ExecutionBudgetManager();
  const questions = ["one", "two", "three"].map(questionKey => ({ questionKey }));
  assert.equal(record(manager, "get_page_state", { url: "https://example.test/", questions }), true);
  for (const question of questions) {
    assert.equal(record(manager, "list_choice_groups", { questions: [question] }), true);
  }
  assert.equal(record(manager, "list_choice_groups", { questions: [questions[0]] }), false);
});

test("a partial choice batch counts only its verified groups and does not count them twice", () => {
  const manager = new ExecutionBudgetManager();
  const result = {
    action: "apply_choice_groups", actionExecuted: true, verified: false, ok: false, status: "partial",
    groups: [
      { questionKey: "one", verified: true },
      { questionKey: "two", verified: false }
    ]
  };
  manager.consumeTool({ isMutation: true, actionExecuted: true });
  assert.equal(record(manager, "apply_choice_groups", result), true);
  assert.equal(manager.progress.verifiedItems, 1);
  assert.match(executionDisplay(manager.snapshot()).text, /已逐组核验 1 组选择控件/);
  assert.equal(record(manager, "apply_choice_groups", result), false);
});

test("runtime field count extends wall time and the last permitted decision may execute a tool", () => {
  const budget = createExecutionBudget();
  const manager = new ExecutionBudgetManager({
    budget, usage: { agentRounds: budget.maxAgentRounds - 1 }
  });
  assert.ok(manager.canStartAgentRound());
  manager.consumeAgentRound();
  assert.ok(manager.canExecuteTool({ withinRound: true }));
  assert.equal(manager.shouldPause(), "agent_round_limit");
  assert.ok(manager.observePageResult({ questionCount: 100 }));
  assert.ok(manager.budget.maxWallTimeMs > budget.maxWallTimeMs);
});

test("large tool results preserve usable handles and paging in both protocols", () => {
  const targets = Array.from({ length: 80 }, (_, index) => ({
    id: `t1-${index + 1}`, kind: "radio", text: "选择控件".repeat(48)
  }));
  const questions = Array.from({ length: 40 }, (_, index) => ({
    questionKey: `q-${index}`, questionType: "single", stem: "选择以下一个选项".repeat(50),
    options: [{ key: "A", text: "第一个", targetId: targets[index].id, checked: false }]
  }));
  const result = { ok: true, page: 2, pageCount: 4, questionCount: 40, targets, questions };
  const serialized = JSON.parse(serializePageToolResult(result, "get_page_state", 6_000));
  assert.equal(serialized.truncated, false);
  const compact = JSON.parse(serialized.data);
  assert.equal(compact.truncated, true);
  assert.equal(compact.page, 2);
  assert.equal(compact.pageCount, 4);
  assert.equal(compact.questionCount, 40);
  assert.equal(compact.targets[0].id, "t1-1");
  assert.equal(compact.questions[0].options[0].targetId, "t1-1");
  assert.ok(compactToolResult(result).length <= 14_000);
});
