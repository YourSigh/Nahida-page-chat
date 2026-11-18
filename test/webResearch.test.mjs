import assert from "node:assert/strict";
import test from "node:test";
import { isMixedToolsRejected, researchTool, researchWeb } from "../src/background/webResearch.js";

const config = { apiBaseUrl: "https://api.deepseek.com", model: "deepseek-flash", apiKey: "fixture" };
const url = "https://public.test/report";
const link = {
  id: "srvtoolu_rl_fixture", index: 0, type: "deepseek_read_url", kind: "read_link",
  status: "completed", action: { type: "read_link", url }, page: { url, title: "报告" }, signature: "signed-page"
};
const img = { url: "https://public.test/photo", title: "图片出处", image_url: "https://public.test/original.png" };
const steps = [{ index: 0, calls: [
  link, { id: "image-fixture", index: 1, type: "deepseek_web_search", kind: "image_search", status: "completed", sources: [img] }
] }];
const citation = { type: "url_citation", url_citation: { url, title: "报告", start_index: 0, end_index: 2 } };
const sse = choices => new Response(choices.map(choice =>
  "data: " + JSON.stringify({ choices: [choice] }) + "\n\n"
).join("") + "data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });

test("mixed-tool fallback recognizes specific combination and tools[].type errors only", () => {
  assert.equal(researchTool.type, "function");
  assert.equal(researchTool.function.name, "research_web");
  assert.deepEqual(researchTool.function.parameters.required, ["question"]);
  const conflict = "tools: other tools cannot be used together with `deepseek_web_search`, `deepseek_read_url`, `safety_check` or `title` yet";
  for (const error of [
    conflict,
    "Function tools and built-in tools cannot be mixed",
    "Only tool type 'function' is supported",
    "This model only supports function tools.",
    JSON.stringify({ error: { message: "Invalid value: 'deepseek_web_search'. Supported values are: 'function'.", param: "tools[13].type" } }),
    { error: { message: "Input should be 'function'", param: "tools[12].type" } }
  ]) assert.equal(isMixedToolsRejected(400, error), true, String(error));
  for (const status of [401, 402, 403, 429, 500, 503]) assert.equal(isMixedToolsRejected(status, conflict), false);
  for (const detail of [
    "tools: deepseek_web_search can only be declared once",
    "invalid function parameters: property question is required",
    "tools: allowed_domains is not supported by deepseek_web_search",
    "tool_choice: deepseek_web_search cannot be forced",
    "missing reasoning_content in assistant message",
    { error: { message: "Invalid value: deepseek_web_search. Expected function", param: "tool_choice.type" } }
  ]) assert.equal(isMixedToolsRejected(400, detail), false, String(detail));
});

test("the research subquery sends current attachments, reuses isolated signed facts and forwards progress only", async t => {
  const replies = [
    sse([
      { delta: { reasoning_content: "内部思考" } },
      { delta: {}, server_tool_event: { type: "call_started", step: 0, call: link } },
      { delta: { content: "资料" } },
      { delta: { server_tool_calls: steps, annotations: [citation], title: "子任务标题" }, finish_reason: "stop" }
    ]),
    sse([{ delta: { content: "已核实。" }, finish_reason: "stop" }])
  ];
  const requests = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return replies.shift();
  });
  const image = { type: "image_url", image_url: { url: "data:image/png;base64,active" } };
  const user = {
    role: "user", content: [{ type: "text", text: "private-user-wording" }, image], documentIds: ["file-api-selected"],
    externalData: [{ source: "current_page", data: "private-browser-snapshot" }]
  };
  const history = [
    { role: "user", content: [{ type: "image_url", image_url: { url: "private-old-image" } }] },
    { role: "assistant", content: "private-past-answer" },
    { role: "tool", content: "private-dom-result" },
    user
  ];
  const statuses = [];
  const answer = await researchWeb(config, "查证这份公开报告", history, new AbortController().signal, event => {
    statuses.push(event);
    return true;
  });
  assert.equal(answer.answer, "资料");
  assert.deepEqual(answer.sources, [{ url, title: "报告" }, img]);
  assert.deepEqual(answer.continuation.user, { role: "user", content: "查证这份公开报告" });
  assert.deepEqual(answer.continuation.assistant.server_tool_calls, steps);
  assert.ok(!Object.hasOwn(answer.continuation.assistant, "annotations"));
  assert.deepEqual(statuses.map(event => event.type), ["web_status"]);
  assert.deepEqual(requests[0].tools.map(tool => tool.type).sort(), ["deepseek_read_url", "deepseek_web_search"]);
  const first = requests[0].messages.at(-1).content;
  assert.equal(JSON.parse(first[0].text).user_request, "查证这份公开报告");
  assert.deepEqual(first.slice(1), [image, { type: "file", file_id: "file-api-selected" }]);
  assert.ok(!JSON.stringify(requests[0].messages).includes("private-"));

  const followUp = { role: "assistant", content: "private-outer-reply", deepSeekResearch: answer.continuation };
  const next = await researchWeb(config, "这条结论来自哪一段？", [
    ...history, followUp, { role: "user", content: "private-follow-up" }
  ], new AbortController().signal, () => true);
  assert.deepEqual(requests[1].messages.find(message => message.role === "assistant").server_tool_calls, steps);
  const outgoing = JSON.stringify(requests[1].messages);
  for (const excluded of ["private-", "file-api-selected", image.image_url.url]) assert.ok(!outgoing.includes(excluded));
  assert.equal(next.answer, "已核实。");
  assert.equal(next.continuation, undefined);
});

test("a disconnected progress sink terminates the child without returning partial success", async t => {
  t.mock.method(globalThis, "fetch", async () => sse([
    { delta: {}, server_tool_event: { type: "call_started", step: 0, call: link } },
    { delta: { content: "不应交付" }, finish_reason: "stop" }
  ]));
  await assert.rejects(researchWeb(config, "查询", [], new AbortController().signal, () => false), { name: "AbortError" });
});

test("empty questions, custom endpoints and already-canceled turns make no outbound request", async t => {
  const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("unexpected request"); });
  await assert.rejects(researchWeb(config, "  ", [], new AbortController().signal, () => true), /缺少问题/);
  await assert.rejects(researchWeb({ ...config, apiBaseUrl: "https://custom.test" }, "查询", [], new AbortController().signal, () => true), /官方/);
  await assert.rejects(researchWeb(config, "查询", [], AbortSignal.abort(), () => true), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 0);
});
