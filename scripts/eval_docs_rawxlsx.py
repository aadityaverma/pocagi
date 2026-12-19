"""Independent raw reader for .xlsx / .docx fixtures: zipfile + ElementTree only.
No formula engine, no query code. Used to compute held-out gold answers."""
import zipfile, re, xml.etree.ElementTree as ET
NS = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
      "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
      "w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main"}

def col_idx(ref):
    letters = re.match(r"[A-Z]+", ref).group(0)
    n = 0
    for ch in letters: n = n * 26 + ord(ch) - 64
    return n

def read_xlsx(path):
    """-> {sheet: {(row, col): value}}  value = float | str | None; formula cells give their cached <v> if any (usually None), plus ('f', text) in sheet_formulas."""
    z = zipfile.ZipFile(path)
    sst = []
    if "xl/sharedStrings.xml" in z.namelist():
        root = ET.fromstring(z.read("xl/sharedStrings.xml"))
        for si in root.findall("m:si", NS):
            sst.append("".join(t.text or "" for t in si.iter("{%s}t" % NS["m"])))
    wb = ET.fromstring(z.read("xl/workbook.xml"))
    rels = ET.fromstring(z.read("xl/_rels/workbook.xml.rels"))
    rmap = {r.get("Id"): r.get("Target") for r in rels}
    out, formulas = {}, {}
    for s in wb.find("m:sheets", NS):
        rid = s.get("{%s}id" % NS["r"])
        target = rmap[rid].lstrip("/")
        target = target if target.startswith("xl/") else "xl/" + target
        root = ET.fromstring(z.read(target))
        cells, fs = {}, {}
        for c in root.iter("{%s}c" % NS["m"]):
            ref = c.get("r"); t = c.get("t")
            rown = int(re.search(r"\d+", ref).group(0)); coln = col_idx(ref)
            v = c.find("m:v", NS); f = c.find("m:f", NS)
            if f is not None: fs[(rown, coln)] = f.text
            val = None
            if t == "s" and v is not None: val = sst[int(v.text)]
            elif t == "inlineStr":
                val = "".join(x.text or "" for x in c.iter("{%s}t" % NS["m"]))
            elif t in ("str", "e") and v is not None: val = v.text
            elif v is not None:
                try: val = float(v.text)
                except ValueError: val = v.text
            cells[(rown, coln)] = val
        out[s.get("name")] = cells; formulas[s.get("name")] = fs
    return out, formulas

def sheet_rows(cells, header_row, first, last, ncols):
    hdr = [cells.get((header_row, c)) for c in range(1, ncols + 1)]
    rows = []
    for r in range(first, last + 1):
        rows.append({hdr[c - 1]: cells.get((r, c)) for c in range(1, ncols + 1)})
    return rows

def read_docx_paragraphs(path):
    z = zipfile.ZipFile(path)
    root = ET.fromstring(z.read("word/document.xml"))
    paras = []
    for p in root.iter("{%s}p" % NS["w"]):
        paras.append("".join(t.text or "" for t in p.iter("{%s}t" % NS["w"])))
    return paras
