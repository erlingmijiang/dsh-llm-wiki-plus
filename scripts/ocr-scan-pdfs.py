#!/usr/bin/env python3
"""扫描版 PDF OCR 兜底：为 notes 下没有文本层的 PDF 生成 temp 缓存 markdown。
用法: python ocr-scan-pdfs.py --vault <vault> --scope <notes/...> [--workers 2]
仅处理：缓存 md 不存在且 fitz 文本抽取为空的 PDF。
"""
import argparse
import concurrent.futures
import os
import sys
import time

import fitz


def ocr_one(pdf):
    from rapidocr_onnxruntime import RapidOCR
    d, base = os.path.split(pdf)
    stem = os.path.splitext(base)[0]
    cdir = os.path.join(d, 'temp', base)
    os.makedirs(cdir, exist_ok=True)
    md_path = os.path.join(cdir, stem + '.md')
    if os.path.exists(md_path) and os.path.getsize(md_path) > 0:
        return {'file': pdf, 'status': 'cached'}
    t0 = time.time()
    try:
        doc = fitz.open(pdf)
        ocr = RapidOCR()
        parts = []
        for pno in range(len(doc)):
            pix = doc[pno].get_pixmap(dpi=120)
            res, _ = ocr(pix.tobytes('png'))
            lines = [x[1] for x in (res or []) if x and len(x) > 1 and str(x[1]).strip()]
            if lines:
                parts.append('\n'.join(lines))
        doc.close()
        if not parts:
            return {'file': pdf, 'status': 'failed', 'error': 'OCR 无文本'}
        with open(md_path, 'w', encoding='utf-8') as f:
            f.write('\n\n'.join(parts) + '\n')
        return {'file': pdf, 'status': 'ok', 'sec': round(time.time() - t0, 1), 'chars': os.path.getsize(md_path)}
    except Exception as e:
        return {'file': pdf, 'status': 'failed', 'error': str(e)[:300]}


def main():
    try:
        sys.stdout.reconfigure(encoding='utf-8', errors='replace')
        sys.stderr.reconfigure(encoding='utf-8', errors='replace')
    except Exception:
        pass
    ap = argparse.ArgumentParser()
    ap.add_argument('--vault', required=True)
    ap.add_argument('--scope', required=True)
    ap.add_argument('--workers', type=int, default=2)
    args = ap.parse_args()
    root = os.path.join(args.vault, args.scope)
    targets = []
    for dp, dns, fns in os.walk(root):
        dns[:] = [d for d in dns if d != 'temp' and not d.startswith('.')]
        for fn in fns:
            if not fn.lower().endswith('.pdf'):
                continue
            p = os.path.join(dp, fn)
            stem = os.path.splitext(fn)[0]
            md = os.path.join(dp, 'temp', fn, stem + '.md')
            if os.path.exists(md) and os.path.getsize(md) > 0:
                continue
            try:
                d = fitz.open(p)
                if any((d[i].get_text('text') or '').strip() for i in range(min(3, len(d)))):
                    d.close()
                    continue  # 有文本层，不是扫描件，留给 markitdown
                d.close()
            except Exception:
                pass
            targets.append(p)
    print('OCR targets', len(targets), flush=True)
    with concurrent.futures.ProcessPoolExecutor(max_workers=max(1, args.workers)) as ex:
        for r in ex.map(ocr_one, targets):
            print(r.get('status'), os.path.basename(r['file']), r.get('sec', ''), r.get('error', ''), flush=True)


if __name__ == '__main__':
    main()
