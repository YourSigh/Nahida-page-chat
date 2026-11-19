import test from "node:test";
import assert from "node:assert/strict";
import { ASR_RATE, encodeWav, mixToMono, decodeBase64, encodeBase64, splitSpeechText } from "../src/common/speech.js";
import { PURE_MODE_KEY } from "../src/common/chatMode.js";
import { LLM_CONFIG_KEY } from "../src/common/llmConfig.js";

test("encodes a little endian mono 16 kHz PCM WAV, preserving endpoints and clipping peaks", () => {
  const wav = encodeWav(Float32Array.from([-2, -1, 0, 1, 2]));
  const view = new DataView(wav.buffer);
  assert.equal(new TextDecoder().decode(wav.subarray(0, 4)), "RIFF");
  assert.equal(view.getUint32(24, true), ASR_RATE);
  assert.equal(view.getUint16(22, true), 1);
  assert.equal(view.getUint16(34, true), 16);
  assert.equal(view.getUint32(40, true), 10);
  assert.deepEqual([44,46,48,50,52].map(i => view.getInt16(i, true)), [-32768,-32768,0,32767,32767]);
  assert.deepEqual(decodeBase64(encodeBase64(wav)), wav);
});

test("transcription keeps right-channel speech when the left track is silent", () => {
  const channels = [new Float32Array(3), Float32Array.from([1, 0, -1])];
  const mono = mixToMono({ length: 3, numberOfChannels: 2, getChannelData: i => channels[i] });
  const wav = new DataView(encodeWav(mono).buffer);
  assert.deepEqual([44, 46, 48].map(offset => wav.getInt16(offset, true)), [16384, 0, -16384]);
});

test("long answers fit per-request TTS character/JSON limits with Unicode kept intact", () => {
  const long = "长回答。".repeat(3000) + "🙂".repeat(12000) + "\u0000".repeat(12000);
  const parts = [...splitSpeechText(long)];
  assert.ok(parts.length > 1);
  assert.equal(parts.join(""), long);
  for (const text of parts) {
    assert.ok(Array.from(text).length + (text.match(/\p{Script=Han}/gu) || []).length <= 10000);
    assert.ok(Buffer.byteLength(JSON.stringify({ text, format: "pcm", filter_markdown: true })) <= 65536);
    assert.ok(text.isWellFormed());
  }
});

test("speech requests use the official multipart/stream contracts and keep credentials in the worker", async t => {
  const oldChrome = globalThis.chrome;
  t.after(() => { if (oldChrome) globalThis.chrome = oldChrome; else delete globalThis.chrome; });
  const config = { apiBaseUrl: "https://api.deepseek.com/v1", apiKey: "test-key" };
  let connect;
  globalThis.chrome = {
    runtime: { id: "extension", onConnect: { addListener(listener) { connect = listener; } } },
    storage: {
      local: { get: async () => ({ [PURE_MODE_KEY]: true, [LLM_CONFIG_KEY]: config }) },
      onChanged: { addListener() {}, removeListener() {} }
    }
  };
  const { runSpeech } = await import("../src/background/speech.js");
  const opts = [];
  const results = [];
  const signal = new AbortController().signal;
  t.mock.method(globalThis, "fetch", async (url, request) => {
    assert.equal(request.headers.Authorization, "Bearer test-key");
    opts.push(url);
    if (url.endsWith("/asr")) {
      const file = request.body.get("file");
      assert.equal(file.type, "audio/wav");
      assert.equal(await file.text(), "RIFF");
      return Response.json({ text: "识别结果" });
    }
    assert.equal(JSON.parse(request.body).format, "pcm");
    return new Response(Uint8Array.from([1, 0, 2, 0]));
  });
  await runSpeech(config, { type: "asr", audio: btoa("RIFF") }, signal, m => results.push(m));
  await runSpeech(config, { type: "tts", text: "朗读这段文字。" }, signal, m => results.push(m));
  assert.deepEqual(opts, ["https://api.deepseek.com/v1/tools/asr", "https://api.deepseek.com/v1/tools/tts"]);
  assert.deepEqual(results, [{ type: "done", text: "识别结果" }, { type: "audio", data: "AQACAA==" }, { type: "done" }]);
  await assert.rejects(runSpeech({ ...config, apiBaseUrl: "https://custom.test" }, { type: "tts", text: "测试" }, signal, () => {}));
  await assert.rejects(runSpeech(config, { type: "tts", text: "字".repeat(5001) }, signal, () => {}));
  assert.equal(opts.length, 2);

  await t.test("the pure-mode port transcribes attachments and keeps read-aloud disabled", async () => {
    async function request(message) {
      let receive;
      let disconnect;
      const events = [];
      connect({
        name: "nahida-speech",
        sender: { id: "extension" },
        onMessage: { addListener(listener) { receive = listener; } },
        onDisconnect: { addListener(listener) { disconnect = listener; } },
        postMessage(event) { events.push(event); }
      });
      await receive(message);
      disconnect();
      return events;
    }
    assert.deepEqual(await request({ type: "asr", audio: btoa("RIFF") }), [{ type: "done", text: "识别结果" }]);
    assert.equal((await request({ type: "tts", text: "测试" }))[0]?.type, "error");
    assert.equal(opts.length, 3);
  });
});
