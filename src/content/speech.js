import { ASR_MAX_BYTES, ASR_MAX_SECONDS, ASR_RATE, TTS_RATE, decodeBase64, encodeBase64, encodeWav, mixToMono, splitSpeechText } from "../common/speech.js";

function requestSpeech(message, signal, onAudio) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const port = chrome.runtime.connect({ name: "nahida-speech" });
    const heartbeat = setInterval(() => {
      try { port.postMessage({ type: "keep_alive" }); } catch {}
    }, 20000);
    const close = () => {
      clearInterval(heartbeat);
      signal.removeEventListener("abort", aborted);
      port.onDisconnect.removeListener(disconnected);
      try { port.disconnect(); } catch {}
    };
    const aborted = () => { close(); reject(signal.reason); };
    const disconnected = () => {
      const reason = chrome.runtime.lastError?.message;
      close();
      reject(new Error(reason || "语音服务连接已断开。"));
    };
    signal.addEventListener("abort", aborted, { once: true });
    port.onDisconnect.addListener(disconnected);
    port.onMessage.addListener((event) => {
      try {
        if (event.type === "audio") onAudio(decodeBase64(event.data));
        else if (event.type === "error") throw new Error(event.error);
        else if (event.type === "done") { close(); resolve(event.text); }
      } catch (error) {
        close(); reject(error);
      }
    });
    try { port.postMessage(message); } catch (error) { close(); reject(error); }
  });
}

function waitForAudio(context, at, signal) {
  signal.throwIfAborted();
  // A silent buffer at the end of the queue signals real playback completion,
  // including time spent with the AudioContext suspended.
  return new Promise((resolve, reject) => {
    const tail = context.createBufferSource();
    tail.buffer = context.createBuffer(1, 1, TTS_RATE);
    tail.connect(context.destination);
    const abort = () => { tail.onended = null; reject(signal.reason); };
    signal.addEventListener("abort", abort, { once: true });
    tail.onended = () => { signal.removeEventListener("abort", abort); resolve(); };
    tail.start(at);
  });
}

async function readAloud(text, signal) {
  const context = new AudioContext();
  const close = () => { if (context.state !== "closed") context.close().catch(() => {}); };
  signal.addEventListener("abort", close, { once: true });
  try {
    await context.resume();
    // Each response streams raw little-endian, signed 16-bit mono PCM.
    for (const part of splitSpeechText(text)) {
      let at = context.currentTime;
      let oddByte = null;
      await requestSpeech({ type: "tts", text: part }, signal, (bytes) => {
        if (oddByte !== null) {
          const joined = new Uint8Array(1 + bytes.length);
          joined[0] = oddByte;
          joined.set(bytes, 1);
          bytes = joined;
        }
        oddByte = bytes.length % 2 ? bytes.at(-1) : null;
        const samples = Math.floor(bytes.length / 2);
        if (!samples) return;
        const audio = context.createBuffer(1, samples, TTS_RATE);
        const values = audio.getChannelData(0);
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        for (let i = 0; i < samples; i++) values[i] = view.getInt16(2 * i, true) / 32768;
        const source = context.createBufferSource();
        source.buffer = audio;
        source.connect(context.destination);
        at = Math.max(at, context.currentTime + 0.015);
        source.start(at);
        at += audio.duration;
      });
      await waitForAudio(context, at, signal);
    }
  } finally {
    signal.removeEventListener("abort", close);
    close();
  }
}

async function transcribe(file, signal) {
  if (!file.size || file.size > ASR_MAX_BYTES) throw new Error("请选择 8 MiB 以内的音频。");
  const decoder = new OfflineAudioContext(1, 1, ASR_RATE);
  let audio;
  try { audio = await decoder.decodeAudioData(await file.arrayBuffer()); }
  catch { throw new Error("浏览器无法解码这段音频，请选择 WAV、MP3、M4A 或 Ogg 音频。"); }
  signal.throwIfAborted();
  if (!audio.length || audio.duration > ASR_MAX_SECONDS) throw new Error("请选择 120 秒以内的音频。");
  const wav = encodeWav(mixToMono(audio));
  return requestSpeech({ type: "asr", audio: encodeBase64(wav) }, signal);
}

export function createSpeechControls({ input, messages, onError }) {
  let available = false;
  let current = null;
  let epoch = 0;
  const button = document.createElement("button");
  button.className = "speech-input";
  button.type = "button";
  button.textContent = "音频转文字";
  button.title = "将 120 秒、8 MiB 以内的音频发送给 DeepSeek 转写，按时长计费。识别后可编辑。";
  button.hidden = true;

  const stop = () => {
    epoch++;
    current?.controller.abort();
    if (current) current.button.textContent = current.label;
    current = null;
  };
  const run = async (target, pending, operation) => {
    stop();
    const job = { button: target, label: target.textContent, controller: new AbortController() };
    current = job;
    target.textContent = pending;
    try { await operation(job.controller.signal); }
    catch (error) { if (!job.controller.signal.aborted) onError(error.message || "语音服务不可用。"); }
    finally { if (current === job) stop(); }
  };

  button.addEventListener("click", (event) => {
    if (!event.isTrusted || !available || button.disabled) return;
    if (current?.button === button) { stop(); return; }
    stop();
    const version = epoch;
    // Keep the selected file outside the host webpage's DOM.
    const picker = document.createElement("input");
    picker.type = "file";
    picker.accept = "audio/*,.wav,.mp3,.m4a,.ogg,.opus,.flac,.aac,.webm";
    picker.addEventListener("change", () => {
      const file = picker.files[0];
      if (!file || !available || button.disabled || version !== epoch) return;
      run(button, "停止转写", async (signal) => {
        const result = await transcribe(file, signal);
        signal.throwIfAborted();
        input.value = input.value + (input.value && !/\s$/.test(input.value) ? "\n" : "") + result;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      });
    }, { once: true });
    picker.click();
  });

  return {
    button, stop,
    update(enabled, streaming) {
      available = Boolean(enabled);
      button.hidden = !available;
      button.disabled = streaming;
      messages.classList.toggle("speech-enabled", available);
      if (!available || (streaming && current?.button === button)) stop();
    },
    addReadButton(parent, text) {
      if (!available || !text.trim()) return;
      const read = document.createElement("button");
      read.type = "button";
      read.className = "read-aloud";
      read.textContent = "朗读";
      read.title = "用 DeepSeek 朗读这条回答，按字符计费";
      read.addEventListener("click", (event) => {
        if (!event.isTrusted || !available) return;
        if (current?.button === read) { stop(); return; }
        run(read, "停止朗读", (signal) => readAloud(text, signal));
      });
      parent.appendChild(read);
    }
  };
}
