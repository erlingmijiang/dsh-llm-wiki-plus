#!/usr/bin/env python3
"""为 notes 下原始材料（PDF / EPUB / .scroll.html）生成转换缓存：
    <材料目录>/temp/<原始文件名含扩展名>/
      <原始材料主名>.md    转换后的 Markdown
      images/               从材料中提取的图像（若可得）
已有 .md 缓存时直接跳过（优先用缓存）。缓存不要删除，便于后续重建 wiki 时复用。

用法：
  python prepare-material-cache.py --vault <vaultRoot> [--scope <相对目录>]
         [--workers 4] [--limit N] [--force]
"""
import argparse
import concurrent.futures
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import zipfile
from html.parser import HTMLParser

IMAGE_EXTS = ('.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg')


def material_stem(name):
    if name.lower().endswith('.scroll.html'):
        return name[:-len('.scroll.html')]
    return os.path.splitext(name)[0]


def collect(vault, scope):
    root = os.path.join(vault, scope) if scope else vault
    out = []
    for dp, dns, fns in os.walk(root):
        dns[:] = [d for d in dns if d != 'temp' and not d.startswith('.')]
        for fn in fns:
            low = fn.lower()
            if low.endswith('.pdf') or low.endswith('.epub') or low.endswith('.scroll.html'):
                out.append(os.path.join(dp, fn))
    return sorted(out)


def cache_paths(mat):
    d = os.path.dirname(mat)
    base = os.path.basename(mat)
    stem = material_stem(base)
    cdir = os.path.join(d, 'temp', base)
    return cdir, os.path.join(cdir, stem + '.md'), os.path.join(cdir, 'images')


def convert_scroll(mat, md_path, images_dir):
    with zipfile.ZipFile(mat) as z:
        names = z.namelist()
        if 'article.md' not in names:
            raise RuntimeError('scrollcase zip 缺少 article.md')
        text = z.read('article.md').decode('utf-8', 'replace')
        img_count = 0
        for n in names:
            if n.endswith('/'):
                continue
            if os.path.splitext(n)[1].lower() in IMAGE_EXTS:
                os.makedirs(images_dir, exist_ok=True)
                with open(os.path.join(images_dir, os.path.basename(n)), 'wb') as f:
                    f.write(z.read(n))
                img_count += 1
    if not text.strip():
        raise RuntimeError('scrollcase article.md 为空')
    os.makedirs(os.path.dirname(md_path), exist_ok=True)
    with open(md_path, 'w', encoding='utf-8') as f:
        f.write(text if text.endswith('\n') else text + '\n')
    return {'images': img_count, 'chars': len(text)}


class _TextExtractor(HTMLParser):
    def __init__(self):
        super().__init__()
        self.parts = []
        self._skip = 0

    def handle_starttag(self, tag, attrs):
        if tag in ('script', 'style'):
            self._skip += 1
        elif tag in ('p', 'div', 'br', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'tr'):
            self.parts.append('\n')

    def handle_endtag(self, tag):
        if tag in ('script', 'style') and self._skip:
            self._skip -= 1
        elif tag in ('p', 'div', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'tr'):
            self.parts.append('\n')

    def handle_data(self, data):
        if not self._skip:
            self.parts.append(data)

    def text(self):
        return ''.join(self.parts)


def extract_zip_images(mat, images_dir):
    count = 0
    try:
        with zipfile.ZipFile(mat) as z:
            for name in z.namelist():
                if name.endswith('/'):
                    continue
                if os.path.splitext(name)[1].lower() in IMAGE_EXTS:
                    os.makedirs(images_dir, exist_ok=True)
                    target = os.path.join(images_dir, os.path.basename(name))
                    if os.path.exists(target):
                        continue
                    with open(target, 'wb') as f:
                        f.write(z.read(name))
                    count += 1
    except Exception:
        pass
    return count


