function publicLink(value) {
  try {
    const url = new URL(value);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) return url;
  } catch {}
  return null;
}

export function collectWebSources(annotations, serverToolCalls, answer = "", researchSources = []) {
  const retrieved = new Map();
  function addSource(source, imageUrl) {
    const url = publicLink(source?.url);
    if (!url) return;
    const result = retrieved.get(url.href) || { url: url.href, title: url.hostname };
    if (source.title) result.title = source.title;
    const image = imageUrl && publicLink(imageUrl);
    if (image) {
      result.images ??= [];
      if (!result.images.includes(image.href)) result.images.push(image.href);
    }
    retrieved.set(url.href, result);
  }
  for (const step of serverToolCalls || []) {
    for (const call of step.calls || []) {
      if (call.status !== "completed") continue;
      const imageSearch = call.kind === "image_search" || call.kind === "deep_image_search";
      for (const source of call.sources || []) addSource(source, imageSearch && source.image_url);
      if (call.page) addSource(call.page);
    }
  }
  for (const source of researchSources) addSource(source, source.image_url);
  const cited = new Map();
  const characters = Array.from(answer);
  for (const annotation of annotations || []) {
    if (annotation?.type !== "url_citation") continue;
    const citation = annotation.url_citation;
    const url = publicLink(citation?.url);
    if (!url || cited.has(url.href)) continue;
    const { start_index: start, end_index: end } = citation;
    const inRange = Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start < end && end <= characters.length;
    const excerpt = inRange ? characters.slice(start, Math.min(end, start + 100)).join("").trim() : "";
    const title = citation.title && citation.title !== citation.url ? citation.title : retrieved.get(url.href)?.title || url.hostname;
    cited.set(url.href, { ...retrieved.get(url.href), url: url.href, title, excerpt });
  }
  const otherImages = cited.size ? [...retrieved.values()].filter(source => source.images && !cited.has(source.url)) : [];
  return { cited: cited.size > 0, sources: Array.from((cited.size ? cited : retrieved).values()), otherImages };
}
