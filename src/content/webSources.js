import { collectWebSources } from "../common/webSources.js";

function sourceLink(url, label) {
  const link = document.createElement("a");
  link.href = url;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.textContent = label;
  link.title = url;
  return link;
}

function appendSourceList(parent, label, sources) {
  if (!sources.length) return;
  const details = document.createElement("details");
  details.className = "web-sources";
  const summary = document.createElement("summary");
  summary.textContent = label + "（" + sources.length + "）";
  const list = document.createElement("ol");
  for (const source of sources) {
    const item = document.createElement("li");
    item.append(sourceLink(source.url, source.title));
    for (const [index, url] of (source.images || []).entries()) {
      const imageLabel = source.images.length === 1 ? "查看原图" : "原图 " + (index + 1);
      item.append(" · ", sourceLink(url, imageLabel));
    }
    if (source.excerpt) {
      const quote = document.createElement("small");
      quote.textContent = source.excerpt;
      item.append(quote);
    }
    list.append(item);
  }
  details.append(summary, list);
  parent.append(details);
}

export function renderWebSources(parent, annotations, serverToolCalls, answer, researchSources) {
  const { cited, sources, otherImages } = collectWebSources(annotations, serverToolCalls, answer, researchSources);
  appendSourceList(parent, cited ? "引用来源" : "检索到的网页", sources);
  appendSourceList(parent, "相关图片来源", otherImages);
}
