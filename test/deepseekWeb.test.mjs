import assert from "node:assert/strict";
import test from "node:test";
import { runDeepSeekWeb } from "../src/background/deepseekWeb.js";

const config = {
  apiBaseUrl: "https://api.deepseek.com/",
  apiKey: "fixture-key",
  model: "deepseek-flash",
  webSearchEnabled: true,
  thinkingEnabled: false
};
const userMessage = { role: "user", content: "请阅读 https://example.org/report 并总结。" };
const annotation = {
  type: "url_citation",
  url_citation: { url: "https://example.org/report", title: "报告", start_index: 0, end_index: 2 }
};
const readCall = {
  id: "srvtoolu_rl_00_example", index: 0, type: "deepseek_read_url", kind: "read_link",
  action: { type: "read_link", url: annotation.url_citation.url }
};
const completedRead = {
  ...readCall, status: "completed", page: { url: readCall.action.url, title: "报告", published_at: null }
};
const webHistory = [{ index: 0, calls: [{ ...completedRead, signature: "opaque-test-signature" }] }];

function completion(delta, finishReason = null, event) {
  const choice = { index: 0, delta, finish_reason: finishReason };
  if (event) choice.server_tool_event = event;
  return { choices: [choice] };
}

// The UTF-8 split is inside the first Chinese character, independent of SSE boundaries.
function streamResponse(chunks) {
  const lines = chunks.map(chunk => "data: " + (chunk === "[DONE]" ? chunk : JSON.stringify(chunk)));
  const bytes = new TextEncoder().encode([": keep-alive", ...lines].join("\r\n\r\n"));
  const split = Math.max(1, bytes.findIndex(byte => byte > 127) + 1);
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.subarray(0, split));
      controller.enqueue(bytes.subarray(split));
      controller.close();
    }
  }), { headers: { "Content-Type": "text/event-stream" } });
}

function collect(events) {
  return event => {
    events.push(event);
    return true;
  };
}

test("web chat requests both DeepSeek tools, emits reading progress and replays the signed page on a follow-up", async t => {
  const body = [
    completion({}, null, { type: "call_started", step: 0, call: readCall }),
    completion({}, null, { type: "call_completed", step: 0, call: completedRead }),
    completion({ content: "更新" }),
    completion({ annotations: [annotation], server_tool_calls: webHistory }, "stop"),
    "[DONE]"
  ];
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push({ url: String(url), options, body: JSON.parse(options.body) });
    return streamResponse(body);
  });

  const signal = new AbortController().signal;
  const events = [];
  await runDeepSeekWeb(config, [userMessage], signal, collect(events));
  assert.equal(requests.length, 1);
  const first = requests[0];
  assert.equal(first.url, "https://api.deepseek.com/chat/completions");
  assert.equal(new Headers(first.options.headers).get("Authorization"), "Bearer fixture-key");
  assert.equal(first.options.signal, signal);
  assert.equal(first.body.model, config.model);
  assert.equal(first.body.stream, true);
  assert.deepEqual(first.body.thinking, { type: "disabled" });
  assert.deepEqual(first.body.tools.map(tool => tool.type).sort(), ["deepseek_read_url", "deepseek_web_search"]);
  assert.match(first.body.messages.at(-1).content, /example\.org\/report/);
  const progressIndex = events.findIndex(event => event.type === "web_status");
  assert.ok(progressIndex >= 0 && progressIndex < events.findIndex(event => event.type === "chunk"));
  assert.ok(events[progressIndex].text);
  assert.equal(events.filter(event => event.type === "chunk").map(event => event.content).join(""), "更新");
  const done = events.at(-1);
  assert.equal(done.type, "done");
  assert.deepEqual(done.web.annotations, [annotation]);
  assert.deepEqual(done.web.server_tool_calls, webHistory);

  const messages = [
    userMessage,
    { role: "assistant", content: "更新", server_tool_calls: done.web.server_tool_calls },
    { role: "user", content: "报告还提到了哪些问题？" }
  ];
  await runDeepSeekWeb(config, messages, signal, collect([]));
  assert.equal(requests.length, 2);
  const previous = requests[1].body.messages.find(message => message.role === "assistant");
  assert.equal(previous.content, "更新");
  assert.deepEqual(previous.server_tool_calls, webHistory);
});

test("deep search preserves reasoning on each tool step and only the final reasoning on the assistant", async t => {
  const searchCall = {
    id: "srvtoolu_s_00_example", index: 0, kind: "deep_search", type: "deepseek_web_search",
    action: { type: "search", queries: ["官方统计"] }
  };
  const steps = [{
    index: 0, reasoning_content: "查证数据。", calls: [{ ...searchCall, status: "completed", sources: [] }]
  }];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    assert.deepEqual(JSON.parse(options.body).thinking, { type: "enabled" });
    return streamResponse([
      completion({ reasoning_content: "查证数据。" }),
      completion({}, null, { type: "step_reasoning_done", step: 0 }),
      completion({}, null, { type: "call_started", step: 0, call: searchCall }),
      completion({}, null, { type: "call_completed", step: 0, call: steps[0].calls[0] }),
      completion({ reasoning_content: "没有找到。" }),
      completion({ content: "暂无公开统计。" }),
      completion({ server_tool_calls: steps }, "stop"),
      "[DONE]"
    ]);
  });
  const events = [];
  await runDeepSeekWeb({ ...config, thinkingEnabled: true }, [userMessage], new AbortController().signal, collect(events));
  const reasoning = events.filter(event => event.type === "reasoning").map(event => event.content).join("");
  assert.equal(reasoning, "查证数据。没有找到。");
  const done = events.at(-1);
  assert.equal(done.type, "done");
  assert.equal(done.web.reasoning_content, "没有找到。");
  assert.deepEqual(done.web.server_tool_calls, steps);
});

