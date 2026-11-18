const TOOL_TIMEOUT_MS = 90_000;

export const safePost = (port, message) => {
  try {
    port.postMessage(message);
    return true;
  } catch {
    return false;
  }
};

export async function requestTool(port, name, args, signal) {
  signal?.throwIfAborted();
  const id = Date.now() + "-" + Math.random().toString(16).slice(2);
  return await new Promise((resolve, reject) => {
    let timer = 0;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      timer = 0;
      port.onMessage.removeListener(onMessage);
      port.onDisconnect.removeListener(onDisconnect);
      signal?.removeEventListener("abort", onAbort);
    };
    const onMessage = (message) => {
      if (message?.type !== "tool_result" || message?.id !== id) return;
      cleanup();
      resolve(message.result || {});
    };
    const onDisconnect = () => {
      cleanup();
      reject(new Error("页面已离开，页面操作已停止。"));
    };
    const onAbort = () => {
      cleanup();
      reject(signal.reason);
    };
    timer = setTimeout(() => {
      cleanup();
      reject(new Error("等待页面操作确认超时（" + name + "）。"));
    }, TOOL_TIMEOUT_MS);
    port.onMessage.addListener(onMessage);
    port.onDisconnect.addListener(onDisconnect);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (!safePost(port, { type: "tool", id, name, args: args || {} })) {
      cleanup();
      reject(new Error("无法将页面操作发送到当前标签页。"));
    }
  });
}

export const createTurnEmitter = (port, turnId) => {
  let seq = 0;
  return (message) => safePost(port, {
    ...message,
    turnId: String(turnId || ""),
    seq: ++seq
  });
};
