import assert from "node:assert/strict";
import test from "node:test";
import { collectWebSources } from "../src/common/webSources.js";
import { renderWebSources } from "../src/content/webSources.js";

const report = "https://example.org/report";
const photo = "https://example.org/photo";
const original = "https://media.example.org/photo.jpg";

const cite = (url, start, end) => ({
  type: "url_citation", url_citation: { url, title: url, start_index: start, end_index: end }
});
const images = [{ calls: [
  { status: "completed", kind: "image_search", sources: [
    { url: report, title: "参考报告", image_url: "data:text/html,not-an-image" },
    { url: photo, title: "图片出处", image_url: original },
    { url: photo, image_url: original }
  ] },
  { status: "completed", kind: "deep_image_search", sources: [
    { url: photo, image_url: "https://media.example.org/another.png" }
  ] },
  { status: "failed", kind: "image_search", sources: [{ url: photo, image_url: "https://ignored.test/" }] }
] }];

test("image search keeps distinct originals and associates the cited passage by Unicode code points", () => {
  const result = collectWebSources([cite(report, 1, 3)], images, "🌿照片来源");
  assert.equal(result.cited, true);
  assert.deepEqual(result.sources, [{ url: report, title: "参考报告", excerpt: "照片" }]);
  assert.deepEqual(result.otherImages, [{
    url: photo, title: "图片出处", images: [original, "https://media.example.org/another.png"]
  }]);
  const citedPhoto = collectWebSources([cite(photo, 1, 2)], images, "🌿图");
  assert.deepEqual(citedPhoto.sources[0].images, result.otherImages[0].images);
  assert.deepEqual(citedPhoto.otherImages, []);
});

test("source, citation and image links only accept absolute HTTP(S) URLs without credentials", () => {
  for (const url of ["javascript:alert(1)", "file:///tmp/photo", "data:image/png;base64,abc", "/path", "https://u:p@example.org/"]) {
    const calls = [{ calls: [{ status: "completed", kind: "image_search", sources: [
      { url, title: "拒绝" }, { url: report, image_url: url }
    ] }] }];
    const result = collectWebSources([cite(url, 0, 1)], calls, "🌿");
    assert.equal(result.cited, false);
    assert.deepEqual(result.sources, [{ url: report, title: "example.org" }]);
  }
  for (const [start, end] of [[-1, 2], [0, 3], [1, 1], [1, 0], [0.5, 1], ["0", 1]]) {
    assert.equal(collectWebSources([cite(report, start, end)], [], "🌿图").sources[0].excerpt, "");
  }
});

test("image result links are opened on click without fetching remote previews", t => {
  const nodes = [];
  const createElement = tag => {
    const node = { tag, append() {} };
    nodes.push(node);
    return node;
  };
  const previous = globalThis.document;
  globalThis.document = { createElement };
  t.after(() => { if (previous === undefined) delete globalThis.document; else globalThis.document = previous; });
  renderWebSources(createElement("section"), [], images, "");
  const link = nodes.find(node => node.href === original);
  assert.equal(link.tag, "a");
  assert.equal(link.target, "_blank");
  assert.equal(link.rel, "noopener noreferrer");
  assert.equal(nodes.some(node => node.tag === "img" || "src" in node), false);
});

test("research subquery sources remain navigable without attributing its citation offsets to the outer answer", () => {
  const sources = [{ url: photo, title: "公开资料", image_url: original }, { url: "javascript:void(0)" }];
  assert.deepEqual(collectWebSources([], [], "主回答", sources), {
    cited: false, sources: [{ url: photo, title: "公开资料", images: [original] }], otherImages: []
  });
});