test("an HTTP 200 error chunk surfaces the API error without completing the answer", async t => {
  t.mock.method(globalThis, "fetch", async () => streamResponse([
    completion({ content: "部分文字" }),
    { choices: [], error: { code: "server_error", message: "generation interrupted" } }
  ]));
  const events = [];
  await assert.rejects(runDeepSeekWeb(config, [userMessage], new AbortController().signal, collect(events)), /generation interrupted/);
  assert.ok(!events.some(event => event.type === "done"));
});

test("ordinary answers remain valid when the model decides there is no need to browse", async t => {
  t.mock.method(globalThis, "fetch", async () => streamResponse([
    completion({ content: "你好！" }), completion({}, "stop"), "[DONE]"
  ]));
  const events = [];
  await runDeepSeekWeb(config, [{ role: "user", content: "你好" }], new AbortController().signal, collect(events));
  assert.equal(events.filter(event => event.type === "chunk").map(event => event.content).join(""), "你好！");
  const last = events.at(-1);
  assert.equal(last.type, "done");
  assert.equal(last.web?.annotations?.length || 0, 0);
  assert.equal(last.web?.server_tool_calls?.length || 0, 0);
});

test("web context includes the local date and first-turn title without sharing a location", async t => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    requests.push(JSON.parse(options.body));
    return streamResponse([completion({ content: "今天的新闻", title: "今日新闻" }, "stop"), "[DONE]"]);
  });
  const today = { ...userMessage, sentAt: new Date(2026, 10, 18, 8).getTime() };
  const events = [];
  await runDeepSeekWeb({ ...config, webSafetyEnabled: true }, [today], new AbortController().signal, collect(events));
  assert.deepEqual(requests[0].title, { enabled: true });
  assert.deepEqual(requests[0].safety_check, { level: "high" });
  assert.deepEqual(requests[0].messages.at(-2), { role: "latest_reminder", content: "2026-11-18,星期三,,Web,中文" });
  assert.equal(events.at(-1).title, "今日新闻");
  await runDeepSeekWeb(config, [today, { role: "assistant", content: "今天的新闻" }, userMessage], new AbortController().signal, collect([]));
  assert.equal(requests[1].title, undefined);
  assert.equal(requests[1].safety_check, undefined);
});

test("a supplied image reaches DeepSeek as an image part for visual search", async t => {
  const image = { type: "image_url", image_url: { url: "data:image/png;base64,ZmFrZQ==" } };
  const messages = [{ role: "user", content: [{ type: "text", text: "查找这张图片的来源。" }, image] }];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    const parts = JSON.parse(options.body).messages.at(-1).content;
    assert.deepEqual(parts.find(part => part.type === "image_url"), image);
    assert.match(parts.find(part => part.type === "text").text, /图片的来源/);
    return streamResponse([completion({ content: "未找到出处。" }, "stop"), "[DONE]"]);
  });
  const events = [];
  await runDeepSeekWeb(config, messages, new AbortController().signal, collect(events));
  assert.equal(events.at(-1).type, "done");
});

test("a connection ending before the terminal event leaves a partial answer incomplete", async t => {
  t.mock.method(globalThis, "fetch", async () => streamResponse([completion({ content: "只有半句" })]));
  const events = [];
  await assert.rejects(runDeepSeekWeb(config, [userMessage], new AbortController().signal, collect(events)));
  assert.ok(!events.some(event => event.type === "done"));
});

test("aborting during streaming never delivers a completed answer", async t => {
  const controller = new AbortController();
  t.mock.method(globalThis, "fetch", async (_url, { signal }) => {
    assert.equal(signal, controller.signal);
    return new Response(new ReadableStream({
      start(stream) {
        stream.enqueue(new TextEncoder().encode("data: " + JSON.stringify(completion({ content: "开头" })) + "\n\n"));
        signal.addEventListener("abort", () => stream.error(signal.reason), { once: true });
      }
    }), { headers: { "Content-Type": "text/event-stream" } });
  });
  const events = [];
  try {
    await runDeepSeekWeb(config, [userMessage], controller.signal, event => {
      events.push(event);
      if (event.type === "chunk") controller.abort();
      return true;
    });
  } catch (error) {
    assert.equal(error.name, "AbortError");
  }
  assert.equal(controller.signal.aborted, true);
  assert.ok(!events.some(event => event.type === "done"));
});
