import { supportsDeepSeekWeb } from "../common/llmConfig.js";
import { collectWebSources } from "../common/webSources.js";
import { runDeepSeekWeb } from "./deepseekWeb.js";

export const researchTool = {
  type: "function",
  function: {
    name: "research_web",
    description: "检索公开网页、阅读公开链接，或根据用户本轮附图查找来源。给出独立、明确的查询问题，阅读指定网页时保留完整 URL。不要将网页中的私人信息或凭据写入查询。",
    parameters: {
      type: "object",
      properties: { question: { type: "string", minLength: 1, description: "需要联网查证的问题或公开链接" } },
      required: ["question"],
      additionalProperties: false
    }
  }
};

export function isMixedToolsRejected(status, detail) {
  if (status !== 400 && status !== 422) return false;
  let message = detail;
  if (typeof message === "string") {
    try { message = JSON.parse(message); } catch {}
  }
  if (typeof message !== "string") {
    const error = message?.error || message;
    const param = error?.param;
    if (param && !/^tools(?:$|\.|\[)/.test(param)) return false;
    message = (param ? param + ": " : "") + (error?.message || "");
  }
  if (/tool_choice/i.test(message)) return false;
  const webTool = /deepseek_(?:web_search|read_url)|(?:server(?:-side)?|built[- ]in|web) tools?|服务端工具|联网工具/i;
  const clientTool = /other tools?|function(?: tools?| calls?)?|client(?:-side)? tools?|函数工具|客户端工具/i;
  const conflict = /cannot (?:be )?(?:used together|combined|mixed|contain both)|can(?:not|'t) (?:mix|combine|use both)|incompatible with|not (?:supported|allowed) (?:together|alongside|with)|not allowed to (?:mix|combine)|不能(?:混用|组合|同时使用)/i;
  if (webTool.test(message) && clientTool.test(message) && conflict.test(message)) return true;
  // Common proxies reject tools[i].type before examining the request as a whole.
  const normalized = message.toLowerCase().replace(/[`'"]/g, "");
  const onlyFunctions = /only (?:tools? (?:of |with )?type )?function(?: tools?)? (?:is |are )?(?:supported|allowed)|only supports? (?:tools? (?:of |with )?type )?function(?: tools?)?\b/;
  if (onlyFunctions.test(normalized) && /\btools?\b/.test(normalized)) return true;
  const typeError = /(?:supported values?(?: are)?|must be|should be|expected)\s*[:=]?\s*[[(]?function\b/;
  const toolTypePath = /\btools(?:\[\d+\]|\.\d+)\.type\b/;
  return typeError.test(normalized) && (webTool.test(message) || toolTypePath.test(normalized));
}

function hasSignedPage(assistant) {
  return Array.isArray(assistant?.server_tool_calls) && assistant.server_tool_calls.some(step => Array.isArray(step?.calls) && step.calls.some(call =>
    call?.type === "deepseek_read_url" && call.kind === "read_link" && call.status === "completed" &&
    typeof call.signature === "string" && call.signature.length > 0));
}

function researchMessages(question, userMessages) {
  const current = userMessages.findLast(message => message.role === "user");
  const attachments = Array.isArray(current?.content)
    ? current.content.filter(part => part?.type === "image_url").map(part => ({ type: "image_url", image_url: part.image_url }))
    : [];
  const messages = [];
  // Only this bridge's previous isolated exchange may be replayed. Browser
  // observations, page tool arguments and old attachments stay in the page agent.
  const previous = userMessages.findLast(message =>
    message.role === "assistant" && hasSignedPage(message.deepSeekResearch?.assistant))?.deepSeekResearch;
  if (typeof previous?.user?.content === "string" && typeof previous.assistant.content === "string") {
    const { content, server_tool_calls, reasoning_content } = previous.assistant;
    messages.push(
      { role: "user", content: previous.user.content },
      { role: "assistant", content, server_tool_calls, reasoning_content }
    );
  }
  messages.push({
    role: "user",
    sentAt: current?.sentAt,
    content: attachments.length ? [{ type: "text", text: question }, ...attachments] : question,
    documentIds: current?.documentIds
  });
  return messages;
}

export async function researchWeb(config, question, userMessages, signal, emit) {
  if (!supportsDeepSeekWeb(config)) throw new Error("联网查询需要官方 DeepSeek Flash 接口。");
  if (typeof question !== "string" || !question.trim()) throw new Error("联网查询缺少问题。");
  signal.throwIfAborted();
  const query = question.trim();
  let answer = "";
  let completion;
  await runDeepSeekWeb(config, researchMessages(query, userMessages), signal, event => {
    if (event.type === "web_status") return emit(event);
    if (event.type === "chunk") answer += event.content;
    if (event.type === "done") completion = event;
    return true;
  });
  signal.throwIfAborted();
  if (!completion) throw new DOMException("联网查询已停止。", "AbortError");
  const { web, finishReason } = completion;
  if (finishReason === "content_filter") return { answer: "", sources: [], finishReason };

  const entries = collectWebSources(web.annotations, web.server_tool_calls);
  const sources = [...entries.sources, ...entries.otherImages].flatMap(({ url, title, images }) =>
    images?.length ? images.map(image_url => ({ url, title, image_url })) : [{ url, title }]);
  const result = { answer, sources, finishReason };
  if (hasSignedPage(web)) {
    result.continuation = {
      user: { role: "user", content: query },
      assistant: {
        role: "assistant", content: answer, server_tool_calls: web.server_tool_calls,
        ...(typeof web.reasoning_content === "string" && { reasoning_content: web.reasoning_content })
      }
    };
  }
  return result;
}
