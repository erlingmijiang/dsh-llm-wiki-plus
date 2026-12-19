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
import subprocess
import sys
import time
import zipfile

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


def convert_one(mat, vault, force=False):
    cdir, md_path, images_dir = cache_paths(mat)
    if os.path.exists(md_path) and os.path.getsize(md_path) > 0 and not force:
        return {'file': mat, 'status': 'cached', 'md': md_path}
    t0 = time.time()
    try:
        if mat.lower().endswith('.scroll.html'):
            res = convert_scroll(mat, md_path, images_dir)
        else:
            os.makedirs(cdir, exist_ok=True)
            method = 'markitdown'
            if mat.lower().endswith('.pdf'):
                errors = []
                ok = False
                try:
                    run_markitdown(mat, md_path)
                    if os.path.getsize(md_path) >= 50:
                        ok = True
                    else:
                        errors.append('markitdown 输出过短')
                        try:
                            os.remove(md_path)
                        except OSError:
                            pass
                except Exception as primary_err:
                    errors.append('markitdown: ' + str(primary_err)[:200])
                if not ok:
                    try:
                        write_pdf_fitz(mat, md_path)
                        method = 'fitz'
                        ok = True
                    except Exception as fitz_err:
                        errors.append('fitz: ' + str(fitz_err)[:200])
                if not ok:
                    try:
                        write_pdf_rapidocr(mat, md_path)
                        method = 'rapidocr'
                        ok = True
                    except Exception as ocr_err:
                        errors.append('ocr: ' + str(ocr_err)[:200])
                if not ok:
                    raise RuntimeError('; '.join(errors))
                res = {'images': extract_pdf_images(mat, images_dir), 'chars': os.path.getsize(md_path), 'method': method}
            else:
                run_markitdown(mat, md_path)
                res = {'images': 0, 'chars': os.path.getsize(md_path), 'method': method}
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
    args = ap.parse_args()
    mats = [os.path.abspath(f) for f in args.file] if args.file else collect(args.vault, args.scope)
    if args.limit:
        mats = mats[:args.limit]
    print('materials=%d workers=%d' % (len(mats), args.workers), flush=True)
    done = 0
    stats = {'cached': 0, 'ok': 0, 'failed': 0}
    fails = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, args.workers)) as ex:
        futs = {ex.submit(convert_one, m, args.vault, args.force): m for m in mats}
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
