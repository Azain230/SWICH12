#!/usr/bin/env python3
"""Build merchant-agreement-v2.docx from the merged fresh master (docx2/).
v2 adds: {recitalB} (Recital B), {website} (Page-4 'Website of Client'), and a
page-break-before on the Annexure A and Annexure B headings so each annexure
always starts at the top of its own page (B last), regardless of body growth.
Only text nodes / paragraph properties are touched — fonts/styling preserved."""
import re

DOC = 'docx2/word/document.xml'
xml = open(DOC, encoding='utf-8').read()

stray = len(re.findall(r'<w:t[^>]*>[^<]*[{}][^<]*</w:t>', xml))
assert stray == 0, f'source already contains {{/}} in {stray} text nodes'

def repl(literal, replacement, expected):
    global xml
    n = xml.count(literal)
    assert n == expected, f'expected {expected}x {literal!r}, found {n}'
    xml = xml.replace(literal, replacement)

# ── v1 inline placeholders ──
repl('(Client Name)', '{clientName}', 2)
repl('Private Limited/ Partnership/ Sole Proprietorship/an NGO/SMC-Private Limited', '{businessType}', 1)
repl('(NTN No.: ------------)', '(NTN No.: {ntn})', 1)
repl(' and incorporated under the laws of Pakistan and having its [registered/principal] office at ',
     ' and incorporated under the laws of Pakistan{brandSentence} and having its registered/principal office at ', 1)
repl('(Client Address)', '{outletAddress}', 1)
repl('01-MM-YYYY', '{datedFirstOfMonth}', 1)
repl('DD-MM-YYYY', '{today}', 2)
repl('T+2', '{settlementCycle}', 1)

# ── v2: Page-4 'Website of Client' → plain {website} URL ──
repl('(Website of Client)', '{website}', 1)

# ── v2: Recital B — the whole sentence is computed in the engine and injected as
# {recitalB}. Blank the surrounding "(" and ")." runs so no stray parens/period.
def set_recital():
    global xml
    i = xml.find('Details of Client')
    ps = xml.rfind('<w:p ', 0, i); pe = xml.find('</w:p>', i) + 6
    para = xml[ps:pe]
    para = para.replace('Details of Client &amp; their business', '{recitalB}')
    para = re.sub(r'(<w:t[^>]*>)\(</w:t>', r'\1</w:t>', para, count=1)
    para = re.sub(r'(<w:t[^>]*>)\)\.</w:t>', r'\1</w:t>', para, count=1)
    xml = xml[:ps] + para + xml[pe:]
set_recital()

# ── Annexure B bank table: inject tag runs into empty value cells ──
FONT = ('<w:rPr><w:rFonts w:ascii="Garamond" w:eastAsia="Garamond" w:hAnsi="Garamond" '
        'w:cs="Garamond"/><w:color w:val="000000"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr>')
for label, tag in [('Account Title','bankAccountTitle'),('IBAN or Account Number','bankIban'),
                   ('Beneficiary Bank','bankBeneficiary'),('Bank Branch and Address','bankBranchAddress'),
                   ('Branch Code','bankBranchCode')]:
    li = xml.find('>' + label); assert li != -1, f'bank label not found: {label}'
    label_cell_end = xml.find('</w:tc>', li) + len('</w:tc>')
    m = re.compile(r'<w:tc(?:\s[^>]*)?>').search(xml, label_cell_end); assert m
    vs = m.start(); ve = xml.find('</w:tc>', vs) + len('</w:tc>')
    cell = xml[vs:ve].replace('</w:p>', f'<w:r>{FONT}<w:t xml:space="preserve">{{{tag}}}</w:t></w:r></w:p>', 1)
    xml = xml[:vs] + cell + xml[ve:]

# ── Annexure A MDR table: collapse 6 fixed rows into one loop row ──
rows = [m.span() for m in re.finditer(r'<w:tr(?:\s[^>]*)?>(?:(?!</w:tr>).)*?----- % \+ tax(?:(?!</w:tr>).)*?</w:tr>', xml, re.S)]
assert len(rows) == 6, f'expected 6 MDR rows, found {len(rows)}'
first = xml[rows[0][0]:rows[0][1]]
loop_row = first.replace('<w:t>Cards (Intl)', '<w:t xml:space="preserve">{#mdr}{type}', 1)
loop_row = loop_row.replace('<w:t>----- % + tax', '<w:t xml:space="preserve">{rate}{/mdr}', 1)
assert '{#mdr}{type}' in loop_row and '{rate}{/mdr}' in loop_row
xml = xml[:rows[0][0]] + loop_row + xml[rows[0][1]:]
while True:
    m = re.search(r'<w:tr(?:\s[^>]*)?>(?:(?!</w:tr>).)*?----- % \+ tax(?:(?!</w:tr>).)*?</w:tr>', xml, re.S)
    if not m: break
    xml = xml[:m.start()] + xml[m.end():]

# ── v2: anchor each annexure to the top of its own page (page-break-before on the
# HEADING paragraph — not the body clauses that also mention "Annexure A/B"). ──
def add_page_break_before(heading):
    global xml
    span = None
    for m in re.finditer(r'<w:p\b[^>]*>.*?</w:p>', xml, re.S):
        seg = m.group(0)
        txt = ''.join(re.findall(r'<w:t[^>]*>(.*?)</w:t>', seg, re.S)).strip()
        if txt == heading:
            span = m.span(); break
    assert span, f'heading paragraph not found: {heading!r}'
    s, e = span; para = xml[s:e]
    assert '<w:pageBreakBefore' not in para
    pm = re.search(r'<w:pPr\b[^>]*>', para); assert pm, 'no pPr in heading'
    para = para[:pm.end()] + '<w:pageBreakBefore/>' + para[pm.end():]
    xml = xml[:s] + para + xml[e:]
add_page_break_before('Annexure A')
add_page_break_before('Annexure B')

open(DOC, 'w', encoding='utf-8').write(xml)
print('v2 template built OK')
print('  tags:', sorted(set(re.findall(r'\{[#/]?(\w+)\}', xml))))
print('  page breaks:', xml.count('<w:pageBreakBefore/>'))
