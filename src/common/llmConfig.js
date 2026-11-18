export const LLM_CONFIG_KEY = "nahida_llm_config";

export const DEEPSEEK_PRESET = {
  apiBaseUrl: "https://api.deepseek.com",
  model: "deepseek-flash"
};

const flashModels = new Set(["deepseek-flash", "deepseek-v4-flash", "deepseek-v4-flash-vision-exp"]);

export function isOfficialDeepSeek(config) {
  try {
    const url = new URL(config.apiBaseUrl);
    return url.origin === DEEPSEEK_PRESET.apiBaseUrl && !url.username && !url.password &&
      !/[?#]/.test(url.href) && ["/", "/v1", "/beta"].includes(url.pathname.replace(/\/$/, "") || "/");
  } catch {
    return false;
  }
}

export function supportsDeepSeekWeb(config) {
  return isOfficialDeepSeek(config) && flashModels.has(config.model);
}

export function normalizeLlmConfig(saved = {}, defaults = {}) {
  return {
    apiBaseUrl: (String(saved?.apiBaseUrl || "").trim() || String(defaults.apiBaseUrl || "").trim() || "https://api.openai.com/v1").replace(/\/+$/, ""),
    model: String(saved?.model || "").trim() || String(defaults.model || "").trim() || "gpt-4o-mini",
    apiKey: String(saved?.apiKey || "").trim(),
    thinkingEnabled: saved?.thinkingEnabled === true,
    webSafetyEnabled: saved?.webSafetyEnabled === true
  };
}
