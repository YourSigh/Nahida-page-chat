import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { PURE_MODE_KEY } from "../src/common/chatMode.js";
import { DEEPSEEK_PRESET, LLM_CONFIG_KEY } from "../src/common/llmConfig.js";
import { createExecutionController } from "../src/background/executionBudget.js";
import { createUserMessage } from "../src/common/messageTrust.js";

function channel() {
  const listeners = new Set();
  return {
    addListener(listener) { listeners.add(listener); },
    removeListener(listener) { listeners.delete(listener); },
    send(message) { return Promise.all([...listeners].map(fn => fn(message))); }
  };
}

const runtime = { onConnect: channel(), onMessage: channel() };
const originalChrome = globalThis.chrome;
let storage;
before(async () => {
  globalThis.chrome = { runtime, storage: { onChanged: channel(), local: { get: async () => storage } } };
  await import("../src/background/index.js");
});
after(() => {
  if (originalChrome === undefined) delete globalThis.chrome;
  else globalThis.chrome = originalChrome;
});

function stream(delta, finishReason = "stop") {
  const chunk = JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finishReason }] });
  return new Response("data: " + chunk + "\n\ndata: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
}

function invoke(name, args, id) {
  return stream({ tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");
}

const officialTools = ["deepseek_read_url", "deepseek_web_search"];
async function chat(t, { pure, config = {}, messages, respond, pageResult, ...request }) {
  storage = { [PURE_MODE_KEY]: pure, [LLM_CONFIG_KEY]: { ...DEEPSEEK_PRESET, apiKey: "fixture", ...config } };
  const bodies = [];
  const events = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    const body = JSON.parse(options.body);
    bodies.push(body);
    if (bodies.length > 10) throw new Error("Unexpected repeated request");
    return respond(body, bodies.length);
  });
  const port = {
    name: "nahida-chat", onMessage: channel(), onDisconnect: channel(),
    postMessage(message) {
      events.push(message);
      if (message.type === "tool") {
        const result = pageResult?.(message) || { error: "Unexpected page tool" };
        queueMicrotask(() => port.onMessage.send({ type: "tool_result", id: message.id, result }));
      }
    }
  };
  await runtime.onConnect.send(port);
  await port.onMessage.send({ type: "chat", turnId: "integration", pureMode: pure, messages, ...request });
  await port.onDisconnect.send();
  assert.equal(events.at(-1)?.type, "done", JSON.stringify(events.at(-1)));
  return { events, bodies };
}

test("official Flash can browse in pure mode irrespective of the retired search toggle", async t => {
  for (const oldValue of [undefined, false, true]) {
    await t.test("previous webSearchEnabled = " + String(oldValue), async subtest => {
      const url = "https://public.test/schedule";
      const request = createUserMessage("读取 " + url, ["data:image/png;base64,explicit-image"], [
        { source: "current_page", data: "private-current-page-marker" },
        { source: "selected_text", data: "private-selection-marker" }
      ]);
      request.documentIds = ["file-api-explicit-file"];
      const { bodies, events } = await chat(subtest, {
        pure: true,
        config: oldValue === undefined ? {} : { webSearchEnabled: oldValue },
        messages: [
          createUserMessage("先打个招呼"),
          { role: "assistant", content: "你好", deepSeekHistory: [{ role: "tool", content: "private-page-tool-output" }] },
          request
        ],
        respond: () => stream({ content: "已查到时间表" })
      });
      assert.equal(bodies.length, 1);
      assert.deepEqual(bodies[0].tools?.map(tool => tool.type).sort(), officialTools);
      const payload = JSON.stringify(bodies[0].messages);
      assert.doesNotMatch(payload, /private-current-page-marker|private-selection-marker|private-page-tool-output/);
      assert.ok(payload.includes(url));
      assert.ok(payload.includes("explicit-image"));
      assert.ok(payload.includes("file-api-explicit-file"));
      assert.ok(!events.some(message => message.type === "tool"));
    });
  }
});

test("a custom API with an old enabled search preference keeps its plain pure chat", async t => {
  const messages = [createUserMessage("查资料")];
  const { bodies, events } = await chat(t, {
    pure: true,
    config: { apiBaseUrl: "https://custom.test/v1", webSearchEnabled: true },
    messages,
    respond: () => stream({ content: "普通回复" })
  });
  assert.equal(bodies.length, 1);
  assert.deepEqual(bodies[0].tools || [], []);
  assert.ok(!events.some(message => message.type === "tool"));
});

function hasWeb(body) {
  return officialTools.every(type => body.tools?.some(tool => tool.type === type));
}

function hasFunction(body, name) {
  return body.tools?.some(tool => tool.type === "function" && tool.function.name === name);
}

const publicUrl = "https://public.test/report";
const signedSteps = [{
  index: 0, reasoning_content: "先查询公开报告。",
  calls: [{
    id: "srvtoolu_report", index: 0, kind: "search", type: "deepseek_web_search",
    action: { type: "search", queries: ["公开报告"] }, status: "completed",
    sources: [{ url: publicUrl, title: "公开报告" }], signature: "opaque-signed-search-step"
  }]
}];

