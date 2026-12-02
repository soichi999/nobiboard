// 授業の画面共有ページ：先生の Zoom 用 PC で開いて画面共有する
// ノビボードで今開いている徹底基礎演習のページを大きく出す。先生が「解説へ」を押すと、解答つきのページに切りかわる
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth, signInAnonymously, connectAuthEmulator } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { getDatabase, connectDatabaseEmulator, ref, onValue, get, set } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js";
import { firebaseConfig } from "./firebase-config.js";

const params = new URLSearchParams(location.search);
const hashParams = new URLSearchParams(location.hash.slice(1));
const qp = (k) => hashParams.get(k) ?? params.get(k);
const EMU = params.has("emu");
const room = qp("s") || "";
const $ = (s) => document.querySelector(s);

let app, db, auth;
if (EMU) {
  const host = location.hostname || "127.0.0.1";
  app = initializeApp({ apiKey: "demo-key", projectId: "demo-nobiboard", databaseURL: "https://demo-nobiboard-default-rtdb.firebaseio.com" });
  db = getDatabase(app); connectDatabaseEmulator(db, host, 9000);
  auth = getAuth(app); connectAuthEmulator(auth, `http://${host}:9099`, { disableWarnings: true });
} else {
  app = initializeApp(firebaseConfig); db = getDatabase(app); auth = getAuth(app);
}

const st = { boards: {}, who: {}, mode: "q", follow: true, bd: null, pg: 0, meta: new Map(), urls: new Map(), shown: "", keys: "", ki: 0 };

function msg(t) { $("#main").innerHTML = `<div id="msg"></div>`; $("#msg").textContent = t; st.shown = ""; }

// 先生（いなければ生徒）が今見ているボードとページ
function leader() {
  const list = Object.values(st.who);
  return list.find((m) => m.r === "teacher" && m.bd) || list.find((m) => m.bd) || null;
}
async function metaOf(base) {
  if (!st.meta.has(base)) st.meta.set(base, get(ref(db, base + "/meta")).then((s) => s.val() || { n: 0, hs: [] }));
  return st.meta.get(base);
}
async function urlOf(path) {
  if (!st.urls.has(path)) st.urls.set(path, get(ref(db, path)).then((s) => s.val()));
  return st.urls.get(path);
}

// 詳しい解説（kaisetsu/{1a|2b|3c}.json）。ないときは前と同じく解答つきのページ画像を出す
const kaiCache = new Map();
function kaiOf(src) {
  if (!kaiCache.has(src)) kaiCache.set(src, fetch(`kaisetsu/${src}.json`, { cache: "no-cache" }).then((r) => (r.ok ? r.json() : null)).catch(() => null));
  return kaiCache.get(src);
}

async function render() {
  if (st.follow) {
    const L = leader();
    if (L) { st.bd = L.bd; if (typeof L.pg === "number" && L.pg >= 0) st.pg = L.pg; }
  }
  const b = st.boards[st.bd];
  $("#mode").textContent = st.mode === "a" ? "解答・解説" : "問題";
  $("#mode").classList.toggle("ans", st.mode === "a");
  $("#ansBtn").classList.toggle("on", st.mode === "a");
  $("#ansBtn").textContent = st.mode === "a" ? "問題に戻す" : "解説へ";
  $("#follow").classList.toggle("on", st.follow);
  if (!b) { $("#title").textContent = "ノビボード"; $("#page").textContent = ""; return msg(Object.keys(st.who).length ? "ボードを開くと、ここに問題が出ます" : "先生か生徒がノビボードを開くと、ここに問題が出ます"); }
  $("#title").textContent = b.name || "ボード";
  if (b.kind === "free") { $("#page").textContent = ""; return msg("いまはフリーボードです。\n徹底基礎演習のボードを開くと、ここに問題が出ます。"); }
  const base = b.kind === "tpl" ? `templates/${b.src}` : `rooms/${room}/pdf/${b.id}`;
  const meta = await metaOf(base);
  const n = meta.n || (meta.hs || []).length;
  if (!n) return msg("ページを読み込んでいます…");
  st.pg = Math.max(0, Math.min(n - 1, st.pg));
  $("#page").textContent = `${st.pg + 1} / ${n} ページ`;
  const kai = st.mode === "a" && b.kind === "tpl" ? await kaiOf(b.src) : null;
  const keys = (kai && kai.pages[st.pg]) || [];
  const split = keys.length > 0;
  let imgPg = st.pg, kind = "img";
  if (split) imgPg = kai.qp ? kai.qp[st.pg] : st.pg; // 左は問題のページ（解答・解説のページを開いていても）
  else if (st.mode === "a" && b.kind === "tpl" && meta.ans) kind = "ans";
  const path = `${base}/${kind}/${imgPg}`;
  const keyStr = keys.join(",");
  if (keyStr !== st.keys) { st.keys = keyStr; st.ki = 0; }
  st.ki = Math.max(0, Math.min(keys.length - 1, st.ki));
  const shownKey = `${path}|${split ? keyStr + "#" + st.ki : ""}`;
  if (st.shown === shownKey) return;
  const url = await urlOf(path);
  if (!url) return msg("このページの画像がありません");
  const main = $("#main");
  const imgChanged = !st.shown.startsWith(path + "|") || !!main.querySelector("#kai") !== split;
  st.shown = shownKey;
  main.classList.toggle("split", split);
  if (imgChanged) {
    main.innerHTML = "";
    const img = new Image(); img.src = url; img.alt = `${b.name} ${imgPg + 1}ページ`;
    main.appendChild(img);
    main.scrollTop = 0;
    if (split) { const k = document.createElement("section"); k.id = "kai"; main.appendChild(k); }
  }
  if (split) renderKai(kai, keys);
  // となりのページを先に読んでおく
  for (const d of [1, -1]) if (st.pg + d >= 0 && st.pg + d < n) urlOf(`${base}/${kind}/${st.pg + d}`);
  if (b.kind === "tpl" && meta.ans && !split) urlOf(`${base}/${kind === "ans" ? "img" : "ans"}/${st.pg}`);
}

