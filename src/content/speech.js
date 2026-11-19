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

export function createSpeechControls({ input, messages, onError, onTranscriptionChange }) {
  let canTranscribe = false;
  let canReadAloud = false;
  let current = null;

  const stop = () => {
    const job = current;
    if (!job) return;
    current = null;
    job.controller.abort();
    if (job.kind === "asr") {
      job.files.length = 0;
      onTranscriptionChange?.(false);
    } else {
      job.button.textContent = "朗读";
    }
  };

  const processFiles = async (job) => {
    const { signal } = job.controller;
    try {
      while (job.files.length && !signal.aborted) {
        const file = job.files.shift();
        try {
          const text = await transcribe(file, signal);
          if (signal.aborted) break;
          input.value += (input.value && !/\s$/.test(input.value) ? "\n" : "") + text;
          input.dispatchEvent(new Event("input", { bubbles: true }));
          input.focus();
          input.setSelectionRange(input.value.length, input.value.length);
        } catch (error) {
          if (signal.aborted) break;
          onError(file.name + "：" + (error.message || "转写失败，请重试。"));
        }
      }
    } finally {
      if (current === job) stop();
    }
  };

  return {
    stop,
    update(enabled, streaming, readAloudEnabled = enabled) {
      canTranscribe = Boolean(enabled) && !streaming;
      canReadAloud = Boolean(enabled && readAloudEnabled);
      messages.classList.toggle("speech-enabled", canReadAloud);
      if ((current?.kind === "asr" && !canTranscribe) || (current?.kind === "tts" && !canReadAloud)) stop();
    },
    async transcribeFiles(files) {
      const selected = Array.from(files);
      if (!selected.length) return;
      if (!canTranscribe) {
        onError("请配置 DeepSeek 官方服务，并在回答完成后添加音频。");
        return;
      }
      if (current?.kind === "asr") {
        current.files.push(...selected);
        return current.done;
      }
      stop();
      const job = { kind: "asr", controller: new AbortController(), files: selected };
      current = job;
      onTranscriptionChange?.(true);
      job.done = processFiles(job);
      return job.done;
    },
    addReadButton(parent, text) {
      if (!canReadAloud || !text.trim()) return;
      const read = document.createElement("button");
      read.type = "button";
      read.className = "read-aloud";
      read.textContent = "朗读";
      read.title = "用 DeepSeek 朗读这条回答，按字符计费";
      read.addEventListener("click", async (event) => {
        if (!event.isTrusted || !canReadAloud) return;
        if (current?.button === read) { stop(); return; }
        stop();
        const job = { kind: "tts", controller: new AbortController(), button: read };
        current = job;
        read.textContent = "停止朗读";
        try { await readAloud(text, job.controller.signal); }
        catch (error) { if (!job.controller.signal.aborted) onError(error.message || "语音服务不可用。"); }
        finally { if (current === job) stop(); }
      });
      parent.appendChild(read);
    }
  };
}
