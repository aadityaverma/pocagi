import test from "node:test";
import assert from "node:assert/strict";
import {
  Document, Packer, Paragraph, HeadingLevel, TextRun, Table, TableRow, TableCell, ImageRun, VerticalMergeType, WidthType,
} from "docx";
import { parseDocx, parseHtml } from "../src/docs/ingest/docx.js";

// 1x1 PNG
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const cell = (t, o = {}) => new TableCell({ children: [new Paragraph(t)], ...o });

async function sample() {
  const doc = new Document({
    numbering: {
      config: [{ reference: "nums", levels: [{ level: 0, format: "decimal", text: "%1.", alignment: "start" }] }],
    },
    sections: [{
      children: [
        new Paragraph({ text: "Annual report", heading: HeadingLevel.HEADING_1 }),
        new Paragraph("Intro paragraph with & ampersand <tag>."),
        new Paragraph({ text: "Revenue", heading: HeadingLevel.HEADING_2 }),
        new Paragraph({ children: [new TextRun("Revenue grew "), new TextRun({ text: "12%", bold: true }), new TextRun(".")] }),
        new Paragraph({ text: "Apples", bullet: { level: 0 } }),
        new Paragraph({ text: "Green apples", bullet: { level: 1 } }),
        new Paragraph({ text: "Pears", bullet: { level: 0 } }),
        new Paragraph({ text: "Step one", numbering: { reference: "nums", level: 0 } }),
        new Paragraph({ text: "Step two", numbering: { reference: "nums", level: 0 } }),
        new Paragraph({ text: "Regions", heading: HeadingLevel.HEADING_3 }),
        new Table({
          width: { size: 100, type: WidthType.PERCENTAGE },
          rows: [
            new TableRow({ children: [cell("Region", { verticalMerge: VerticalMergeType.RESTART }), cell("Sales", { columnSpan: 2 })] }),
            new TableRow({ children: [cell("", { verticalMerge: VerticalMergeType.CONTINUE }), cell("Q1"), cell("Q2")] }),
            new TableRow({ children: [cell("North"), cell("10"), cell("20")] }),
          ],
        }),
        new Paragraph({ text: "Costs", heading: HeadingLevel.HEADING_2 }),
        new Paragraph({ children: [new ImageRun({ data: PNG, transformation: { width: 10, height: 10 }, type: "png" })] }),
        new Paragraph("Costs fell."),
      ],
    }],
  });
  return new Uint8Array(await Packer.toBuffer(doc));
}

test("parseDocx: headings, paragraphs, lists, tables, images", async () => {
  const p = await parseDocx(await sample(), "r.docx");
  assert.equal(p.kind, "docx");
  assert.equal(p.name, "r.docx");
  assert.match(p.id, /^[0-9a-f]{64}$/);
  const b = p.doc.blocks;
  const kinds = b.map((x) => x.kind + ":" + x.text.split("\n")[0].slice(0, 22));
  assert.deepEqual(kinds, [
    "heading:Annual report",
    "paragraph:Intro paragraph with &",
    "heading:Revenue",
    "paragraph:Revenue grew 12%.",
    "list_item:Apples",
    "list_item:Green apples",
    "list_item:Pears",
    "list_item:Step one",
    "list_item:Step two",
    "heading:Regions",
    "table:Region | Sales | Sales",
    "heading:Costs",
    "paragraph:Costs fell.",
  ]);
  assert.equal(b[1].text, "Intro paragraph with & ampersand <tag>.");
  assert.deepEqual(b.map((x) => x.id), b.map((_, i) => "b" + (i + 1)));
  assert.equal(b[0].level, 1);
  assert.equal(b[2].level, 2);
  // heading paths
  assert.deepEqual(b[1].prov.headings, ["Annual report"]);
  assert.deepEqual(b[3].prov.headings, ["Annual report", "Revenue"]);
  assert.deepEqual(b[8].prov.headings, ["Annual report", "Revenue"]);
  assert.deepEqual(b[10].prov.headings, ["Annual report", "Revenue", "Regions"]);
  assert.deepEqual(b[12].prov.headings, ["Annual report", "Costs"]);
  // table
  const t = b[10];
  assert.equal(t.rows.length, 3);
  assert.deepEqual(t.rows[0], ["Region", "Sales", "Sales"]);
  assert.deepEqual(t.rows[1], ["Region", "Q1", "Q2"]);
  assert.deepEqual(t.rows[2], ["North", "10", "20"]);
  assert.equal(t.text, "Region | Sales | Sales\nRegion | Q1 | Q2\nNorth | 10 | 20");
  // image issue
  assert.ok(p.issues.some((i) => i.level === "info" && /1 image skipped/.test(i.message)));
});

test("parseDocx: rejects non-zip and zip bombs", async () => {
  await assert.rejects(parseDocx(new TextEncoder().encode("hello world, this is not a docx file"), "x.docx"), (e) => e.code === "unsupported");
});

test("parseHtml tokenizer tolerates entities, unclosed and stray tags", () => {
  const t = parseHtml("<p>a &lt; b &#233; &#x41;<br/>c</p><p>unclosed<b>bold</p></i>x");
  assert.equal(t.children.length, 3);
  assert.equal(t.children[0].children[0].text, "a < b \u00e9 A");
});

test("parseDocx: refuses a zip whose directory claims a huge size", async () => {
  const name = Buffer.from("word/document.xml");
  const h = Buffer.alloc(46 + name.length);
  h.writeUInt32LE(0x02014b50, 0); h.writeUInt32LE(4_000_000_000, 24); h.writeUInt16LE(name.length, 28); name.copy(h, 46);
  const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(1, 8); e.writeUInt16LE(1, 10); e.writeUInt32LE(h.length, 12);
  await assert.rejects(parseDocx(new Uint8Array(Buffer.concat([h, e])), "bomb.docx"), (err) => err.code === "zip_bomb");
});
