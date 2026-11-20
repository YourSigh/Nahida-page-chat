import { runCheckedAction } from "./checkedActionLedger.js";
import { executionDisplay } from "../common/executionDisplay.js";
import { createSpeechControls } from "./speech.js";
import { LLM_CONFIG_KEY, isOfficialDeepSeek, supportsDeepSeekWeb } from "../common/llmConfig.js";
import { documentProblem, documentPurpose, FILE_CHUNK_BYTES, MAX_DOCUMENTS, validFileId } from "../common/documentFiles.js";
import { createUserMessage } from "../common/messageTrust.js";
import stylesText from "../ui/styles.css";
import MarkdownIt from "markdown-it";
import { createSendGate } from "../common/streamProtocol.js";
import { PURE_MODE_KEY } from "../common/chatMode.js";
import { createChatTurn } from "./chatTurn.js";
import { renderWebSources } from "./webSources.js";
import { createPageController } from "../page/pageController.js";
import { createWebMcpSession } from "./webMcp.js";
import {
  anchorIconPosition,
  computeAnchoredDialogPosition,
  getDefaultIconPosition,
  clampDialogPosition,
  resolveAnchoredIconPosition
} from "../utils/geometry.js";
import { safeReadPosition, safeWritePosition } from "../storage/positionStorage.js";

const md = new MarkdownIt({
  html: false,
  linkify: true,
  typographer: true
});
md.renderer.rules.link_open = (tokens, index, options, _env, renderer) => {
  tokens[index].attrSet("target", "_blank");
  tokens[index].attrSet("rel", "noopener noreferrer");
  return renderer.renderToken(tokens, index, options);
};

const STICKER_NAMES = ["happy", "curious", "surprised", "confused", "relaxed", "excited"];
const STICKER_URLS = Object.create(null);
for (const name of STICKER_NAMES) {
  STICKER_URLS[name] = chrome.runtime.getURL(`assets/nahida/${name}.png`);
}

const STICKER_TAG_REGEX = /\[sticker:(\w+)\]/g;

const renderImage = md.renderer.rules.image;
md.renderer.rules.image = (tokens, index, options, env, renderer) => env.pureMode
  ? md.utils.escapeHtml(tokens[index].content)
  : renderImage(tokens, index, options, env, renderer);

md.renderer.rules.text = (tokens, index, _options, env) => {
  const text = md.utils.escapeHtml(tokens[index].content);
  if (env.pureMode) return text;
  return text.replace(
    STICKER_TAG_REGEX,
    (match, name) => {
      const url = STICKER_URLS[name];
      if (!url) return match;
      return `<img class="sticker" src="${url}" alt="${name}" title="${name}" />`;
    }
  );
};

const renderMarkdown = (text, pureMode = false) => md.render(String(text || ""), { pureMode });

const stripStickerTags = (text) => String(text || "").replace(STICKER_TAG_REGEX, "").trim();

const requestStickerDecision = async ({ userText, assistantText }) => {
  const port = chrome.runtime.connect({ name: "nahida-chat" });
  const id = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      try { port.disconnect(); } catch {}
      resolve(null);
    }, 12_000);

    const handler = (msg) => {
      if (msg?.type !== "sticker_decision" || msg?.id !== id) return;
      clearTimeout(timeout);
      port.onMessage.removeListener(handler);
      try { port.disconnect(); } catch {}
      resolve(msg.sticker || null);
    };

    port.onMessage.addListener(handler);
    port.postMessage({ type: "sticker_decide", id, userText, assistantText });
  });
};