def write_epub_fallback(epub, md_path):
    """markitdown 不可用时的 EPUB 兜底：按 spine 顺序抽取 XHTML 正文。"""
    with zipfile.ZipFile(epub) as z:
        names = z.namelist()
        docs = []
        for name in names:
            if name.endswith('/'):
                continue
            if os.path.splitext(name)[1].lower() in ('.xhtml', '.html', '.htm'):
                try:
                    parser = _TextExtractor()
                    parser.feed(z.read(name).decode('utf-8', 'replace'))
                    text = '\n'.join(line.strip() for line in parser.text().splitlines() if line.strip())
                    if text:
                        docs.append(text)
                except Exception:
                    continue
        if not docs:
            raise RuntimeError('EPUB 中没有可提取的 XHTML 正文')
        os.makedirs(os.path.dirname(md_path), exist_ok=True)
        with open(md_path, 'w', encoding='utf-8') as f:
            f.write('\n\n'.join(docs) + '\n')


def run_markitdown(mat, md_path, timeout=1200):
    os.makedirs(os.path.dirname(md_path), exist_ok=True)
    tmp = md_path + '.part'
    r = subprocess.run([sys.executable, '-m', 'markitdown', mat, '-o', tmp],
                       capture_output=True, text=True, timeout=timeout)
    if r.returncode != 0:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise RuntimeError('markitdown 失败 rc=%s: %s' % (r.returncode, (r.stderr or '').strip()[:300]))
    if not os.path.exists(tmp) or os.path.getsize(tmp) == 0:
        raise RuntimeError('markitdown 输出为空')
    os.replace(tmp, md_path)


def run_opendataloader(mat, md_path, timeout=1800):
    """可选高精度引擎：opendataloader-pdf（需要 Java 11+ 与 pip install opendataloader-pdf）。"""
    try:
        import opendataloader_pdf
    except Exception as exc:
        raise RuntimeError('opendataloader-pdf 未安装（pip install opendataloader-pdf，需要 Java 11+）: %s' % str(exc)[:180])
    with tempfile.TemporaryDirectory(prefix='odl-') as out_dir:
        try:
            opendataloader_pdf.convert(input_path=[mat], output_dir=out_dir, format='markdown')
        except Exception as exc:
            raise RuntimeError('opendataloader 转换失败: %s' % str(exc)[:300])
        candidates = []
        for dp, _dns, fns in os.walk(out_dir):
            for fn in fns:
                if fn.lower().endswith('.md'):
                    candidates.append(os.path.join(dp, fn))
        if not candidates:
            raise RuntimeError('opendataloader 未产出 markdown')
        candidates.sort(key=lambda item: os.path.getsize(item), reverse=True)
        os.makedirs(os.path.dirname(md_path), exist_ok=True)
        shutil.copyfile(candidates[0], md_path)
        if os.path.getsize(md_path) == 0:
            raise RuntimeError('opendataloader 输出为空')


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
        raise RuntimeError('仅 PDF 支持页面渲染；EPUB 等请先走 markitdown / 文本抽取')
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
    """只读探测材料结构，供 worker 自主决定本地转换还是渲染页面走多模态。"""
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
                    'recommended': 'worker' if needs_vision else 'local',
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
                    'needsVision': False, 'recommended': 'local',
                    'notes': ['含图片：可提取 images/ 后按需用多模态阅读'] if images else [],
                })
        else:
            result.update({'format': os.path.splitext(low)[1].lstrip('.') or 'unknown', 'needsVision': False, 'recommended': 'local'})
    except Exception as exc:
        result.update({'status': 'failed', 'error': str(exc)[:400]})
    return result


def write_pdf_fitz(pdf, md_path):
    import fitz
    doc = fitz.open(pdf)
    parts = []
    for pno in range(len(doc)):
        try:
            text = doc[pno].get_text('text') or ''
        except Exception:
            text = ''
        if text.strip():
            parts.append(text.strip())
    doc.close()
    if not parts:
        raise RuntimeError('fitz 也未能抽取到文本（可能是纯扫描件）')
    os.makedirs(os.path.dirname(md_path), exist_ok=True)
    with open(md_path, 'w', encoding='utf-8') as f:
        f.write('\n\n'.join(parts) + '\n')


