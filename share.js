// 授業の画面共有ページ：先生の Zoom 用 PC で開いて画面共有する
// ノビボードで今開いている徹底基礎演習のページを大きく出す。先生が「解説へ」を押すと、解答つきのページに切りかわる
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth, signInAnonymously, connectAuthEmulator } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { getDatabase, connectDatabaseEmulator, ref, onValue, get, set } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js";
import { firebaseConfig } from "./firebase-config.js";
import { typeset, drawFig } from "./kai.js";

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

function msg(t) { $("#main").innerHTML = `<div id="msg"></div>`; $("#msg").textContent = t; st.shown = ""; setInk(null); }

// ---------- 2人の書き込み（紙の外の余白も）と消えるペンを、問題の画像に重ねて出す ----------
let inkKey = null, inkOff = null, inkVal = {};
function setInk(key) {
  if (key === inkKey) return;
  if (inkOff) inkOff();
  inkOff = null; inkKey = key; inkVal = {};
  if (key) inkOff = onValue(ref(db, `rooms/${room}/ink/${key}`), (sn) => { inkVal = sn.val() || {}; drawInk(); });
  drawInk();
}
function decodePts(p) {
  const out = [];
  for (const k of Object.keys(p || {}).sort()) for (const t of String(p[k]).split(";")) { const a = t.split(","); if (a.length >= 2) out.push([+a[0], +a[1]]); }
  return out;
}
function curvePath(c, pts, straight) {
  c.beginPath(); c.moveTo(pts[0][0], pts[0][1]);
  if (pts.length === 1) c.lineTo(pts[0][0] + 0.01, pts[0][1]);
  for (let i = 1; i < pts.length; i++) {
    if (!straight && i < pts.length - 1) c.quadraticCurveTo(pts[i][0], pts[i][1], (pts[i][0] + pts[i + 1][0]) / 2, (pts[i][1] + pts[i + 1][1]) / 2);
    else c.lineTo(pts[i][0], pts[i][1]);
  }
}
// 画面に重ねる絵の大きさと、紙の座標から画面への変換（紙の外の余白も描けるように main 全体に広げる）
function inkFrame(cvId) {
  const main = $("#main"), img = main.querySelector(":scope > img");
  let cv = main.querySelector("#" + cvId);
  if (!img || !img.complete || !img.clientWidth) { if (cv) cv.remove(); return null; }
  if (!cv) { cv = document.createElement("canvas"); cv.id = cvId; main.appendChild(cv); }
  const dpr = window.devicePixelRatio || 1, w = main.scrollWidth, h = main.scrollHeight;
  Object.assign(cv.style, { position: "absolute", left: "0px", top: "0px", width: w + "px", height: h + "px", pointerEvents: "none", zIndex: 1 });
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
  const c = cv.getContext("2d"), k = img.clientWidth / 1000; // 紙の座標は横 1000
  c.setTransform(1, 0, 0, 1, 0, 0); c.clearRect(0, 0, cv.width, cv.height);
  // 解説が右に出ているときは、解説の上には描かない
  const kai = main.querySelector("#kai");
  if (kai) { c.beginPath(); c.rect(0, 0, (kai.offsetLeft - 6) * dpr, cv.height); c.clip(); }
  c.setTransform(dpr * k, 0, 0, dpr * k, dpr * img.offsetLeft, dpr * img.offsetTop);
  return { c, k };
}
function drawInk() {
  const f = inkFrame("inkc"); if (!f) return;
  const { c } = f;
  c.lineCap = "round"; c.lineJoin = "round";
  const list = Object.values(inkVal).filter((v) => v && v.k);
  for (const pass of ["hl", "pen"]) for (const v of list) {
    if (v.k !== pass) continue;
    const pts = decodePts(v.p); if (!pts.length) continue;
    c.globalAlpha = v.k === "hl" ? 0.38 : 1;
    c.strokeStyle = c.fillStyle = v.c || "#1f2328";
    c.lineWidth = v.k === "hl" ? v.w : v.w * 0.9;
    if (pts.length === 1) { c.beginPath(); c.arc(pts[0][0], pts[0][1], c.lineWidth / 2, 0, Math.PI * 2); c.fill(); continue; }
    curvePath(c, pts, !!v.sh); c.stroke();
  }
  c.globalAlpha = 1;
}
// 消えるペン（先生・生徒の who/{id}/lz を読む。ペンを離して約1秒で消える）
const lasers = {};
let lzAnim = false;
function onLasers() {
  const now = performance.now();
  for (const [uid, m] of Object.entries(st.who)) {
    if (!m.lzn || (lasers[uid] && lasers[uid].n === m.lzn)) continue;
    const L = lasers[uid] || (lasers[uid] = { n: 0, strokes: [], last: 0, mode: "trail" });
    const first = L.n === 0; L.n = m.lzn;
    if (first) continue; // 開いたときに残っていた古い線は出さない
    const parts = String(m.lz || "").split("|");
    const bd = parts[0], mode = parts.length > 2 ? parts[1] : "trail", body = parts[parts.length - 1];
    if (bd !== inkKey || !body) continue;
    L.mode = mode;
    if (mode === "dot") L.strokes = [];
    if (body.startsWith("!") || !L.strokes.length) L.strokes.push([]);
    const cur = L.strokes[L.strokes.length - 1];
    for (const t of body.replace(/^!/, "").split(";")) { const a = t.split(","); if (a.length === 2) cur.push([+a[0], +a[1]]); }
    L.last = now;
  }
  if (!lzAnim) { lzAnim = true; requestAnimationFrame(drawLasers); }
}
function drawLasers() {
  const f = inkFrame("lzc");
  const now = performance.now();
  let alive = false;
  if (f) {
    const { c, k } = f;
    c.lineCap = "round"; c.lineJoin = "round";
    const px = 1 / k; // 画面の1px
    for (const L of Object.values(lasers)) {
      if (!L.strokes.length) continue;
      const age = now - L.last;
      if (age > 1000) { L.strokes = []; continue; }
      alive = true;
      c.globalAlpha = age < 650 ? 1 : 1 - (age - 650) / 350;
      if (L.mode !== "dot") for (const pts of L.strokes) {
        if (!pts.length) continue;
        curvePath(c, pts, false);
        c.shadowColor = "rgba(255,0,0,.9)"; c.shadowBlur = 14;
        c.strokeStyle = "rgba(255,30,30,.35)"; c.lineWidth = 9 * px; c.stroke();
        c.shadowBlur = 5; c.strokeStyle = "#ff1f1f"; c.lineWidth = 4 * px; c.stroke();
        c.shadowBlur = 0; c.strokeStyle = "rgba(255,225,225,.9)"; c.lineWidth = 1.2 * px; c.stroke();
      }
      const last = L.strokes[L.strokes.length - 1], p = last && last[last.length - 1];
      if (p && (L.mode === "dot" || age < 150)) {
        c.shadowColor = "rgba(255,0,0,.95)"; c.shadowBlur = 16;
        c.fillStyle = "#ff1f1f"; c.beginPath(); c.arc(p[0], p[1], 5.5 * px, 0, Math.PI * 2); c.fill();
        c.shadowBlur = 0; c.fillStyle = "rgba(255,240,240,.95)"; c.beginPath(); c.arc(p[0], p[1], 2.2 * px, 0, Math.PI * 2); c.fill();
      }
    }
    c.globalAlpha = 1;
  }
  if (alive) requestAnimationFrame(drawLasers); else lzAnim = false;
}
window.addEventListener("resize", drawInk);
// 解説を開く・閉じるなどで画像の大きさや位置が変わったら、書き込みを描き直す（ずれないように）
new ResizeObserver(() => drawInk()).observe($("#main"));
new MutationObserver(() => requestAnimationFrame(drawInk)).observe($("#main"), { childList: true });
$("#main").addEventListener("load", (e) => { if (e.target.tagName === "IMG") { new ResizeObserver(() => drawInk()).observe(e.target); drawInk(); } }, true);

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

