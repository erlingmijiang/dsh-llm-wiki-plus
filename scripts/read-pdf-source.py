#!/usr/bin/env python3
"""读取 PDF 文本层，并为低文本页渲染临时 PNG（供摄入流水线直接使用）。
不向知识库写 temp 缓存；输出目录由调用方提供，用完即删。

用法：
  python read-pdf-source.py --file <PDF绝对路径> --out-dir <临时目录> \
    [--max-pages 60] [--dpi 120] [--low-text-threshold 40]
"""
import argparse
import json
import os
import sys
import time


def main():
    try:
        sys.stdout.reconfigure(encoding='utf-8', errors='replace')
        sys.stderr.reconfigure(encoding='utf-8', errors='replace')
    except Exception:
        pass
    parser = argparse.ArgumentParser()
    parser.add_argument('--file', required=True)
    parser.add_argument('--out-dir', required=True)
    parser.add_argument('--max-pages', type=int, default=60)
    parser.add_argument('--dpi', type=int, default=120)
    parser.add_argument('--low-text-threshold', type=int, default=40)
    args = parser.parse_args()
    t0 = time.time()
    try:
        import fitz
        doc = fitz.open(args.file)
        try:
            total = len(doc)
            limit = max(1, min(total, max(1, args.max_pages)))
            pages = []
            images = []
            for page_no in range(1, limit + 1):
                page = doc[page_no - 1]
                try:
                    text = (page.get_text('text') or '').strip()
                except Exception:
                    text = ''
                chars = len(text)
                image_path = None
                if chars < max(0, args.low_text_threshold):
                    os.makedirs(args.out_dir, exist_ok=True)
                    pix = page.get_pixmap(dpi=max(36, args.dpi))
                    image_path = os.path.join(args.out_dir, 'page-%03d.png' % page_no)
                    pix.save(image_path)
                    images.append({'page': page_no, 'path': image_path})
                pages.append({
                    'page': page_no,
                    'text': text,
                    'chars': chars,
                    'image': image_path,
                })
            result = {
                'status': 'ok',
                'file': args.file,
                'pageCount': total,
                'pages': pages,
                'images': images,
                'truncatedPages': total > limit,
                'dpi': args.dpi,
                'lowTextThreshold': args.low_text_threshold,
                'sec': round(time.time() - t0, 1),
            }
        finally:
            doc.close()
    except Exception as exc:
        result = {'status': 'failed', 'error': str(exc)[:500], 'sec': round(time.time() - t0, 1)}
    print('RESULT ' + json.dumps(result, ensure_ascii=False), flush=True)


if __name__ == '__main__':
    main()
