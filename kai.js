// 詳しい解説（kaisetsu/{1a|2b|3c}.json）を出すための共通の部品。授業の画面共有ページと、ノビボードの宿題の解説パネルで使う
// 数式は KaTeX、グラフは SVG で描く
export function loadKatex() {
  if (window.renderMathInElement || document.querySelector("#katexjs")) return;
  const css = document.createElement("link"); css.rel = "stylesheet"; css.href = "https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.css";
  document.head.appendChild(css);
  const js = document.createElement("script"); js.id = "katexjs"; js.src = "https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.js";
  js.onload = () => { const ar = document.createElement("script"); ar.src = "https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/contrib/auto-render.min.js"; document.head.appendChild(ar); };
  document.head.appendChild(js);
}
const kaiCache = new Map();
// 共通テスト型（k1〜）の答えと解説は、公開リポジトリに置かずデータベースの templates/{src}/kai（JSON の文字列）に入れてある
// fromDb を渡すのは、先生の画面と画面共有ページだけ（生徒の画面では読みこまない）
export const kaiInDb = (src) => /^k\d+$/.test(src);
export function loadKaisetsu(src, base = "", fromDb = null) {
  if (kaiInDb(src)) {
    if (!fromDb) return Promise.resolve(null);
    if (!kaiCache.has(src)) kaiCache.set(src, fromDb(`templates/${src}/kai`).then((v) => (v ? JSON.parse(v) : null)).catch(() => { kaiCache.delete(src); return null; }));
    return kaiCache.get(src);
  }
  if (!kaiCache.has(src)) kaiCache.set(src, fetch(`${base}kaisetsu/${src}.json`, { cache: "no-cache" }).then((r) => (r.ok ? r.json() : null)).catch(() => null));
  return kaiCache.get(src);
}
// 1問分の解説を container に入れる
export function renderItem(container, it) {
  container.innerHTML = "";
  if (!it) { container.innerHTML = `<div class="empty">この問題の解説はまだありません</div>`; return; }
  const h = document.createElement("h2"); h.textContent = it.t;
  if (it.s) { const sm = document.createElement("small"); sm.textContent = it.s; h.appendChild(sm); }
  container.appendChild(h);
  const c = document.createElement("div"); c.innerHTML = it.h; container.appendChild(c); // 自分たちで作った解説ファイルだけを入れる
  for (const f of container.querySelectorAll(".fig")) { try { drawFig(f, JSON.parse(f.dataset.fig)); } catch (e) { console.error(e); } }
  typeset(container);
}
export function typeset(el) {
  if (window.renderMathInElement) {
    splitLists(el);
    window.renderMathInElement(el, { delimiters: [{ left: "$$", right: "$$", display: true }, { left: "$", right: "$", display: false }], throwOnError: false });
    keepMath(el);
  } else setTimeout(() => typeset(el), 200); // KaTeX の読み込みを待つ
}

// 「$x=1,\ y=2$」のように値を並べた式は、コンマの所で折り返せるように分けておく（「y=」と「2」の間で折れない）
function splitLists(el) {
  const tw = document.createTreeWalker(el, NodeFilter.SHOW_TEXT), nodes = [];
  while (tw.nextNode()) if (tw.currentNode.data.includes("$")) nodes.push(tw.currentNode);
  for (const n of nodes) n.data = n.data.replace(/\$\$[\s\S]*?\$\$|\$([^$]+)\$/g, (all, m) => {
    if (m === undefined || /\\(begin|left|right)/.test(m)) return all;
    const out = []; let depth = 0, from = 0;
    for (let i = 0; i < m.length; i++) {
      if ("{([".includes(m[i])) depth++; else if ("})]".includes(m[i])) depth--;
      else if (m[i] === "," && !depth && m.startsWith("\\ ", i + 1)) { out.push(m.slice(from, i + 1)); from = i + 3; i += 2; }
      else if (m[i] === "," && !depth && m.startsWith("\\{", i + 1)) { out.push(m.slice(from, i + 1)); from = i + 1; }
    }
    out.push(m.slice(from));
    return out.map((x) => `$${x}$`).join(" ");
  });
}

