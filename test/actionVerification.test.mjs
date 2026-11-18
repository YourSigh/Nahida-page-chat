import assert from "node:assert/strict";
import test from "node:test";
import { createChatTurn } from "../src/content/chatTurn.js";
import { clickTarget, selectOptionInTarget, setCheckedTarget, typeIntoTarget } from "../src/page/actions/interaction.js";

const browserFixture = (t) => {
  const globals = {
    Element: class {},
    HTMLInputElement: class {},
    HTMLSelectElement: class {},
    document: { activeElement: null, querySelectorAll: () => [] },
    location: { href: "https://example.test/" },
    requestAnimationFrame: (callback) => setTimeout(callback, 0),
    cancelAnimationFrame: clearTimeout
  };
  for (const [key, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
  }
};

const element = (tagName, attrs = {}) => ({
  tagName,
  nodeType: 1,
  isConnected: true,
  value: "",
  getAttribute: (name) => attrs[name] ?? null,
  getBoundingClientRect: () => ({ width: 20, height: 20 })
});

const target = (node, kind, control = node) => ({ clickElement: node, stateElement: control, kind });

test("a click returns before/after evidence rather than throwing after dispatch", async (t) => {
  browserFixture(t);
  const attrs = { "aria-expanded": "false" };
  const button = element("BUTTON", attrs);
  let clicks = 0;
  button.click = () => { clicks++; attrs["aria-expanded"] = "true"; };
  const result = await clickTarget(target(button, "button"));
  assert.equal(clicks, 1);
  assert.equal(result.verified, true);
  assert.equal(result.evidence.before.ariaExpanded, "false");
  assert.equal(result.evidence.after.ariaExpanded, "true");
});

test("a dispatched click without an observable effect is reported as unverified", async (t) => {
  browserFixture(t);
  const button = element("BUTTON");
  let clicks = 0;
  button.click = () => { clicks++; };
  const result = await clickTarget(target(button, "button"));
  assert.equal(clicks, 1);
  assert.equal(result.status, "unverified");
  assert.equal(result.actionExecuted, true);
  assert.deepEqual(result.evidence.changed, []);
});

test("already-checked and fallback actions preserve verification evidence", async (t) => {
  browserFixture(t);
  const input = element("INPUT", { type: "checkbox" });
  input.checked = true;
  let clicks = 0;
  input.click = () => { clicks++; input.checked = true; };
  const already = await setCheckedTarget(target(input, "checkbox"), { checked: true });
  assert.equal(already.status, "already_checked");
  assert.equal(already.actionExecuted, false);
  assert.equal(clicks, 0);
  assert.equal(already.evidence.before.checked, true);

  input.checked = false;
  const label = element("LABEL");
  label.click = () => {};
  const changed = await setCheckedTarget(target(label, "checkbox", input), { checked: true });
  assert.equal(clicks, 1);
  assert.equal(changed.verified, true);
  assert.equal(changed.evidence.before.checked, false);
  assert.equal(changed.evidence.after.checked, true);
});

test("typing and selecting report the original and new values", async (t) => {
  browserFixture(t);
  const input = element("INPUT", { type: "text" });
  input.value = "old";
  input.dispatchEvent = () => true;
  const typed = await typeIntoTarget(target(input, "input"), { text: "new" });
  assert.equal(typed.verified, true);
  assert.equal(typed.evidence.before.value, "old");
  assert.equal(typed.evidence.after.value, "new");

  const select = Object.assign(new HTMLSelectElement(), element("SELECT"), {
    value: "a",
    options: [{ value: "a", label: "A" }, { value: "b", label: "B" }],
    dispatchEvent: () => true
  });
  const selected = await selectOptionInTarget(target(select, "select"), { value: "b" });
  assert.equal(selected.verified, true);
  assert.equal(selected.evidence.before.selectedValue, "a");
  assert.equal(selected.evidence.after.selectedValue, "b");
});

test("stopping before a queued navigation prevents the click", async (t) => {
  browserFixture(t);
  const link = element("A", { href: "/next" });
  link.hasAttribute = (name) => name === "href";
  let clicks = 0;
  link.click = () => { clicks++; };
  const controller = new AbortController();
  const result = await clickTarget(target(link, "link"), { signal: controller.signal });
  assert.equal(result.status, "queued_navigation");
  assert.equal(result.verified, false);
  controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(clicks, 0);
});

test("rechecking a replacement input compares the actual value to the requested one", async (t) => {
  browserFixture(t);
  const input = element("INPUT", { type: "text" });
  input.value = "original";
  input.dispatchEvent = () => { input.isConnected = false; return true; };
  const result = await typeIntoTarget(target(input, "textbox"), { text: "requested" });
  assert.equal(result.verified, false);
  const { reverifyReboundAction } = await import("../src/page/actions/interaction.js");
  const observation = {
    before: result.evidence.before,
    after: { ...result.evidence.after, connected: true, value: "different" },
    changes: ["value"],
    mutated: true
  };
  assert.equal(result[reverifyReboundAction](observation).verified, false);
  observation.after.value = "requested";
  assert.equal(result[reverifyReboundAction](observation).verified, true);
});

test("a controlled field that rolls back shortly after input is not reported as verified", async (t) => {
  browserFixture(t);
  const input = element("INPUT", { type: "text" });
  input.value = "original";
  input.dispatchEvent = (event) => {
    if (event.type === "input") setTimeout(() => { input.value = "original"; }, 30);
    return true;
  };
  const result = await typeIntoTarget(target(input, "textbox"), { text: "requested" });
  assert.equal(result.verified, false);
  assert.equal(result.evidence.after.value, "original");
});

test("normal turn completion does not cancel an already queued navigation", async (t) => {
  browserFixture(t);
  const link = element("A", { href: "/next" });
  link.hasAttribute = (name) => name === "href";
  let clicks = 0;
  link.click = () => { clicks++; };
  const controller = new AbortController();
  await clickTarget(target(link, "link"), { signal: controller.signal });
  controller.abort("turn_completed");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(clicks, 1);
});

test("queued navigation follows the actual chat port's terminal outcome", async (t) => {
  browserFixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const channel = () => {
    const listeners = new Set();
    return {
      addListener: fn => listeners.add(fn),
      removeListener: fn => listeners.delete(fn),
      emit(message) { for (const fn of [...listeners]) fn(message); }
    };
  };
  const cases = [
    ["turn_completed", (port) => port.onMessage.emit({ type: "done" })],
    ["incomplete", (port) => port.onMessage.emit({ type: "done", status: "incomplete" })],
    ["error", (port) => port.onMessage.emit({ type: "error", error: "server_error" })],
    ["disconnected", (port) => port.onDisconnect.emit()],
    ["stopped", (_port, turn) => turn.stop()],
    ["timeout", () => t.mock.timers.tick(1)]
  ];
  for (const [reason, finish] of cases) {
    const port = { onMessage: channel(), onDisconnect: channel(), postMessage() {}, disconnect() {} };
    const turn = createChatTurn(port, "navigation", { onMessage() {}, onFinish() {} });
    turn.post({ type: "chat" });
    // Queue immediately before the idle deadline to exercise a timeout while
    // navigation is still pending, without timing-dependent sleeps.
    if (reason === "timeout") t.mock.timers.tick(179_999);
    const link = element("A", { href: "/next" });
    link.hasAttribute = name => name === "href";
    let clicks = 0;
    link.click = () => { clicks++; };
    const result = await clickTarget(target(link, "link"), { signal: turn.signal });
    assert.equal(result.status, "queued_navigation");
    finish(port, turn);
    assert.equal(turn.signal.reason, reason);
    t.mock.timers.tick(100);
    assert.equal(clicks, reason === "turn_completed" ? 1 : 0, reason);
  }
});
