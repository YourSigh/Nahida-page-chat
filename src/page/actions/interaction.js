import { checkableKinds, composedParent, controlForLabel, inputTypeFor, isSensitive } from "../perception/semantic.js";
import { activeModal, canReceivePointer, composedContains, isDisabled, isExtensionElement, isInViewport, isScrollable, isVisible, pointerBlockReason } from "../perception/visibility.js";
import { observeAfterAction, snapshotTargetState } from "../verification/stateSnapshot.js";
import { verifyActivation, verifySelect, verifyValue } from "../verification/verifyAction.js";

// Internal-only verifier; not included in tool responses or serialized to models.
export const reverifyReboundAction = Symbol("reverifyReboundAction");

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const actionTarget = (target) => target?.clickElement || target?.element || target?.stateElement;
const stateTarget = (target) => target?.stateElement || actionTarget(target);

export const checkedActionPlan = ({ kind, current, desired }) => {
  const expectedChecked = Boolean(desired);
  if (!checkableKinds.has(kind)) return { execute: false, error: "目标不是 radio、checkbox 或 switch。" };
  if (kind === "radio" && !expectedChecked) {
    return { execute: false, error: "radio 不能直接取消选中，请选择同组中的其他选项。" };
  }
  if (current === expectedChecked) {
    return {
      execute: false,
      already: true,
      status: expectedChecked ? "already_checked" : "already_unchecked",
      actionExecuted: false,
      expectedChecked
    };
  }
  return { execute: true, expectedChecked };
};

const invalidTarget = (target, action) => {
  const clickElement = actionTarget(target);
  if (!clickElement?.isConnected) return { error: "目标已经从页面中移除，请重新读取页面状态。", action };
  if (!isVisible(clickElement)) return { error: "目标当前不可见，请先滚动或重新读取页面状态。", action };
  if (isDisabled(clickElement) || isDisabled(stateTarget(target))) return { error: "目标已禁用，无法操作。", action };
  return null;
};

const revealAndFocus = (element) => {
  try {
    element.scrollIntoView?.({ block: "center", inline: "nearest", behavior: "instant" });
    element.focus?.({ preventScroll: true });
  } catch {}
};

const blockedPointerResult = (element, action, options) => {
  try { element.scrollIntoView?.({ block: "center", inline: "nearest", behavior: "instant" }); } catch {}
  const error = pointerBlockReason(element, options);
  return error ? { ok: false, action, blocked: true, verified: false, actionExecuted: false, status: "blocked_occluded", error } : null;
};

const activate = (element, pointerOptions) => {
  if (!element?.isConnected) return false;
  try {
    if (pointerOptions) {
      element.scrollIntoView?.({ block: "center", inline: "nearest", behavior: "instant" });
      if (pointerBlockReason(element, pointerOptions)) return false;
    }
    revealAndFocus(element);
    if (pointerOptions && pointerBlockReason(element, pointerOptions)) return false;
    element.click();
    return true;
  } catch {
    return false;
  }
};

const canNavigate = (target) => {
  const clickElement = actionTarget(target);
  const stateElement = stateTarget(target);
  const tag = String(clickElement?.tagName || "").toLowerCase();
  if (target?.href || (tag === "a" && clickElement?.hasAttribute?.("href"))) return true;
  const inputType = inputTypeFor(stateElement);
  if (["submit", "image"].includes(inputType)) return true;
  if (tag === "button") {
    const type = String(clickElement.getAttribute?.("type") || "submit").toLowerCase();
    return type === "submit" && Boolean(clickElement.closest?.("form"));
  }
  return false;
};

const queuedNavigationResult = (target, action, canRunQueuedAction, signal, pointerOptions) => {
  const clickElement = actionTarget(target);
  setTimeout(() => {
    if ((!signal?.aborted || signal.reason === "turn_completed") && (!canRunQueuedAction || canRunQueuedAction())) activate(clickElement, pointerOptions);
  }, 80);
  return {
    ok: true,
    action,
    status: "queued_navigation",
    queued: true,
    verified: false,
    note: "该目标可能会跳转或提交表单，已先确认调度点击；新页面加载后请重新读取页面状态。"
  };
};

const combineObservation = (first, second) => ({
  before: first.before,
  after: second.after,
  changes: Array.from(new Set([...(first.changes || []), ...(second.changes || [])])),
  mutated: Boolean(first.mutated || second.mutated)
});

