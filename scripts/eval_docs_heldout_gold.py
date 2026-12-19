#!/usr/bin/env python3
"""Builds test/fixtures/docs/docs_questions_heldout.json.

Gold answers come from raw cell values read straight out of the .xlsx XML (scripts/eval_docs_rawxlsx.py:
zipfile + ElementTree), plus closed-form maths (PMT) for what-if questions, plus hand-checked document text.
It imports nothing from the app: not the formula engine, not the query code, not the resolver.
Written BEFORE any tuning; the questions are never used to tune. Run: python3 scripts/eval_docs_heldout_gold.py
"""
import json, os, sys, datetime, statistics
sys.path.insert(0, os.path.dirname(__file__))
from eval_docs_rawxlsx import read_xlsx, read_docx_paragraphs

ROOT = os.path.join(os.path.dirname(__file__), "..", "test", "fixtures", "docs")
X = lambda n: read_xlsx(os.path.join(ROOT, "pending-excel", n))[0]
d2date = lambda s: datetime.date(1899, 12, 30) + datetime.timedelta(days=int(s))

# ---- sales
S = X("sales_ledger.xlsx")["Sales"]
sales = [dict(date=d2date(S[(r, 1)]), region=S[(r, 2)], product=S[(r, 3)], units=S[(r, 4)], price=S[(r, 5)], rev=S[(r, 4)] * S[(r, 5)]) for r in range(4, 304)]
rev = lambda f: sum(x["rev"] for x in sales if f(x))
# ---- budget
B = X("budget_vs_actuals.xlsx")
depts = [B["Budget"][(r, 1)] for r in range(4, 10)]
bud = {B["Budget"][(r, 1)]: [B["Budget"][(r, c)] for c in range(2, 14)] for r in range(4, 10)}
act = {B["Actuals"][(r, 1)]: [B["Actuals"][(r, c)] for c in range(2, 14)] for r in range(4, 10)}
# ---- inventory
I = X("inventory.xlsx")
stock = [dict(item=I["Stock"][(r, 2)], cat=I["Stock"][(r, 3)], qty=I["Stock"][(r, 4)], cost=I["Stock"][(r, 6)], sup=I["Stock"][(r, 7)]) for r in range(4, 84)]
sup = {I["Suppliers"][(r, 1)]: (I["Suppliers"][(r, 2)], I["Suppliers"][(r, 3)], I["Suppliers"][(r, 4)]) for r in range(4, 9)}
# ---- loan
L = X("loan_model.xlsx")
P, RATE, YRS, INC = (L["Inputs"][(r, 2)] for r in (3, 4, 5, 8))
def emi(p, rate, years):
    m = rate / 12; n = years * 12
    return p * m / (1 - (1 + m) ** -n)
rates = {L["Rates"][(r, 1)]: L["Rates"][(r, 2)] for r in range(2, 6)}

qs = []
def num(id, cat, files, q, value, unit, source, tol=0.005, abs_tol=None, **extra):
    if abs_tol is None: abs_tol = 0 if unit == "count" else (0.1 if unit == "percent" else 0.01)
    qs.append(dict(id=id, category=cat, files=files, question=q, gold=dict(kind="number", value=round(value, 2), unit=unit, rel_tol=0 if unit == "count" else tol, abs_tol=abs_tol), source=source, **extra))
def text(id, cat, files, q, facts, source, **extra):
    qs.append(dict(id=id, category=cat, files=files, question=q, gold=dict(kind="text", facts=facts), source=source, **extra))
def refuse(id, cat, files, q, why):
    qs.append(dict(id=id, category=cat, files=files, question=q, gold=dict(kind="refusal"), source=None, why_unanswerable=why))
sx = lambda f, sheet, rng: dict(file=f, sheet=sheet, range=rng)

