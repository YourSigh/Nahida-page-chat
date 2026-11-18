export const TOOL_LIMIT_NOTICE = "操作未完成：已达到工具调用上限，尚未完成最终验证。";

export const parseSseLine = (line) => {
  const trimmed = String(line || "").trim();
  if (!trimmed || !trimmed.startsWith("data:")) return null;
  const data = trimmed.slice(5).trimStart();
  if (data === "[DONE]") return { done: true, content: "" };
  if (!data) return null;
  const json = JSON.parse(data);
  if (json.error) throw new Error(String(json.error.message || "模型生成失败"));
  const choice = json.choices?.[0];
  const delta = choice?.delta || {};
  return {
    done: false,
    content: typeof delta.content === "string" ? delta.content : "",
    ...(typeof delta.reasoning_content === "string" && { reasoning: delta.reasoning_content }),
    ...(delta.tool_calls && { toolCalls: delta.tool_calls }),
    ...(choice?.server_tool_event && { webEvent: choice.server_tool_event }),
    ...(delta.server_tool_calls && { serverToolCalls: delta.server_tool_calls }),
    ...(delta.annotations && { annotations: delta.annotations }),
    ...(typeof delta.title === "string" && { title: delta.title }),
    ...(choice?.finish_reason && { finishReason: choice.finish_reason })
  };
};

// Each chat-completion event is a single data line. Keep the decoder and the
// unfinished line across reads, including when a UTF-8 character is split.
export async function* readCompletionEvents(response) {
  const reader = response.body?.getReader?.();
  if (!reader) throw new Error("模型没有返回可读取的流式响应");
  const decoder = new TextDecoder();
  let buffer = "";
  let finished = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const lines = buffer.split("\n");
      buffer = done ? "" : lines.pop();
      for (const line of lines) {
        const event = parseSseLine(line);
        if (!event) continue;
        if (event.finishReason || event.done) finished = true;
        yield event;
        if (event.done) return;
      }
      if (done) break;
    }
    if (!finished) throw new Error("回复流意外中断，请重新发送。");
  } finally {
    try { await reader.cancel(); } catch {}
    reader.releaseLock();
  }
}

export const createSendGate = () => {
  let state = "idle";
  return {
    tryAcquire() {
      if (state !== "idle") return false;
      state = "pending";
      return true;
    },
    markStreaming() {
      state = "streaming";
    },
    release() {
      state = "idle";
    },
    get state() {
      return state;
    }
  };
};

export const acceptTurnMessage = (currentTurnId, lastSeq, message) => {
  if (!message || (message.turnId && message.turnId !== currentTurnId)) {
    return { accepted: false, lastSeq };
  }
  const seq = Number(message.seq);
  if (Number.isFinite(seq) && seq <= lastSeq) return { accepted: false, lastSeq };
  return { accepted: true, lastSeq: Number.isFinite(seq) ? seq : lastSeq };
};