export const clickTarget = async (target, { check = false, signal, canRunQueuedAction, extensionHost } = {}) => {
  const action = check ? "check" : "click";
  const invalid = invalidTarget(target, action);
  if (invalid) return invalid;

  if (!check && checkableKinds.has(target.kind)) {
    return {
      ok: false,
      action,
      blocked: true,
      verified: false,
      error: "radio、checkbox 和 switch 不能使用 click，请使用 set_checked。"
    };
  }

  const before = snapshotTargetState(target);
  if (check && before.checked === true) {
    return {
      action,
      ...verifyActivation({
        action,
        target,
        before,
        observation: { before, after: before, changes: [], mutated: false },
        expectedChecked: true
      })
    };
  }

  const pointerOptions = check ? undefined : { extensionHost };
  const blocked = pointerOptions && blockedPointerResult(actionTarget(target), action, pointerOptions);
  if (blocked) return blocked;
  if (!check && canNavigate(target)) return queuedNavigationResult(target, action, canRunQueuedAction, signal, pointerOptions);
  const primary = actionTarget(target);
  if (!activate(primary, pointerOptions)) return { action, verified: false, actionExecuted: false, error: "目标不可点击或已被遮挡，未派发点击事件。" };

  let observation = await observeAfterAction(target, before, { timeout: 520 });
  const afterPrimary = observation.after;
  const checkable = ["radio", "checkbox", "switch"].includes(target.kind);
  const needsFallback = (check || checkable) &&
    target.stateElement &&
    target.stateElement !== primary &&
    afterPrimary.checked !== true &&
    (check || before.checked === afterPrimary.checked);
  if (needsFallback && !signal?.aborted && activate(target.stateElement)) {
    const followUp = await observeAfterAction(target, before, { timeout: 360 });
    observation = combineObservation(observation, followUp);
  }

  return {
    action,
    ...verifyActivation({ action, target, before, observation, expectedChecked: check ? true : undefined }),
    [reverifyReboundAction]: (next) =>
      verifyActivation({ action, target, before, observation: next, expectedChecked: check ? true : undefined })
  };
};

export const setCheckedTarget = async (target, { checked = true, signal, extensionHost } = {}) => {
  const action = "set_checked";
  const invalid = invalidTarget(target, action);
  if (invalid) return invalid;

  const before = snapshotTargetState(target);
  const plan = checkedActionPlan({ kind: target.kind, current: before.checked, desired: checked });
  if (plan.error) return { action, error: plan.error };
  const expectedChecked = plan.expectedChecked;
  if (plan.already) {
    return {
      action,
      ...verifyActivation({
        action,
        target,
        before,
        observation: { before, after: before, changes: [], mutated: false },
        expectedChecked
      })
    };
  }

  const primary = actionTarget(target);
  const pointerOptions = { extensionHost };
  const blocked = blockedPointerResult(primary, action, pointerOptions);
  if (blocked) return blocked;
  if (!activate(primary, pointerOptions)) return { action, verified: false, actionExecuted: false, error: "无法向目标派发设置状态事件。" };
  let observation = await observeAfterAction(target, before, { timeout: 520 });
  const delegatesToNative = String(primary.tagName || "").toLowerCase() === "label" && controlForLabel(primary) === target.stateElement;
  const needsFallback = target.stateElement &&
    target.stateElement !== primary &&
    !delegatesToNative &&
    observation.after.checked !== expectedChecked &&
    before.checked === observation.after.checked;
  if (needsFallback && !signal?.aborted && !pointerBlockReason(primary, pointerOptions) && activate(target.stateElement)) {
    const followUp = await observeAfterAction(target, before, { timeout: 360 });
    observation = combineObservation(observation, followUp);
  }

  return {
    action,
    ...verifyActivation({ action, target, before, observation, expectedChecked }),
    [reverifyReboundAction]: (next) =>
      verifyActivation({ action, target, before, observation: next, expectedChecked })
  };
};

const setNativeValue = (element, value) => {
  const tag = String(element?.tagName || "").toLowerCase();
  if (tag === "input") {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (setter) setter.call(element, value);
    else element.value = value;
    return;
  }
  if (tag === "textarea") {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    if (setter) setter.call(element, value);
    else element.value = value;
    return;
  }
  element.textContent = value;
};

const dispatchInputEvents = (element, inputType, data) => {
  try {
    element.dispatchEvent(new InputEvent("input", {
      bubbles: true,
      composed: true,
      inputType,
      data
    }));
  } catch {
    element.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  }
  element.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
};

