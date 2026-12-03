// Renders cv.json to Word (.docx) and print-ready HTML (-> PDF via headless Chrome).
// One data source feeds these files and the egui CV widget on adityav.dev.
//
//   node cv/render.mjs            -> cv/out/{private,public}.{docx,html}
//
// "private" adds the phone number from cv/private.json (gitignored);
// "public" never contains it (that one is served on the website).
// Styling mirrors the 2026 CV: Calibri 10 pt body, 10.5 pt section heads,
// 18 pt name, navy #1F3A5F, grey #555555, A4 with 0.5 in margins.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AlignmentType, BorderStyle, Document, ExternalHyperlink, LevelFormat, Packer, Paragraph,
  TabStopType, TextRun,
} from "docx";

const here = dirname(fileURLToPath(import.meta.url));
const cv = JSON.parse(readFileSync(join(here, "cv.json"), "utf8"));
const priv = existsSync(join(here, "private.json")) ? JSON.parse(readFileSync(join(here, "private.json"), "utf8")) : {};
const out = join(here, "out");
mkdirSync(out, { recursive: true });

const NAVY = "1F3A5F";
const GREY = "555555";
const FONT = "Calibri";
const BODY = 20; // half-points = 10 pt
const PAGE_W = 11906; // A4
const MARGIN = 720; // 0.5 in
const TEXT_W = PAGE_W - 2 * MARGIN;

const url = (s) => (s.startsWith("http") ? s : `https://${s}`);
const run = (text, o = {}) => new TextRun({ text, font: FONT, size: BODY, ...o });
const link = (text, href, o = {}) =>
  new ExternalHyperlink({ link: href, children: [run(text, { color: NAVY, underline: {}, ...o })] });

function contactRuns(withPhone) {
  const c = cv.contact;
  const parts = [];
  if (withPhone && priv.phone) parts.push(run(priv.phone));
  parts.push(link(c.email, `mailto:${c.email}`));
  parts.push(link(c.site, url(c.site)));
  parts.push(link(c.linkedin, url(c.linkedin)));
  parts.push(link(c.github, url(c.github)));
  if (c.scholar) parts.push(run(c.scholar));
  const out = [];
  parts.forEach((p, i) => {
    if (i) out.push(run("  ·  ", { color: GREY }));
    out.push(p);
  });
  return out;
}

const heading = (text) =>
  new Paragraph({
    spacing: { before: 160, after: 60 },
    keepNext: true,
    border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: NAVY, space: 1 } },
    children: [run(text.toUpperCase(), { bold: true, color: NAVY, size: 21 })],
  });

const rowWithDates = (left, dates, keepNext = true) =>
  new Paragraph({
    spacing: { before: 100, after: 0 },
    keepNext,
    tabStops: [{ type: TabStopType.RIGHT, position: TEXT_W }],
    children: [...left, run(`\t${dates}`, { color: GREY })],
  });

const bullet = (b) =>
  new Paragraph({
    numbering: { reference: "bullets", level: 0 },
    spacing: { before: 20, after: 20 },
    children: b.lead ? [run(`${b.lead}: `, { bold: true }), run(b.text)] : [run(b.text)],
  });

function docx(withPhone) {
  const children = [
    new Paragraph({ alignment: AlignmentType.CENTER, spacing: { after: 40 }, children: [run(cv.name.toUpperCase(), { bold: true, size: 36, color: NAVY })] }),
    new Paragraph({ alignment: AlignmentType.CENTER, spacing: { after: 40 }, children: [run(cv.headline, { color: GREY, size: 21 })] }),
    new Paragraph({ alignment: AlignmentType.CENTER, spacing: { after: 60 }, children: contactRuns(withPhone) }),
    heading("Summary"),
    new Paragraph({ spacing: { after: 40 }, children: [run(cv.summary)] }),
    heading("Experience"),
  ];
  for (const e of cv.experience) {
    children.push(rowWithDates([run(`${e.org} — ${e.role}`, { bold: true })], e.dates));
    if (e.tagline) children.push(new Paragraph({ keepNext: true, children: [run(e.tagline, { italics: true, color: GREY })] }));
    e.bullets.forEach((b) => children.push(bullet(b)));
  }
  children.push(heading("Selected Projects"));
  for (const p of cv.projects) {
    const links = [];
    p.links.forEach((l, i) => {
      if (i) links.push(run("  ·  ", { color: GREY }));
      links.push(link(l, url(l)));
    });
    children.push(new Paragraph({ spacing: { before: 100 }, keepNext: true, children: [run(p.name, { bold: true }), run("   "), ...links] }));
    p.bullets.forEach((b) => children.push(bullet(b)));
  }
  children.push(heading("Research & Academic Projects"));
  cv.research.forEach((b) => children.push(bullet(b)));
  children.push(heading("Education"));
  for (const ed of cv.education) {
    children.push(rowWithDates([run(ed.school, { bold: true })], ed.dates));
    children.push(new Paragraph({ children: [run(ed.degree, { italics: true, color: GREY })] }));
  }
  children.push(heading("Skills"));
  cv.skills.forEach((s) => children.push(new Paragraph({ spacing: { before: 20, after: 20 }, children: [run(`${s.label}: `, { bold: true }), run(s.items)] })));
  children.push(heading("Certifications & Activities"));
  cv.certifications.forEach((t) => children.push(bullet({ lead: "", text: t })));

  return new Document({
    creator: cv.name,
    title: `${cv.name} — CV`,
    styles: { default: { document: { run: { font: FONT, size: BODY } } } },
    numbering: {
      config: [{
        reference: "bullets",
        levels: [{ level: 0, format: LevelFormat.BULLET, text: "•", alignment: AlignmentType.LEFT, style: { paragraph: { indent: { left: 300, hanging: 220 } } } }],
      }],
    },
    sections: [{ properties: { page: { size: { width: PAGE_W, height: 16838 }, margin: { top: MARGIN, right: MARGIN, bottom: MARGIN, left: MARGIN } } }, children }],
  });
}