// 文中の式を途中で折り返さず、直後の「、。）」や直前の「（」も式と同じ行にする。
// 画面より長い式だけは、はみ出さないように折り返しを許す
function keepMath(el) {
  for (const k of el.querySelectorAll(".katex")) {
    const w = k.parentElement;
    if (!w || w.closest(".katex-display") || w.classList.contains("mj")) continue;
    w.classList.add("mj");
    const t = w.nextSibling;
    if (t && t.nodeType === 3) {
      const m = t.data.match(/^[、。，．）」』,.:：]+/);
      if (m) { w.appendChild(document.createTextNode(m[0])); t.data = t.data.slice(m[0].length); }
    }
    const u = w.previousSibling;
    if (u && u.nodeType === 3) {
      const m = u.data.match(/[（「『(]+$/);
      if (m) { w.insertBefore(document.createTextNode(m[0]), w.firstChild); u.data = u.data.slice(0, -m[0].length); }
    }
  }
  requestAnimationFrame(() => {
    for (const w of el.querySelectorAll(".mj")) {
      const box = w.closest("p, div, h3, li") || el, cs = getComputedStyle(box);
      const max = box.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      // 「②」のすぐ後ろの長い式は、番号だけの行ができないように途中で折り返す
      const lead = w.previousSibling && w.previousSibling.nodeType === 3 && /^\s*[①-⑳]\s*$/.test(w.previousSibling.data) ? 22 : 0;
      if (w.getBoundingClientRect().width + lead > max) w.classList.add("mj-long");
    }
  });
}

// グラフ：{"x":[x0,x1],"y":[y0,y1],"f":["式"],"dom":[[a,b]],"dots":[[x,y]],"odots":[[x,y]],"labels":[[x,y,"文字"]],"vlines":[a],"hlines":[b]}
const NS = "http://www.w3.org/2000/svg";
const FIG_COLORS = ["#005aff", "#ff4b00", "#03af7a", "#990099"];
let figSeq = 0;
export function drawFig(el, g) {
  const [x0, x1] = g.x, [y0, y1] = g.y;
  const W = 440, H = Math.round(Math.max(220, Math.min(520, W * (y1 - y0) / (x1 - x0))));
  const pad = 22, sx = (x) => pad + (x - x0) / (x1 - x0) * (W - 2 * pad), sy = (y) => H - pad - (y - y0) / (y1 - y0) * (H - 2 * pad);
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  const add = (tag, at, txt) => { const e = document.createElementNS(NS, tag); for (const k in at) e.setAttribute(k, at[k]); if (txt != null) e.textContent = txt; svg.appendChild(e); return e; };
  const defs = add("defs", {});
  const uid = "f" + (++figSeq); // 図が2つ以上あっても切り取り範囲の名前が重ならないように
  defs.innerHTML = `<clipPath id="${uid}cp"><rect x="${pad}" y="${pad}" width="${W - 2 * pad}" height="${H - 2 * pad}"/></clipPath><marker id="${uid}ar" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0L10,5L0,10z" fill="#333"/></marker>`;
  // 目もり（1ずつ。広いときは間引く）
  const step = (r) => (r <= 12 ? 1 : r <= 30 ? 5 : 10);
  const stx = step(x1 - x0), sty = step(y1 - y0);
  for (let x = Math.ceil(x0 / stx) * stx; x <= x1; x += stx) if (x !== 0) {
    add("line", { x1: sx(x), y1: pad, x2: sx(x), y2: H - pad, stroke: "#eee" });
    if (y0 <= 0 && 0 <= y1) add("text", { x: sx(x), y: sy(0) + 15, "font-size": 11, "text-anchor": "middle", fill: "#777" }, x);
  }
  for (let y = Math.ceil(y0 / sty) * sty; y <= y1; y += sty) if (y !== 0) {
    add("line", { x1: pad, y1: sy(y), x2: W - pad, y2: sy(y), stroke: "#eee" });
    if (x0 <= 0 && 0 <= x1) add("text", { x: sx(0) - 5, y: sy(y) + 4, "font-size": 11, "text-anchor": "end", fill: "#777" }, y);
  }
  if (y0 <= 0 && 0 <= y1) add("line", { x1: pad - 8, y1: sy(0), x2: W - pad + 12, y2: sy(0), stroke: "#333", "stroke-width": 1.3, "marker-end": `url(#${uid}ar)` });
  if (x0 <= 0 && 0 <= x1) add("line", { x1: sx(0), y1: H - pad + 8, x2: sx(0), y2: pad - 12, stroke: "#333", "stroke-width": 1.3, "marker-end": `url(#${uid}ar)` });
  if (y0 <= 0 && 0 <= y1) add("text", { x: W - 6, y: sy(0) - 6, "font-size": 13, "text-anchor": "end", "font-style": "italic" }, "x");
  if (x0 <= 0 && 0 <= x1) { add("text", { x: sx(0) + 6, y: 14, "font-size": 13, "font-style": "italic" }, "y"); add("text", { x: sx(0) - 5, y: sy(0) + 15, "font-size": 12, "text-anchor": "end" }, "O"); }
  for (const v of g.vlines || []) add("line", { x1: sx(v), y1: pad, x2: sx(v), y2: H - pad, stroke: "#888", "stroke-dasharray": "5 4" });
  for (const v of g.hlines || []) add("line", { x1: pad, y1: sy(v), x2: W - pad, y2: sy(v), stroke: "#888", "stroke-dasharray": "5 4" });
  (g.f || []).forEach((expr, i) => {
    const fn = new Function("x", `with (Math) { return (${expr}); }`); // 解説ファイルの式（自分たちで書いたもの）
    const [a, b] = (g.dom && g.dom[i]) || [x0, x1];
    const N = 800, jump = (y1 - y0) * 0.2;
    let d = "", prev = null;
    for (let k = 0; k <= N; k++) {
      const x = a + (b - a) * k / N; let y;
      try { y = fn(x); } catch { y = NaN; }
      if (!isFinite(y) || y < y0 - (y1 - y0) || y > y1 + (y1 - y0)) { prev = null; continue; }
      d += (prev === null || Math.abs(y - prev) > jump ? "M" : "L") + sx(x).toFixed(1) + "," + sy(y).toFixed(1);
      prev = y;
    }
    add("path", { d, fill: "none", stroke: FIG_COLORS[i % FIG_COLORS.length], "stroke-width": 2.6, "clip-path": `url(#${uid}cp)`, "stroke-linejoin": "round" });
  });
  for (const [x, y] of g.dots || []) add("circle", { cx: sx(x), cy: sy(y), r: 4.5, fill: "#1f2328" });
  for (const [x, y] of g.odots || []) add("circle", { cx: sx(x), cy: sy(y), r: 4.5, fill: "#fff", stroke: "#1f2328", "stroke-width": 1.8 });
  for (const [x, y, t] of g.labels || []) add("text", { x: sx(x) + 6, y: sy(y) - 6, "font-size": 13, fill: "#1f2328" }, t);
  el.appendChild(svg);
}

