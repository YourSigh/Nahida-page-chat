import { DEEPSEEK_PRESET, supportsDeepSeekWeb } from "../common/llmConfig.js";

const get = (id) => document.getElementById(id);
const base = get("base-url");
const model = get("model");
const key = get("api-key");
const removeKey = get("remove-key");
const thinking = get("thinking");
const safety = get("web-safety");
const fields = get("fields");
const status = get("status");
let saved;

function setStatus(message, error = false) {
  status.textContent = message;
  status.classList.toggle("error", error);
}

async function request(message) {
  const response = await chrome.runtime.sendMessage(message);
  if (!response || response.error) throw new Error(response?.error || "扩展服务没有响应，请重新加载扩展。");
  return response;
}

function refresh() {
  const supported = supportsDeepSeekWeb({ apiBaseUrl: base.value.trim(), model: model.value.trim() });
  thinking.disabled = !supported;
  safety.disabled = !supported;
  get("mode-hint").textContent = supported
    ? "模型会按问题需要搜索或阅读链接，在纯净模式下也可以联网。搜索与网页抓取按次计费。"
    : "自动搜索和阅读链接适用于 DeepSeek 官方 Flash 模型，可使用上方的官方配置。";
  let keepKey = false;
  try { keepKey = saved?.configured && new URL(saved.apiBaseUrl).origin === new URL(base.value).origin; } catch {}
  get("remove-row").hidden = !keepKey;
  if (!keepKey) removeKey.checked = false;
  key.disabled = removeKey.checked;
  key.placeholder = keepKey && !removeKey.checked ? "已保存，留空即可继续使用" : "填写当前服务的 API Key";
  key.setCustomValidity("");
}

function fill(config) {
  saved = config;
  base.value = config.apiBaseUrl;
  model.value = config.model;
  key.value = "";
  removeKey.checked = false;
  thinking.checked = config.thinkingEnabled;
  safety.checked = config.webSafetyEnabled;
  refresh();
}

get("preset").addEventListener("click", () => {
  let previousOrigin;
  try { previousOrigin = new URL(base.value).origin; } catch {}
  if (previousOrigin !== DEEPSEEK_PRESET.apiBaseUrl) key.value = "";
  base.value = DEEPSEEK_PRESET.apiBaseUrl;
  model.value = DEEPSEEK_PRESET.model;
  removeKey.checked = false;
  setStatus("");
  refresh();
  key.focus();
});

get("settings").addEventListener("input", () => {
  setStatus("");
  refresh();
});

get("settings").addEventListener("submit", async (event) => {
  event.preventDefault();
  const config = {
    apiBaseUrl: base.value.trim(),
    model: model.value.trim(),
    apiKey: removeKey.checked ? "" : key.value.trim(),
    thinkingEnabled: thinking.checked,
    webSafetyEnabled: safety.checked
  };
  if (!config.model) {
    model.focus();
    setStatus("请填写模型名称。", true);
    return;
  }
  fields.disabled = true;
  try {
    fill(await request({ type: "nahida_save_model", config, removeKey: removeKey.checked }));
    setStatus("设置已保存，下一条消息将使用新配置。");
  } catch (error) {
    setStatus(error.message, true);
  } finally {
    fields.disabled = false;
  }
});

try {
  fill(await request({ type: "nahida_model_status" }));
  fields.disabled = false;
} catch (error) {
  setStatus(error.message, true);
}
