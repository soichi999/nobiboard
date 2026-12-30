#!/usr/bin/env python3
"""徹底基礎演習の詳しい解説（Markdown 風のテキスト）を、画面共有ページ用の JSON にまとめる。

使い方:
  python3 tools/kaisetsu.py 1a "/Users/m-sko/Desktop/勉強/徹底基礎演習（数学ⅠA）"
    → その教材フォルダの PDF からページごとの問題番号を読み取り、
      同じフォルダの 解説/*.md（A.md, B.md …）を読んで kaisetsu/1a.json を書く。

解説ファイルの書き方（1行ずつ見る）:
  # 問3 絶対値をふくむ方程式      … 問題の始まり（単元はファイル名 A.md の A）
  ## (1) $|x-2|=3x$               … 小問の見出し
  $$x-2=3x$$                       … 1行だけの数式（中央に大きく）
  答 $x=\\frac12$                  … 答え（赤い枠）
  ポイント 〜                      … まとめ（黄色い枠）
  注意 〜                          … まちがえやすい所
  !fig {"x":[-3,5],"y":[-1,9],"f":["Math.abs(x+1)+Math.abs(x-3)"]}  … グラフ
  それ以外の行                      … ふつうの文（$…$ は数式）

解説/ページ.json があれば、PDF から読み取らずに、そこに書いたページごとの問題番号を使う（表紙や単元の記号がない PDF のとき。なければ何も変わらない）
  例：{"pages": [["A18","A19"], ["B27"], ["B28"]], "with": {"1": [2], "2": [1]}}
  with は、宿題のときにいっしょに開けるページ（番号は0から。1つの長文が2ページにわたるとき）
"""
import html, json, re, subprocess, sys, unicodedata
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def norm(s):
    return unicodedata.normalize("NFKC", s)


def page_map(pdf):
    """ページごとに、そのページで扱う問題のキー（例 'C5'）の一覧と、その問題が載っているページ番号（0から）を返す。
    解答・解説だけのページは、直前の問題ページと同じ問題を出す（画面共有の左には問題ページを出す）。"""
    n = int(re.search(r"Pages:\s+(\d+)", subprocess.run(["pdfinfo", pdf], capture_output=True, text=True).stdout).group(1))
    pages, qp, last, lastp, unit = [], [], [], 0, None
    for i in range(1, n + 1):
        t = norm(subprocess.run(["pdftotext", "-f", str(i), "-l", str(i), "-layout", pdf, "-"], capture_output=True, text=True).stdout)
        lines = [l.strip() for l in t.splitlines() if l.strip()]
        m = re.match(r"^([A-Z])\s", lines[0]) if lines else None
        if i == 1:
            pages.append([]); qp.append(0); continue
        if m: unit = m.group(1)
        qs = re.findall(r"^\s*問\s*(\d+)\s*[.．]", t, flags=re.M)
        if qs and "解答・解説" not in t:
            last = [f"{unit}{int(q)}" for q in qs]; lastp = i - 1
        pages.append(list(last)); qp.append(lastp)
    return pages, qp


def inline(s):
    s = html.escape(s, quote=False)
    s = re.sub(r"\*\*(.+?)\*\*", r"<b>\1</b>", s)
    return s


def convert(unit, text):
    items, cur, out = {}, None, None
    def flush():
        if cur: items[cur["k"]]["h"] = "\n".join(out)
    for raw in text.splitlines():
        line = raw.rstrip()
        if not line.strip(): continue
        m = re.match(r"^#\s*問\s*(\d+)\s*(.*)$", line)
        if m:
            flush()
            k = f"{unit}{int(m.group(1))}"
            cur = {"k": k}; out = []
            items[k] = {"t": f"{unit} 問{int(m.group(1))}", "s": m.group(2).strip(), "h": ""}
            continue
        if cur is None: continue
        s = line.strip()
        if s.startswith("## "): out.append(f'<h3>{inline(s[3:])}</h3>')
        elif s.startswith("$$") and s.endswith("$$") and len(s) > 4: out.append(f'<div class="dm">{inline(s)}</div>')
        elif s.startswith("答 ") or s.startswith("答え "): out.append(f'<div class="ans"><span class="lb">答え</span>{inline(s.split(" ", 1)[1])}</div>')
        elif s.startswith("ポイント "): out.append(f'<div class="pt"><span class="lb">ポイント</span>{inline(s.split(" ", 1)[1])}</div>')
        elif s.startswith("注意 "): out.append(f'<div class="nt"><span class="lb">注意</span>{inline(s.split(" ", 1)[1])}</div>')
        elif s.startswith("!fig "):
            spec = json.loads(s[5:])
            out.append(f'<div class="fig" data-fig="{html.escape(json.dumps(spec, ensure_ascii=False))}"></div>')
        else: out.append(f"<p>{inline(s)}</p>")
    flush()
    return items


def main():
    src, folder = sys.argv[1], Path(sys.argv[2])
    pdfs = sorted(folder.glob("*.pdf"), key=lambda p: ("追加版" not in p.name, "（" not in p.name))
    pdf = str(sys.argv[3]) if len(sys.argv) > 3 else str(pdfs[0])
    pf = folder / "解説" / "ページ.json"
    pj = json.loads(pf.read_text()) if pf.exists() else {}
    pages, qp = (pj["pages"], list(range(len(pj["pages"])))) if "pages" in pj else page_map(pdf)
    items = {}
    for md in sorted((folder / "解説").glob("*.md")):
        items.update(convert(md.stem[0], md.read_text()))
    need = sorted({k for p in pages for k in p}, key=lambda k: (k[0], int(k[1:])))
    missing = [k for k in need if k not in items]
    data = {"src": src, "pdf": Path(pdf).name, "pages": pages, "qp": qp, "items": items}
    if "with" in pj: data["with"] = pj["with"]
    out = ROOT / "kaisetsu" / f"{src}.json"
    out.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")))
    print(f"{out}: {len(pages)}ページ・解説 {len(items)}問")
    if missing: print("まだ解説がない問題:", " ".join(missing))


if __name__ == "__main__":
    main()