export const typeIntoTarget = async (target, { text = "", clear = true } = {}) => {
  const action = "type";
  const invalid = invalidTarget(target, action);
  if (invalid) return invalid;
  const element = stateTarget(target);
  const tag = String(element?.tagName || "").toLowerCase();
  const editable = ["input", "textarea"].includes(tag) || element?.isContentEditable || element?.getAttribute?.("contenteditable") === "true";
  if (!editable) return { action, error: "目标不是可输入的文本框。" };
  const inputType = inputTypeFor(element);
  if (["file", "checkbox", "radio", "button", "submit", "reset", "image"].includes(inputType)) {
    return { action, error: `不支持向 ${inputType} 输入文字。` };
  }
  const inputText = String(text ?? "");
  if (inputText.length > 20_000) return { action, error: "输入内容过长（最多 20000 个字符）。" };

  const before = snapshotTargetState(target);
  const nextValue = clear === false ? `${before.value}${inputText}` : inputText;
  try {
    revealAndFocus(element);
    setNativeValue(element, nextValue);
    dispatchInputEvents(element, clear === false ? "insertText" : "insertReplacementText", inputText);
  } catch (error) {
    return { action, error: `输入失败: ${String(error?.message || error)}` };
  }
  const observation = await observeAfterAction(target, before, { timeout: 420 });
  const verify = (next) => verifyValue({
    observation: next, expectedValue: nextValue, sensitive: isSensitive(element) || next.after.sensitive
  });
  return { action, ...verify(observation), [reverifyReboundAction]: verify };
};

export const selectOptionInTarget = async (target, { value, label } = {}) => {
  const action = "select_option";
  const invalid = invalidTarget(target, action);
  if (invalid) return invalid;
  const element = stateTarget(target);
  if (!(element instanceof HTMLSelectElement)) return { action, error: "目标不是原生 select。" };

  const wantedValue = value == null ? null : String(value);
  const wantedLabel = label == null ? null : String(label);
  const option = Array.from(element.options).find((item) =>
    (wantedValue != null && item.value === wantedValue) ||
    (wantedLabel != null && (item.label === wantedLabel || item.textContent?.trim() === wantedLabel))
  );
  if (!option) {
    return {
      action,
      error: "没有找到匹配选项。",
      options: Array.from(element.options).slice(0, 50).map((item) => ({ value: item.value, label: String(item.label || item.textContent || "").trim().slice(0, 120) }))
    };
  }

  const before = snapshotTargetState(target);
  try {
    revealAndFocus(element);
    element.value = option.value;
    element.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    element.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
  } catch (error) {
    return { action, error: `选择失败: ${String(error?.message || error)}` };
  }
  const observation = await observeAfterAction(target, before, { timeout: 420 });
  const expectedLabel = option.label || option.textContent?.trim() || "";
  const verify = (next) => verifySelect({ observation: next, expectedValue: option.value, expectedLabel });
  return { action, ...verify(observation), [reverifyReboundAction]: verify };
};

export const pressKeyOnTarget = async (target, { key } = {}) => {
  const action = "press_key";
  const element = stateTarget(target) || document.activeElement || document.body;
  const keyName = String(key || "").trim();
  if (!keyName || keyName.length > 40) return { action, error: "key 必填且长度不能超过 40。" };
  const before = snapshotTargetState({ ...target, stateElement: element, clickElement: element });
  try {
    revealAndFocus(element);
    const init = { key: keyName, bubbles: true, composed: true, cancelable: true };
    const down = element.dispatchEvent(new KeyboardEvent("keydown", init));
    element.dispatchEvent(new KeyboardEvent("keypress", init));
    const up = element.dispatchEvent(new KeyboardEvent("keyup", init));
    const observation = await observeAfterAction({ ...target, stateElement: element, clickElement: element }, before, { timeout: 420 });
    const verified = observation.changes.length > 0;
    return {
      ok: verified,
      action,
      status: verified ? "verified" : "dispatched_unverified",
      verified,
      actionExecuted: true,
      key: keyName,
      defaultNotPrevented: down && up,
      evidence: {
        before: { checked: before.checked, value: before.sensitive ? "[已隐藏]" : before.value.slice(0, 120) },
        after: { checked: observation.after.checked, value: observation.after.sensitive ? "[已隐藏]" : observation.after.value.slice(0, 120) },
        changed: observation.changes,
        mutated: observation.mutated
      },
      ...(verified ? {} : { error: "按键事件已派发，但未检测到可验证变化。请重新读取页面状态确认。" })
    };
  } catch (error) {
    return { action, error: `按键失败: ${String(error?.message || error)}` };
  }
};