// ---------------------------------------------------------------- HTML (print)
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const a = (text, href) => `<a href="${esc(href)}">${esc(text)}</a>`;
const li = (b) => `<li>${b.lead ? `<b>${esc(b.lead)}:</b> ` : ""}${esc(b.text)}</li>`;

function html(withPhone) {
  const c = cv.contact;
  const contact = [
    withPhone && priv.phone ? esc(priv.phone) : null,
    a(c.email, `mailto:${c.email}`), a(c.site, url(c.site)), a(c.linkedin, url(c.linkedin)), a(c.github, url(c.github)),
    c.scholar ? esc(c.scholar) : null,
  ].filter(Boolean).join(" <span class=sep>·</span> ");
  const exp = cv.experience.map((e) => `
    <div class=row><span class=strong>${esc(e.org)} — ${esc(e.role)}</span><span class=dates>${esc(e.dates)}</span></div>
    ${e.tagline ? `<div class=tag>${esc(e.tagline)}</div>` : ""}
    <ul>${e.bullets.map(li).join("")}</ul>`).join("");
  const proj = cv.projects.map((p) => `
    <div class=row><span><span class=strong>${esc(p.name)}</span> &nbsp; ${p.links.map((l) => a(l, url(l))).join(" · ")}</span></div>
    <ul>${p.bullets.map(li).join("")}</ul>`).join("");
  const edu = cv.education.map((e) => `<div class=row><span class=strong>${esc(e.school)}</span><span class=dates>${esc(e.dates)}</span></div><div class=tag>${esc(e.degree)}</div>`).join("");
  return `<!doctype html><html lang=en><head><meta charset=utf-8><title>${esc(cv.name)} — CV</title><style>
  @page { size: A4; margin: 0.5in; }
  body { font-family: Calibri, Carlito, "Segoe UI", "Helvetica Neue", Arial, sans-serif; font-size: 10pt; color: #111; line-height: 1.28; margin: 0; }
  h1 { text-align: center; color: #${NAVY}; font-size: 18pt; letter-spacing: .5px; margin: 0 0 2pt; }
  .head { text-align: center; color: #${GREY}; font-size: 10.5pt; margin-bottom: 2pt; }
  .contact { text-align: center; margin-bottom: 4pt; } .sep { color: #${GREY}; padding: 0 2pt; }
  a { color: #${NAVY}; }
  h2 { color: #${NAVY}; font-size: 10.5pt; text-transform: uppercase; border-bottom: 0.75pt solid #${NAVY}; margin: 9pt 0 3pt; padding-bottom: 1pt; break-after: avoid; }
  .row { display: flex; justify-content: space-between; gap: 12pt; margin-top: 5pt; break-after: avoid; }
  .strong { font-weight: 700; } .dates { color: #${GREY}; white-space: nowrap; }
  .tag { font-style: italic; color: #${GREY}; break-after: avoid; }
  ul { margin: 1pt 0 0; padding-left: 13pt; } li { margin: 1.2pt 0; break-inside: avoid; }
  p { margin: 0 0 2pt; } .skill { margin: 1.2pt 0; }
  </style></head><body>
  <h1>${esc(cv.name.toUpperCase())}</h1><div class=head>${esc(cv.headline)}</div><div class=contact>${contact}</div>
  <h2>Summary</h2><p>${esc(cv.summary)}</p>
  <h2>Experience</h2>${exp}
  <h2>Selected Projects</h2>${proj}
  <h2>Research &amp; Academic Projects</h2><ul>${cv.research.map(li).join("")}</ul>
  <h2>Education</h2>${edu}
  <h2>Skills</h2>${cv.skills.map((s) => `<div class=skill><b>${esc(s.label)}:</b> ${esc(s.items)}</div>`).join("")}
  <h2>Certifications &amp; Activities</h2><ul>${cv.certifications.map((t) => li({ lead: "", text: t })).join("")}</ul>
  </body></html>`;
}

for (const [name, withPhone] of [["private", true], ["public", false]]) {
  writeFileSync(join(out, `${name}.html`), html(withPhone));
  writeFileSync(join(out, `${name}.docx`), await Packer.toBuffer(docx(withPhone)));
  console.log(`wrote out/${name}.docx and out/${name}.html`);
}
