import { supportsDeepSeekWeb } from "../common/llmConfig.js";
import { documentProblem, documentPurpose, FILE_CHUNK_BYTES, MAX_DOCUMENTS, validFileId } from "../common/documentFiles.js";

function readChunk(index, offset, length, port, signal, emit) {
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    function finish(err, bytes) {
      clearTimeout(timer);
      port.onMessage.removeListener(receive);
      signal.removeEventListener("abort", stop);
      if (err) reject(err);
      else resolve(bytes);
    }
    function receive(reply) {
      if (reply?.type !== "document_chunk" || reply.id !== id) return;
      try {
        if (reply.error) throw new Error(reply.error);
        if (typeof reply.data !== "string" || reply.data.length !== Math.ceil(length / 3) * 4) throw new Error("文档数据不完整");
        const binary = atob(reply.data);
        if (binary.length !== length) throw new Error("文档数据不完整");
        finish(null, Uint8Array.from(binary, ch => ch.charCodeAt(0)));
      } catch (error) { finish(error); }
    }
    const stop = () => finish(new DOMException("已停止读取附件。", "AbortError"));
    const timer = setTimeout(() => finish(new Error("读取文档超时，请重新发送。")), 45_000);
    port.onMessage.addListener(receive);
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    else if (emit({ type: "read_document", index, offset, length, id }) === false) stop();
  });
}

async function uploadDocument(file, bytes, config, signal) {
  const form = new FormData();
  form.append("purpose", documentPurpose(file.name));
  form.append("expires_after[anchor]", "created_at");
  form.append("expires_after[seconds]", "86400");
  form.append("file", new Blob(bytes), file.name);
  const upload = new AbortController();
  const stop = () => upload.abort();
  signal.throwIfAborted();
  signal.addEventListener("abort", stop, { once: true });
  const timeout = setTimeout(stop, documentPurpose(file.name) === "user_data" ? 11 * 60_000 : 5 * 60_000);
  try {
    const response = await fetch("https://api.deepseek.com/files", {
      method: "POST",
      headers: { Authorization: "Bearer " + config.apiKey },
      body: form,
      redirect: "error",
      signal: upload.signal
    });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      const reason = String(body?.error?.message || response.statusText || "请检查文件格式和大小").slice(0, 240);
      throw new Error("DeepSeek 文件上传失败（" + response.status + "）：" + reason);
    }
    const parsed = await response.json();
    if (!validFileId(parsed.id)) throw new Error("DeepSeek 未返回有效文件 ID。");
    return parsed.id;
  } catch (error) {
    if (upload.signal.aborted && !signal.aborted) throw new Error("等待文档解析超时，DeepSeek 可能仍在处理已提交的文件。");
    throw error;
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", stop);
  }
}

// Chrome ports serialize to JSON. Pull one small block at a time and keep raw
// bytes out of chat messages and history, including for 100 MiB PDFs.
export async function prepareDocumentMessages(config, msg, port, signal, emit) {
  const messages = msg.messages || [];
  const documents = msg.documents || [];
  if (!documents.length) return messages;
  if (!supportsDeepSeekWeb(config) || !config.apiKey) throw new Error("文档解析需要官方 DeepSeek Flash 配置。");
  const last = messages.at(-1);
  if (last?.role !== "user") throw new Error("缺少文档所属的用户消息。");
  const count = messages.reduce((total, m) => total + (m.documentIds?.length || 0), 0);
  if (count + documents.length > MAX_DOCUMENTS) throw new Error("单次对话请求最多引用 20 份文档，请清空上下文后重试。");
  for (const file of documents) {
    const problem = documentProblem(file);
    if (problem) throw new Error(file.name + "：" + problem);
  }
  const ids = [...(last.documentIds || [])];
  for (const [index, file] of documents.entries()) {
    signal.throwIfAborted();
    const label = "（" + (index + 1) + "/" + documents.length + "）" + file.name;
    emit({ type: "document_status", text: "正在读取文档" + label });
    const bytes = [];
    for (let offset = 0; offset < file.size; offset += FILE_CHUNK_BYTES) {
      bytes.push(await readChunk(index, offset, Math.min(FILE_CHUNK_BYTES, file.size - offset), port, signal, emit));
    }
    emit({ type: "document_status", uploadIndex: index, text: "正在上传并解析" + label });
    // The Files API sends no intermediate response while the parser works.
    const keepAlive = setInterval(() => emit({ type: "document_wait" }), 20_000);
    try {
      const id = await uploadDocument(file, bytes, config, signal);
      signal.throwIfAborted();
      ids.push(id);
      emit({ type: "document_ready", index, fileId: id });
    } finally { clearInterval(keepAlive); }
  }
  emit({ type: "document_status", text: "文档已就绪，正在生成回答…" });
  return [...messages.slice(0, -1), { ...last, documentIds: ids }];
}
