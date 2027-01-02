#!/usr/bin/env python3
"""原始材料只读探测与 PDF 页面渲染（供多模态 worker 用 read_image 阅读）。
不提供任何本地“转码成 Markdown”能力；Markdown 由 worker 整理后经 save_markdown 写入。

用法：
  python prepare-material-cache.py --vault <vaultRoot> --file <材料绝对路径> --json --analyze
  python prepare-material-cache.py --vault <vaultRoot> --file <PDF绝对路径> --json --render-pages [--pages 1-3,5] [--dpi 120] [--max-pages 60]
"""
import argparse
import json
import os
import sys
import time
import zipfile

IMAGE_EXTS = ('.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg')


def material_stem(name):
    if name.lower().endswith('.scroll.html'):
        return name[:-len('.scroll.html')]
    return os.path.splitext(name)[0]


def cache_paths(mat):
    d = os.path.dirname(mat)
    base = os.path.basename(mat)
    stem = material_stem(base)
    cdir = os.path.join(d, 'temp', base)
    return cdir, os.path.join(cdir, stem + '.md'), os.path.join(cdir, 'images')


def parse_page_ranges(spec, total, max_pages):
    spec = (spec or '').strip()
    if not spec:
        pages = list(range(1, min(total, max_pages) + 1))
        return pages
    pages = []
    for chunk in spec.replace(' ', ',').split(','):
        if not chunk:
            continue
        if '-' in chunk:
            start, end = chunk.split('-', 1)
            try:
                a, b = int(start), int(end)
            except ValueError:
                continue
            if a < 1:
                a = 1
            if b > total:
                b = total
            pages.extend(range(a, b + 1))
        else:
            try:
                pno = int(chunk)
            except ValueError:
                continue
            if 1 <= pno <= total:
                pages.append(pno)
    seen = []
    for pno in pages:
        if pno not in seen:
            seen.append(pno)
        if len(seen) >= max_pages:
            break
    return seen


def render_pdf_pages(pdf, out_dir, pages_spec='', dpi=120, max_pages=60):
    """把 PDF 页面渲染成 PNG，供多模态 Agent / 子代理用 read_image 阅读。"""
    if not pdf.lower().endswith('.pdf'):
        raise RuntimeError('仅 PDF 支持页面渲染')
    import fitz
    doc = fitz.open(pdf)
    try:
        total = len(doc)
        pages = parse_page_ranges(pages_spec, total, max_pages)
        if not pages:
            raise RuntimeError('没有可渲染的页面（总页数 %s）' % total)
        os.makedirs(out_dir, exist_ok=True)
        out = []
        for pno in pages:
            pix = doc[pno - 1].get_pixmap(dpi=int(dpi))
            path = os.path.join(out_dir, 'page-%03d.png' % pno)
            pix.save(path)
            out.append(path)
        return {'pages': out, 'count': len(out), 'totalPages': total, 'dir': out_dir}
    finally:
        doc.close()


def analyze_material(mat):
    """只读探测材料结构，供 worker 决定多模态阅读策略。"""
    low = mat.lower()
    result = {'file': mat, 'status': 'ok'}
    try:
        if low.endswith('.pdf'):
            import fitz
            doc = fitz.open(mat)
            try:
                total = len(doc)
                chars = 0
                text_pages = 0
                low_pages = 0
                images = 0
                for pno in range(total):
                    page = doc[pno]
                    try:
                        text = page.get_text('text') or ''
                    except Exception:
                        text = ''
                    length = len(text.strip())
                    chars += length
                    if length > 0:
                        text_pages += 1
                    if length < 40:
                        low_pages += 1
                    try:
                        images += len(page.get_images(full=True))
                    except Exception:
                        pass
                needs_vision = bool(total and (low_pages / max(total, 1) >= 0.3 or images >= max(3, total)))
                result.update({
                    'format': 'pdf', 'pageCount': total, 'textPages': text_pages,
                    'lowTextPages': low_pages, 'imageCount': images, 'chars': chars,
                    'encrypted': bool(getattr(doc, 'is_encrypted', False)),
                    'needsVision': needs_vision,
                    'recommended': 'worker',
                })
            finally:
                doc.close()
        elif low.endswith('.scroll.html') or low.endswith('.epub'):
            import zipfile
            with zipfile.ZipFile(mat) as z:
                names = [n for n in z.namelist() if not n.endswith('/')]
                htmls = [n for n in names if os.path.splitext(n)[1].lower() in ('.xhtml', '.html', '.htm')]
                images = [n for n in names if os.path.splitext(n)[1].lower() in IMAGE_EXTS]
                has_article = 'article.md' in names
                result.update({
                    'format': 'scroll' if low.endswith('.scroll.html') else 'epub',
                    'htmlFiles': len(htmls), 'imageCount': len(images),
                    'hasArticle': has_article, 'chars': None,
                    'needsVision': False, 'recommended': 'worker',
                    'notes': ['含图片：可提取 images/ 后按需用多模态阅读'] if images else [],
                })
        else:
            result.update({'format': os.path.splitext(low)[1].lstrip('.') or 'unknown', 'needsVision': False, 'recommended': 'worker'})
    except Exception as exc:
        result.update({'status': 'failed', 'error': str(exc)[:400]})
    return result


def main():
    try:
        sys.stdout.reconfigure(encoding='utf-8', errors='replace')
        sys.stderr.reconfigure(encoding='utf-8', errors='replace')
    except Exception:
        pass
    ap = argparse.ArgumentParser()
    ap.add_argument('--vault', required=True)
    ap.add_argument('--file', action='append', default=[], help='只处理指定的单个材料文件（可重复）')
    ap.add_argument('--json', action='store_true', help='以 RESULT <json> 行输出结果')
    ap.add_argument('--render-pages', action='store_true', help='把 PDF 页面渲染为 PNG 供多模态 Agent 阅读')
    ap.add_argument('--analyze', action='store_true', help='只读探测材料结构（页数/文本层/图片/建议策略）')
    ap.add_argument('--pages', default='', help='渲染页码，如 1-3,5；缺省全部（受 --max-pages 限制）')
    ap.add_argument('--dpi', type=int, default=120)
    ap.add_argument('--max-pages', type=int, default=60)
    args = ap.parse_args()
    mats = [os.path.abspath(f) for f in args.file]
    if not mats:
        raise SystemExit('必须提供 --file')
    if args.analyze:
        for mat in mats:
            result = analyze_material(mat)
            if args.json:
                print('RESULT ' + json.dumps(result, ensure_ascii=False), flush=True)
            else:
                print('%s %s' % (result.get('status'), os.path.basename(mat)), flush=True)
        return
    if args.render_pages:
        for mat in mats:
            t0 = time.time()
            try:
                cdir, _md, _images = cache_paths(mat)
                out_dir = os.path.join(cdir, 'pages')
                result = render_pdf_pages(mat, out_dir, args.pages, args.dpi, args.max_pages)
                result.update({'file': mat, 'status': 'ok', 'sec': round(time.time() - t0, 1)})
            except Exception as exc:
                result = {'file': mat, 'status': 'failed', 'error': str(exc)[:500], 'sec': round(time.time() - t0, 1)}
            if args.json:
                print('RESULT ' + json.dumps(result, ensure_ascii=False), flush=True)
            else:
                print('%s %s %s' % (result['status'], os.path.basename(mat), result.get('error', '')), flush=True)
        return
    raise SystemExit('必须指定 --analyze 或 --render-pages（本地自动转换已移除）')


if __name__ == '__main__':
    main()
