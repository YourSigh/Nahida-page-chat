import assert from "node:assert/strict";
import test from "node:test";
import { DEEPSEEK_PRESET, LLM_CONFIG_KEY, normalizeLlmConfig, supportsDeepSeekWeb } from "../src/common/llmConfig.js";

test("enables web tools only for supported models at the official endpoint", () => {
  assert.equal(supportsDeepSeekWeb(DEEPSEEK_PRESET), true);
  assert.equal(supportsDeepSeekWeb({ apiBaseUrl: "https://api.deepseek.com/v1/", model: "deepseek-v4-flash" }), true);
  for (const apiBaseUrl of [
    "https://api.deepseek.com.example.com", "http://api.deepseek.com",
    "https://example.com", "https://api.deepseek.com/chat/completions",
    "https://name@api.deepseek.com", "https://api.deepseek.com:8080",
    "https://api.deepseek.com/?", "https://api.deepseek.com/#foo"
  ]) {
    assert.equal(supportsDeepSeekWeb({ ...DEEPSEEK_PRESET, apiBaseUrl }), false, apiBaseUrl);
  }
  assert.equal(supportsDeepSeekWeb({ ...DEEPSEEK_PRESET, model: "deepseek-v4-pro" }), false);
});

test("legacy configs keep model and credentials and discard the retired search switch", () => {
  const existing = { apiBaseUrl: "https://provider.test/v1/", apiKey: "test-key", model: "my-model" };
  assert.deepEqual(normalizeLlmConfig(existing, DEEPSEEK_PRESET), {
    ...existing, apiBaseUrl: "https://provider.test/v1", thinkingEnabled: false, webSafetyEnabled: false
  });
  for (const webSearchEnabled of [true, false]) {
    const config = normalizeLlmConfig({ ...DEEPSEEK_PRESET, webSearchEnabled });
    assert.equal(supportsDeepSeekWeb(config), true);
    assert.equal("webSearchEnabled" in config, false);
  }
  assert.equal(normalizeLlmConfig(null, DEEPSEEK_PRESET).model, DEEPSEEK_PRESET.model);
});

test("settings messages keep keys private and discard obsolete preferences when saving", async (t) => {
  const optionsUrl = "chrome-extension://example/src/options/index.html";
  const origin = { id: "example", url: optionsUrl };
  const webpage = { id: "example", url: "https://tab.test" };
  let listener;
  const data = { [LLM_CONFIG_KEY]: { ...DEEPSEEK_PRESET, apiKey: "saved-key", webSearchEnabled: false } };
  const previous = globalThis.chrome;
  t.after(() => { if (previous) globalThis.chrome = previous; else delete globalThis.chrome; });
  globalThis.chrome = {
    runtime: { id: "example", getURL: (path) => "chrome-extension://example/" + path,
      onMessage: { addListener(callback) { listener = callback; } } },
    storage: { local: { async get() { return { ...data }; }, async set(values) { Object.assign(data, values); } } }
  };
  await import("../src/background/openOptions.js");
  const send = (message, sender = webpage) => new Promise((resolve) => listener(message, sender, resolve));
  const status = await send({ type: "nahida_model_status" });
  assert.equal(status.configured, true);
  assert.equal("apiKey" in status, false);

  const save = { type: "nahida_save_model", config: { ...DEEPSEEK_PRESET, thinkingEnabled: true } };
  assert.ok((await send(save)).error);
  await send(save, origin);
  assert.equal("webSearchEnabled" in data[LLM_CONFIG_KEY], false);
  assert.equal(data[LLM_CONFIG_KEY].thinkingEnabled, true);
  assert.equal(data[LLM_CONFIG_KEY].apiKey, "saved-key");

  const moved = { ...save, config: { ...save.config, apiBaseUrl: "https://other.test" } };
  assert.ok((await send(moved, origin)).error);
  assert.equal(data[LLM_CONFIG_KEY].apiBaseUrl, DEEPSEEK_PRESET.apiBaseUrl);

  await send({ ...save, removeKey: true }, origin);
  assert.equal(data[LLM_CONFIG_KEY].apiKey, "");
});
