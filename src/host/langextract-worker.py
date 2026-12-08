"""LangExtract JSON stdin/stdout worker。只处理内存文本，不读写 vault 或凭据。"""

import json
import sys
from importlib.metadata import version

from langextract import data
from langextract.core.tokenizer import UnicodeTokenizer
from langextract.resolver import WordAligner


EXPECTED_VERSION = "1.7.2"
TOKENIZER = UnicodeTokenizer()


def result(item, status, **extra):
    return {
        "claim_index": item["claim_index"],
        "evidence_index": item["evidence_index"],
        "status": status,
        **extra,
    }


def valid_ranges(text, item):
    ranges = []
    for value in item.get("ranges", []):
        start = value.get("start")
        end = value.get("end")
        if (
            isinstance(start, int)
            and isinstance(end, int)
            and 0 <= start < end <= len(text)
        ):
            ranges.append((start, end))
    return ranges


def exact_candidates(text, quote, ranges):
    # 先独立枚举精确命中，避免 WordAligner 的单调 DP 为重复 quote 选一个位置，
    # 从而把本应 ambiguous 的证据误报成 exact。重叠 chunk 的同一区间会去重。
    found = {}
    for range_start, range_end in ranges:
        cursor = range_start
        while cursor <= range_end - len(quote):
            hit = text.find(quote, cursor, range_end)
            if hit < 0:
                break
            found[(hit, hit + len(quote))] = {
                "start": hit,
                "end": hit + len(quote),
            }
            cursor = hit + 1
    return found


def fuzzy_candidates(text, quote, ranges):
    found = {}
    for range_start, range_end in ranges:
        extraction = data.Extraction(
            extraction_class="evidence",
            extraction_text=quote,
        )
        groups = WordAligner().align_extractions(
            [[extraction]],
            text[range_start:range_end],
            token_offset=0,
            char_offset=range_start,
            enable_fuzzy_alignment=True,
            accept_match_lesser=False,
            tokenizer_impl=TOKENIZER,
        )
        aligned = groups[0][0]
        interval = aligned.char_interval
        if (
            aligned.alignment_status is data.AlignmentStatus.MATCH_FUZZY
            and interval is not None
            and interval.start_pos is not None
            and interval.end_pos is not None
        ):
            found[(interval.start_pos, interval.end_pos)] = {
                "start": interval.start_pos,
                "end": interval.end_pos,
            }
    return found


def align_item(text, item):
    quote = item.get("quote", "")
    if not isinstance(quote, str) or not quote.strip():
        return result(item, "failed", reason="empty_quote")
    ranges = valid_ranges(text, item)
    if not ranges:
        return result(item, "failed", reason="empty_source_range")

    exact = exact_candidates(text, quote, ranges)
    if len(exact) == 1:
        start, end = next(iter(exact))
        return result(item, "exact", start=start, end=end)
    if len(exact) > 1:
        candidates = list(exact.values())[:5]
        return result(
            item,
            "ambiguous",
            reason="multiple_exact_matches",
            candidates=candidates,
        )

    fuzzy = fuzzy_candidates(text, quote, ranges)
    if len(fuzzy) == 1:
        start, end = next(iter(fuzzy))
        return result(item, "fuzzy", start=start, end=end)
    if len(fuzzy) > 1:
        candidates = list(fuzzy.values())[:5]
        return result(
            item,
            "ambiguous",
            reason="multiple_fuzzy_matches",
            candidates=candidates,
        )
    return result(item, "failed", reason="no_grounded_match")


def main():
    if version("langextract") != EXPECTED_VERSION:
        raise RuntimeError("langextract==1.7.2 is required")
    request = json.load(sys.stdin)
    text = request.get("text", "")
    items = request.get("items", [])
    if not isinstance(text, str) or not isinstance(items, list):
        raise ValueError("Expected text:string and items:list")
    response = {"results": [align_item(text, item) for item in items]}
    json.dump(response, sys.stdout, ensure_ascii=False, separators=(",", ":"))
    sys.stdout.write("\n")


if __name__ == "__main__":
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8", newline="\n")
    sys.stderr.reconfigure(encoding="utf-8")
    try:
        main()
    except Exception as error:
        # stdout 始终保持 JSON 协议；启动依赖、输入或算法错误走 stderr + 非零退出。
        sys.stderr.write(f"{type(error).__name__}: {error}\n")
        raise SystemExit(2) from error