// 右側：そのページの問題ごとのタブと解説
function renderKai(kai, keys) {
  const box = $("#kai");
  const it = kai.items[keys[st.ki]];
  box.innerHTML = "";
  const tabs = document.createElement("div"); tabs.className = "tabs";
  keys.forEach((k, i) => {
    const t = document.createElement("button");
    t.textContent = (kai.items[k] ? kai.items[k].t : k).replace(/^[A-Z]\s*/, "");
    t.className = i === st.ki ? "on" : "";
    t.title = "解説を切りかえる（↑ ↓ キー）";
    t.onclick = () => { st.ki = i; render(); };
    tabs.appendChild(t);
  });
  const sp = document.createElement("div"); sp.className = "sp"; tabs.appendChild(sp);
  for (const [txt, d] of [["▲ 前の問題", -1], ["次の問題 ▼", 1]]) {
    const nb = document.createElement("button"); nb.className = "nav"; nb.textContent = txt;
    nb.disabled = st.ki + d < 0 || st.ki + d >= keys.length;
    nb.onclick = () => { st.ki += d; render(); };
    tabs.appendChild(nb);
  }
  const body = document.createElement("div"); body.className = "body";
  if (it) {
    const h = document.createElement("h2"); h.textContent = it.t;
    if (it.s) { const sm = document.createElement("small"); sm.textContent = it.s; h.appendChild(sm); }
    body.appendChild(h);
    const c = document.createElement("div"); c.innerHTML = it.h; body.appendChild(c); // 自分たちで作った解説ファイル（kaisetsu/*.json）だけを入れる
  } else {
    body.innerHTML = `<div class="empty">この問題の解説はまだありません</div>`;
  }
  box.append(tabs, body);
  for (const f of body.querySelectorAll(".fig")) { try { drawFig(f, JSON.parse(f.dataset.fig)); } catch (e) { console.error(e); } }
  typeset(body);
}

function typeset(el) {
  if (window.renderMathInElement) {
    window.renderMathInElement(el, { delimiters: [{ left: "$$", right: "$$", display: true }, { left: "$", right: "$", display: false }], throwOnError: false });
  } else setTimeout(() => typeset(el), 200); // KaTeX の読み込みを待つ
}