def write_pdf_rapidocr(pdf, md_path):
    """扫描版 PDF 兜底：渲染页面后用本机 rapidocr 识别文字。"""
    import fitz
    from rapidocr_onnxruntime import RapidOCR
    doc = fitz.open(pdf)
    ocr = RapidOCR()
    parts = []
    try:
        for pno in range(len(doc)):
            pix = doc[pno].get_pixmap(dpi=120)
            res, _ = ocr(pix.tobytes('png'))
            lines = [x[1] for x in (res or []) if x and len(x) > 1 and str(x[1]).strip()]
            if lines:
                parts.append('\n'.join(lines))
    finally:
        doc.close()
    if not parts:
        raise RuntimeError('OCR 也未能识别出文本')
    os.makedirs(os.path.dirname(md_path), exist_ok=True)
    with open(md_path, 'w', encoding='utf-8') as f:
        f.write('\n\n'.join(parts) + '\n')


def extract_pdf_images(pdf, images_dir, max_images=200, min_px=64, min_bytes=4096):
    try:
        import fitz
    except Exception:
        return 0
    count = 0
    try:
        doc = fitz.open(pdf)
        seen = set()
        for pno in range(len(doc)):
            for img in doc[pno].get_images(full=True):
                xref = img[0]
                if xref in seen:
                    continue
                seen.add(xref)
                try:
                    info = doc.extract_image(xref)
                except Exception:
                    continue
                data = info.get('image') or b''
                w = info.get('width') or 0
                h = info.get('height') or 0
                if len(data) < min_bytes or w < min_px or h < min_px:
                    continue
                if count >= max_images:
                    doc.close()
                    return count
                os.makedirs(images_dir, exist_ok=True)
                ext = (info.get('ext') or 'png').lower()
                with open(os.path.join(images_dir, 'p%d-x%d.%s' % (pno + 1, xref, ext)), 'wb') as f:
                    f.write(data)
                count += 1
        doc.close()
    except Exception:
        pass
    return count


def convert_one(mat, vault, force=False, engine='auto'):
    cdir, md_path, images_dir = cache_paths(mat)
    if os.path.exists(md_path) and os.path.getsize(md_path) > 0 and not force and engine == 'auto':
        return {'file': mat, 'status': 'cached', 'md': md_path}
    t0 = time.time()
    try:
        if mat.lower().endswith('.scroll.html'):
            res = convert_scroll(mat, md_path, images_dir)
        else:
            os.makedirs(cdir, exist_ok=True)
            is_pdf = mat.lower().endswith('.pdf')
            if engine == 'auto':
                if is_pdf:
                    methods = ['opendataloader', 'markitdown', 'fitz', 'rapidocr']
                elif mat.lower().endswith('.epub'):
                    methods = ['markitdown', 'ziphtml']
                else:
                    methods = ['markitdown']
            else:
                chosen = {'pymupdf': 'fitz', 'fitz': 'fitz', 'ocr': 'rapidocr', 'rapidocr': 'rapidocr'}.get(engine, engine)
                methods = [chosen]
            errors = []
            ok = False
            method = methods[0] if methods else 'markitdown'
            for candidate in methods:
                try:
                    if candidate == 'opendataloader':
                        if not is_pdf:
                            raise RuntimeError('opendataloader 仅支持 PDF')
                        run_opendataloader(mat, md_path)
                    elif candidate == 'markitdown':
                        run_markitdown(mat, md_path)
                        if is_pdf and os.path.getsize(md_path) < 50:
                            raise RuntimeError('markitdown 输出过短')
                    elif candidate == 'fitz':
                        if not is_pdf:
                            raise RuntimeError('pymupdf 仅支持 PDF')
                        write_pdf_fitz(mat, md_path)
                    elif candidate == 'ziphtml':
                        if not mat.lower().endswith('.epub'):
                            raise RuntimeError('ziphtml 仅支持 EPUB')
                        write_epub_fallback(mat, md_path)
                    elif candidate in ('ocr', 'rapidocr'):
                        if not is_pdf:
                            raise RuntimeError('OCR 仅支持 PDF')
                        write_pdf_rapidocr(mat, md_path)
                        candidate = 'rapidocr'
                    else:
                        raise RuntimeError('未知转换引擎: %s' % candidate)
                    if not os.path.exists(md_path) or os.path.getsize(md_path) == 0:
                        raise RuntimeError('输出为空')
                    method = candidate
                    ok = True
                    break
                except Exception as method_err:
                    errors.append('%s: %s' % (candidate, str(method_err)[:240]))
                    try:
                        if os.path.exists(md_path) and os.path.getsize(md_path) == 0:
                            os.remove(md_path)
                    except OSError:
                        pass
            if not ok:
                msg = '; '.join(errors)
                if is_pdf:
                    msg += '；可改用 wiki_material action=render_pages 渲染页面，交给多模态模型 read_image 阅读后用 save_markdown 写入缓存'
                raise RuntimeError(msg)
            if is_pdf:
                image_count = extract_pdf_images(mat, images_dir)
            elif mat.lower().endswith('.epub'):
                image_count = extract_zip_images(mat, images_dir)
            else:
                image_count = 0
            res = {'images': image_count,
                   'chars': os.path.getsize(md_path), 'method': method}
        res.update({'file': mat, 'status': 'ok', 'md': md_path, 'sec': round(time.time() - t0, 1)})
        return res
    except Exception as e:
        return {'file': mat, 'status': 'failed', 'error': str(e)[:500], 'sec': round(time.time() - t0, 1)}


