import { serializeObservation } from "../common/messageTrust.js";

const compactQuestion = (question) => ({
  questionId: question.questionId,
  questionKey: question.questionKey,
  questionType: question.questionType,
  stem: question.stem,
  selectable: question.selectable,
  selectedOptions: question.selectedOptions,
  options: question.options?.map(({ key, text, targetId, checked, disabled }) => ({ key, text, targetId, checked, disabled }))
});

const compactTarget = (target) => ({
  id: target.id,
  kind: target.kind,
  role: target.role,
  name: target.name,
  text: target.text,
  optionKey: target.optionKey,
  questionId: target.questionId,
  questionKey: target.questionKey,
  logicalKey: target.logicalKey,
  questionText: target.questionText,
  questionType: target.questionType,
  group: target.group,
  checked: target.checked,
  inputType: target.inputType,
  placeholder: target.placeholder,
  disabled: target.disabled,
  inViewport: target.inViewport,
  visible: target.visible,
  confidence: target.confidence,
  options: target.options?.slice(0, 12)
});

const takeRows = (rows, compactRow, charLimit) => {
  const selected = [];
  let length = 2;
  for (const row of Array.isArray(rows) ? rows : []) {
    const compact = compactRow(row);
    length += JSON.stringify(compact).length + 1;
    if (length > charLimit) break;
    selected.push(compact);
  }
  return selected;
};

export function compactToolResult(result, maxChars = 14_000) {
  const value = result || {};
  const json = JSON.stringify(value);
  if (json.length <= maxChars) return json;

  const {
    ok, action, actionExecuted, blocked, status, verified, scroll, snapshotVersion,
    region, page, pageSize, pageCount, questionCount, totalQuestionCount, hasMore,
    answeredQuestionCount, totalTargets, registeredCount, attemptedActions, executedActions, dialog
  } = value;
  const compact = {
    ok, action, actionExecuted, blocked, status, verified, scroll, snapshotVersion,
    region, page, pageSize, pageCount, questionCount, totalQuestionCount, hasMore,
    answeredQuestionCount, totalTargets, registeredCount, attemptedActions, executedActions,
    dialog,
    title: typeof value.title === "string" ? value.title.slice(0, 200) : undefined,
    url: typeof value.url === "string" ? value.url.slice(0, 500) : undefined,
    error: typeof value.error === "string" ? value.error.slice(0, 500) : undefined,
    text: typeof value.text === "string" ? value.text.slice(0, value.targets?.length || value.questions?.length ? 1_000 : 2_400) : undefined,
    truncated: true,
    note: "结果过长，已截取部分内容；可缩小每页数量或切换范围读取其余条目。"
  };
  let remaining = maxChars - JSON.stringify(compact).length - 64;
  if (Array.isArray(value.groups)) {
    compact.groups = takeRows(value.groups, group => ({
      questionKey: group.questionKey,
      selectedOptions: group.selectedOptions,
      verified: group.verified,
      actionExecuted: group.actionExecuted,
      status: group.status,
      error: typeof group.error === "string" ? group.error.slice(0, 300) : undefined
    }), remaining);
    remaining -= JSON.stringify(compact.groups).length;
  }
  if (Array.isArray(value.targets)) {
    const targetBudget = value.questions?.length ? Math.floor(remaining * 0.45) : remaining;
    compact.targets = takeRows(value.targets, compactTarget, targetBudget);
    remaining -= JSON.stringify(compact.targets).length;
  }
  if (Array.isArray(value.questions)) {
    compact.questions = takeRows(value.questions, compactQuestion, remaining);
  }
  return JSON.stringify(compact);
}

export function serializePageToolResult(result, toolName, defaultLimit = 14_000) {
  const maxChars = ["list_choice_groups", "apply_choice_groups"].includes(toolName) ? 14_000 : defaultLimit;
  return serializeObservation(`tool:${toolName}`, compactToolResult(result, maxChars), maxChars);
}
