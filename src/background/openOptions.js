import { LLM_CONFIG_KEY, normalizeLlmConfig } from "../common/llmConfig.js";

const defaults = { apiBaseUrl: process.env.LLM_API_BASE_URL, model: process.env.LLM_MODEL };
let pendingWrite = Promise.resolve();

function publicConfig(config) {
  const { apiKey, ...fields } = config;
  return { ...fields, configured: Boolean(apiKey) };
}

async function handleSettings(message, sender) {
  if (message.type === "nahida_open_options") {
    await chrome.runtime.openOptionsPage();
    return { ok: true };
  }
  const data = await chrome.storage.local.get(LLM_CONFIG_KEY);
  const saved = normalizeLlmConfig(data[LLM_CONFIG_KEY], defaults);
  if (message.type === "nahida_model_status") return publicConfig(saved);
  if (sender.url !== chrome.runtime.getURL("src/options/index.html")) {
    throw new Error("请从扩展设置页保存模型配置。");
  }
  const { config, removeKey } = message;
  const endpoint = new URL(config.apiBaseUrl);
  if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password ||
      /[?#]/.test(endpoint.href)) throw new Error("请填写 HTTP 或 HTTPS API 基础地址。");
  let sameOrigin = false;
  try { sameOrigin = new URL(saved.apiBaseUrl).origin === endpoint.origin; } catch {}
  const apiKey = config.apiKey || (sameOrigin && !removeKey ? saved.apiKey : "");
  if (saved.apiKey && !sameOrigin && !apiKey && !removeKey) {
    throw new Error("更换服务地址后，请填写新服务的 API Key。");
  }
  const next = normalizeLlmConfig({ ...config, apiKey }, defaults);
  await chrome.storage.local.set({ [LLM_CONFIG_KEY]: next });
  return publicConfig(next);
}

const settingsMessages = new Set(["nahida_open_options", "nahida_model_status", "nahida_save_model"]);
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !settingsMessages.has(message?.type)) return false;
  const result = pendingWrite.then(() => handleSettings(message, sender));
  if (message.type === "nahida_save_model") {
    pendingWrite = result.catch(() => {});
  }
  result.then(sendResponse, (error) => sendResponse({ error: error.message || "设置操作失败，请重试。" }));
  return true;
});