def main():
    try:
        sys.stdout.reconfigure(encoding='utf-8', errors='replace')
        sys.stderr.reconfigure(encoding='utf-8', errors='replace')
    except Exception:
        pass
    ap = argparse.ArgumentParser()
    ap.add_argument('--vault', required=True)
    ap.add_argument('--scope', default='')
    ap.add_argument('--file', action='append', default=[], help='只处理指定的单个材料文件（可重复）')
    ap.add_argument('--workers', type=int, default=4)
    ap.add_argument('--limit', type=int, default=0)
    ap.add_argument('--force', action='store_true')
    ap.add_argument('--json', action='store_true', help='以 RESULT <json> 行输出每个材料的结果')
    ap.add_argument('--engine', default='auto', choices=['auto', 'opendataloader', 'markitdown', 'pymupdf', 'fitz', 'ocr', 'rapidocr'],
                    help='转换引擎；auto 依次尝试 opendataloader → markitdown → pymupdf → rapidocr')
    ap.add_argument('--render-pages', action='store_true', help='把 PDF 页面渲染为 PNG 供多模态 Agent 阅读')
    ap.add_argument('--analyze', action='store_true', help='只读探测材料结构（页数/文本层/图片/建议策略）')
    ap.add_argument('--pages', default='', help='渲染页码，如 1-3,5；缺省全部（受 --max-pages 限制）')
    ap.add_argument('--dpi', type=int, default=120)
    ap.add_argument('--max-pages', type=int, default=60)
    args = ap.parse_args()
    mats = [os.path.abspath(f) for f in args.file] if args.file else collect(args.vault, args.scope)
    if args.limit:
        mats = mats[:args.limit]
    print('materials=%d workers=%d' % (len(mats), args.workers), flush=True)
    if args.analyze:
        for mat in mats:
            result = analyze_material(mat)
            if args.json:
                print('RESULT ' + json.dumps(result, ensure_ascii=False), flush=True)
            else:
                print('%s %s' % (result.get('status'), os.path.basename(mat)), flush=True)
        print('SUMMARY analyze=%d' % len(mats), flush=True)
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
        print('SUMMARY render-pages=%d' % len(mats), flush=True)
        return
    done = 0
    stats = {'cached': 0, 'ok': 0, 'failed': 0}
    fails = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, args.workers)) as ex:
        futs = {ex.submit(convert_one, m, args.vault, args.force, args.engine): m for m in mats}
        for fut in concurrent.futures.as_completed(futs):
            r = fut.result()
            done += 1
            stats[r['status']] = stats.get(r['status'], 0) + 1
            if r['status'] == 'failed':
                fails.append(r)
            if args.json:
                print('RESULT ' + json.dumps(r, ensure_ascii=False), flush=True)
            else:
                print('[%d/%d] %s %s %ss %s' % (done, len(mats), r['status'], os.path.basename(r['file']),
                                                 r.get('sec', ''), r.get('error', '')), flush=True)
    print('SUMMARY %s failed=%d' % (stats, len(fails)), flush=True)
    for r in fails[:60]:
        print('FAILED', r['file'], '|', r.get('error'), flush=True)


if __name__ == '__main__':
    main()
