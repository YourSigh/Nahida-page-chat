import assert from "node:assert/strict";
import test from "node:test";
import { createChatTurn } from "../src/content/chatTurn.js";

function eventChannel() {
  const listeners = new Set();
  return {
    addListener(fn) { listeners.add(fn); },
    removeListener(fn) { listeners.delete(fn); },
    send(message) { for (const fn of [...listeners]) fn(message); }
  };
}

function fixture() {
  const messages = [];
  const outcomes = [];
  const port = {
    onMessage: eventChannel(),
    onDisconnect: eventChannel(),
    postMessage() {},
    // As in Chrome, a disconnect initiated by this end sends no local event.
    disconnect() {}
  };
  const turn = createChatTurn(port, "current", {
    onMessage: (msg) => messages.push(msg),
    onFinish: (outcome) => outcomes.push(outcome)
  });
  return { messages, outcomes, port, turn };
}

test("local stop releases the turn immediately and ignores delayed replies", () => {
  const { port, turn, messages, outcomes } = fixture();
  turn.post({ type: "chat" });
  turn.stop();
  assert.equal(turn.signal.aborted, true);
  port.onMessage.send({ type: "chunk", content: "stale", seq: 1 });
  port.onDisconnect.send();
  turn.stop();
  assert.deepEqual(messages, []);
  assert.deepEqual(outcomes, [{ type: "stopped" }]);
});

test("progress renews the idle timeout and stale messages do not keep a turn alive", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { port, turn, messages, outcomes } = fixture();
  turn.post({ type: "chat" });
  t.mock.timers.tick(160_000);
  port.onMessage.send({ type: "web_status", turnId: "current", seq: 1, text: "检索中" });
  t.mock.timers.tick(160_000);
  port.onMessage.send({ type: "web_status", turnId: "current", seq: 1, text: "重复" });
  port.onMessage.send({ type: "done", turnId: "previous", seq: 2 });
  assert.equal(messages.length, 1);
  assert.equal(outcomes.length, 0);
  t.mock.timers.tick(20_000);
  assert.deepEqual(outcomes, [{ type: "timeout" }]);
});

test("a failed send and a disconnect produce one terminal event", () => {
  const { port, turn, outcomes } = fixture();
  port.postMessage = () => { throw new Error("closed"); };
  turn.post({ type: "chat" });
  port.onDisconnect.send();
  assert.equal(turn.signal.aborted, true);
  assert.deepEqual(outcomes, [{ type: "disconnected", detail: "closed" }]);
});
