import { PURE_MODE_KEY } from "../common/chatMode.js";
import { LLM_CONFIG_KEY, isOfficialDeepSeek, normalizeLlmConfig } from "../common/llmConfig.js";
import { ASR_MAX_BYTES, decodeBase64, encodeBase64 } from "../common/speech.js";

const speechBase = "https://api.deepseek.com/v1/tools/";
const defaults = { apiBaseUrl: process.env.LLM_API_BASE_URL, model: process.env.LLM_MODEL };

async function speechRequest(name, body, headers, signal) {
  const response = await fetch(speechBase + name, { method: "POST", redirect: "error", headers, body, signal });
  if (!response.ok) {
    const operation = name === "tts" ? "语音合成" : "语音识别";
    const messages = { 400: "内容或格式不受支持", 401: "请检查 API Key", 402: "账户余额不足",
      413: "音频超过服务限制", 429: "请求过于频繁", 503: "服务繁忙", 504: "请求超时" };
    throw new Error(operation + "失败（" + response.status + "）" + (messages[response.status] || ""));
  }
  return response;
}

export async function runSpeech(config, request, signal, emit) {
  if (!isOfficialDeepSeek(config) || !config.apiKey) throw new Error("请在设置中配置 DeepSeek 官方服务。");
  const headers = { Authorization: "Bearer " + config.apiKey };
  if (request?.type === "asr") {
    if (typeof request.audio !== "string" || !request.audio.length || request.audio.length > Math.ceil(ASR_MAX_BYTES / 3) * 4) {
      throw new Error("请选择 8 MiB 以内的音频文件。");
    }
    const bytes = decodeBase64(request.audio);
    if (!bytes.length || bytes.length > ASR_MAX_BYTES) throw new Error("音频大小不符合要求。");
    const form = new FormData();
    form.append("file", new Blob([bytes], { type: "audio/wav" }), "speech.wav");
    const response = await speechRequest("asr", form, headers, signal);
    const { text } = await response.json();
    if (typeof text !== "string" || !text.trim()) throw new Error("音频中没有识别到文字。");
    if (!signal.aborted) emit({ type: "done", text: text.trim() });
    return;
  }
  if (request?.type !== "tts" || typeof request.text !== "string" || !request.text.trim()) throw new Error("没有可朗读的回答。");
  const text = request.text;
  const cost = Array.from(text).length + (text.match(/\p{Script=Han}/gu) || []).length;
  const body = JSON.stringify({ text, format: "pcm", filter_markdown: true });
  if (cost > 10000 || new TextEncoder().encode(body).length > 65536) throw new Error("单次朗读的文字过长。");
  const response = await speechRequest("tts", body,
    { ...headers, "Content-Type": "application/json" }, signal);
  if (!response.body) throw new Error("语音合成没有返回音频。");
  let size = 0;
  const reader = response.body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (signal.aborted) return;
      if (done) break;
      size += value.length;
      for (let offset = 0; offset < value.length; offset += 49152) {
        emit({ type: "audio", data: encodeBase64(value.subarray(offset, offset + 49152)) });
      }
    }
  } finally {
    reader.releaseLock();
  }
  if (!size || size % 2) throw new Error("语音合成返回了不完整的音频，请重试。");
  if (!signal.aborted) emit({ type: "done" });
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "nahida-speech" || port.sender?.id !== chrome.runtime.id) return;
  const controller = new AbortController();
  let started = false;
  const settingsChanged = (changes, area) => {
    if (area !== "local" || controller.signal.aborted) return;
    const config = changes[LLM_CONFIG_KEY];
    const mode = changes[PURE_MODE_KEY];
    if ((mode && (mode.newValue === true) !== (mode.oldValue === true)) || (config &&
        (config.newValue?.apiKey !== config.oldValue?.apiKey || config.newValue?.apiBaseUrl !== config.oldValue?.apiBaseUrl))) {
      controller.abort();
      try { port.postMessage({ type: "error", error: "设置已变更，语音任务已停止。" }); } catch {}
    }
  };
  chrome.storage.onChanged.addListener(settingsChanged);
  port.onDisconnect.addListener(() => {
    controller.abort();
    chrome.storage.onChanged.removeListener(settingsChanged);
  });
  port.onMessage.addListener(async (msg) => {
    if (started) return;
    started = true;
    try {
      const data = await chrome.storage.local.get([LLM_CONFIG_KEY, PURE_MODE_KEY]);
      if (data[PURE_MODE_KEY] === true && msg?.type === "tts") throw new Error("纯净模式下已停用朗读。");
      if (controller.signal.aborted) return;
      const config = normalizeLlmConfig(data[LLM_CONFIG_KEY], defaults);
      await runSpeech(config, msg, controller.signal, (event) => port.postMessage(event));
    } catch (error) {
      if (!controller.signal.aborted) {
        try { port.postMessage({ type: "error", error: error.message || "语音请求失败，请重试。" }); } catch {}
      }
    }
  });
});
