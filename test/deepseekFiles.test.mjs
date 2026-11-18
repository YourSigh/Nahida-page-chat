import assert from "node:assert/strict";
import test from "node:test";
import { prepareDocumentMessages } from "../src/background/deepseekFiles.js";
import { FILE_CHUNK_BYTES } from "../src/common/documentFiles.js";
import { toModelMessages } from "../src/common/messageTrust.js";

const config = { apiBaseUrl: "https://api.deepseek.com/v1", model: "deepseek-flash", apiKey: "fixture" };

function fixture(data, controller = new AbortController()) {
  const listeners = new Set();
  const events = [];
  return {
    events,
    signal: controller.signal,
    port: { onMessage: { addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn) } },
    emit(msg) {
      events.push(msg);
      if (msg.type === "read_document") {
        const block = data[msg.index].subarray(msg.offset, msg.offset + msg.length);
        for (const fn of [...listeners]) fn({ type: "document_chunk", id: msg.id, data: block.toString("base64") });
      }
      return true;
    }
  };
}

test("official Files API uploads intact chunks, orders form fields, and reuses IDs on later turns", async t => {
  const data = [Buffer.alloc(FILE_CHUNK_BYTES + 9, 42), Buffer.from("工作表")];
  const documents = ["report.pdf", "list.xlsx"].map((name, i) => ({ name, size: data[i].length }));
  const start = [{ role: "user", content: "阅读附件", documentIds: ["file-api-previous"] }];
  const f = fixture(data);
  let count = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://api.deepseek.com/files");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.Authorization, "Bearer fixture");
    assert.deepEqual([...init.body.keys()], ["purpose", "expires_after[anchor]", "expires_after[seconds]", "file"]);
    assert.equal(init.body.get("purpose"), count === 0 ? "rich_layout_recognition" : "user_data");
    assert.equal(init.body.get("expires_after[seconds]"), "86400");
    assert.deepEqual(Buffer.from(await init.body.get("file").arrayBuffer()), data[count]);
    return Response.json({ id: "file-api-" + (++count) });
  });
  const messages = await prepareDocumentMessages(config, { messages: start, documents }, f.port, f.signal, f.emit);
  assert.deepEqual(messages[0].documentIds, ["file-api-previous", "file-api-1", "file-api-2"]);
  assert.deepEqual(start[0].documentIds, ["file-api-previous"]);
  assert.equal(f.events.filter(e => e.type === "read_document").length, 3);
  assert.equal(f.events.filter(e => e.type === "document_ready").length, 2);
  const followup = [...messages, { role: "user", content: "继续" }];
  assert.equal(await prepareDocumentMessages(config, { messages: followup }, f.port, f.signal, f.emit), followup);
  assert.equal(count, 2);
  const modelInput = toModelMessages(followup, { deepSeekFiles: true });
  assert.deepEqual(modelInput[0].content.slice(1).map(part => part.file_id), messages[0].documentIds);
  assert.equal(typeof toModelMessages(followup)[0].content, "string");
  assert.doesNotMatch(JSON.stringify(toModelMessages(followup)), /file-api-/);
});

test("unsupported endpoints, oversized or excess attachments are rejected before any transfer", async () => {
  const f = fixture([]);
  const req = { messages: [{ role: "user", content: "检查" }], documents: [{ name: "notes.txt", size: 1 }] };
  await assert.rejects(prepareDocumentMessages({ ...config, apiBaseUrl: "https://example.test" }, req, f.port, f.signal, f.emit), /官方/);
  await assert.rejects(prepareDocumentMessages(config, { ...req, documents: [{ name: "notes.txt", size: 33 * 1024 * 1024 }] }, f.port, f.signal, f.emit), /32 MiB/);
  await assert.rejects(prepareDocumentMessages(config, { ...req, documents: Array(21).fill(req.documents[0]) }, f.port, f.signal, f.emit), /20/);
  assert.deepEqual(f.events, []);
});

test("stopping an upload aborts its fetch and never retries or reports the file ready", async t => {
  const controller = new AbortController();
  const f = fixture([Buffer.from("test")], controller);
  const msg = { messages: [{ role: "user", content: "阅读" }], documents: [{ name: "notes.md", size: 4 }] };
  let count = 0;
  t.mock.method(globalThis, "fetch", async (_url, { signal }) => {
    count++;
    controller.abort();
    signal.throwIfAborted();
  });
  await assert.rejects(prepareDocumentMessages(config, msg, f.port, f.signal, f.emit), { name: "AbortError" });
  assert.equal(count, 1);
  assert.ok(!f.events.some(e => e.type === "document_ready"));
});