let renderGen = 0;
async function render() {
  const gen = ++renderGen; // あとから呼ばれた render があれば、古いほうは途中でやめる（古いページが後から出ないように）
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
  if (gen !== renderGen) return;
  const n = meta.n || (meta.hs || []).length;
  if (!n) return msg("ページを読み込んでいます…");
  st.pg = Math.max(0, Math.min(n - 1, st.pg));
  $("#page").textContent = `${st.pg + 1} / ${n} ページ`;
  const kai = st.mode === "a" && b.kind === "tpl" ? await kaiOf(b.src) : null;
  if (gen !== renderGen) return;
  const keys = (kai && kai.pages[st.pg]) || [];
  const split = keys.length > 0;
  let imgPg = st.pg, kind = "img";
  if (split) imgPg = kai.qp ? kai.qp[st.pg] : st.pg; // 左は問題のページ
  // 先生が解答・解説のページを開いて書いているときは、そのページ（答えつき）と書き込みを左に出す
  if (split && imgPg !== st.pg) { imgPg = st.pg; if (meta.ans) kind = "ans"; }
  else if (!split && st.mode === "a" && b.kind === "tpl" && meta.ans) kind = "ans";
  const path = `${base}/${kind}/${imgPg}`;
  const keyStr = keys.join(",");
  if (keyStr !== st.keys) { st.keys = keyStr; st.ki = 0; }
  st.ki = Math.max(0, Math.min(keys.length - 1, st.ki));
  const shownKey = `${path}|${split ? keyStr + "#" + st.ki : ""}`;
  if (st.shown === shownKey) return;
  const url = await urlOf(path);
  if (gen !== renderGen) return;
  if (!url) return msg("このページの画像がありません");
  const main = $("#main");
  const imgChanged = !st.shown.startsWith(path + "|") || !!main.querySelector("#kai") !== split;
  st.shown = shownKey;
  main.classList.toggle("split", split);
  if (imgChanged) {
    main.innerHTML = "";
    const img = new Image(); img.src = url; img.alt = `${b.name} ${imgPg + 1}ページ`;
    main.appendChild(img);
    img.onload = drawInk;
    main.scrollTop = 0;
    if (split) { const k = document.createElement("section"); k.id = "kai"; main.appendChild(k); }
  }
  if (split) renderKai(kai, keys);
  setInk(`${b.id}_${(meta.pid && meta.pid[imgPg]) || "p" + imgPg}`); // 書き込みはページの ID ごと（登録し直してもずれない）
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

$("#prev").onclick = () => { st.follow = false; st.pg--; render(); };
$("#next").onclick = () => { st.follow = false; st.pg++; render(); };
$("#follow").onclick = () => { st.follow = !st.follow; render(); };
$("#ansBtn").onclick = () => set(ref(db, `rooms/${room}/share/mode`), st.mode === "a" ? "q" : "a");
$("#zoom").onclick = () => {
  const m = $("#main"), wide = m.classList.toggle("wide"); m.classList.toggle("fit", !wide);
  $("#zoom").textContent = wide ? "ページ全体" : "横いっぱい";
  requestAnimationFrame(drawInk);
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
  onValue(ref(db, `rooms/${room}/who`), (s) => { st.who = s.val() || {}; render(); onLasers(); });
  onValue(ref(db, `rooms/${room}/share/mode`), (s) => { st.mode = s.val() === "a" ? "a" : "q"; render(); });
}
main().catch((e) => { console.error(e); msg("つながりませんでした：" + (e.code || e.message)); });
