#!/usr/bin/env python3
"""读取 Scrollcase 自包含 .scroll.html 数据包（不转码）。

.scroll.html 的 HTML 前缀是阅读器，尾部 ZIP 已带 manifest.json 与 article.md；
直接返回包内原文与 manifest 元数据即可，无需把 HTML 转成 Markdown。

用法：
  python read-scroll-source.py --file <绝对路径.scroll.html>
"""
import argparse
import json
import sys
import time
import zipfile


def main():
    try:
        sys.stdout.reconfigure(encoding='utf-8', errors='replace')
        sys.stderr.reconfigure(encoding='utf-8', errors='replace')
    except Exception:
        pass
    parser = argparse.ArgumentParser()
    parser.add_argument('--file', required=True)
    args = parser.parse_args()
    t0 = time.time()
    try:
        with zipfile.ZipFile(args.file) as archive:
            names = set(archive.namelist())
            manifest = json.loads(archive.read('manifest.json').decode('utf-8')) if 'manifest.json' in names else {}
            if 'article.md' in names:
                article = archive.read('article.md').decode('utf-8-sig')
            else:
                raise RuntimeError('scrollcase 内缺少 article.md')
            entry_count = len(names)
        result = {
            'status': 'ok',
            'file': args.file,
            'article': article,
            'articleChars': len(article),
            'title': manifest.get('title'),
            'sourceUrl': (manifest.get('source') or {}).get('url'),
            'language': manifest.get('language'),
            'reading': manifest.get('reading'),
            'sections': manifest.get('sections') or [],
            'figures': [
                {
                    'id': item.get('id'),
                    'title': item.get('title'),
                    'mode': item.get('mode'),
                    'poster': item.get('poster'),
                    'source': item.get('source'),
                }
                for item in (manifest.get('figures') or [])
            ],
            'media': manifest.get('media') or [],
            'translations': manifest.get('translations') or {},
            'payloadEntries': entry_count,
            'sec': round(time.time() - t0, 2),
        }
    except Exception as exc:
        result = {'status': 'failed', 'error': str(exc)[:500], 'sec': round(time.time() - t0, 2)}
    print('RESULT ' + json.dumps(result, ensure_ascii=False), flush=True)


if __name__ == '__main__':
    main()