test("one normal turn combines native web research, reading the current tab and filling a field", async t => {
  const { bodies, events } = await chat(t, {
    pure: false,
    config: { thinkingEnabled: true, webSearchEnabled: false },
    messages: [createUserMessage("查公开报告，将结果填入我页面上的金额栏。")],
    respond(_body, round) {
      if (round === 1) {
        const reasoningDone = { choices: [{ index: 0, delta: {}, server_tool_event: { type: "step_reasoning_done", step: 0 } }] };
        const chunks = [
          { choices: [{ index: 0, delta: { reasoning_content: "先查询公开报告。" } }] },
          reasoningDone,
          { choices: [{ index: 0, delta: { reasoning_content: "再读当前页面。" } }] },
          { choices: [{ index: 0, delta: { server_tool_calls: signedSteps, tool_calls: [
            { index: 0, id: "local-read", type: "function", function: { name: "get_page_state", arguments: "{}" } }
          ] }, finish_reason: "tool_calls" }] }
        ];
        return new Response(chunks.map(value => "data: " + JSON.stringify(value) + "\n\n").join("") + "data: [DONE]\n\n");
      }
      if (round === 2) return invoke("type", { targetId: "field-from-live-tab", text: "15" }, "local-fill");
      return stream({ content: "已填写 15。" });
    },
    pageResult(message) {
      if (message.name === "get_page_state") return { targets: [{ id: "field-from-live-tab", label: "金额" }] };
      return { action: "type", ok: true, actionExecuted: true, verified: true };
    }
  });
  assert.equal(bodies.length, 3);
  for (const body of bodies) {
    assert.ok(hasWeb(body));
    assert.ok(hasFunction(body, "get_page_state") && hasFunction(body, "type"));
  }
  const previous = bodies[1].messages.find(m => m.role === "assistant" && m.tool_calls?.[0].id === "local-read");
  assert.deepEqual(previous?.server_tool_calls, signedSteps);
  assert.equal(previous.reasoning_content, "再读当前页面。");
  const reading = bodies[1].messages.at(-1);
  assert.equal(reading.tool_call_id, "local-read");
  assert.ok(reading.content.includes("field-from-live-tab"));
  const localCalls = events.filter(e => e.type === "tool");
  assert.deepEqual(localCalls.map(e => e.name), ["get_page_state", "type"]);
  assert.deepEqual(localCalls[1].args, { targetId: "field-from-live-tab", text: "15" });
  assert.equal(events.filter(e => e.type === "done").length, 1);
  const done = events.at(-1);
  assert.deepEqual(done.web.server_tool_calls, signedSteps);
  const next = await chat(t, {
    pure: false,
    messages: [
      createUserMessage("查公开报告，将结果填入我页面上的金额栏。"),
      { role: "assistant", content: "已填写 15。", deepSeekHistory: done.deepSeekHistory },
      createUserMessage("刚才依据的是什么？")
    ],
    respond: () => stream({ content: "公开报告。" })
  });
  const replay = next.bodies[0].messages;
  assert.deepEqual(replay.find(m => m.role === "assistant" && m.tool_calls?.[0].id === "local-read"), previous);
  assert.deepEqual(replay.find(m => m.tool_call_id === "local-read"), reading);
});

test("explicit server and function incompatibility keeps both research and local tools in the same turn", async t => {
  const { bodies, events } = await chat(t, {
    pure: false,
    messages: [createUserMessage("查公开报告并与本页对照", [], [{ source: "current_page", data: "private-tab-summary" }])],
    respond(body) {
      const web = hasWeb(body);
      const local = hasFunction(body, "read_page");
      if (web && local) {
        return Response.json({ error: { message: "Server tools and function tools cannot be used together." } }, { status: 400 });
      }
      if (web) return stream({ content: "已核实的公开数据", server_tool_calls: signedSteps });
      const results = body.messages.filter(m => m.role === "tool");
      if (!results.length) return invoke("research_web", { question: "查公开报告" }, "web-call");
      if (results.length === 1) return invoke("read_page", { maxChars: 800 }, "page-call");
      return stream({ content: "两份资料一致。" });
    },
    pageResult: () => ({ text: "页面对照数据" })
  });
  const research = bodies.find(body => hasWeb(body) && !hasFunction(body, "read_page"));
  assert.ok(research, "fallback must perform a real server-side search");
  assert.match(JSON.stringify(research.messages), /查公开报告/);
  assert.doesNotMatch(JSON.stringify(research.messages), /private-tab-summary/);
  const main = bodies.at(-1);
  assert.ok(hasFunction(main, "research_web") && hasFunction(main, "read_page"));
  assert.ok(!hasWeb(main));
  const webResult = main.messages.find(m => m.role === "tool" && m.tool_call_id === "web-call");
  assert.match(webResult?.content || "", /已核实的公开数据/);
  assert.ok(webResult.content.includes(publicUrl));
  assert.equal(main.messages.at(-1).tool_call_id, "page-call");
  assert.deepEqual(events.filter(e => e.type === "tool").map(e => e.name), ["read_page"]);
  assert.equal(events.filter(e => e.type === "done").length, 1);
});

test("selection translation and resumed page tasks retain public search tools", async t => {
  const selected = createUserMessage("翻译选区中的名词", [], [{ source: "selected_text", data: "selection-to-translate" }]);
  const plans = [
    { label: "selected text", messages: [selected], pageOnly: true },
    { label: "resume", messages: [createUserMessage("继续执行")], resume: createExecutionController({ messages: [] }).manager.snapshot() }
  ];
  for (const { label, ...plan } of plans) {
    await t.test(label, async subtest => {
      const { bodies, events } = await chat(subtest, {
        pure: false, ...plan, pageResult: () => ({ ok: true, text: "fresh page" }),
        respond: () => stream({ content: "已处理" })
      });
      assert.ok(hasWeb(bodies[0]));
      assert.ok(hasFunction(bodies[0], "read_page"));
      if (label === "selected text") assert.match(JSON.stringify(bodies[0].messages), /selection-to-translate/);
      else assert.equal(events.find(e => e.type === "tool")?.name, "get_page_state");
    });
  }
});
