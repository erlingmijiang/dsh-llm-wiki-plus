#!/usr/bin/env python3
# 文档文本抽取（PDF / PPTX / DOCX / EPUB），输出 JSON：{ok, type, units:[str], meta}
# 由插件 Host 侧通过 subprocess 调用；不依赖网络。
import sys
import json
import os
import re
import html
import zipfile


def pdf_units(path):
    from pypdf import PdfReader
    reader = PdfReader(path)
    units = []
    for page in reader.pages:
        try:
            units.append(page.extract_text() or '')
        except Exception:
            units.append('')
    return 'pdf', units


def pptx_units(path):
    from pptx import Presentation
    prs = Presentation(path)
    units = []
    for slide in prs.slides:
        parts = []
        for shape in slide.shapes:
            try:
                if hasattr(shape, 'text') and shape.text:
                    parts.append(shape.text)
                if getattr(shape, 'has_table', False):
                    for row in shape.table.rows:
                        parts.append(' | '.join(cell.text for cell in row.cells))
            except Exception:
                continue
        units.append('\n'.join(parts))
    return 'pptx', units


def docx_units(path):
    from docx import Document
    doc = Document(path)
    units = []
    for para in doc.paragraphs:
        if para.text.strip():
            units.append(para.text)
    for table in doc.tables:
        rows = []
        for row in table.rows:
            rows.append(' | '.join(cell.text for cell in row.cells))
        if rows:
            units.append('\n'.join(rows))
    return 'docx', units


def epub_units(path):
    units = []
    with zipfile.ZipFile(path) as archive:
        for name in sorted(archive.namelist()):
            if not name.lower().endswith(('.xhtml', '.html', '.htm')):
                continue
            raw = archive.read(name).decode('utf-8', 'replace')
            text = re.sub(r'<(script|style)[\s\S]*?</\1>', ' ', raw, flags=re.I)
            text = re.sub(r'<[^>]+>', ' ', text)
            text = html.unescape(text)
            text = re.sub(r'\s+', ' ', text).strip()
            if text:
                units.append(text)
    return 'epub', units


def main():
    if len(sys.argv) < 3:
        print(json.dumps({'ok': False, 'error': 'usage: doc_extract.py <input> <output.json>'}))
        return 1
    src, dst = sys.argv[1], sys.argv[2]
    ext = os.path.splitext(src)[1].lower()
    try:
        if ext == '.pdf':
            kind, units = pdf_units(src)
        elif ext in ('.pptx', '.ppt'):
            if ext == '.ppt':
                raise RuntimeError('旧版 .ppt 需要先另存为 .pptx')
            kind, units = pptx_units(src)
        elif ext in ('.docx', '.doc'):
            if ext == '.doc':
                raise RuntimeError('旧版 .doc 需要先另存为 .docx')
            kind, units = docx_units(src)
        elif ext == '.epub':
            kind, units = epub_units(src)
        else:
            raise RuntimeError('不支持的文件类型：' + ext)
        units = [str(u or '') for u in units]
        with open(dst, 'w', encoding='utf-8') as fh:
            json.dump({'ok': True, 'type': kind, 'units': units, 'meta': {'units': len(units)}}, fh, ensure_ascii=False)
        return 0
    except Exception as error:
        with open(dst, 'w', encoding='utf-8') as fh:
            json.dump({'ok': False, 'error': str(error)}, fh, ensure_ascii=False)
        return 1


if __name__ == '__main__':
    sys.exit(main())
