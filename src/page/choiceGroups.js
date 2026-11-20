import { clip } from "./perception/semantic.js";

const MAX_GROUPS = 8;
const MAX_OPTIONS = 12;
const MAX_ACTIONS = 32;
const MAX_PAGE_CHARS = 11_500;

const collectGroups = (candidates) => {
  const scopes = new Map();
  for (const candidate of candidates) {
    const { questionContainer, questionKey, kind } = candidate;
    if (!questionContainer || !questionKey || !["radio", "checkbox"].includes(kind)) continue;
    const choices = scopes.get(questionContainer) || [];
    choices.push(candidate);
    scopes.set(questionContainer, choices);
  }

  const groups = Array.from(scopes.values(), (choices) => {
    const first = choices[0];
    const keys = choices.map(({ optionKey }) => optionKey);
    const options = choices.map((candidate, index) => ({
      key: keys[index] && keys.indexOf(keys[index]) === keys.lastIndexOf(keys[index]) ? keys[index] : `option-${index + 1}`,
      text: clip(candidate.name || candidate.text, 220),
      checked: candidate.checked,
      disabled: candidate.disabled,
      candidate
    }));
    const group = {
      questionKey: first.questionKey,
      stem: clip(first.questionText || first.group, 500),
      questionType: first.kind === "radio" ? "single" : "multiple",
      options,
      selectable: options.length <= MAX_OPTIONS && choices.every(({ questionKey, kind, checked }) =>
        questionKey === first.questionKey && kind === first.kind && typeof checked === "boolean") &&
        options.some(({ disabled }) => !disabled)
    };
    group.signature = JSON.stringify([group.stem, group.questionType, options.map(({ key, candidate }) => [key, candidate.name, candidate.text])]);
    return group;
  });

  const seen = new Map();
  for (const group of groups) {
    const previous = seen.get(group.questionKey);
    if (previous) group.selectable = previous.selectable = false;
    else seen.set(group.questionKey, group);
  }
  return groups;
};

const selectedOptions = (group) => group?.options.filter(({ checked }) => checked === true).map(({ key }) => key) || [];

const counts = (groups) => ({
  questionCount: groups.length,
  answeredQuestionCount: groups.filter((group) => selectedOptions(group).length > 0).length
});

const summarizeGroup = (group) => ({
  questionKey: group.questionKey, stem: group.stem, questionType: group.questionType,
  options: group.options.slice(0, MAX_OPTIONS).map(({ key, text, checked, disabled }) => ({ key, text, checked, disabled })),
  selectedOptions: selectedOptions(group).slice(0, MAX_OPTIONS),
  ...(group.selectable ? {} : { selectable: false })
});

const matchesSelection = (selected, desired) => selected.length === desired.length && selected.every((key) => desired.includes(key));

const validSelections = (selections) => Array.isArray(selections) && selections.length > 0 && selections.length <= MAX_GROUPS &&
  selections.every((selection) => typeof selection?.questionKey === "string" && Array.isArray(selection.optionKeys) &&
    selection.optionKeys.length > 0 && selection.optionKeys.length <= MAX_OPTIONS &&
    selection.optionKeys.every((key) => typeof key === "string") && new Set(selection.optionKeys).size === selection.optionKeys.length) &&
  new Set(selections.map(({ questionKey }) => questionKey)).size === selections.length;

