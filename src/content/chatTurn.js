import { acceptTurnMessage } from "../common/streamProtocol.js";

// Chrome only notifies the other end of a port when disconnect() is called.
// Finish local cancellation synchronously so a new turn can start immediately.
export function createChatTurn(port, turnId, { onMessage, onFinish }) {
  const controller = new AbortController();
  let lastSeq = 0;
  let idleTimer;

  function finish(outcome) {
    if (controller.signal.aborted) return;
    clearTimeout(idleTimer);
    port.onMessage.removeListener(receive);
    port.onDisconnect.removeListener(disconnected);
    const reason = outcome.type === "done"
      ? (outcome.status === "incomplete" ? "incomplete" : "turn_completed")
      : outcome.type;
    controller.abort(reason);
    try { port.disconnect(); } catch {}
    onFinish(outcome);
  }

  function renewTimeout() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => finish({ type: "timeout" }), 180_000);
  }

  function receive(message) {
    const result = acceptTurnMessage(turnId, lastSeq, message);
    if (!result.accepted) return;
    lastSeq = result.lastSeq;
    if (message.type === "done" || message.type === "error") {
      finish(message);
      return;
    }
    renewTimeout();
    onMessage(message);
  }

  function disconnected() {
    finish({ type: "disconnected", detail: globalThis.chrome?.runtime?.lastError?.message });
  }

  port.onMessage.addListener(receive);
  port.onDisconnect.addListener(disconnected);
  return {
    signal: controller.signal,
    stop() { finish({ type: "stopped" }); },
    post(message) {
      if (controller.signal.aborted) return;
      try {
        port.postMessage(message);
        if (!controller.signal.aborted) renewTimeout();
      } catch (error) {
        finish({ type: "disconnected", detail: error.message });
      }
    }
  };
}
