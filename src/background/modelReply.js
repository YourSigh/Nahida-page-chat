import { readCompletionEvents } from "../common/streamProtocol.js";

function describeWebEvent({ type, call }) {
  if (!call || !["call_started", "call_completed"].includes(type)) return "";
  const action = call.action || {};
  const task = {
    search: call.kind?.includes("image") ? "搜索图片" : "搜索网页",
    read_link: "阅读链接",
    open_page: "打开网页",
    find_in_page: "查找页内文字"
  }[action.type] || "联网检索";
  const detail = (Array.isArray(action.queries) ? action.queries.join("、") : action.pattern || action.url || "").slice(0, 180);
  const status = type === "call_started" ? "正在" + task : task + (call.status === "failed" ? "失败" : "完成");
  return detail ? status + " · " + detail : status;
}

async function* completionEvents(response, streaming) {
  if (streaming && !response.headers?.get("content-type")?.includes("application/json")) {
    yield* readCompletionEvents(response);
    return;
  }
  // Some servers return a regular completion even when stream was requested.
  const json = await response.json();
  if (json.error) throw new Error(String(json.error.message || "模型生成失败"));
  const choice = json.choices?.[0];
  const message = choice?.message;
  if (!message) throw new Error("模型未返回有效消息");
  yield {
    content: message.content, reasoning: message.reasoning_content,
    toolCalls: message.tool_calls, finishReason: choice.finish_reason,
    serverToolCalls: message.server_tool_calls, annotations: message.annotations, title: message.title
  };
}

export async function readModelReply(response, streaming, signal, emit) {
  const calls = new Map();
  let content = "";
  let reasoning;
  let finishReason;
  let serverToolCalls = [];
  let annotations = [];
  let title;
  for await (const event of completionEvents(response, streaming)) {
    if (signal?.aborted) return null;
    if (typeof event.reasoning === "string") {
      reasoning = (reasoning || "") + event.reasoning;
      if (event.reasoning && emit({ type: "reasoning", content: event.reasoning }) === false) return null;
    }
    if (event.content) {
      content += event.content;
      if (emit({ type: "chunk", content: event.content }) === false) return null;
    }
    if (event.finishReason) finishReason = event.finishReason;
    if (event.webEvent?.type === "step_reasoning_done") reasoning = "";
    if (event.webEvent) {
      const text = describeWebEvent(event.webEvent);
      if (text && emit({ type: "web_status", text }) === false) return null;
    }
    if (Array.isArray(event.serverToolCalls)) serverToolCalls = event.serverToolCalls;
    if (Array.isArray(event.annotations)) annotations = event.annotations;
    if (typeof event.title === "string") title = event.title.slice(0, 120);
    for (const [position, delta] of (event.toolCalls || []).entries()) {
      const index = delta.index ?? position;
      if (!calls.has(index)) calls.set(index, { id: "tool-" + index, name: "", arguments: "" });
      const call = calls.get(index);
      if (delta.id) call.id = delta.id;
      if (delta.function?.name) call.name += delta.function.name;
      const args = delta.function?.arguments;
      if (args != null) call.arguments += typeof args === "string" ? args : JSON.stringify(args);
    }
  }
  // Parallel call deltas may arrive interleaved. Dispatch in the order requested.
  const toolCalls = [...calls].sort(([a], [b]) => a - b).map(([, call]) => call);
  if (["length", "content_filter"].includes(finishReason)) toolCalls.length = 0;
  if ((finishReason === "tool_calls" && !toolCalls.length) || toolCalls.some(call => !call.name)) {
    throw new Error("模型没有返回完整的工具调用");
  }
  return { content, reasoning, toolCalls, finishReason, serverToolCalls, annotations, title };
}