// グラフ：{"x":[x0,x1],"y":[y0,y1],"f":["式"],"dom":[[a,b]],"dots":[[x,y]],"odots":[[x,y]],"labels":[[x,y,"文字"]],"vlines":[a],"hlines":[b]}
const NS = "http://www.w3.org/2000/svg";
const FIG_COLORS = ["#005aff", "#ff4b00", "#03af7a", "#990099"];
function drawFig(el, g) {
  const [x0, x1] = g.x, [y0, y1] = g.y;
  const W = 440, H = Math.round(Math.max(220, Math.min(520, W * (y1 - y0) / (x1 - x0))));
  const pad = 22, sx = (x) => pad + (x - x0) / (x1 - x0) * (W - 2 * pad), sy = (y) => H - pad - (y - y0) / (y1 - y0) * (H - 2 * pad);
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  const add = (tag, at, txt) => { const e = document.createElementNS(NS, tag); for (const k in at) e.setAttribute(k, at[k]); if (txt != null) e.textContent = txt; svg.appendChild(e); return e; };
  const defs = add("defs", {});
  defs.innerHTML = `<clipPath id="cp"><rect x="${pad}" y="${pad}" width="${W - 2 * pad}" height="${H - 2 * pad}"/></clipPath><marker id="ar" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0L10,5L0,10z" fill="#333"/></marker>`;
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
  if (y0 <= 0 && 0 <= y1) add("line", { x1: pad - 8, y1: sy(0), x2: W - pad + 12, y2: sy(0), stroke: "#333", "stroke-width": 1.3, "marker-end": "url(#ar)" });
  if (x0 <= 0 && 0 <= x1) add("line", { x1: sx(0), y1: H - pad + 8, x2: sx(0), y2: pad - 12, stroke: "#333", "stroke-width": 1.3, "marker-end": "url(#ar)" });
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
    add("path", { d, fill: "none", stroke: FIG_COLORS[i % FIG_COLORS.length], "stroke-width": 2.6, "clip-path": "url(#cp)", "stroke-linejoin": "round" });
  });
  for (const [x, y] of g.dots || []) add("circle", { cx: sx(x), cy: sy(y), r: 4.5, fill: "#1f2328" });
  for (const [x, y] of g.odots || []) add("circle", { cx: sx(x), cy: sy(y), r: 4.5, fill: "#fff", stroke: "#1f2328", "stroke-width": 1.8 });
  for (const [x, y, t] of g.labels || []) add("text", { x: sx(x) + 6, y: sy(y) - 6, "font-size": 13, fill: "#1f2328" }, t);
  el.appendChild(svg);
}

$("#prev").onclick = () => { st.follow = false; st.pg--; render(); };
$("#next").onclick = () => { st.follow = false; st.pg++; render(); };
$("#follow").onclick = () => { st.follow = !st.follow; render(); };
$("#ansBtn").onclick = () => set(ref(db, `rooms/${room}/share/mode`), st.mode === "a" ? "q" : "a");
$("#zoom").onclick = () => {
  const m = $("#main"), wide = m.classList.toggle("wide"); m.classList.toggle("fit", !wide);
  $("#zoom").textContent = wide ? "ページ全体" : "横いっぱい";
};
document.addEventListener("keydown", (e) => {
  if (e.key === "ArrowRight" || e.key === "PageDown") $("#next").click();
  if (e.key === "ArrowLeft" || e.key === "PageUp") $("#prev").click();
  if (e.key === " ") { e.preventDefault(); $("#ansBtn").click(); }
  // 解説のとき：↑ ↓ と数字キーで問題を切りかえる
  if ($("#kai")) {
    const n = st.keys ? st.keys.split(",").length : 0;
    let i = st.ki;
    if (e.key === "ArrowDown") i++;
    else if (e.key === "ArrowUp") i--;
    else if (/^[1-9]$/.test(e.key)) i = Number(e.key) - 1;
    else return;
    e.preventDefault();
    if (i >= 0 && i < n && i !== st.ki) { st.ki = i; render(); }
  }
});

async function main() {
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(room)) return msg("リンクに生徒の情報（?s=…）がありません。\nノビノートかノビボードのメニューから開いてください。");
  await signInAnonymously(auth);
  onValue(ref(db, ".info/connected"), (s) => $("#dot").classList.toggle("ok", !!s.val()));
  onValue(ref(db, `rooms/${room}/boards`), (s) => {
    st.boards = {}; for (const [id, b] of Object.entries(s.val() || {})) st.boards[id] = { id, ...b };
    render();
  });
  onValue(ref(db, `rooms/${room}/who`), (s) => { st.who = s.val() || {}; render(); });
  onValue(ref(db, `rooms/${room}/share/mode`), (s) => { st.mode = s.val() === "a" ? "a" : "q"; render(); });
}
main().catch((e) => { console.error(e); msg("つながりませんでした：" + (e.code || e.message)); });