(() => {
  if (window.top !== window) {
    return;
  }

  const ROOT_ID = "ys-floating-icon-extension-root";
  const STORAGE_KEY = "ys-floating-icon-position";
  const BUTTON_SIZE = 112;
  const EDGE_GAP = 20;
  const DIALOG_GAP = 12;
  const DRAG_THRESHOLD_PX = 6;
  // 重要：content script 运行在隔离世界，直接替换 window.fetch / XHR 未必能影响页面脚本。
  // 这里改为“注入到页面上下文 + postMessage 回传”，并在工具侧做 performance 兜底。
  const NETWORK_HOOKED_KEY = "__nahida_network_hooked__";
  const apiBuffer = [];
  const API_BUFFER_MAX = 800;
  const apiRespBuffer = [];
  const API_RESP_BUFFER_MAX = 80;
  let pureMode = null;
  let savingPureMode = false;
  let modeChanges = 0;
  let apiListenerInstalled = false;
  let apiHookInjected = false;

  const pushApiItem = (item) => {
    if (!item || typeof item.url !== "string") return;
    if (apiBuffer.length >= API_BUFFER_MAX) apiBuffer.shift();
    apiBuffer.push(item);
  };

  const pushApiRespItem = (item) => {
    if (!item || typeof item.url !== "string") return;
    if (apiRespBuffer.length >= API_RESP_BUFFER_MAX) apiRespBuffer.shift();
    apiRespBuffer.push(item);
  };

  const ensureApiHooked = () => {
    if (apiHookInjected || window[NETWORK_HOOKED_KEY]) return;
    apiHookInjected = true;
    window[NETWORK_HOOKED_KEY] = true;

    if (!apiListenerInstalled) {
      apiListenerInstalled = true;
      window.addEventListener(
        "message",
        (event) => {
          if (pureMode !== false) return;
          const data = event?.data;
          if (!data || data.__nahidaNet !== true) return;
          const kind = data.item?.kind;
          if (kind === "fetch" || kind === "xhr") {
            pushApiItem(data.item);
          } else if (kind === "fetch_resp" || kind === "xhr_resp") {
            pushApiRespItem(data.item);
          }
        },
        false
      );
    }

    try {
      const injected = `(() => {
        try {
          if (window.__nahidaApiCaptureInstalled) return;
          window.__nahidaApiCaptureInstalled = true;

          const send = (item) => {
            try { window.postMessage({ __nahidaNet: true, item }, "*"); } catch(e) {}
          };

          const normalizeUrl = (rawUrl) => {
            try { return new URL(String(rawUrl || ""), window.location.href).toString(); } catch(e) { return String(rawUrl || ""); }
          };

          const getCfg = () => window.__nahidaNetCaptureConfig || {};
          const shouldCapture = () => {
            const cfg = getCfg();
            return !!cfg.enabled && !!cfg.captureResponses;
          };

          const canCaptureAnother = () => {
            const cfg = getCfg();
            const max = Number(cfg.maxResponses);
            const cap = Number.isFinite(max) && max > 0 ? max : 20;
            const cur = Number(window.__nahidaNetRespCount || 0);
            return cur < cap;
          };

          const incRespCount = () => {
            const cur = Number(window.__nahidaNetRespCount || 0);
            window.__nahidaNetRespCount = cur + 1;
            return window.__nahidaNetRespCount;
          };

          const tryCaptureFetchResponse = async (resp, meta) => {
            if (!shouldCapture()) return;
            if (!canCaptureAnother()) return;
            try { incRespCount(); } catch(e) {}
            try {
              const status = resp?.status;
              const ok = resp?.ok;
              const contentType = resp?.headers?.get?.("content-type") || "";
              let text = "";
              try {
                const cloned = resp && resp.clone ? resp.clone() : null;
                if (cloned) text = await cloned.text();
              } catch(e) {}

              const cfg = getCfg();
              const maxChars = Number(cfg.maxResponseChars);
              if (Number.isFinite(maxChars) && maxChars > 0 && typeof text === "string" && text.length > maxChars) {
                text = text.slice(0, maxChars);
              }

              send({
                kind: "fetch_resp",
                method: meta?.method || "GET",
                url: meta?.url || "",
                status,
                ok,
                contentType,
                responseText: text,
                ts: Date.now()
              });
            } catch(e) {}
          };

          const originalFetch = window.fetch;
          if (typeof originalFetch === "function") {
            window.fetch = function(input, init) {
              const method = (init && init.method ? String(init.method) : "GET").toUpperCase();
              const rawUrl = (typeof input === "string") ? input : (input && input.url ? input.url : "");
              const url = normalizeUrl(rawUrl);

              send({ kind: "fetch", method, url, ts: Date.now() });

              const meta = { method, url };
              const p = originalFetch.apply(this, arguments);
              try {
                if (p && typeof p.then === "function") {
                  p.then((resp) => { tryCaptureFetchResponse(resp, meta); }).catch(() => {});
                }
              } catch(e) {}
              return p;
            };
          }

          const proto = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
          if (proto && typeof proto.open === "function") {
            const originalOpen = proto.open;
            proto.open = function(method, url) {
              const m = String(method || "").toUpperCase() || "GET";
              const u = normalizeUrl(url);

              send({ kind: "xhr", method: m, url: u, ts: Date.now() });
              this.__nahidaNetMeta = { method: m, url: u };
              return originalOpen.apply(this, arguments);
            };

            const originalSend = proto.send;
            if (typeof originalSend === "function") {
              proto.send = function(body) {
                try {
                  const xhr = this;
                  const handler = () => {
                    try {
                      if (!window.__nahidaNetCaptureConfig?.enabled || !window.__nahidaNetCaptureConfig?.captureResponses) return;
                      if (!canCaptureAnother()) return;
                      incRespCount();

                      const meta = xhr.__nahidaNetMeta || { method: "GET", url: "" };
                      const status = xhr.status;
                      const ok = status >= 200 && status < 300;
                      const contentType = xhr.getResponseHeader ? (xhr.getResponseHeader("content-type") || "") : "";
                      let text = "";
                      try { text = xhr.responseText; } catch(e) { text = ""; }

                      const cfg = getCfg();
                      const maxChars = Number(cfg.maxResponseChars);
                      if (Number.isFinite(maxChars) && maxChars > 0 && typeof text === "string" && text.length > maxChars) {
                        text = text.slice(0, maxChars);
                      }

                      send({
                        kind: "xhr_resp",
                        method: meta?.method || "GET",
                        url: meta?.url || "",
                        status,
                        ok,
                        contentType,
                        responseText: text,
                        ts: Date.now()
                      });
                    } catch(e) {}
                  };
                  xhr.addEventListener("loadend", handler, { once: true });
                } catch(e) {}
                return originalSend.apply(this, arguments);
              };
            }
          }
        } catch(e) {}
      })();`;

      const script = document.createElement("script");
      script.textContent = injected;
      (document.head || document.documentElement).appendChild(script);
      script.remove();
    } catch {
      // 如果注入失败，就只靠 performance 兜底（工具里会返回空也没关系）。
    }
  };

  const tool_get_api_endpoints = async ({
    waitMs = 1500,
    maxEntries = 200,
    stripQuery = true,
    reset = false
  } = {}, signal) => {
    ensureApiHooked();
    if (reset) apiBuffer.length = 0;

    const stripFn = (url) => {
      if (!stripQuery) return url;
      try {
        const u = new URL(String(url || ""), window.location.href);
        u.search = "";
        u.hash = "";
        return u.toString();
      } catch {
        return String(url || "");
      }
    };

    const ms = Number(waitMs);
    if (Number.isFinite(ms) && ms > 0) {
      await new Promise((r) => setTimeout(r, ms));
    }
    if (signal.aborted) return { error: "网页读取已停止。" };

    // 兜底：利用 PerformanceResourceTiming 里的 resource 记录（initiatorType 通常包含 fetch/xmlhttprequest）。
    const perfItems = [];
    try {
      const resources = performance?.getEntriesByType?.("resource") || [];
      const timeOrigin = performance?.timeOrigin || (Date.now() - performance?.now?.());
      for (const e of resources) {
        const it = String(e?.initiatorType || "");
        if (it !== "fetch" && it !== "xmlhttprequest") continue;
        const name = String(e?.name || "");
        if (!name) continue;
        const ts = (Number.isFinite(e?.startTime) ? e.startTime : 0) + (Number.isFinite(timeOrigin) ? timeOrigin : Date.now());
        perfItems.push({ kind: "perf", method: "GET", url: stripFn(name), ts });
      }
    } catch {}

    const all = apiBuffer
      .map((x) => ({
        ...x,
        url: stripFn(x.url)
      }))
      .concat(perfItems);

    const slice = all.slice(Math.max(0, all.length - Math.max(1, Math.min(2000, maxEntries))));

    const map = new Map();
    for (const item of slice) {
      const key = `${item?.method || "GET"} ${item?.url || ""}`;
      if (!map.has(key)) {
        map.set(key, {
          method: item?.method || "GET",
          url: item?.url || "",
          kinds: new Set([item?.kind || "unknown"]),
          count: 1,
          lastTs: item?.ts || 0
        });
      } else {
        const v = map.get(key);
        v.count += 1;
        v.lastTs = Math.max(v.lastTs, item?.ts || 0);
        v.kinds.add(item?.kind || "unknown");
      }
    }

    const endpoints = Array.from(map.values()).map((v) => ({
      method: v.method,
      url: v.url,
      count: v.count,
      kinds: Array.from(v.kinds)
    }));
    endpoints.sort((a, b) => (b.count - a.count) || (b.lastTs - a.lastTs));

    return {
      pageUrl: location.href,
      capturedBufferSize: all.length,
      returnedEndpoints: endpoints.slice(0, Math.max(1, Math.min(200, maxEntries))),
      stripQuery
    };
  };

  const tool_get_api_responses = async ({
    waitMs = 2500,
    maxEntries = 20,
    stripQuery = true,
    reset = true,
    maxResponseChars = 4000
  } = {}, signal) => {
    ensureApiHooked();
    if (reset) apiRespBuffer.length = 0;

    const stripFn = (url) => {
      if (!stripQuery) return url;
      try {
        const u = new URL(String(url || ""), window.location.href);
        u.search = "";
        u.hash = "";
        return u.toString();
      } catch {
        return String(url || "");
      }
    };

    const setCaptureCfg = (cfg) => {
      try {
        const script = document.createElement("script");
        script.textContent = `window.__nahidaNetRespCount = 0; window.__nahidaNetCaptureConfig = ${JSON.stringify(cfg)};`;
        (document.head || document.documentElement).appendChild(script);
        script.remove();
      } catch {}
    };

    // 开启响应抓取，等待一小段时间让页面发出的请求返回。
    setCaptureCfg({
      enabled: true,
      captureResponses: true,
      maxResponses: Math.max(1, Math.min(200, Number(maxEntries) || 20)),
      maxResponseChars: Math.max(256, Math.min(20000, Number(maxResponseChars) || 4000))
    });
    const stopCapture = () => setCaptureCfg({ enabled: false, captureResponses: false });
    signal.addEventListener("abort", stopCapture, { once: true });

    const ms = Number(waitMs);
    if (Number.isFinite(ms) && ms > 0) {
      await new Promise((r) => setTimeout(r, ms));
    }

    signal.removeEventListener("abort", stopCapture);
    if (signal.aborted) return { error: "网页读取已停止。" };
    stopCapture();

    const all = Array.isArray(apiRespBuffer) ? apiRespBuffer : [];
    const slice = all.slice(Math.max(0, all.length - Math.max(1, Math.min(2000, maxEntries))));

    const responses = slice
      .map((x) => ({
        kind: x?.kind,
        method: x?.method || "GET",
        url: stripFn(x?.url),
        status: x?.status,
        ok: x?.ok,
        contentType: x?.contentType,
        responseText: typeof x?.responseText === "string" ? x.responseText : ""
      }))
      .sort((a, b) => (b.ok ? 1 : 0) - (a.ok ? 1 : 0));

    return {
      pageUrl: location.href,
      capturedResponseCount: all.length,
      returnedResponses: responses.slice(0, Math.max(1, Math.min(200, maxEntries))),
      stripQuery
    };
  };

  if (document.getElementById(ROOT_ID)) {
    return;
  }

  const host = document.createElement("div");
  host.id = ROOT_ID;

  const shadowRoot = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = stylesText;

  const wrapper = document.createElement("div");
  wrapper.className = "widget";

  const button = document.createElement("button");
  button.className = "button";
  button.type = "button";
  button.setAttribute("aria-label", "页面悬浮图标");

  const image = document.createElement("img");
  image.className = "avatar";
  image.alt = "";
  image.draggable = false;
  const croppedPngIconUrl = chrome.runtime.getURL("assets/floating-icon-cropped.png");
  const pngIconUrl = chrome.runtime.getURL("assets/floating-icon.png");
  image.src = croppedPngIconUrl;

  fetch(croppedPngIconUrl)
    .then((response) => {
      if (response.ok) {
        image.src = croppedPngIconUrl;
        return;
      }
      image.src = pngIconUrl;
    })
    .catch(() => {
      image.src = pngIconUrl;
    });

  button.appendChild(image);
  wrapper.appendChild(button);

  const dialog = document.createElement("div");
  dialog.className = "dialog";
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-modal", "false");
  dialog.setAttribute("aria-hidden", "true");
  dialog.addEventListener("pointerdown", (event) => event.stopPropagation());
  dialog.addEventListener("click", (event) => event.stopPropagation());

  dialog.style.setProperty("--dialog-bg-url", `url(\"${chrome.runtime.getURL("assets/background.jpeg")}\")`);

  const header = document.createElement("div");
  header.className = "dialog-header";

  const title = document.createElement("div");
  title.className = "dialog-title";
  title.textContent = "纳西妲";

  const headerActions = document.createElement("div");
  headerActions.className = "dialog-actions";

  const modeGroup = document.createElement("div");
  modeGroup.className = "mode-picker";
  modeGroup.setAttribute("role", "radiogroup");
  modeGroup.setAttribute("aria-label", "对话模式（所有标签页）");
  const addModeOption = (name, asset) => {
    const option = document.createElement("label");
    option.className = "mode-option";
    option.dataset.tooltip = name;
    const radio = document.createElement("input");
    radio.type = "radio";
    radio.name = "nahida-chat-mode";
    radio.disabled = true;
    radio.setAttribute("aria-label", name);
    const icon = document.createElement("img");
    icon.className = "mode-icon";
    icon.src = chrome.runtime.getURL(asset);
    icon.alt = "";
    icon.draggable = false;
    option.append(radio, icon);
    modeGroup.appendChild(option);
    return radio;
  };
  const pureModeRadio = addModeOption("纯净模式", "assets/mode-pure.png");
  const pageModeRadio = addModeOption("网页操作模式", "assets/mode-page.png");

  let globalPageActionEnabled = false;
  let pageActionSettingLoaded = false;

  const clearContextButton = document.createElement("button");
  clearContextButton.className = "icon-button clear-context-button";
  clearContextButton.type = "button";
  clearContextButton.setAttribute("aria-label", "清空上下文");
  const clearContextIcon = document.createElement("img");
  clearContextIcon.className = "clear-context-icon";
  clearContextIcon.alt = "";
  clearContextIcon.draggable = false;
  clearContextIcon.src = chrome.runtime.getURL("assets/clear.png");
  clearContextButton.appendChild(clearContextIcon);

  const settingsButton = document.createElement("button");
  settingsButton.className = "icon-button settings-button";
  settingsButton.type = "button";
  settingsButton.setAttribute("aria-label", "设置");
  const settingsImg = document.createElement("img");
  settingsImg.className = "settings-icon";
  settingsImg.alt = "";
  settingsImg.draggable = false;
  settingsImg.src = chrome.runtime.getURL("assets/setting.png");
  settingsButton.appendChild(settingsImg);

  const closeButton = document.createElement("button");
  closeButton.className = "icon-button close-button";
  closeButton.type = "button";
  closeButton.setAttribute("aria-label", "关闭");

  const closeImg = document.createElement("img");
  closeImg.className = "close-icon";
  closeImg.alt = "";
  closeImg.draggable = false;
  closeImg.src = chrome.runtime.getURL("assets/close.png");
  closeButton.appendChild(closeImg);

  headerActions.append(modeGroup, clearContextButton, settingsButton, closeButton);
  header.append(title, headerActions);

  const settingsPanel = document.createElement("div");
  settingsPanel.className = "settings-panel";
  settingsPanel.setAttribute("aria-hidden", "true");
  settingsPanel.addEventListener("pointerdown", (e) => e.stopPropagation());
  settingsPanel.addEventListener("click", (e) => e.stopPropagation());

  const body = document.createElement("div");
  body.className = "dialog-body";

  const settingsTitle = document.createElement("div");
  settingsTitle.className = "settings-title";
  settingsTitle.textContent = "设置";

  const modelSettingsButton = document.createElement("button");
  modelSettingsButton.className = "icon-button model-settings-button";
  modelSettingsButton.type = "button";
  modelSettingsButton.textContent = "模型与联网设置 ↗";

  const pageActionSection = document.createElement("section");
  pageActionSection.className = "settings-section";
  const pageActionTitle = document.createElement("div");
  pageActionTitle.className = "settings-section-title";
  pageActionTitle.textContent = "当前标签页";
  const pageActionToggleRow = document.createElement("label");
  pageActionToggleRow.className = "settings-toggle-row";
  const pageActionCopy = document.createElement("div");
  pageActionCopy.className = "settings-toggle-copy";
  const pageActionLabel = document.createElement("div");
  pageActionLabel.className = "settings-toggle-label";
  pageActionLabel.textContent = "启用页面操作（全局）";
  const pageActionDescription = document.createElement("div");
  pageActionDescription.className = "settings-toggle-description";
  pageActionDescription.textContent = "网页操作模式下，允许纳西妲按你的要求点击、填写、选择和滚动。";
  const pageActionToggle = document.createElement("input");
  pageActionToggle.className = "toggle-switch";
  pageActionToggle.type = "checkbox";
  pageActionToggle.disabled = true;
  pageActionToggle.setAttribute("role", "switch");
  pageActionToggle.setAttribute("aria-label", "启用页面操作（全局）");
  pageActionCopy.append(pageActionLabel, pageActionDescription);
  pageActionToggleRow.append(pageActionCopy, pageActionToggle);

  pageActionSection.append(pageActionTitle, pageActionToggleRow);

  const settingsHint = document.createElement("div");
  settingsHint.className = "settings-hint";
  settingsHint.setAttribute("role", "status");

  settingsPanel.append(settingsTitle, modelSettingsButton, pageActionSection, settingsHint);

  const messagesEl = document.createElement("div");
  messagesEl.className = "messages";

  const welcome = document.createElement("div");
  welcome.className = "msg-welcome";
  const defaultWelcome = "你好呀～我是纳西妲！我可以理解当前页面；如需我点击、填写或滚动，请先在右上角设置中开启“启用页面操作（全局）”。";
  welcome.textContent = defaultWelcome;
  messagesEl.appendChild(welcome);
 
  const composerWrap = document.createElement("div");
  composerWrap.className = "composer-wrap";

  let modelStatus = null;

  const imagePreviewRow = document.createElement("div");
  imagePreviewRow.className = "image-preview-row";
  imagePreviewRow.hidden = true;

  const composerHint = document.createElement("div");
  composerHint.className = "composer-hint";
  composerHint.hidden = true;

  const composer = document.createElement("div");
  composer.className = "composer";

  const attachSlot = document.createElement("div");
  attachSlot.className = "icon-button attach attach-slot";
  attachSlot.id = `nahida-attach-${Math.random().toString(36).slice(2)}`;
  attachSlot.setAttribute("aria-label", "添加图片");

  const fileInput = document.createElement("input");
  fileInput.type = "file";
  /** 不设 accept：部分系统/浏览器会误筛掉 MIME 为空的图片，选完却进不了 change */
  fileInput.multiple = true;
  fileInput.className = "image-file-input";
  fileInput.setAttribute("aria-labelledby", attachSlot.id);

  const attachIconLayer = document.createElement("div");
  attachIconLayer.className = "attach-icon-layer";
  attachIconLayer.innerHTML =
    '<svg class="attach-icon" width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M16.5 6v11.5c0 2.21-1.79 4-4 4s-4-1.79-4-4V5c0-1.66 1.34-3 3-3s3 1.34 3 3v10.5c0 .83-.67 1.5-1.5 1.5s-1.5-.67-1.5-1.5V6h-2v9.5c0 1.93 1.57 3.5 3.5 3.5s3.5-1.57 3.5-3.5V5c0-2.76-2.24-5-5-5s-5 2.24-5 5v12.5c0 3.04 2.46 5.5 5.5 5.5s5.5-2.46 5.5-5.5V6h-2z"/></svg>';

  attachSlot.append(attachIconLayer, fileInput);

  const input = document.createElement("textarea");
  input.className = "input";
  input.rows = 2;
  const defaultPlaceholder = "问我当前页面，或告诉我你想做什么";
  input.placeholder = defaultPlaceholder;

  const sendIconUrl = chrome.runtime.getURL("assets/send.png");
  const stopIconUrl = chrome.runtime.getURL("assets/stop.png");

  const sendButton = document.createElement("button");
  sendButton.className = "icon-button send";
  sendButton.type = "button";
  sendButton.setAttribute("aria-label", "发送");

  const sendImg = document.createElement("img");
  sendImg.className = "send-icon";
  sendImg.alt = "";
  sendImg.draggable = false;
  sendImg.src = sendIconUrl;
  sendButton.appendChild(sendImg);

  composer.append(attachSlot, input, sendButton);
  const transcriptionStatus = document.createElement("div");
  transcriptionStatus.className = "attachment-transcription";
  transcriptionStatus.hidden = true;
  const transcriptionLabel = document.createElement("span");
  transcriptionLabel.setAttribute("role", "status");
  const cancelTranscription = document.createElement("button");
  cancelTranscription.className = "icon-button";
  cancelTranscription.type = "button";
  cancelTranscription.textContent = "取消";
  cancelTranscription.setAttribute("aria-label", "取消转写");
  transcriptionStatus.append(transcriptionLabel, cancelTranscription);
  const speech = createSpeechControls({
    input,
    messages: messagesEl,
    onError: (message) => showComposerHint(message),
    onTranscriptionChange(active) {
      transcriptionStatus.hidden = !active;
      transcriptionLabel.textContent = active ? "正在转写音频…" : "";
    }
  });
  cancelTranscription.addEventListener("click", (event) => {
    if (!event.isTrusted) return;
    speech.stop();
    input.focus();
  });
  composerWrap.append(imagePreviewRow, transcriptionStatus, composerHint, composer);
  body.append(messagesEl, composerWrap);
  dialog.append(header, settingsPanel, body);

  // --- Chat state & logic ---
  const pageController = createPageController({ extensionHost: host });
  const chatHistory = [];
  let chatContextVersion = 0;
  const MAX_CHAT_IMAGES = 8;
  const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

  const canDecodeAsImage = async (file) => {
    if (!file || file.size === 0 || file.size > MAX_IMAGE_BYTES) return false;
    try {
      const bmp = await createImageBitmap(file);
      try {
        bmp.close();
      } catch {}
      return true;
    } catch {
      return false;
    }
  };

  const clipboardImageFiles = (event) => {
    const dt = event?.clipboardData;
    if (!dt) return [];
    const out = [];
    try {
      for (const item of Array.from(dt.items || [])) {
        if (item.kind !== "file") continue;
        const f = item.getAsFile();
        if (f) out.push(f);
      }
      if (out.length) return out;
      return Array.from(dt.files || []).filter(Boolean);
    } catch {
      return [];
    }
  };
  /** @type {{ id: number, file: File, previewUrl: string }[]} */
  let pendingImages = [];
  let pendingDocuments = [];
  let pendingImageId = 0;
  let composerHintTimer = 0;

  let isStreaming = false;
  const sendGate = createSendGate();
  let activeTurn = null;
  const STORAGE_KEY_PAGE_ACTION_ENABLED = "nahida_page_action_enabled";
  const setSettingsOpen = (open) => {
    settingsPanel.classList.toggle("open", open);
    settingsPanel.setAttribute("aria-hidden", open ? "false" : "true");
    if (open) {
      modelSettingsButton.focus();
    } else {
      input.focus();
    }
  };

  const closeSettingsIfClickOutside = (event) => {
    if (!settingsPanel.classList.contains("open")) return;
    const path = event.composedPath?.() || [];
    if (path.includes(settingsPanel) || path.includes(settingsButton)) return;
    setSettingsOpen(false);
  };

  document.addEventListener("pointerdown", closeSettingsIfClickOutside, true);

  const setGlobalPageActionEnabled = (enabled) => {
    globalPageActionEnabled = Boolean(enabled);
    pageActionToggle.checked = globalPageActionEnabled;
  };

  const loadGlobalPageActionSetting = async () => {
    try {
      const data = await chrome.storage.local.get(STORAGE_KEY_PAGE_ACTION_ENABLED);
      setGlobalPageActionEnabled(data?.[STORAGE_KEY_PAGE_ACTION_ENABLED] === true);
    } catch {
      setGlobalPageActionEnabled(false);
    } finally {
      pageActionSettingLoaded = true;
    }
  };

  const saveGlobalPageActionSetting = async (enabled) => {
    setGlobalPageActionEnabled(enabled);
    pageActionSettingLoaded = true;
    try {
      await chrome.storage.local.set({ [STORAGE_KEY_PAGE_ACTION_ENABLED]: globalPageActionEnabled });
    } catch {
      await loadGlobalPageActionSetting();
    }
  };

  const renderChatMode = () => {
    pureModeRadio.checked = pureMode === true;
    pageModeRadio.checked = pureMode === false;
    pureModeRadio.disabled = pageModeRadio.disabled = pureMode === null;
    const canTranscribe = pureMode !== null && modelStatus?.configured && isOfficialDeepSeek(modelStatus);
    speech.update(canTranscribe, isStreaming, canTranscribe && pureMode === false);
    const canSearch = modelStatus?.configured && supportsDeepSeekWeb(modelStatus);
    const attachmentTypes = ["图片"];
    if (canSearch) attachmentTypes.push("文档");
    if (canTranscribe) attachmentTypes.push("音频");
    const attachLabel = "添加" + attachmentTypes.join("、");
    attachSlot.title = fileInput.title = canTranscribe
      ? attachLabel + "。选择音频后立即转写到输入框，按音频时长计费。"
      : attachLabel;
    attachSlot.setAttribute("aria-label", attachLabel);
    if (pureMode) {
      input.placeholder = canSearch ? "提问、查资料，或粘贴要阅读的链接" : "输入消息，或添加附件";
      welcome.textContent = canSearch
        ? "纯净模式已开启。我可以按需搜索公开资料或阅读你提供的链接，无法访问当前标签页。"
        : "纯净模式已开启。我可以根据对话和你添加的附件回答，无法访问当前标签页。";
    } else {
      input.placeholder = canSearch ? "问我当前页面、查资料，或粘贴链接" : defaultPlaceholder;
      welcome.textContent = defaultWelcome;
    }
  };

  const loadModelStatus = async () => {
    const status = await chrome.runtime.sendMessage({ type: "nahida_model_status" });
    if (status?.error) throw new Error(status.error);
    modelStatus = status;
    renderChatMode();
    return status;
  };

  const ensureApiKeyOrOpenSettings = async () => {
    const status = await loadModelStatus();
    if (status?.configured) return true;
    settingsHint.textContent = "请在模型与联网设置中填写 API Key。";
    setSettingsOpen(true);
    return false;
  };

  let followLatest = true;
  messagesEl.addEventListener("scroll", () => {
    followLatest = messagesEl.scrollHeight - messagesEl.clientHeight - messagesEl.scrollTop < 32;
  });
  const scrollToBottom = (force = false) => {
    if (force) followLatest = true;
    if (followLatest) messagesEl.scrollTop = messagesEl.scrollHeight;
  };

  const appendMessage = (role, text, opts = {}) => {
    const el = document.createElement("div");
    el.className = `msg ${role}`;
    const urls = opts.imageUrls || [];
    if (urls.length) {
      const gallery = document.createElement("div");
      gallery.className = "msg-images";
      for (const url of urls) {
        const img = document.createElement("img");
        img.className = "msg-image";
        img.src = url;
        img.alt = "";
        gallery.appendChild(img);
      }
      el.appendChild(gallery);
    }
    const piece = String(text || "").trim();
    if (piece) {
      const textEl = document.createElement("div");
      textEl.className = "msg-text";
      textEl.textContent = piece;
      el.appendChild(textEl);
    }
    messagesEl.appendChild(el);
    scrollToBottom(role === "user");
    return el;
  };

  const readFileAsDataUrl = (file) =>
    new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result || ""));
      r.onerror = () => reject(new Error("读取图片失败"));
      r.readAsDataURL(file);
    });

  const showComposerHint = (text) => {
    composerHint.textContent = text;
    composerHint.hidden = false;
    if (composerHintTimer) clearTimeout(composerHintTimer);
    composerHintTimer = setTimeout(() => {
      composerHintTimer = 0;
      composerHint.hidden = true;
    }, 5000);
  };

  const refreshImagePreviewRow = () => {
    imagePreviewRow.innerHTML = "";
    const n = pendingImages.length + pendingDocuments.length;
    imagePreviewRow.hidden = n === 0;
    if (n === 0) return;
    const meta = document.createElement("div");
    meta.className = "image-preview-meta";
    meta.textContent = pendingDocuments.length
      ? "发送后上传至 DeepSeek，文件保留 24 小时。PDF、Word、PPT 按页计费，支持 OCR 和图文解析。"
      : `已选 ${n} 张`;
    imagePreviewRow.appendChild(meta);
    for (const item of pendingImages) {
      const wrap = document.createElement("div");
      wrap.className = "image-preview-item";
      const img = document.createElement("img");
      img.className = "image-preview-thumb";
      img.src = item.previewUrl;
      img.alt = item.file.name || "image";
      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "image-preview-remove";
      removeBtn.setAttribute("aria-label", "移除");
      removeBtn.textContent = "×";
      removeBtn.addEventListener("click", () => {
        try {
          URL.revokeObjectURL(item.previewUrl);
        } catch {}
        pendingImages = pendingImages.filter((p) => p.id !== item.id);
        refreshImagePreviewRow();
      });
      wrap.append(img, removeBtn);
      imagePreviewRow.appendChild(wrap);
    }
    for (const item of pendingDocuments) {
      const wrap = document.createElement("div");
      wrap.className = "document-preview-item";
      const name = document.createElement("span");
      name.textContent = (item.fileId ? "已解析 · " : "") + item.file.name;
      name.title = item.file.name;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "image-preview-remove";
      remove.textContent = "×";
      remove.setAttribute("aria-label", "移除 " + item.file.name);
      remove.addEventListener("click", () => {
        pendingDocuments = pendingDocuments.filter((doc) => doc !== item);
        refreshImagePreviewRow();
      });
      wrap.append(name, remove);
      imagePreviewRow.appendChild(wrap);
    }
  };

  const revokeAllPendingPreviewUrls = () => {
    for (const p of pendingImages) {
      try {
        URL.revokeObjectURL(p.previewUrl);
      } catch {}
    }
  };

  const addPendingImageFiles = async (files) => {
    const raw = Array.from(files || []).filter(Boolean);
    const contextVersion = chatContextVersion;
    let added = 0;
    if (pendingImages.length >= MAX_CHAT_IMAGES) {
      if (raw.length) showComposerHint("已达到 8 张上限，请先移除部分预览图再继续添加。");
      return;
    }
    let skippedBig = 0;
    let skippedDecode = 0;
    for (const file of raw) {
      if (pendingImages.length >= MAX_CHAT_IMAGES) break;
      if (file.size > MAX_IMAGE_BYTES) {
        skippedBig += 1;
        continue;
      }
      const decoded = await canDecodeAsImage(file);
      if (contextVersion !== chatContextVersion) return;
      if (pendingImages.length >= MAX_CHAT_IMAGES) break;
      if (!decoded) {
        skippedDecode += 1;
        continue;
      }
      try {
        const previewUrl = URL.createObjectURL(file);
        pendingImages.push({
          id: pendingImageId++,
          file,
          previewUrl
        });
        added += 1;
      } catch {}
    }
    refreshImagePreviewRow();
    try {
      imagePreviewRow.scrollIntoView({ block: "nearest", behavior: "smooth" });
    } catch {}
    if (raw.length > 0 && added === 0) {
      if (skippedBig === raw.length) {
        showComposerHint(`图片过大：单张需小于 ${Math.round(MAX_IMAGE_BYTES / (1024 * 1024))}MB。`);
      } else if (skippedDecode === raw.length) {
        showComposerHint("无法识别为图片：请用 JPG/PNG/WebP 等，或截图后 Ctrl+V 粘贴。");
      } else {
        showComposerHint("没有加入任何图片，请换文件或格式后再试。");
      }
    }
  };

  const addAttachments = async (files) => {
    const images = [];
    const audio = [];
    let problem = "";
    const contextVersion = chatContextVersion;
    const status = modelStatus || await loadModelStatus();
    if (contextVersion !== chatContextVersion || isStreaming || savingPureMode || !isDialogOpen) return;
    const canTranscribe = status?.configured && isOfficialDeepSeek(status);
    for (const file of files) {
      const imageType = file.type.startsWith("image/");
      if (!imageType && (file.type.startsWith("audio/") || /\.(?:wav|mp3|m4a|ogg|opus|flac|aac|webm)$/i.test(file.name))) {
        if (canTranscribe) audio.push(file);
        else problem = "音频转写需要在模型设置中配置 DeepSeek 官方服务。";
        continue;
      }
      if (imageType || !documentPurpose(file.name)) {
        images.push(file);
        continue;
      }
      if (!status?.configured || !supportsDeepSeekWeb(status)) {
        problem = "文档需要官方 DeepSeek Flash。当前模型可以添加图片。";
        continue;
      }
      const error = documentProblem(file);
      if (error || pendingDocuments.length >= MAX_DOCUMENTS) {
        problem = file.name + "：" + (error || "一次最多添加 20 份文档。");
        continue;
      }
      pendingDocuments.push({ file });
    }
    refreshImagePreviewRow();
    const transcribing = audio.length ? speech.transcribeFiles(audio) : undefined;
    if (images.length) await addPendingImageFiles(images);
    if (problem && contextVersion === chatContextVersion) showComposerHint(problem);
    await transcribing;
  };

  const setInputEnabled = (enabled) => {
    input.disabled = !enabled;
    fileInput.disabled = !enabled;
    clearContextButton.disabled = !enabled;
    attachSlot.classList.toggle("attach-disabled", !enabled);
    isStreaming = !enabled;
    renderChatMode();
    if (enabled) {
      sendGate.release();
      sendButton.setAttribute("aria-label", "发送");
      sendImg.src = sendIconUrl;
      sendImg.className = "send-icon";
      sendButton.disabled = false;
    } else {
      sendGate.markStreaming();
      sendButton.setAttribute("aria-label", "停止生成");
      sendImg.src = stopIconUrl;
      sendImg.className = "stop-icon";
      sendButton.disabled = false;
    }
  };

  const getPageContext = () => {
    const titleText = document.title || "";
    const metaDesc = document.querySelector('meta[name="description"]')?.content || "";
    const url = location.href;
    const parts = [`当前页面标题：${titleText}`, `URL：${url}`];
    if (metaDesc) parts.push(`页面描述：${metaDesc}`);

    try {
      const mainEl = document.querySelector("main, article, [role='main']");
      const bodyText = (mainEl || document.body).innerText || "";
      const trimmed = bodyText.slice(0, 2000).trim();
      if (trimmed) parts.push(`页面主要内容（截取前 2000 字）：\n${trimmed}`);
    } catch {}

    return parts.join("\n");
  };

  const sendRuntimeMessage = (payload) =>
    new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(payload, (resp) => {
          if (chrome.runtime.lastError) {
            resolve({ error: chrome.runtime.lastError.message });
            return;
          }
          resolve(resp || {});
        });
      } catch (e) {
        resolve({ error: String(e?.message || e) });
      }
    });

  const tool_read_page = async ({ maxChars = 2000 } = {}) => {
    const titleText = document.title || "";
    const metaDesc = document.querySelector('meta[name="description"]')?.content || "";
    const url = location.href;
    let text = "";
    try {
      const mainEl = document.querySelector("main, article, [role='main']");
      const bodyText = (mainEl || document.body).innerText || "";
      text = bodyText.slice(0, maxChars).trim();
    } catch {}

    let iframeSupplement = "";
    let iframeCount = 0;
    try {
      const resp = await sendRuntimeMessage({
        type: "nahida_read_iframe_frames",
        maxPerFrame: Math.min(6000, maxChars)
      });
      const frames = resp.frames || [];
      iframeCount = frames.length;
      let budget = Math.max(0, maxChars - text.length - 40);
      for (const f of frames) {
        if (budget <= 0) break;
        const block = `\n\n[iframe 内]\nURL: ${f.url}\n标题: ${f.title || ""}\n---\n${f.text}`;
        const take = block.slice(0, budget);
        iframeSupplement += take;
        budget -= take.length;
      }
    } catch {}

    const merged = (text + iframeSupplement).slice(0, maxChars);
    return {
      title: titleText,
      url,
      description: metaDesc,
      text: merged,
      iframeSnapshotsMerged: iframeCount
    };
  };

  const getVisibleTextTopFrameOnly = ({ maxChars = 2000 } = {}) => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const nodes = Array.from(
      document.querySelectorAll(
        "p, li, h1, h2, h3, h4, h5, h6, article, main, section, div, span, a, button, td, th"
      )
    ).slice(0, 800);
    const chunks = [];
    for (const el of nodes) {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const visible = rect.bottom >= 0 && rect.right >= 0 && rect.top <= vh && rect.left <= vw;
      if (!visible) continue;
      const t = (el.innerText || el.textContent || "").trim();
      if (!t) continue;
      chunks.push(t.replace(/\s+/g, " "));
      if (chunks.join("\n").length >= maxChars) break;
    }
    return chunks.join("\n").slice(0, maxChars);
  };

  const tool_get_visible_text = async ({ maxChars = 2000 } = {}) => {
    const fallback = getVisibleTextTopFrameOnly({ maxChars });
    try {
      const resp = await sendRuntimeMessage({
        type: "nahida_visible_all_frames",
        maxPerFrame: Math.min(4000, Math.ceil(maxChars / 2))
      });
      if (resp.error || !resp.frames?.length) {
        return { url: location.href, text: fallback };
      }
      const parts = [];
      let budget = maxChars;
      for (const f of resp.frames) {
        if (!f?.text || budget <= 0) continue;
        const label = f.isTop ? "[顶栏 frame]" : "[子 frame]";
        const piece = `${label} ${f.url}\n${f.text}\n\n`;
        const take = piece.slice(0, budget);
        parts.push(take);
        budget -= take.length;
      }
      const merged = parts.join("").trim().slice(0, maxChars);
      return { url: location.href, text: merged || fallback };
    } catch {
      return { url: location.href, text: fallback };
    }
  };

  const tool_query_top_only = ({ selector, limit = 10, includeAttrs = [] } = {}) => {
    let elements = [];
    try {
      elements = Array.from(document.querySelectorAll(selector)).slice(0, Math.max(1, Math.min(50, limit)));
    } catch (e) {
      return { error: `selector 无效: ${String(e?.message || e)}` };
    }
    const results = elements.map((el) => {
      const attrs = {};
      for (const k of includeAttrs) {
        const v = el.getAttribute?.(k);
        if (v != null) attrs[k] = v;
      }
      const rect = el.getBoundingClientRect();
      return {
        tag: el.tagName?.toLowerCase?.() || "",
        text: (el.innerText || el.textContent || "").trim().slice(0, 500),
        attrs,
        rect: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) },
        frameUrl: location.href,
        frameId: 0
      };
    });
    return { selector, count: results.length, results };
  };

  const tool_query = async ({ selector, limit = 10, includeAttrs = [] } = {}) => {
    if (!selector || typeof selector !== "string") {
      return { error: "selector 必填" };
    }
    const lim = Math.max(1, Math.min(50, limit));
    try {
      const resp = await sendRuntimeMessage({
        type: "nahida_query_all_frames",
        selector,
        limit: lim,
        includeAttrs
      });
      if (resp.error || !resp.perFrame?.length) {
        return tool_query_top_only({ selector, limit: lim, includeAttrs });
      }
      const merged = [];
      for (const pf of resp.perFrame) {
        if (pf.error) continue;
        for (const r of pf.results || []) {
          merged.push({ ...r, frameUrl: pf.url, frameId: pf.frameId ?? 0 });
          if (merged.length >= lim) break;
        }
        if (merged.length >= lim) break;
      }
      if (!merged.length) {
        return tool_query_top_only({ selector, limit: lim, includeAttrs });
      }
      return { selector, count: merged.length, results: merged.slice(0, lim) };
    } catch (e) {
      return tool_query_top_only({ selector, limit: lim, includeAttrs });
    }
  };

  const PAGE_ACTION_TOOLS = new Set(["click", "set_checked", "check", "apply_choice_groups", "type", "select_option", "press_key", "scroll"]);

  const targetLabel = (targetId) => {
    if (!targetId) return "当前页面";
    const target = pageController.describeTarget(targetId);
    return target.error ? `目标 ${targetId}` : `「${target.label || targetId}」`;
  };

  const actionSummary = (name, args = {}) => {
    if (name === "webmcp_call") return "调用网站 WebMCP 工具";
    if (name === "apply_choice_groups") return `填写 ${Array.isArray(args.selections) ? args.selections.length : 0} 个选项组`;
    if (name === "click") return `点击 ${targetLabel(args.targetId)}`;
    if (name === "set_checked" || name === "check") return `${args.checked === false ? "取消选中" : "选中"} ${targetLabel(args.targetId)}`;
    if (name === "type") {
      const target = pageController.describeTarget(args.targetId);
      const text = String(args.text ?? "");
      const sensitive = /password|passwd|token|secret|api[-_]?key/i.test(`${target.kind || ""} ${target.label || ""}`);
      const preview = sensitive ? "（内容已隐藏）" : text.length > 80 ? `${text.slice(0, 80)}…` : text;
      return `在 ${targetLabel(args.targetId)} ${args.clear === false ? "追加" : "填写"}「${preview}」`;
    }
    if (name === "select_option") return `在 ${targetLabel(args.targetId)} 选择「${args.label ?? args.value ?? "未指定选项"}」`;
    if (name === "press_key") return `在 ${targetLabel(args.targetId)} 按下 ${args.key || "未指定按键"}`;
    if (name === "scroll") return `将${args.targetId ? targetLabel(args.targetId) : "页面"}向 ${args.direction || "down"} 滚动 ${args.amount || 600}px`;
    return `执行 ${name}`;
  };

  const appendToolLog = (name, args = {}, status = "正在准备") => {
    const item = document.createElement("div");
    item.className = "tool-log";
    item.textContent = `${status}：${actionSummary(name, args)}`;
    messagesEl.appendChild(item);
    scrollToBottom();
    return {
      update(status) {
        item.classList.remove("error");
        item.textContent = `${status}：${actionSummary(name, args)}`;
      },
      done(result) {
        item.classList.toggle("error", Boolean(result?.error));
        if (name === "apply_choice_groups" && Array.isArray(result?.groups)) {
          const verified = result.groups.filter((group) => group.verified).length;
          item.textContent = `已核验 ${verified}/${result.groups.length} 个选项组${result.error ? `。${result.error}` : ""}`;
          return;
        }
        item.textContent = result?.error
          ? `${result?.actionExecuted ? "待确认" : "未完成"}：${result.error}`
          : result?.status === "already_checked"
            ? `已确认：${actionSummary(name, args)}（原本已经选中）`
          : result?.status === "already_unchecked"
            ? `已确认：${actionSummary(name, args)}（原本已经关闭）`
          : result?.status === "already_attempted"
            ? `已跳过重复操作：${actionSummary(name, args)}`
          : result?.queued
            ? `已安排：${actionSummary(name, args)}`
            : result?.verified === false
              ? `已派发，待确认：${actionSummary(name, args)}`
            : `已执行：${actionSummary(name, args)}`;
      }
    };
  };

  const runPageAction = async (name, args, actionLedger, webMcp, signal) => {
    const actionContextVersion = chatContextVersion;
    if (!pageActionSettingLoaded) {
      await loadGlobalPageActionSetting();
    }
    if (pureMode !== false || signal.aborted) return { error: "页面操作已停止。" };
    if (!globalPageActionEnabled) {
      const result = {
        ok: false,
        disabled: true,
        error: "全局页面操作已关闭。请在右上角设置中开启“启用页面操作（全局）”。"
      };
      appendToolLog(name, args, "未执行").done(result);
      return result;
    }
    const normalizedName = name === "check" ? "set_checked" : name;
    const isCheckedAction = normalizedName === "set_checked";
    const log = appendToolLog(name, args, "正在执行");
    if (name === "webmcp_call") {
      const result = await webMcp.call(args);
      log.done(result);
      return result;
    }
    const executeAction = async () => {
      if (pureMode !== false || signal.aborted) return { error: "页面操作已停止。" };
      if (name === "click") {
        return pageController.click(args, {
          signal,
          canRunQueuedAction: () => pureMode === false && globalPageActionEnabled &&
            actionContextVersion === chatContextVersion && (!signal.aborted || signal.reason === "turn_completed")
        });
      }
      if (isCheckedAction) return pageController.setChecked({ ...args, checked: name === "check" ? true : args.checked }, signal);
      if (name === "apply_choice_groups") {
        return pageController.applyChoiceGroups(args, () => pureMode === false && globalPageActionEnabled &&
          actionContextVersion === chatContextVersion && !signal.aborted, signal);
      }
      if (name === "type") return pageController.type(args);
      if (name === "select_option") return pageController.selectOption(args);
      if (name === "press_key") return pageController.pressKey(args);
      if (name === "scroll") return pageController.scroll(args);
      return { error: `未知页面操作: ${name}` };
    };
    const executeWithRecovery = async () => {
      let result = await executeAction();
      if (signal.aborted) return result;
      const looksStale = (value) => value?.status === "target_stale" || /目标已失效|目标已经被页面重绘/.test(String(value?.error || ""));
      if (looksStale(result)) {
        log.update("目标已失效，正在刷新页面状态并重新绑定");
        const freshState = await pageController.refresh({ region: "all", page: 1, maxElements: 60 });
        if (freshState?.error) {
          result = {
            ...result,
            status: "target_rebind_failed",
            reason: "refresh_failed",
            error: `刷新页面状态失败：${freshState.error}`
          };
        } else {
          result = await executeAction();
          if (looksStale(result)) {
            result = {
              ...result,
              status: "target_rebind_failed",
              reason: "not_found",
              error: "刷新后仍无法安全重新绑定该目标，请重新读取页面状态。"
            };
          }
        }
      }
      return result;
    };
    const result = isCheckedAction
      ? await runCheckedAction({
        ledger: actionLedger,
        targetId: args.targetId,
        checked: name === "check" ? true : args.checked,
        readState: () => pageController.getTargetState({ targetId: args.targetId }),
        execute: executeWithRecovery
      })
      : await executeWithRecovery();
    log.done(result);
    return result;
  };

  const runTool = async (name, args = {}, actionLedger, webMcp, signal) => {
    if (pureMode !== false || signal.aborted) return { error: "纯净模式下无法访问或操作网页。" };
    if (name === "webmcp_list") return webMcp.list(args);
    if (name === "get_page_state") return pageController.getPageState(args);
    if (name === "list_targets") return pageController.listTargets(args);
    if (name === "list_choice_groups") return pageController.listChoiceGroups(args);
    if (name === "get_target_state") return pageController.getTargetState(args);
    if (name === "read_page") return tool_read_page(args);
    if (name === "get_visible_text") return tool_get_visible_text(args);
    if (name === "query") return tool_query(args);
    if (name === "get_api_endpoints") return tool_get_api_endpoints(args, signal);
    if (name === "get_api_responses") return tool_get_api_responses(args, signal);
    if (name === "wait") return pageController.wait(args);
    if (name === "webmcp_call" || PAGE_ACTION_TOOLS.has(name)) return runPageAction(name, args, actionLedger, webMcp, signal);
    return { error: `未知工具: ${name}` };
  };

  const sendChat = () => {
    if (pureMode === null || savingPureMode) return;
    const draft = input.value;
    const text = draft.trim();
    const images = pendingImages.slice();
    const documents = pendingDocuments.slice();
    if ((!text && !images.length && !documents.length) || isStreaming || !sendGate.tryAcquire()) return;
    const requestContextVersion = chatContextVersion;
    ensureApiKeyOrOpenSettings().then(async (ok) => {
      if (requestContextVersion !== chatContextVersion) return;
      if (!ok) {
        sendGate.release();
        return;
      }
      try {
        if (documents.length && !supportsDeepSeekWeb(modelStatus)) throw new Error("当前模型无法解析这些文档，请选择官方 DeepSeek Flash 或移除文档。");
        const previousCount = chatHistory.reduce((total, message) => total + (message.documentIds?.length || 0), 0);
        if (documents.length && previousCount + documents.length > MAX_DOCUMENTS) throw new Error("含本轮附件最多引用 20 份文档，请先清空上下文或移除附件。");
        const urls = await Promise.all(images.map(({ file }) => readFileAsDataUrl(file)));
        if (requestContextVersion !== chatContextVersion) return;
        if (urls.some((url) => !/^data:image\//i.test(url))) throw new Error("图片格式无法发送，请选择 JPG、PNG 或 WebP 图片。");
        // A user can keep editing while the key check and file reads are pending.
        if (input.value === draft) input.value = "";
        for (const { previewUrl } of images) URL.revokeObjectURL(previewUrl);
        pendingImages = pendingImages.filter((item) => !images.includes(item));
        pendingDocuments = pendingDocuments.filter((item) => !documents.includes(item));
        refreshImagePreviewRow();
        doSendChat(text, urls, { documents, images });
      } catch (error) {
        if (requestContextVersion !== chatContextVersion) return;
        sendGate.release();
        showComposerHint(String(error?.message || "发送前读取内容失败，请重试。"));
      }
    }).catch((error) => {
      if (requestContextVersion !== chatContextVersion) return;
      sendGate.release();
      showComposerHint(String(error?.message || "发送前检查配置失败，请重试。"));
    });
  };

  const doSendChat = (text, imageDataUrls = [], streamOptions = {}) => {
    if (pureMode === null || savingPureMode) {
      sendGate.release();
      return;
    }
    const turnPureMode = pureMode;
    const turnContextVersion = chatContextVersion;
    const trimmed = String(text || "").trim();
    const urls = Array.isArray(imageDataUrls) ? imageDataUrls.filter(Boolean) : [];
    const documents = streamOptions.documents || [];
    const uploads = documents.filter(item => !item.fileId);
    if (!trimmed && !urls.length && !documents.length) {
      sendGate.release();
      return;
    }

    const includePageContext = !turnPureMode && streamOptions.includePageContext !== false;
    let bubbleText =
      streamOptions.bubbleText != null ? String(streamOptions.bubbleText || "").trim() : "";
    if (!bubbleText) {
      bubbleText = trimmed || (urls.length ? "（附图）" : "");
    }
    if (documents.length) bubbleText = [bubbleText, ...documents.map(({ file }) => "附件 · " + file.name)].filter(Boolean).join("\n");
    appendMessage("user", bubbleText, { imageUrls: urls });

    const pageContext =
      includePageContext && chatHistory.length === 0 ? getPageContext() : null;

    const questionLine =
      trimmed || (documents.length ? "请根据我上传的附件概括内容。" : "（用户仅上传了图片，请根据图片回答。）");

    const externalData = [];
    if (pageContext) externalData.push({ source: "current_page", data: pageContext });
    if (streamOptions.selectedText != null) {
      externalData.push({ source: "selected_text", data: String(streamOptions.selectedText) });
    }
    const userMessage = createUserMessage(questionLine, urls, externalData);
    const cachedIds = documents.map(item => item.fileId).filter(validFileId);
    if (cachedIds.length) userMessage.documentIds = cachedIds;
    const restoreAttachments = () => {
      if (!documents.length) return;
      pendingDocuments.push(...documents);
      for (const image of streamOptions.images || []) {
        pendingImages.push({ ...image, previewUrl: URL.createObjectURL(image.file) });
      }
      if (!input.value) input.value = trimmed;
      refreshImagePreviewRow();
    };

    setInputEnabled(false);

    const assistantEl = document.createElement("div");
    assistantEl.className = "msg assistant";
    const typingIndicator = document.createElement("div");
    typingIndicator.className = "typing-indicator";
    typingIndicator.innerHTML = "<span></span><span></span><span></span>";
    assistantEl.appendChild(typingIndicator);
    messagesEl.appendChild(assistantEl);
    scrollToBottom();

    let rawResponse = "";
    let reasoning = "";
    let renderFrame = 0;
    let renderedThinking = "";
    let webStatusEl = null;
    let thinkBlockEl = null;
    let thinkContentEl = null;
    let replyContentEl = null;
    const turnUserText =
      streamOptions.turnUserText != null
        ? String(streamOptions.turnUserText || "")
        : trimmed || (urls.length ? "[用户上传了图片]" : "");
    const turnId = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const executionTaskId = String(streamOptions.executionId || turnId);
    let lastExecutionProgress = null;
    const actionLedger = new Map();

    const parseThinkAndReply = (raw) => {
      const OPEN = "\x00THINK_O\x00";
      const CLOSE = "\x00THINK_C\x00";
      const OPEN_HTML = "<think>";
      const OPEN_MD = "`think`";
      const CLOSE_HTML = "</think>";
      const CLOSE_MD = "`/think`";
      const work = String(raw)
        .split(OPEN_HTML).join(OPEN)
        .split(OPEN_MD).join(OPEN)
        .split(CLOSE_HTML).join(CLOSE)
        .split(CLOSE_MD).join(CLOSE);

      const openIdx = work.indexOf(OPEN);
      if (openIdx === -1) {
        return { thinkText: "", replyText: raw, thinkClosed: true };
      }

      const afterOpen = openIdx + OPEN.length;
      const closeIdx = work.indexOf(CLOSE, afterOpen);
      if (closeIdx === -1) {
        return { thinkText: work.slice(afterOpen), replyText: work.slice(0, openIdx), thinkClosed: false };
      }

      let thinkText = work.slice(afterOpen, closeIdx);
      let replyText = work.slice(0, openIdx) + work.slice(closeIdx + CLOSE.length);
      let thinkClosed = true;

      while (true) {
        const o2 = replyText.indexOf(OPEN);
        if (o2 === -1) break;
        const after2 = o2 + OPEN.length;
        const c2 = replyText.indexOf(CLOSE, after2);
        if (c2 === -1) {
          thinkText += `\n\n${replyText.slice(after2)}`;
          replyText = replyText.slice(0, o2);
          thinkClosed = false;
          break;
        }
        thinkText += `\n\n${replyText.slice(after2, c2)}`;
        replyText = replyText.slice(0, o2) + replyText.slice(c2 + CLOSE.length);
      }

      replyText = replyText.split(OPEN).join("").split(CLOSE).join("").trim();

      return { thinkText, replyText, thinkClosed };
    };

    const ensureThinkBlock = () => {
      if (thinkBlockEl) return;
      thinkBlockEl = document.createElement("div");
      thinkBlockEl.className = "think-block streaming";

      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "think-toggle";
      toggle.innerHTML = '<span class="think-arrow">▼</span> 思考过程';
      toggle.addEventListener("click", () => {
        thinkBlockEl.classList.toggle("collapsed");
      });

      thinkContentEl = document.createElement("div");
      thinkContentEl.className = "think-content";

      thinkBlockEl.append(toggle, thinkContentEl);
      assistantEl.insertBefore(thinkBlockEl, assistantEl.firstChild);
    };

    const ensureReplyContent = () => {
      if (replyContentEl) return;
      replyContentEl = document.createElement("div");
      replyContentEl.className = "reply-content";
      assistantEl.appendChild(replyContentEl);
    };

    let executionProgressEl = null;
    let executionProgressTextEl = null;
    let executionResumeButton = null;
    const ensureExecutionProgress = () => {
      if (executionProgressEl) return;
      executionProgressEl = document.createElement("div");
      executionProgressEl.className = "execution-progress";
      executionProgressTextEl = document.createElement("span");
      executionProgressTextEl.className = "execution-progress-text";
      executionProgressEl.appendChild(executionProgressTextEl);
      assistantEl.insertBefore(executionProgressEl, assistantEl.firstChild);
    };

    const renderExecutionProgress = (progressMessage) => {
      const progress = progressMessage?.progress || progressMessage || {};
      lastExecutionProgress = progress;
      const display = executionDisplay(progress);
      if (!display.visible) return;
      ensureExecutionProgress();
      executionProgressEl.classList.toggle("paused", display.paused);
      executionProgressTextEl.textContent = display.text;

      if (progress.status === "paused" && progress.canResume && !executionResumeButton) {
        executionResumeButton = document.createElement("button");
        executionResumeButton.type = "button";
        executionResumeButton.className = "execution-resume";
        executionResumeButton.textContent = "继续执行";
        executionResumeButton.addEventListener("click", (event) => {
          if (!event.isTrusted || !lastExecutionProgress || !sendGate.tryAcquire()) return;
          executionResumeButton.disabled = true;
          doSendChat("继续执行", [], {
            includePageContext: false,
            bubbleText: "继续执行",
            turnUserText: "继续执行",
            executionId: executionTaskId,
            resume: lastExecutionProgress
          });
        });
        executionProgressEl.appendChild(executionResumeButton);
      }
    };

    const finishExecutionProgress = (outcome) => {
      if (!executionProgressEl) return;
      const display = executionDisplay(lastExecutionProgress, outcome);
      executionProgressEl.hidden = !display.visible;
      executionProgressEl.classList.toggle("paused", Boolean(display.paused));
      executionProgressTextEl.textContent = display.text;
    };

    const responseParts = () => reasoning
      ? { thinkText: reasoning, replyText: rawResponse, thinkClosed: Boolean(rawResponse) }
      : parseThinkAndReply(rawResponse);

    const renderStream = (finished) => {
      const { thinkText, replyText, thinkClosed } = responseParts();
      if (thinkText) {
        ensureThinkBlock();
        if (thinkText !== renderedThinking) {
          renderedThinking = thinkText;
          thinkContentEl.innerHTML = renderMarkdown(thinkText, turnPureMode);
        }
        if ((thinkClosed || finished) && thinkBlockEl.classList.contains("streaming")) {
          thinkBlockEl.classList.remove("streaming");
          thinkBlockEl.classList.add("collapsed");
        }
      } else if (thinkBlockEl) {
        thinkBlockEl.remove();
        thinkBlockEl = null;
        renderedThinking = "";
      }

      const text = finished ? stripStickerTags(replyText) : replyText.replace(/^\n+/, "");
      if (text || replyContentEl) {
        ensureReplyContent();
        replyContentEl.innerHTML = renderMarkdown(text, turnPureMode);
      }
      scrollToBottom();
    };

    const scheduleRender = () => {
      if (renderFrame) return;
      renderFrame = requestAnimationFrame(() => {
        renderFrame = 0;
        if (!turn.signal.aborted) renderStream(false);
      });
    };

    let port;
    try {
      port = chrome.runtime.connect({ name: "nahida-chat" });
    } catch (error) {
      typingIndicator.remove();
      assistantEl.classList.replace("assistant", "error");
      assistantEl.textContent = `连接扩展失败：${error.message}`;
      restoreAttachments();
      setInputEnabled(true);
      return;
    }

    const finish = (msg) => {
      cancelAnimationFrame(renderFrame);
      if (activeTurn !== turn || turnContextVersion !== chatContextVersion) return;
      activeTurn = null;
      setInputEnabled(true);
      typingIndicator.remove();
      webStatusEl?.remove();
      finishExecutionProgress(msg);
      if (msg.finishReason === "content_filter") {
        rawResponse = "";
        reasoning = "";
      }
      renderStream(true);
      const { replyText } = responseParts();
      const reply = stripStickerTags(replyText);
      const completed = msg.type === "done";
      if (!completed && !reply) restoreAttachments();
      if (completed && msg.title) {
        title.textContent = msg.title;
        title.title = msg.title;
      }

      if (reply || (completed && msg.web && msg.finishReason !== "content_filter")) {
        const answer = { role: "assistant", content: msg.web ? rawResponse : reply };
        if (msg.deepSeekHistory) answer.deepSeekHistory = msg.deepSeekHistory;
        else if (msg.status !== "incomplete" && msg.web?.server_tool_calls?.length) answer.server_tool_calls = msg.web.server_tool_calls;
        if (msg.deepSeekResearch) answer.deepSeekResearch = msg.deepSeekResearch;
        if (msg.web?.reasoning_content != null) answer.reasoning_content = msg.web.reasoning_content;
        chatHistory.push(userMessage, answer);
      }
      if (completed && reply && !turnPureMode && msg.finishReason !== "content_filter") {
        speech.addReadButton(assistantEl, reply);
      }
      if (msg.web && msg.finishReason !== "content_filter") {
        renderWebSources(assistantEl, msg.web.annotations, msg.web.server_tool_calls, rawResponse, msg.web.researchSources);
      }

      let notice = "";
      if (msg.type === "stopped") notice = uploads.some(item => item.uploadStarted && !item.fileId)
        ? "已停止等待。DeepSeek 可能仍在解析已提交的文档，解析成功后会计费。"
        : "已停止生成。";
      else if (msg.type === "timeout") notice = "等待回复超时，请重试。";
      else if (msg.type === "disconnected") notice = "连接已断开，请重试。";
      else if (msg.type === "error") {
        if (msg.error === "missing_api_key") {
          notice = "还没有配置 API Key～先去右上角设置一下吧。";
          setSettingsOpen(true);
        } else {
          notice = msg.error || "请求失败，请重试。";
        }
      } else if (msg.finishReason === "length") notice = "回复已达模型输出长度上限，可发送“继续”接着回答。";
      else if (msg.finishReason === "content_filter") notice = "模型服务因内容过滤中止了回复。";
      else if (!reply) notice = "（纳西妲没有回复内容）";
      uploads.length = 0;
      documents.length = 0;
      if (streamOptions.images) streamOptions.images.length = 0;
      if (notice) {
        const status = document.createElement("div");
        status.className = "tool-log";
        status.textContent = notice;
        assistantEl.appendChild(status);
        if (msg.type === "error" && !reply) assistantEl.classList.replace("assistant", "error");
      }
      scrollToBottom();
      if (!settingsPanel.classList.contains("open") && isDialogOpen) input.focus();
      if (!completed || !reply || notice || turnPureMode || msg.web?.server_tool_calls?.length || msg.web?.researchSources?.length || lastExecutionProgress?.status === "paused") return;
      requestStickerDecision({ userText: turnUserText, assistantText: reply }).then((stickerName) => {
        if (turnContextVersion !== chatContextVersion || !stickerName || !STICKER_URLS[stickerName]) return;
        const bubble = document.createElement("div");
        bubble.className = "msg assistant sticker-msg";
        const img = document.createElement("img");
        img.className = "sticker";
        img.src = STICKER_URLS[stickerName];
        img.alt = stickerName;
        img.title = stickerName;
        bubble.appendChild(img);
        assistantEl.after(bubble);
        scrollToBottom();
      }).catch(() => {});
    };

    const receive = (msg) => {
      if (turnContextVersion !== chatContextVersion || activeTurn !== turn) return;
      if (msg.type === "read_document") {
        const file = uploads[msg.index]?.file;
        if (!file || !Number.isSafeInteger(msg.offset) || !Number.isSafeInteger(msg.length) ||
            msg.offset < 0 || msg.length <= 0 || msg.length > FILE_CHUNK_BYTES || msg.offset + msg.length > file.size) {
          turn.post({ type: "document_chunk", id: msg.id, error: "文档读取范围无效。" });
          return;
        }
        readFileAsDataUrl(file.slice(msg.offset, msg.offset + msg.length)).then((url) => {
          turn.post({ type: "document_chunk", id: msg.id, data: url.slice(url.indexOf(",") + 1) });
        }, () => turn.post({ type: "document_chunk", id: msg.id, error: "无法读取所选文档。" }));
        return;
      }
      if (msg.type === "document_ready") {
        const item = uploads[msg.index];
        if (item && validFileId(msg.fileId)) {
          item.fileId = msg.fileId;
          userMessage.documentIds = documents.map(doc => doc.fileId).filter(validFileId);
        }
        return;
      }
      if (msg?.type === "tool") {
        typingIndicator.remove();
        runTool(msg.name, msg.args, actionLedger, webMcp, turn.signal)
          .then((result) => turn.post({ type: "tool_result", id: msg.id, result }))
          .catch((error) => turn.post({ type: "tool_result", id: msg.id, result: { error: String(error?.message || error) } }));
        return;
      }
      if (msg?.type === "web_status" || msg?.type === "document_status") {
        if (msg.uploadIndex != null && uploads[msg.uploadIndex]) uploads[msg.uploadIndex].uploadStarted = true;
        typingIndicator.remove();
        if (!webStatusEl) {
          webStatusEl = document.createElement("div");
          webStatusEl.className = "tool-log";
          webStatusEl.setAttribute("role", "status");
          assistantEl.prepend(webStatusEl);
        }
        webStatusEl.textContent = msg.text;
        scrollToBottom();
        return;
      }
      if (msg?.type === "reasoning") {
        typingIndicator.remove();
        reasoning += msg.content || "";
        scheduleRender();
        return;
      }

      if (msg?.type === "tool_log") {
        if (msg.name === "compatibility" || msg.name === "resume_refresh") {
          const item = document.createElement("div");
          item.className = "tool-log";
          item.textContent = String(msg.args?.message || (msg.name === "compatibility" ? "已切换到兼容工具模式。" : "恢复任务前正在刷新页面状态…"));
          messagesEl.appendChild(item);
          scrollToBottom();
        }
        return;
      }

      if (msg?.type === "progress") {
        if (executionDisplay(msg.progress || msg).visible && typingIndicator.parentNode) typingIndicator.remove();
        renderExecutionProgress(msg);
        scrollToBottom();
        return;
      }

      if (msg.type === "chunk_reset") {
        if (typingIndicator.parentNode) typingIndicator.remove();
        rawResponse = String(msg.content ?? "");
        scheduleRender();
        return;
      }

      if (msg.type === "chunk") {
        typingIndicator.remove();
        rawResponse += msg.content;
        scheduleRender();
      }
    };

    const turn = createChatTurn(port, turnId, { onMessage: receive, onFinish: finish });
    const webMcp = createWebMcpSession(turn.signal);
    activeTurn = turn;
    turn.post({
      type: "chat",
      pureMode: turnPureMode,
      messages: [...chatHistory, userMessage],
      documents: uploads.map(({ file }) => ({ name: file.name, size: file.size })),
      turnId,
      executionId: executionTaskId,
      resume: streamOptions.resume || undefined
    });
  };

  const resizeHandleDirs = ["n", "e", "s", "w", "ne", "nw", "se", "sw"];
  const resizeHandles = resizeHandleDirs.map((dir) => {
    const handle = document.createElement("div");
    handle.className = `resize-handle ${dir}`;
    handle.dataset.dir = dir;
    return handle;
  });
  dialog.append(...resizeHandles);

  const MAX_SELECTION_TRANSLATE_CHARS = 24_000;

  const selectionMenu = document.createElement("div");
  selectionMenu.className = "selection-action-menu";
  selectionMenu.setAttribute("role", "menu");
  selectionMenu.hidden = true;

  const translateMenuBtn = document.createElement("button");
  translateMenuBtn.type = "button";
  translateMenuBtn.className = "selection-action-item";
  translateMenuBtn.textContent = "翻译";
  translateMenuBtn.setAttribute("role", "menuitem");
  selectionMenu.appendChild(translateMenuBtn);

  let selectionMenuOpen = false;
  let pendingSelectionText = "";

  const selectionAnchoredInExtensionUi = (sel) => {
    if (!sel || sel.rangeCount === 0) return false;
    try {
      const roots = [sel.anchorNode, sel.focusNode].filter(Boolean);
      for (const n of roots) {
        const el = n.nodeType === Node.TEXT_NODE ? n.parentElement : n;
        if (el && host.contains(el)) return true;
      }
    } catch {}
    return false;
  };

  const hideSelectionMenu = () => {
    selectionMenu.classList.remove("open");
    selectionMenu.hidden = true;
    selectionMenuOpen = false;
    pendingSelectionText = "";
  };

  const positionSelectionMenu = (sel) => {
    const range = sel.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    const pad = 8;
    const mw = selectionMenu.offsetWidth || 108;
    const mh = selectionMenu.offsetHeight || 40;
    let left = rect.left + rect.width / 2 - mw / 2;
    let top = rect.bottom + 8;
    if (left < pad) left = pad;
    if (left + mw > window.innerWidth - pad) left = window.innerWidth - pad - mw;
    if (top + mh > window.innerHeight - pad) {
      top = rect.top - mh - 8;
    }
    if (top < pad) top = pad;
    selectionMenu.style.left = `${Math.round(left)}px`;
    selectionMenu.style.top = `${Math.round(top)}px`;
  };

  const syncSelectionMenuFromDocument = () => {
    if (pureMode !== false || savingPureMode) return;
    const sel = document.getSelection();
    if (!sel || sel.isCollapsed || selectionAnchoredInExtensionUi(sel)) {
      hideSelectionMenu();
      return;
    }
    const text = String(sel.toString() || "")
      .replace(/\u200b/g, "")
      .trim();
    if (!text) {
      hideSelectionMenu();
      return;
    }
    if (text.length > MAX_SELECTION_TRANSLATE_CHARS) {
      hideSelectionMenu();
      setDialogOpen(true);
      showComposerHint(`选中文本过长（>${MAX_SELECTION_TRANSLATE_CHARS} 字），请先缩短范围。`);
      return;
    }
    pendingSelectionText = text;
    selectionMenu.hidden = false;
    selectionMenu.classList.add("open");
    selectionMenuOpen = true;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (!selectionMenuOpen) return;
        try {
          positionSelectionMenu(sel);
        } catch {
          hideSelectionMenu();
        }
      });
    });
  };

  const onDocumentMouseUpForSelectionMenu = (event) => {
    const path = event.composedPath?.() || [];
    if (path.includes(selectionMenu)) return;
    if (path.includes(host)) {
      hideSelectionMenu();
      return;
    }
    requestAnimationFrame(() => syncSelectionMenuFromDocument());
  };

  const onPointerDownCloseSelectionMenu = (event) => {
    if (!selectionMenuOpen) return;
    const path = event.composedPath?.() || [];
    if (path.includes(selectionMenu)) return;
    hideSelectionMenu();
  };

  shadowRoot.append(style, wrapper, dialog, selectionMenu);

  const mount = () => {
    const target = document.documentElement || document.body;
    if (!target) {
      requestAnimationFrame(mount);
      return;
    }
    target.appendChild(host);
  };
  mount();

  const viewport = () => ({ viewportWidth: window.innerWidth, viewportHeight: window.innerHeight });

  let iconPosition = anchorIconPosition(
    getDefaultIconPosition({
      edgeGap: EDGE_GAP,
      buttonSize: BUTTON_SIZE,
      ...viewport()
    }),
    { edgeGap: EDGE_GAP, buttonSize: BUTTON_SIZE, ...viewport() }
  );

  let dragState = null;
  let pendingPointerDown = null;
  let isDialogOpen = false;

  let dialogDragState = null;
  let dialogPosition = { left: EDGE_GAP, top: EDGE_GAP };
  let dialogResizeState = null;

  const MIN_DIALOG_WIDTH = 280;
  const MIN_DIALOG_HEIGHT = 220;

  const renderIcon = () => {
    wrapper.style.left = `${iconPosition.x}px`;
    wrapper.style.top = `${iconPosition.y}px`;
  };

  const measureDialogSize = () => {
    const rect = dialog.getBoundingClientRect();
    return { width: rect.width, height: rect.height };
  };

  const applyDialogPosition = () => {
    dialog.style.left = `${dialogPosition.left}px`;
    dialog.style.top = `${dialogPosition.top}px`;
  };

  const applyDialogSize = (size) => {
    dialog.style.width = `${size.width}px`;
    dialog.style.height = `${size.height}px`;
  };

  const clampDialogIntoViewport = () => {
    const size = measureDialogSize();
    dialogPosition = clampDialogPosition(
      dialogPosition,
      {
        edgeGap: EDGE_GAP,
        dialogWidth: size.width,
        dialogHeight: size.height,
        ...viewport()
      }
    );
    applyDialogPosition();
  };

  const computeDialogAnchorPosition = () => {
    const iconRect = wrapper.getBoundingClientRect();
    const size = measureDialogSize();
    dialogPosition = computeAnchoredDialogPosition({
      iconRect,
      dialogWidth: size.width,
      dialogHeight: size.height,
      edgeGap: EDGE_GAP,
      dialogGap: DIALOG_GAP,
      ...viewport()
    });
    applyDialogPosition();
  };

  let closeAnimationToken = 0;

  const setDialogOpen = (open) => {
    closeAnimationToken += 1;
    const token = closeAnimationToken;
    isDialogOpen = open;
    dialog.setAttribute("aria-hidden", open ? "false" : "true");
    wrapper.classList.toggle("hidden", open);
    if (open) {
      hideSelectionMenu();
      loadModelStatus().catch(() => {});
      enableKeyboardIsolation();
      dialog.classList.add("open");
      // Force a reflow so the transition reliably runs, then show.
      // This avoids a one-frame state where the dialog is present but not interactable.
      // eslint-disable-next-line no-unused-expressions
      dialog.offsetWidth;
      if (token !== closeAnimationToken) return;
      dialog.classList.add("visible");
      computeDialogAnchorPosition();
      input.focus();
    } else {
      speech.stop();
      disableKeyboardIsolation();
      dialog.classList.remove("visible");
      const finishClose = () => {
        if (token !== closeAnimationToken) return;
        dialog.classList.remove("open");
      };

      // If transition doesn't run (e.g. already hidden), close immediately.
      const computed = getComputedStyle(dialog);
      const duration = parseFloat(computed.transitionDuration) || 0;
      if (duration <= 0) {
        finishClose();
        return;
      }

      const onEnd = (event) => {
        if (event.target !== dialog) return;
        dialog.removeEventListener("transitionend", onEnd);
        finishClose();
      };
      dialog.addEventListener("transitionend", onEnd);
    }
  };

  translateMenuBtn.addEventListener("mousedown", (e) => {
    e.preventDefault();
  });
  translateMenuBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!e.isTrusted || pureMode !== false || savingPureMode) return;
    const text = pendingSelectionText;
    hideSelectionMenu();
    if (!String(text || "").trim()) return;
    if (isStreaming) {
      setDialogOpen(true);
      showComposerHint("当前正在回复，请稍后再试翻译。");
      return;
    }
    if (!sendGate.tryAcquire()) return;
    const requestContextVersion = chatContextVersion;
    ensureApiKeyOrOpenSettings()
      .then((ok) => {
        if (requestContextVersion !== chatContextVersion) return;
        if (!ok) {
          sendGate.release();
          return;
        }
        setDialogOpen(true);
        const body = String(text);
        const instruction = `请将下面这段文本翻译：若原文主要为非中文，译为自然流畅的中文；若原文主要为中文，译为自然流畅的英文。只输出译文正文，不要额外说明或标题。原文位于 selected_text 资料中。`;
        const preview = body.length > 120 ? `${body.slice(0, 120)}…` : body;
        doSendChat(instruction, [], {
          bubbleText: `翻译选中文本：${preview}`,
          selectedText: body,
          includePageContext: false,
          turnUserText: body.slice(0, 800)
        });
      })
      .catch(() => {
        if (requestContextVersion === chatContextVersion) sendGate.release();
      });
  });

  document.addEventListener("mouseup", onDocumentMouseUpForSelectionMenu, false);
  document.addEventListener("pointerdown", onPointerDownCloseSelectionMenu, true);
  window.addEventListener("scroll", hideSelectionMenu, true);
  window.addEventListener("resize", hideSelectionMenu);

  const toggleDialog = () => setDialogOpen(!isDialogOpen);

  const beginPointer = (event) => {
    if (event.button !== 0) {
      return;
    }
    const rect = wrapper.getBoundingClientRect();
    pendingPointerDown = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top
    };
  };

  const movePointer = (event) => {
    if (!pendingPointerDown || event.pointerId !== pendingPointerDown.pointerId) {
      return;
    }

    if (!dragState) {
      const dx = event.clientX - pendingPointerDown.startX;
      const dy = event.clientY - pendingPointerDown.startY;
      if (Math.hypot(dx, dy) >= DRAG_THRESHOLD_PX) {
        event.preventDefault();
        dragState = { ...pendingPointerDown };
        wrapper.classList.add("dragging");
        button.setPointerCapture(event.pointerId);
      } else {
        return;
      }
    }

    iconPosition = anchorIconPosition(
      { x: event.clientX - dragState.offsetX, y: event.clientY - dragState.offsetY },
      { edgeGap: EDGE_GAP, buttonSize: BUTTON_SIZE, ...viewport() }
    );
    renderIcon();
  };

  const endPointer = async (event) => {
    if (!pendingPointerDown || event.pointerId !== pendingPointerDown.pointerId) {
      return;
    }

    if (dragState) {
      dragState = null;
      wrapper.classList.remove("dragging");
      if (button.hasPointerCapture(event.pointerId)) {
        button.releasePointerCapture(event.pointerId);
      }
      iconPosition = resolveAnchoredIconPosition(
        iconPosition,
        { edgeGap: EDGE_GAP, buttonSize: BUTTON_SIZE, ...viewport() }
      );
      renderIcon();
      await safeWritePosition(STORAGE_KEY, iconPosition);
    } else {
      toggleDialog();
    }

    pendingPointerDown = null;
  };

  const resetChat = () => {
    speech.stop();
    title.textContent = "纳西妲";
    title.removeAttribute("title");
    chatContextVersion += 1;
    activeTurn?.stop();
    activeTurn = null;
    setInputEnabled(true);
    chatHistory.length = 0;
    revokeAllPendingPreviewUrls();
    pendingImages = [];
    pendingDocuments = [];
    refreshImagePreviewRow();
    input.value = "";
    messagesEl.replaceChildren(welcome);
    scrollToBottom(true);
  };

  const applyPureMode = (enabled) => {
    const previous = pureMode;
    pureMode = enabled;
    pageActionToggle.disabled = enabled;
    renderChatMode();
    hideSelectionMenu();
    if (enabled) {
      apiBuffer.length = 0;
      apiRespBuffer.length = 0;
    }
    if (previous !== null && previous !== enabled) resetChat();
  };

  const loadPureMode = async () => {
    if (pureMode !== null) return;
    try {
      const settings = await chrome.storage.local.get(PURE_MODE_KEY);
      if (pureMode === null) applyPureMode(settings[PURE_MODE_KEY] === true);
    } catch {}
  };

  const handleStorageChange = (changes, areaName) => {
    if (areaName !== "local") {
      return;
    }
    if (changes[LLM_CONFIG_KEY]) loadModelStatus().catch(() => {});
    if (changes[PURE_MODE_KEY]) {
      modeChanges++;
      applyPureMode(changes[PURE_MODE_KEY].newValue === true);
    }
    const pageActionChange = changes?.[STORAGE_KEY_PAGE_ACTION_ENABLED];
    if (pageActionChange) {
      setGlobalPageActionEnabled(pageActionChange.newValue === true);
      pageActionSettingLoaded = true;
    }
    const change = changes?.[STORAGE_KEY];
    const nextValue = change?.newValue;
    if (!nextValue || !Number.isFinite(nextValue.x) || !Number.isFinite(nextValue.y)) {
      return;
    }
    iconPosition = resolveAnchoredIconPosition(
      nextValue,
      { edgeGap: EDGE_GAP, buttonSize: BUTTON_SIZE, ...viewport() }
    );
    renderIcon();
  };

  button.addEventListener("pointerdown", beginPointer);
  button.addEventListener("pointermove", movePointer);
  button.addEventListener("pointerup", endPointer);
  button.addEventListener("pointercancel", endPointer);
  button.addEventListener("dragstart", (event) => event.preventDefault());

  closeButton.addEventListener("click", () => setDialogOpen(false));
  clearContextButton.addEventListener("click", () => {
    if (isStreaming) return;
    resetChat();
    input.focus();
  });
  const switchMode = async (event, enabled) => {
    if (!event.isTrusted || pureMode === null || pureMode === enabled || savingPureMode) {
      renderChatMode();
      return;
    }
    const previous = pureMode;
    const changeCount = modeChanges;
    savingPureMode = true;
    if (enabled) applyPureMode(true);
    try {
      await chrome.storage.local.set({ [PURE_MODE_KEY]: enabled });
      if (modeChanges === changeCount) applyPureMode(enabled);
    } catch {
      if (modeChanges === changeCount) applyPureMode(previous);
      showComposerHint("模式切换失败，请重试。");
    } finally {
      savingPureMode = false;
      renderChatMode();
    }
  };
  modeGroup.addEventListener("click", (event) => {
    if (!event.isTrusted || savingPureMode) event.preventDefault();
  });
  pureModeRadio.addEventListener("change", (event) => switchMode(event, true));
  pageModeRadio.addEventListener("change", (event) => switchMode(event, false));
  pageActionToggle.addEventListener("change", (event) => {
    if (!event.isTrusted) {
      pageActionToggle.checked = globalPageActionEnabled;
      return;
    }
    saveGlobalPageActionSetting(pageActionToggle.checked).catch(() => {});
  });
  settingsButton.addEventListener("click", () => {
    settingsHint.textContent = "";
    setSettingsOpen(!settingsPanel.classList.contains("open"));
  });
  modelSettingsButton.addEventListener("click", async (event) => {
    if (!event.isTrusted) return;
    try {
      const result = await chrome.runtime.sendMessage({ type: "nahida_open_options" });
      if (!result?.ok) throw new Error(result?.error || "无法打开扩展设置。");
    } catch (error) {
      settingsHint.textContent = error.message;
    }
  });
  fileInput.addEventListener("change", (event) => {
    if (!event.isTrusted) return;
    // 注意：FileList 在部分浏览器实现里是“活的引用”，清空 input.value 可能导致同一引用变空
    const snapshot = Array.from(fileInput.files || []);
    fileInput.value = "";
    if (!snapshot.length) return;
    addAttachments(snapshot).catch(error => showComposerHint(error.message));
  });

  input.addEventListener("paste", (e) => {
    if (!e.isTrusted || isStreaming) return;
    const files = clipboardImageFiles(e);
    if (!files.length) return;
    e.preventDefault();
    addPendingImageFiles(files).catch(() => {});
  });

  ["dragenter", "dragover"].forEach((type) => {
    composerWrap.addEventListener(type, (e) => {
      if (isStreaming) return;
      const types = e.dataTransfer?.types;
      if (!types || ![...types].includes("Files")) return;
      e.preventDefault();
      try {
        e.dataTransfer.dropEffect = "copy";
      } catch {}
      if (type === "dragover") composerWrap.classList.add("composer-drag");
    });
  });
  composerWrap.addEventListener("dragleave", (e) => {
    const related = e.relatedTarget;
    if (related && composerWrap.contains(related)) return;
    composerWrap.classList.remove("composer-drag");
  });
  composerWrap.addEventListener("drop", (e) => {
    composerWrap.classList.remove("composer-drag");
    if (!e.isTrusted || isStreaming) return;
    e.preventDefault();
    const fl = e.dataTransfer?.files;
    if (fl?.length) addAttachments(Array.from(fl)).catch(error => showComposerHint(error.message));
  });
  sendButton.addEventListener("click", (event) => {
    if (!event.isTrusted) return;
    if (isStreaming) {
      activeTurn?.stop();
      return;
    }
    sendChat();
  });

  input.addEventListener("keydown", (event) => {
    if (event.isTrusted && event.key === "Enter" && !event.shiftKey && !event.isComposing && !imeComposing) {
      event.preventDefault();
      sendChat();
    }
  });

  let keyboardIsolationEnabled = false;
  let imeComposing = false;

  input.addEventListener("compositionstart", () => {
    imeComposing = true;
  });
  input.addEventListener("compositionend", () => {
    imeComposing = false;
  });

  const keyboardIsolationHandler = (event) => {
    if (!event.isTrusted || !isDialogOpen) return;
    const activeEl = shadowRoot.activeElement;
    const isEditable =
      activeEl === input ||
      (activeEl && (activeEl.tagName === "INPUT" || activeEl.tagName === "TEXTAREA"));
    if (!isEditable) return;
    const path = event.composedPath?.() || [];
    if (!path.includes(dialog)) return;

    // Cmd+Enter -> newline (not send).
    if (
      activeEl === input &&
      event.type === "keydown" &&
      event.key === "Enter" &&
      event.metaKey &&
      !event.ctrlKey &&
      !event.altKey
    ) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();

      const start = input.selectionStart ?? input.value.length;
      const end = input.selectionEnd ?? input.value.length;
      input.value = `${input.value.slice(0, start)}\n${input.value.slice(end)}`;
      const nextPos = start + 1;
      input.setSelectionRange(nextPos, nextPos);
      input.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertLineBreak", data: "\n" }));
      return;
    }

    // Handle "Enter to send" here because we intercept keyboard events in capture phase.
    if (
      event.type === "keydown" &&
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.metaKey &&
      !event.isComposing &&
      !imeComposing
    ) {
      if (activeEl !== input) {
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      sendChat();
      return;
    }

    event.stopPropagation();
    event.stopImmediatePropagation?.();

    if (event.key === "Escape") {

      if (!event.isComposing && !imeComposing) {
        event.preventDefault();
        setDialogOpen(false);
      }
    }
  };

  const enableKeyboardIsolation = () => {
    if (keyboardIsolationEnabled) return;
    keyboardIsolationEnabled = true;
    document.addEventListener("keydown", keyboardIsolationHandler, true);
    document.addEventListener("keyup", keyboardIsolationHandler, true);
    document.addEventListener("keypress", keyboardIsolationHandler, true);
  };

  const disableKeyboardIsolation = () => {
    if (!keyboardIsolationEnabled) return;
    keyboardIsolationEnabled = false;
    document.removeEventListener("keydown", keyboardIsolationHandler, true);
    document.removeEventListener("keyup", keyboardIsolationHandler, true);
    document.removeEventListener("keypress", keyboardIsolationHandler, true);
  };

  window.addEventListener("resize", () => {
    iconPosition = resolveAnchoredIconPosition(
      iconPosition,
      { edgeGap: EDGE_GAP, buttonSize: BUTTON_SIZE, ...viewport() }
    );
    renderIcon();
    if (isDialogOpen) {
      clampDialogIntoViewport();
    }
  });

  const beginDialogDrag = (event) => {
    if (!isDialogOpen || event.button !== 0) {
      return;
    }
    if (headerActions.contains(event.target)) {
      return;
    }
    const rect = dialog.getBoundingClientRect();
    dialogDragState = {
      pointerId: event.pointerId,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top
    };
    dialog.classList.add("dragging");
    header.setPointerCapture(event.pointerId);
    event.preventDefault();
  };

  const moveDialogDrag = (event) => {
    if (!dialogDragState || event.pointerId !== dialogDragState.pointerId) {
      return;
    }
    const size = measureDialogSize();
    dialogPosition = clampDialogPosition(
      { left: event.clientX - dialogDragState.offsetX, top: event.clientY - dialogDragState.offsetY },
      {
        edgeGap: EDGE_GAP,
        dialogWidth: size.width,
        dialogHeight: size.height,
        ...viewport()
      }
    );
    applyDialogPosition();
  };

  const endDialogDrag = (event) => {
    if (!dialogDragState || event.pointerId !== dialogDragState.pointerId) {
      return;
    }
    dialogDragState = null;
    dialog.classList.remove("dragging");
    if (header.hasPointerCapture(event.pointerId)) {
      header.releasePointerCapture(event.pointerId);
    }
    clampDialogIntoViewport();
  };

  header.addEventListener("pointerdown", beginDialogDrag);
  header.addEventListener("pointermove", moveDialogDrag);
  header.addEventListener("pointerup", endDialogDrag);
  header.addEventListener("pointercancel", endDialogDrag);

  const startDialogResize = (event) => {
    if (!isDialogOpen || event.button !== 0) {
      return;
    }
    const handle = event.currentTarget;
    const dir = handle?.dataset?.dir;
    if (!dir) {
      return;
    }

    const rect = dialog.getBoundingClientRect();
    dialogResizeState = {
      pointerId: event.pointerId,
      dir,
      startX: event.clientX,
      startY: event.clientY,
      startLeft: rect.left,
      startTop: rect.top,
      startWidth: rect.width,
      startHeight: rect.height
    };
    handle.setPointerCapture(event.pointerId);
    event.preventDefault();
  };

  const moveDialogResize = (event) => {
    if (!dialogResizeState || event.pointerId !== dialogResizeState.pointerId) {
      return;
    }

    const { viewportWidth, viewportHeight } = viewport();
    const maxWidth = Math.max(MIN_DIALOG_WIDTH, viewportWidth - EDGE_GAP * 2);
    const maxHeight = Math.max(MIN_DIALOG_HEIGHT, viewportHeight - EDGE_GAP * 2);

    const dx = event.clientX - dialogResizeState.startX;
    const dy = event.clientY - dialogResizeState.startY;
    const dir = dialogResizeState.dir;

    let nextLeft = dialogResizeState.startLeft;
    let nextTop = dialogResizeState.startTop;
    let nextWidth = dialogResizeState.startWidth;
    let nextHeight = dialogResizeState.startHeight;

    const resizeE = dir.includes("e");
    const resizeW = dir.includes("w");
    const resizeS = dir.includes("s");
    const resizeN = dir.includes("n");

    if (resizeE) {
      nextWidth = dialogResizeState.startWidth + dx;
    }
    if (resizeS) {
      nextHeight = dialogResizeState.startHeight + dy;
    }
    if (resizeW) {
      nextWidth = dialogResizeState.startWidth - dx;
      nextLeft = dialogResizeState.startLeft + dx;
    }
    if (resizeN) {
      nextHeight = dialogResizeState.startHeight - dy;
      nextTop = dialogResizeState.startTop + dy;
    }

    nextWidth = Math.min(Math.max(nextWidth, MIN_DIALOG_WIDTH), maxWidth);
    nextHeight = Math.min(Math.max(nextHeight, MIN_DIALOG_HEIGHT), maxHeight);

    // When resizing from W/N and clamped, keep the opposite edge fixed.
    if (resizeW) {
      const right = dialogResizeState.startLeft + dialogResizeState.startWidth;
      nextLeft = right - nextWidth;
    }
    if (resizeN) {
      const bottom = dialogResizeState.startTop + dialogResizeState.startHeight;
      nextTop = bottom - nextHeight;
    }

    // Clamp position so dialog stays within viewport with EDGE_GAP.
    nextLeft = Math.min(Math.max(nextLeft, EDGE_GAP), viewportWidth - EDGE_GAP - nextWidth);
    nextTop = Math.min(Math.max(nextTop, EDGE_GAP), viewportHeight - EDGE_GAP - nextHeight);

    dialogPosition = { left: nextLeft, top: nextTop };
    applyDialogPosition();
    applyDialogSize({ width: nextWidth, height: nextHeight });
  };

  const endDialogResize = (event) => {
    if (!dialogResizeState || event.pointerId !== dialogResizeState.pointerId) {
      return;
    }
    const handle = event.currentTarget;
    if (handle.hasPointerCapture(event.pointerId)) {
      handle.releasePointerCapture(event.pointerId);
    }
    dialogResizeState = null;
    clampDialogIntoViewport();
  };

  resizeHandles.forEach((handle) => {
    handle.addEventListener("pointerdown", startDialogResize);
    handle.addEventListener("pointermove", moveDialogResize);
    handle.addEventListener("pointerup", endDialogResize);
    handle.addEventListener("pointercancel", endDialogResize);
  });

  const resizeObserver = new ResizeObserver(() => {
    if (!isDialogOpen) {
      return;
    }
    clampDialogIntoViewport();
  });
  resizeObserver.observe(dialog);

  window.addEventListener("pagehide", speech.stop);
  chrome.storage.onChanged.addListener(handleStorageChange);

  const bootstrap = async () => {
    renderIcon();
    const [stored] = await Promise.all([
      safeReadPosition(STORAGE_KEY),
      loadGlobalPageActionSetting(),
      loadPureMode()
    ]);
    if (stored) {
      iconPosition = resolveAnchoredIconPosition(
        stored,
        { edgeGap: EDGE_GAP, buttonSize: BUTTON_SIZE, ...viewport() }
      );
      renderIcon();
    }
  };

  bootstrap();
})();