export function createChoiceGroupTools({ discover, registerTargets, setChecked }) {
  let observedUrl = "";
  const observedGroups = new Map();

  const list = ({ page = 1, pageSize = MAX_GROUPS } = {}) => {
    const url = location.href;
    if (url !== observedUrl) observedGroups.clear();
    observedUrl = url;
    const groups = collectGroups(discover());
    const pages = [[]];
    let currentChars = 0;
    const size = Math.min(MAX_GROUPS, Math.max(1, Math.floor(Number(pageSize) || MAX_GROUPS)));
    for (const group of groups) {
      const summary = summarizeGroup(group);
      // Use the largest serialized state so filling a group cannot shift the page boundary.
      const chars = JSON.stringify({
        ...summary,
        options: summary.options.map((option) => ({ ...option, checked: false, disabled: false })),
        selectedOptions: summary.options.map(({ key }) => key),
        selectable: false
      }).length + 1;
      if (pages.at(-1).length >= size || currentChars + chars > MAX_PAGE_CHARS) {
        pages.push([]);
        currentChars = 0;
      }
      pages.at(-1).push({ group, summary });
      currentChars += chars;
    }
    const requestedPage = Math.min(pages.length, Math.max(1, Math.floor(Number(page) || 1)));
    const entries = pages[requestedPage - 1];
    for (const { group } of entries) {
      if (group.selectable) observedGroups.set(group.questionKey, group.signature);
      else observedGroups.delete(group.questionKey);
    }
    return {
      ok: true, url, ...counts(groups), page: requestedPage, pageCount: pages.length,
      hasMore: requestedPage < pages.length,
      questions: entries.map(({ summary }) => summary)
    };
  };

  const apply = async ({ selections } = {}, canContinue, signal) => {
    const url = location.href;
    const action = "apply_choice_groups";
    const reject = (error) => ({ ok: false, action, status: "invalid_selection", verified: false, actionExecuted: false, error, url });
    if (url !== observedUrl || !validSelections(selections)) {
      return reject("请先读取当前页面的选项组，并提供不重复的组和选项，每批最多 8 组。");
    }

    const groups = collectGroups(discover());
    const groupsByKey = new Map(groups.map((group) => [group.questionKey, group]));
    const work = [];
    for (const { questionKey, optionKeys } of selections) {
      const group = groupsByKey.get(questionKey);
      if (!group?.selectable || group.signature !== observedGroups.get(questionKey)) {
        return reject(`选项组 ${questionKey} 无法唯一匹配或已经更新，请重新读取选项组。`);
      }
      if ((group.questionType === "single" && optionKeys.length !== 1) || optionKeys.some((key) => !group.options.some((option) => option.key === key))) {
        return reject(`选项组 ${questionKey} 的选项无效，请使用该组返回的选项键。`);
      }
      const changes = group.options.filter((option) => option.checked !== optionKeys.includes(option.key) &&
        (group.questionType === "multiple" || optionKeys.includes(option.key)));
      if (changes.some(({ disabled }) => disabled)) return reject(`选项组 ${questionKey} 有禁用的控件。`);
      work.push({ group, optionKeys, changes });
    }
    if (work.reduce((total, { changes }) => total + changes.length, 0) > MAX_ACTIONS) {
      return reject("本批需变更的控件过多，请分为更小的批次。");
    }

    const entries = registerTargets(work.flatMap(({ changes }) => changes.map(({ candidate }) => candidate)));
    const ids = new Map(entries.map(({ candidate, id }) => [candidate, id]));
    let attemptedActions = 0;
    let executedActions = 0;
    let failure = "";
    const results = [];
    for (const { group, optionKeys, changes } of work) {
      const result = { questionKey: group.questionKey, optionKeys, actionExecuted: false };
      results.push(result);
      if (failure) continue;
      for (const { key, candidate } of changes) {
        if (!canContinue() || location.href !== url) {
          failure = "页面或操作状态已变化，当前批次已停止。";
          break;
        }
        attemptedActions += 1;
        const changed = await setChecked({ targetId: ids.get(candidate), checked: optionKeys.includes(key) }, signal);
        if (changed.actionExecuted) {
          result.actionExecuted = true;
          executedActions += 1;
        }
        if (!changed.verified) {
          failure = changed.error || "有控件的变化无法核验，请重新读取选项组。";
          break;
        }
      }
    }

    const updated = location.href === url ? collectGroups(discover()) : [];
    const updatedByKey = new Map(updated.map((group) => [group.questionKey, group]));
    const outcomes = results.map(({ questionKey, optionKeys, actionExecuted }) => {
      const group = updatedByKey.get(questionKey);
      const selected = selectedOptions(group);
      const verified = Boolean(group?.selectable && group.signature === observedGroups.get(questionKey) && matchesSelection(selected, optionKeys));
      return {
        questionKey, selectedOptions: selected, verified, actionExecuted,
        status: verified ? (actionExecuted ? "verified" : "already_selected") : "unverified"
      };
    });
    const verified = outcomes.every((group) => group.verified);
    return {
      ok: verified, action, status: verified ? "verified" : "unverified", verified,
      actionExecuted: executedActions > 0, attemptedActions, executedActions, groups: outcomes,
      ...counts(updated), url: location.href,
      ...(!verified && { error: failure || "部分选项组的最终选中状态与请求不一致，请重新读取后补齐。" })
    };
  };

  return { list, apply };
}