const scrollPosition = (node) => node === window
  ? { x: Math.round(window.scrollX), y: Math.round(window.scrollY) }
  : { x: Math.round(node.scrollLeft), y: Math.round(node.scrollTop) };

const scrollInDirection = async (node, direction, distance) => {
  const before = scrollPosition(node);
  if (direction === "top") node.scrollTo({ top: 0, behavior: "instant" });
  else if (direction === "bottom") node.scrollTo({ top: node === window ? document.documentElement.scrollHeight : node.scrollHeight, behavior: "instant" });
  else {
    const sign = direction === "up" || direction === "left" ? -1 : 1;
    node.scrollBy({
      left: direction === "left" || direction === "right" ? sign * distance : 0,
      top: direction === "up" || direction === "down" ? sign * distance : 0,
      behavior: "instant"
    });
  }
  await delay(80);
  const after = scrollPosition(node);
  return { before, after, moved: before.x !== after.x || before.y !== after.y };
};

const canScrollInDirection = (node, direction) => {
  if (!isScrollable(node) || !isVisible(node) || !isInViewport(node)) return false;
  const style = window.getComputedStyle(node);
  const horizontal = direction === "left" || direction === "right";
  if (!["auto", "scroll", "overlay"].includes(horizontal ? style.overflowX : style.overflowY)) return false;
  if (!horizontal) return ["top", "up"].includes(direction)
    ? node.scrollTop > 0
    : node.scrollHeight - node.clientHeight - node.scrollTop > 1;
  const range = node.scrollWidth - node.clientWidth;
  const rtl = style.direction === "rtl";
  return direction === "left"
    ? node.scrollLeft > (rtl ? -range + 1 : 0)
    : node.scrollLeft < (rtl ? 0 : range - 1);
};

const scrollContainerFor = ({ direction, modal, extensionHost }) => {
  const eligible = (node) => node && !isExtensionElement(node, extensionHost) && (!modal || composedContains(modal, node)) && canScrollInDirection(node, direction);
  for (let node = document.activeElement, depth = 0; node && depth < 40; node = composedParent(node), depth += 1) {
    if (eligible(node)) return { node };
  }
  const scope = modal || document;
  const matches = (modal ? [modal] : []).concat(Array.from(scope.querySelectorAll(
    "div, section, main, article, aside, nav, ul, ol, pre, table, td, th, dialog"
  ))).filter(eligible);
  return { node: matches.length === 1 ? matches[0] : null, ambiguous: matches.length > 1 };
};

export const scrollTarget = async ({ target, direction = "down", amount = 600, extensionHost } = {}) => {
  const action = "scroll";
  const dir = String(direction || "down").toLowerCase();
  if (!["up", "down", "left", "right", "top", "bottom"].includes(dir)) {
    return { action, error: "direction 只能是 up、down、left、right、top 或 bottom。" };
  }
  const distance = Math.min(10_000, Math.max(1, Math.abs(Number(amount) || 600)));
  const element = target ? actionTarget(target) : null;
  try {
    const modal = activeModal({ extensionHost });
    if (element && modal && !composedContains(modal, element)) {
      return { ok: false, action, blocked: true, verified: false, actionExecuted: false, status: "blocked_occluded", error: "页面有模态对话框，请选择对话框内的滚动容器。" };
    }
    const stationary = scrollPosition(element || window);
    let result = modal && !element ? { before: stationary, after: stationary, moved: false }
      : await scrollInDirection(element || window, dir, distance);
    let scope = element ? "container" : "window";
    let ambiguous = false;
    if (!result.moved && !element) {
      const fallback = scrollContainerFor({ direction: dir, modal, extensionHost });
      ambiguous = fallback.ambiguous;
      if (fallback.node) {
        result = await scrollInDirection(fallback.node, dir, distance);
        scope = "container";
      }
    }
    const { before, after, moved } = result;
    const summary = { action, direction: dir, amount: distance, scope, before, after };
    return moved
      ? { ...summary, ok: true, status: "verified", verified: true }
      : { ...summary, ok: false, status: "unverified", verified: false, error: ambiguous
        ? "检测到多个可滚动容器。请先找到所需的滚动容器，再传入 targetId。"
        : "滚动位置没有变化，可能已经到达边界或目标不是可滚动容器。" };
  } catch (error) {
    return { action, error: `滚动失败: ${String(error?.message || error)}` };
  }
};
