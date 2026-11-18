const layoutExtensions = new Set(["pdf", "doc", "docx", "ppt", "pptx"]);
const dataExtensions = new Set(
  "txt md markdown csv tsv json jsonl xml yaml yml html htm css js jsx ts tsx py rb go rs java kt c h cpp hpp cs swift sh sql toml ini log xls xlsx epub mobi".split(" ")
);

export const MAX_DOCUMENTS = 20;
export const FILE_CHUNK_BYTES = 512 * 1024;
export const validFileId = (id) => typeof id === "string" && /^file-[\w-]{1,256}$/.test(id);

export function documentPurpose(name) {
  const extension = String(name || "").toLowerCase().split(".").pop();
  if (layoutExtensions.has(extension)) return "rich_layout_recognition";
  if (dataExtensions.has(extension)) return "user_data";
  return null;
}

export function documentProblem({ name, size }) {
  if (!name || new TextEncoder().encode(name).length > 512) return "文件名为空或超过 512 字节";
  const purpose = documentPurpose(name);
  if (!purpose) return "文档格式不支持";
  const maxMiB = purpose === "user_data" ? 32 : 100;
  if (!Number.isSafeInteger(size) || size <= 0) return "文件为空或大小无效";
  if (size > maxMiB * 1024 * 1024) return "单份文件上限为 " + maxMiB + " MiB";
  return "";
}
