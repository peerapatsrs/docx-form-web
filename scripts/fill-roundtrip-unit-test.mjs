#!/usr/bin/env node
/** Browser multipart builders → in-process Hono routes → inspect the resulting OOXML. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mock } from "node:test";
import JSZip from "jszip";
import pg from "pg";
import { batchFillForm, isCompleteBatch, singleFillForm } from "../public/fill-request.js";
import { createApi } from "../src/server/api.ts";
import { parseTemplate } from "../src/server/docx-engine.ts";

// Guest requests use the default two-file limit. Never open a database connection.
mock.method(pg.Pool.prototype, "connect", async () => { throw new Error("Offline test"); });
mock.method(pg.Pool.prototype, "query", async () => ({ rows: [] }));
delete process.env.PREMIUM_ENFORCE;
const api = createApi({ startedAt: new Date() });
const post = (path, body) => api.request(path, { method: "POST", body });
const asset = (path) => readFileSync(new URL("../public/" + path, import.meta.url));
const quote = await JSZip.loadAsync(asset("examples/sample-quote.docx"));
const doc = "word/document.xml";
const flag = "พบ?√,×";
const rowFlag = "ready?YES,NO";
quote.file(doc, (await quote.file(doc).async("string"))
  .replace("{{note}}", "{{" + flag + "}}")
  .replace("{{price}}", "{{" + rowFlag + "}}"));
const template = await quote.generateAsync({ type: "nodebuffer" });
const { fields } = await parseTemplate(template);
const filename = "แบบฟอร์ม.docx";
function slot(code, checked, icon) {
  return {
    file: new File([template], filename),
    filename,
    fields,
    values: {
      customer_name: code, date: "TEST", [flag]: checked,
      items: [{ name: "TEST", qty: "1", [rowFlag]: checked }],
    },
    skip: {},
    rowSkip: {},
    images: { logo: new File([asset(icon)], icon, { type: "image/png" }) },
  };
}
const a = slot("AAA", false, "favicon-32.png");
const b = slot("BBB", true, "favicon-48.png");

async function checkDoc(bytes, expected, checked) {
  const zip = await JSZip.loadAsync(bytes);
  const xml = await zip.file(doc).async("string");
  const text = xml.replace(/<[^>]+>/g, "");
  assert.ok(text.includes(expected.values.customer_name));
  assert.ok(text.includes(checked ? "√" : "×"));
  assert.ok(text.includes(checked ? "YES" : "NO"));
  assert.doesNotMatch(text, /{{/);
  const rels = await zip.file("word/_rels/document.xml.rels").async("string");
  const id = xml.match(/<a:blip\b[^>]*r:embed="([^"]+)"/)?.[1];
  assert.ok(id);
  const rel = rels.match(/<Relationship\b[^>]+>/g).find((r) => r.includes(`Id="${id}"`));
  const target = rel.match(/Target="([^"]+)"/)[1];
  const actual = await zip.file("word/" + target).async("nodebuffer");
  assert.deepEqual(actual, Buffer.from(await expected.images.logo.arrayBuffer()));
}

for (const s of [a, b]) {
  const form = singleFillForm(s);
  const values = JSON.parse(form.get("values"));
  assert.equal(values[flag], s.values[flag]);
  assert.equal(values.items[0][rowFlag], s.values[flag]);
  const res = await post("/fill", form);
  assert.equal(res.status, 200);
  await checkDoc(await res.arrayBuffer(), s, s.values[flag]);
}
// Older clients sent already rendered false labels and nonempty skip maps.
const legacy = singleFillForm(a);
const old = JSON.parse(legacy.get("values"));
old[flag] = "×";
old.items[0][rowFlag] = "NO";
legacy.set("values", JSON.stringify(old));
legacy.set("skip", JSON.stringify({ [flag]: false }));
await checkDoc(await (await post("/fill", legacy)).arrayBuffer(), a, false);
const skipped = singleFillForm({
  ...b, skip: { [flag]: true }, rowSkip: { items: [{ [rowFlag]: true }] },
});
await checkDoc(await (await post("/fill", skipped)).arrayBuffer(), b, false);
console.log("✓ single fill, raw and legacy booleans, row skips and image references");

const form = batchFillForm([a, b]);
const res = await post("/batch-fill", form);
assert.equal(res.status, 200);
const batch = await res.json();
assert.ok(isCompleteBatch(batch, 2));
const archive = await JSZip.loadAsync(batch.zipBase64, { base64: true });
assert.deepEqual(Object.keys(archive.files), ["แบบฟอร์ม-filled.docx", "แบบฟอร์ม-filled (2).docx"]);
for (const [i, s] of [a, b].entries()) {
  const entry = archive.file(batch.results[i].filledName);
  await checkDoc(await entry.async("nodebuffer"), s, s.values[flag]);
}
assert.equal(isCompleteBatch({ ...batch, results: [batch.results[0], batch.results[0]] }, 2), false);
assert.equal(isCompleteBatch({ ...batch, zipBase64: "" }, 2), false);
console.log("✓ duplicate filenames, separate images, field values and ZIP entries");

const partial = batchFillForm([a, b]);
partial.set("image:1:logo", new File(["test"], "bad.txt", { type: "text/plain" }));
const result = await (await post("/batch-fill", partial)).json();
assert.deepEqual(result.results.map((r) => r.ok), [true, false]);
assert.equal(isCompleteBatch(result, 2), false);
const skipImage = batchFillForm([{ ...a, skip: { logo: true } }, b]);
assert.equal(skipImage.has("image:0:logo"), false);
assert.equal(skipImage.has("image:1:logo"), true);
console.log("✓ skipped image omitted, partial success cannot clear inputs");