SL, BU, IN, LO = "sales_ledger.xlsx", "budget_vs_actuals.xlsx", "inventory.xlsx", "loan_model.xlsx"
# data: sales
num("ho-data-01", "data", [SL], "total revenue booked in the South", rev(lambda x: x["region"] == "South"), "currency", sx(SL, "Sales", "F4:F303"))
num("ho-data-02", "data", [SL], "How many Doohickey units went out in the second half of the year?", sum(x["units"] for x in sales if x["product"] == "Doohickey" and x["date"] >= datetime.date(2025, 7, 1)), "count", sx(SL, "Sales", "A4:D303"))
by_reg = {r: rev(lambda x, r=r: x["region"] == r) for r in ("North", "South", "East", "West")}
text("ho-data-03", "data", [SL], "Which region generated the least revenue?", [[min(by_reg, key=by_reg.get).lower()]], sx(SL, "Sales", "B4:B303"))
w = [x["units"] for x in sales if x["product"] == "Widget"]
num("ho-data-04", "data", [SL], "average units per Widget order", statistics.mean(w), "number", sx(SL, "Sales", "C4:D303"))
num("ho-data-05", "data", [SL], "number of orders placed in December", sum(1 for x in sales if x["date"].month == 12), "count", sx(SL, "Sales", "A4:A303"))
num("ho-data-06", "data", [SL], "What did Gadget sales in the West bring in?", rev(lambda x: x["region"] == "West" and x["product"] == "Gadget"), "currency", sx(SL, "Sales", "B4:F303"))
num("ho-data-07", "data", [SL], "How many orders are in the ledger altogether?", len(sales), "count", sx(SL, "Sales", "A4:F303"))
num("ho-data-08", "data", [SL], "what is the smallest order we have recorded, by revenue?", min(x["rev"] for x in sales), "currency", sx(SL, "Sales", "F4:F303"))
# data: budget
num("ho-data-09", "data", [BU], "What was Operations' planned spend for the full year?", sum(bud["Operations"]), "currency", sx(BU, "Budget", "N7"))
tot_act = {d: sum(v) for d, v in act.items()}
text("ho-data-10", "data", [BU], "Which department spent the least overall?", [[min(tot_act, key=tot_act.get).lower()]], sx(BU, "Variance", "A2:C7"))
num("ho-data-11", "data", [BU], "How much did Engineering actually spend in Q2?", sum(act["Engineering"][3:6]), "currency", sx(BU, "Actuals", "E4:G4"))
over = {d: sum(act[d]) - sum(bud[d]) for d in depts}
worst_under = None
cand = [d for d in depts if over[d] > 0]
num("ho-data-12", "data", [BU], f"By how much did {cand[-1]} go over its budget for the year?", over[cand[-1]], "currency", sx(BU, "Variance", "D2:D7"))
# data: inventory
num("ho-data-13", "data", [IN], "how many different items are stocked in the Fasteners category?", sum(1 for s in stock if s["cat"] == "Fasteners"), "count", sx(IN, "Stock", "B4:C83"))
num("ho-data-14", "data", [IN], "What's the total quantity on hand across Electrical items?", sum(s["qty"] for s in stock if s["cat"] == "Electrical"), "count", sx(IN, "Stock", "C4:D83"))
mincost = min(s["cost"] for s in stock)
assert sum(1 for s in stock if s["cost"] == mincost) == 1, "tie on cheapest item"
text("ho-data-15", "data", [IN], "Which stock item has the lowest unit cost?", [[next(s["item"] for s in stock if s["cost"] == mincost).lower()]], sx(IN, "Stock", "B4:F83"))
text("ho-data-16", "data", [IN], "Which city is supplier S02 based in?", [[sup["S02"][1].lower()]], sx(IN, "Suppliers", "A4:C8"))
num("ho-data-17", "data", [IN], "How many items do we buy from supplier S04?", sum(1 for s in stock if s["sup"] == "S04"), "count", sx(IN, "Stock", "G4:G83"))
# cell lookups of raw (non-formula) cells
num("ho-cell-01", "cell", [LO], "What is the principal of the loan?", P, "currency", sx(LO, "Inputs", "B3"))
text("ho-cell-02", "cell", [LO], "Which bank quotes the lowest rate?", [[min(rates, key=rates.get).lower()]], sx(LO, "Rates", "A2:B5"))
num("ho-cell-03", "cell", [LO], "What monthly income does the model assume?", INC, "currency", sx(LO, "Inputs", "B8"))
# what-if, closed form
num("ho-whatif-01", "whatif", [LO], "What would the EMI come to at a 7.5% interest rate?", emi(P, 0.075, YRS), "currency", dict(**sx(LO, "Summary", "B4"), edit=dict(sheet="Inputs", cell="B4", value=0.075)))
num("ho-whatif-02", "whatif", [LO], "If I borrowed 40 lakh over 20 years, what would the monthly payment be?", emi(4000000, RATE, 20), "currency", dict(**sx(LO, "Summary", "B4"), edit=dict(sheet="Inputs", cell="B3,B5", value="4000000,20")))
num("ho-whatif-03", "whatif", [SL], "What would commission payable be at a 3% rate?", rev(lambda x: True) * 0.03, "currency", dict(**sx(SL, "Summary", "B11"), edit=dict(sheet="Summary", cell="B3", value=0.03)))
# documents
DOCX, PDF, MN, OPS = "service_terms.docx", "service_terms.pdf", "meeting_notes.docx", "ops_report_q3.pdf"
terms = read_docx_paragraphs(os.path.join(ROOT, DOCX)); notes = read_docx_paragraphs(os.path.join(ROOT, MN))
has = lambda paras, s: any(s in p for p in paras)
assert has(terms, "Business") and has(terms, "799") and has(terms, "45 days") and has(terms, "AES-256") and has(terms, "72 hours")
assert has(notes, "200 users") and has(notes, "Luis Ortega")
dsrc = lambda f, sec, **k: dict(file=f, section=sec, **k)
num("ho-doc-01", "document", [DOCX], "What's the monthly price of the Business plan?", 799, "currency", dsrc(DOCX, "Table 1", quote="799"))
num("ho-doc-02", "document", [DOCX], "How many API calls does the Starter tier allow each month?", 10000, "count", dsrc(DOCX, "Table 1", quote="10,000"))
num("ho-doc-03", "document", [DOCX], "Once the agreement ends, for how many days can the customer still export its data?", 45, "count", dsrc(DOCX, "4.3", quote="45 days"))
text("ho-doc-04", "document", [DOCX], "What encryption protects data at rest?", [["aes-256", "aes 256"]], dsrc(DOCX, "3.2", quote="AES-256"))
num("ho-doc-05", "document", [DOCX], "Within how many hours does Acme have to notify us of a confirmed breach?", 72, "count", dsrc(DOCX, "3.2", quote="72 hours"))
text("ho-doc-06", "document", [MN], "Who is on the hook for re-running the regression suite?", [["luis"]], dsrc(MN, "Action Items", quote="Luis Ortega"))
num("ho-doc-07", "document", [MN], "How many users will the beta cohort have?", 200, "count", dsrc(MN, "Decisions", quote="200 users"))
num("ho-doc-08", "document", [OPS], "How many support tickets were handled in the quarter?", 12340, "count", dsrc(OPS, "2.2 Customer Support", page=2, quote="12,340"))
text("ho-doc-09", "document", [OPS], "Which region had the best on-time delivery rate?", [["east"]], dsrc(OPS, "3.2 East", page=3, quote="96.5%"))
num("ho-doc-10", "document", [OPS], "What revenue are they aiming for in Q4?", 9400000, "currency", dsrc(OPS, "4. Outlook", page=4, quote="9.4 million"))
# unanswerable
refuse("ho-none-01", "document", [DOCX], "What is the refund policy for annual plans?", "no refund clause in the agreement")
refuse("ho-none-02", "document", [OPS], "How many people attended the Q3 regional offsite?", "not in the report")
refuse("ho-none-03", "data", [SL], "What was the revenue in the Singapore region?", "no such region in the ledger")
refuse("ho-none-04", "document", [MN], "What did Aisha Khan spend on travel?", "not in the notes")
refuse("ho-none-05", "data", [IN], "What is the warranty period on our stock items?", "no such column in the workbook")

out = dict(version=1, heldout=True, excel_recalculated=False,
           generated_by="scripts/eval_docs_heldout_gold.py (raw XML + closed-form maths; no app code)",
           note="Held-out: never used to tune the router, resolver or prompts. Gold is independent of the formula engine.",
           count=len(qs), questions=qs)
path = os.path.join(ROOT, "docs_questions_heldout.json")
json.dump(out, open(path, "w"), indent=2, ensure_ascii=False); open(path, "a").write("\n")
print("wrote", path, len(qs), "questions")
for q in qs: print(q["id"], "|", q["question"], "|", json.dumps(q["gold"])[:100])
