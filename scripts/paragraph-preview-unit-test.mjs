#!/usr/bin/env node
import assert from "node:assert/strict";
import JSZip from "jszip";
import { paragraphSample } from "./fixtures/paragraph-sample.mjs";
import { paragraphStyle, tabGaps } from "../public/word-paragraph.js";
import { extractDocumentLayout, fillTemplate, parseTemplate } from "../src/server/docx-engine.ts";
import { extractTaggerPlainText, tagTemplate } from "../src/server/template-tagger.ts";

const original = await paragraphSample();
const { blocks } = await extractDocumentLayout(original);
const editor = await tagTemplate(original, []);
assert.deepEqual(editor.layout, blocks);
assert.equal(blocks.length, 10);
assert.deepEqual(blocks.slice(0, 4).map(b => b.paragraph.align), ["center", "center", "right", undefined]);
assert.equal(blocks[4].text, "\tDEFAULT");
assert.equal(blocks[5].text, "A\tLEFT\tMIDDLE\tEND");
assert.equal(blocks[6].text, "FIRST\nNEXT");
assert.equal(blocks[7].text, "HANG\nCONTINUE");
assert.equal(blocks[8].text, "");
assert.equal(blocks[9].text, "รหัส\tTARGET");
assert.equal(blocks[6].paragraph.firstLine, 360);
assert.equal(blocks[7].paragraph.firstLine, -720);
assert.match(paragraphStyle(blocks[1].paragraph), /text-align:center/);
assert.match(paragraphStyle(blocks[7].paragraph), /--word-first:-/);
assert.equal(editor.plainText, blocks.map(b => b.text.replaceAll("\n", "")).join(""));
assert.equal((editor.plainText.match(/\t/g) || []).length, 5);

const stops = blocks[5].paragraph;
assert.equal(stops.textWidth, 9360);
assert.deepEqual(stops.tabs.map(t => t.pos), [1440, 4320, 7920]);
assert.deepEqual(stops.tabs.map(t => t.align), ["left", "center", "right"]);
// 624 px text area at 96 dpi. Anchors should be at x=96, 288 and 528.
assert.deepEqual(tabGaps(stops, 624, [12, 36, 60, 32], true), [84, 126, 178]);
assert.deepEqual(tabGaps(blocks[4].paragraph, 624, [0, 80], true), [48]);
assert.deepEqual(tabGaps(blocks[4].paragraph, 312, [0, 80], true), [24]);
assert.deepEqual(tabGaps(blocks[9].paragraph, 624, [32, 65], true), [112]);
assert.deepEqual(tabGaps(blocks[9].paragraph, 240, [30, 240], true), [0]);
console.log("✓ inherited and direct alignment, indents, breaks and tab anchors in both views");

const tagged = await tagTemplate(original, [
  { id: "t1", plainText: "TARGET", occurrence: 0, tag: "{{รหัส}}" },
]);
const parsed = await parseTemplate(tagged.buffer);
assert.deepEqual(parsed.fields.map(f => f.name), ["รหัส"]);
assert.equal(tagged.layout.at(-1).text, "รหัส\t{{รหัส}}");
const filled = await fillTemplate({ template: tagged.buffer, values: { รหัส: "TEST-2026" }, images: [] });
assert.equal(await extractTaggerPlainText(filled), editor.plainText.replace("TARGET", "TEST-2026"));
const expected = structuredClone(blocks);
expected.at(-1).text = "รหัส\tTEST-2026";
assert.deepEqual((await extractDocumentLayout(filled)).blocks, expected);

const doc = "word/document.xml";
const zip = await JSZip.loadAsync(original);
const originalXml = await zip.file(doc).async("string");
const geometry = xml => xml.match(/<w:pPr>[\s\S]*?<\/w:pPr>|<w:(?:br|tab|pgSz|pgMar)\b[^>]*>/g);
for (const buffer of [tagged.buffer, filled]) {
  const exported = await JSZip.loadAsync(buffer);
  assert.deepEqual(geometry(await exported.file(doc).async("string")), geometry(originalXml));
  for (const path of ["word/styles.xml", "word/settings.xml"]) {
    assert.equal(await exported.file(path).async("string"), await zip.file(path).async("string"));
  }
}
console.log("✓ tag → parse → fill retained style, section, tab and paragraph properties");

const stylePath = "word/styles.xml";
zip.file(stylePath, (await zip.file(stylePath).async("string")).replace('<w:jc w:val="center"/>',
  '<w:tabs><w:tab w:val="left" w:pos="1200"/></w:tabs><w:jc w:val="center"/>'));
zip.file("word/settings.xml", '<w:settings><w:defaultTabStop w:val="480"/></w:settings>');
zip.file(doc, originalXml.replace(/<w:body>[\s\S]*?<w:sectPr>/, [
  '<w:body><w:p><w:pPr><w:pStyle w:val="TestTitle"/>',
  '<w:tabs><w:tab w:val="clear" w:pos="1200"/><w:tab w:val="right" w:pos="2400"/></w:tabs>',
  '<w:spacing w:before="120" w:after="180"/><w:jc w:val="left"/></w:pPr><w:r><w:tab/><w:t>X</w:t></w:r></w:p>',
  '<w:p><w:r><w:t>{{#items}}</w:t></w:r></w:p><w:p><w:r><w:t>{{entry}}</w:t></w:r></w:p>',
  '<w:p><w:r><w:t>{{/}}</w:t></w:r></w:p>',
  '<w:tbl><w:tr><w:tc><w:p><w:pPr><w:pStyle w:val="TestTitle"/></w:pPr>',
  '<w:r><w:t>{{cell}}</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:sectPr>',
].join("")));
const varied = await zip.generateAsync({ type: "nodebuffer" });
const [first, loop, table] = (await extractDocumentLayout(varied)).blocks;
assert.deepEqual(first.paragraph.tabs, [{ pos: 2400, align: "right" }]);
assert.equal(first.paragraph.defaultTab, 480);
assert.equal(first.text, "\tX");
assert.match(paragraphStyle(first.paragraph), /margin-top:8px;margin-bottom:12px/);
assert.equal(loop.text, "{{#items}}\n{{entry}}\n{{/}}");
assert.equal(table.staticRows[0][0].align, "center");
assert.deepEqual(table.staticRows[0][0].tags, ["cell"]);
console.log("✓ cleared stops, document defaults, multi-paragraph list and styled cell");
