// ノビボード：先生と生徒の2台で同じ紙に書き込むリアルタイムのホワイトボード
// 同期は Firebase Realtime Database。1画を細かいかたまり（チャンク）に分けて、書いている途中から送る。
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth, signInAnonymously, connectAuthEmulator } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getDatabase, connectDatabaseEmulator, ref, push, set, update, onValue, onChildAdded,
  onChildChanged, onChildRemoved, onDisconnect, serverTimestamp, goOnline, goOffline,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js";
import { getStroke } from "./vendor/perfect-freehand.mjs";
import { firebaseConfig } from "./firebase-config.js";

// ---------- 定数 ----------
const W = 1000;            // ページの幅（ページ座標）。A4 縦 = 1000 x 1414
const A4H = 1414;
const params = new URLSearchParams(location.search);
const EMU = params.has("emu");      // ローカルの Firebase エミュレーターにつなぐ（試験用）
const DEBUG = params.has("debug");
// 色覚の違いがあっても見分けやすい配色（カラーユニバーサルデザイン推奨配色をもとに）
const COLORS = {
  pen: [["#1f2328", "黒"], ["#ff4b00", "赤"], ["#005aff", "青"], ["#03af7a", "緑"], ["#990099", "紫"]],
  hl: [["#ffe14d", "黄"], ["#8ec8ff", "水色"], ["#ffa6d5", "ピンク"], ["#9be7a7", "緑"], ["#ffc266", "オレンジ"]],
};
const WIDTHS = { pen: [1.8, 3.2, 6], hl: [16, 26, 40], eraser: [10, 24, 48] };
const HL_ALPHA = 0.38;
const FLUSH_MS = 14;       // 書いている途中の点を送る間隔（ほぼ毎フレーム）
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

const $ = (s) => document.querySelector(s);
const store = {
  get(k, d) { try { const v = localStorage.getItem("nb_" + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem("nb_" + k, JSON.stringify(v)); } catch {} },
};

// ---------- 状態 ----------
const S = {
  uid: null, name: store.get("name", ""), role: store.get("role", "student"), bid: null,
  tool: "pen",
  color: { pen: store.get("penColor", null), hl: store.get("hlColor", COLORS.hl[0][0]) },
  widthIdx: { pen: 1, hl: 1, eraser: 1 },
  pages: [], pid: null, strokes: new Map(),
  view: { s: 1, x: 0, y: 0 }, fitted: false,
  undo: [], redo: [],
  drawing: null, sel: null, lasso: null, erase: null, move: null,
  penSeen: false, eraseMode: store.get("eraseMode", "part"), fingerMode: store.get("finger", "auto"), follow: store.get("follow", "on"),
  members: {}, lastPg: {}, followBlockUntil: 0, pendingPg: null,
  imgs: new Map(), lasers: {}, myLaser: null, cursors: {}, myCursor: null, cursorAt: 0, cursorN: 0, connected: false, everConnected: false,
};
// ノビノートから開いたとき：?role=teacher / student で役割を決める
const urlRole = params.get("role");
if (urlRole === "teacher" || urlRole === "student") S.role = urlRole;
if (!S.color.pen) S.color.pen = S.role === "teacher" ? COLORS.pen[1][0] : COLORS.pen[0][0];

let app, db, auth;
let unsubs = [];        // ボード全体の購読
let pageUnsubs = [];    // 今のページの購読
let dirtyBase = true, dirtyLive = true;
const dbg = { sent: [], recv: [] };
if (DEBUG) window.__nb = { S, dbg };

// ---------- Firebase ----------
function initFirebase() {
  if (EMU) {
    const host = location.hostname || "127.0.0.1";
    app = initializeApp({ apiKey: "demo-key", projectId: "demo-nobiboard", databaseURL: "https://demo-nobiboard-default-rtdb.firebaseio.com" });
    db = getDatabase(app);
    connectDatabaseEmulator(db, host, 9000);
    auth = getAuth(app);
    connectAuthEmulator(auth, `http://${host}:9099`, { disableWarnings: true });
  } else {
    app = initializeApp(firebaseConfig);
    db = getDatabase(app);
    auth = getAuth(app);
  }
}
const bpath = (p) => `boards/${S.bid}/${p}`;
const bref = (p) => ref(db, bpath(p));
const inkPath = (pid, id) => `ink/${pid}` + (id ? `/${id}` : "");

// ---------- 点の詰め方 ----------
const r1 = (v) => Math.round(v * 10) / 10;
const r2 = (v) => Math.round(v * 100) / 100;
function encode(pts) { return pts.map((p) => `${r1(p[0])},${r1(p[1])},${r2(p[2])}`).join(";"); }
function decode(str) {
  if (!str) return [];
  return str.split(";").map((t) => { const a = t.split(","); return [+a[0], +a[1], +a[2]]; });
}
const chunkKey = (n) => "a" + String(n).padStart(5, "0");

function toData(s, pts = s.pts, v = s.v) {
  return { u: s.u, k: s.k, c: s.c, w: s.w, pr: s.pr ? 1 : 0, v, d: true, p: { [chunkKey(0)]: encode(pts) } };
}

// ---------- 受信（相手と自分の書き込み） ----------
function onInk(snap) {
  const id = snap.key, v = snap.val();
  if (!v || !v.k) return;
  let s = S.strokes.get(id);
  const ver = v.v || 0;
  if (s && s.local && s.v === ver) return; // 自分が書いた線のこだま
  if (!s || s.v !== ver) {
    const fresh = { id, u: v.u, k: v.k, c: v.c, w: v.w, pr: !!v.pr, v: ver, d: false, pts: [], keys: 0 };
    if (s) { S.strokes.set(id, fresh); } else { S.strokes.set(id, fresh); }
    s = fresh;
  }
  s.c = v.c; s.w = v.w;
  const keys = v.p ? Object.keys(v.p).sort() : [];
  for (let i = s.keys; i < keys.length; i++) {
    const add = decode(v.p[keys[i]]);
    for (const p of add) s.pts.push(p);
  }
  s.keys = keys.length;
  const was = s.d;
  // 書き手がもういない書きかけの線（途中で閉じた等）は書き終わり扱い
  s.d = !!v.d || (S.membersLoaded && !S.members[v.u]);
  s.path = null; s.bb = null;
  if (DEBUG) dbg.recv.push({ id, n: s.pts.length, d: s.d, t: Date.now() });
  if (s.d || was) dirtyBase = true;
  dirtyLive = true;
}
function onInkRemoved(snap) {
  if (S.strokes.delete(snap.key)) {
    if (S.sel) { S.sel.ids.delete(snap.key); if (!S.sel.ids.size) clearSel(); }
    dirtyBase = dirtyLive = true;
  }
}

// ---------- ボードへの参加 ----------
function genCode() {
  const a = new Uint32Array(8); crypto.getRandomValues(a);
  return Array.from(a, (n) => CODE_CHARS[n % CODE_CHARS.length]).join("");
}

async function enterBoard(bid, create) {
  S.bid = bid;
  if (location.hash.slice(1) !== bid) history.replaceState(null, "", location.pathname + location.search + "#" + bid);
  $("#codeLabel").textContent = bid;
  if (create) {
    const pid = push(bref("pages")).key;
    await set(bref(`pages/${pid}`), { o: 1, bg: "grid", h: A4H });
    await set(bref("info"), { at: serverTimestamp() });
  }
  let firstPages = true;
  unsubs.push(onValue(bref("pages"), (snap) => {
    const v = snap.val() || {};
    S.pages = Object.entries(v).map(([id, p]) => ({ id, o: p.o || 0, bg: p.bg || "grid", h: p.h || A4H }))
      .sort((a, b) => a.o - b.o || (a.id < b.id ? -1 : 1));
    if (!S.pages.length) {
      if (firstPages) { const pid = push(bref("pages")).key; set(bref(`pages/${pid}`), { o: 1, bg: "grid", h: A4H }); }
      firstPages = false;
      return;
    }
    firstPages = false;
    const want = S.pendingPg && S.pages.find((p) => p.id === S.pendingPg) ? S.pendingPg : null;
    if (want) { S.pendingPg = null; gotoPage(want, { remote: true }); }
    else if (!S.pid || !S.pages.find((p) => p.id === S.pid)) {
      const idx = S.pid ? Math.max(0, S.lastIdx - 1) : 0;
      S.pid = null; gotoPage(S.pages[Math.min(idx, S.pages.length - 1)].id, { remote: true });
    }
    dirtyBase = true; updatePager(); syncMenu();
  }));
  unsubs.push(onValue(bref("who"), (snap) => { S.members = snap.val() || {}; onMembers(); }));
  setPresence();
  $("#join").hidden = true;
}

function leaveBoard() {
  for (const u of [...unsubs, ...pageUnsubs]) u();
  unsubs = []; pageUnsubs = [];
  if (S.bid && S.uid) set(bref(`who/${S.uid}`), null);
  S.bid = null; S.pid = null; S.pages = []; S.strokes.clear(); S.undo = []; S.redo = [];
  S.members = {}; S.lastPg = {};
  history.replaceState(null, "", location.pathname + location.search);
  $("#join").hidden = false; renderMembers(); updatePager();
}

function setPresence(extra) {
  if (!S.bid || !S.uid) return;
  const r = bref(`who/${S.uid}`);
  if (extra) { update(r, extra); return; }
  onDisconnect(r).remove();
  set(r, { n: S.name || "名前なし", r: S.role, pg: S.pid || "", at: serverTimestamp() });
}

// ---------- ページ ----------
const curPage = () => S.pages.find((p) => p.id === S.pid);
const pageH = () => (curPage() || { h: A4H }).h;

function gotoPage(pid, opts = {}) {
  if (!pid || pid === S.pid) return;
  endActiveTool(true);
  clearSel();
  for (const u of pageUnsubs) u();
  pageUnsubs = [];
  S.strokes.clear();
  S.pid = pid;
  S.lastIdx = S.pages.findIndex((p) => p.id === pid);
  const r = bref(inkPath(pid));
  pageUnsubs.push(onChildAdded(r, onInk), onChildChanged(r, onInk), onChildRemoved(r, onInkRemoved));
  pageUnsubs.push(onValue(bref(`img/${pid}`), (snap) => {
    const url = snap.val();
    if (!url) { S.imgs.delete(pid); dirtyBase = true; return; }
    const im = new Image();
    im.onload = () => { S.imgs.set(pid, im); dirtyBase = true; };
    im.src = url;
  }));
  if (!opts.remote) S.followBlockUntil = performance.now() + 1200;
  S.lastPg[S.uid] = pid;
  fitView();
  updatePager();
  syncMenu();
  setPresence({ pg: pid });
}

function addPage() {
  const i = S.pages.findIndex((p) => p.id === S.pid);
  const cur = S.pages[i], next = S.pages[i + 1];
  const o = !cur ? 1 : next ? (cur.o + next.o) / 2 : cur.o + 1;
  const pid = push(bref("pages")).key;
  S.pendingPg = pid;
  S.followBlockUntil = performance.now() + 1200;
  set(bref(`pages/${pid}`), { o, bg: cur ? cur.bg : "grid", h: A4H });
}
function stepPage(d) {
  const i = S.pages.findIndex((p) => p.id === S.pid);
  const p = S.pages[i + d];
  if (p) gotoPage(p.id);
}
function updatePager() {
  const i = S.pages.findIndex((p) => p.id === S.pid);
  $("#pageLabel").textContent = S.pages.length ? `${i + 1} / ${S.pages.length}` : "–";
  document.querySelector('[data-act="prev"]').disabled = i <= 0;
  document.querySelector('[data-act="next"]').disabled = i < 0 || i >= S.pages.length - 1;
}

// ---------- 参加者・ページ合わせ・レーザー ----------
function onMembers() {
  const now = performance.now();
  S.membersLoaded = true;
  for (const s of S.strokes.values()) if (!s.d && !s.local && !S.members[s.u]) { s.d = true; dirtyBase = dirtyLive = true; }
  for (const [uid, m] of Object.entries(S.members)) {
    if (uid === S.uid) continue;
    // ページ合わせ
    if (m.pg && m.pg !== S.lastPg[uid]) {
      const first = S.lastPg[uid] === undefined;
      S.lastPg[uid] = m.pg;
      const okFirst = !first || S.role === "student";
      if (S.follow === "on" && okFirst && m.pg !== S.pid && now > S.followBlockUntil) {
        if (S.pages.find((p) => p.id === m.pg)) gotoPage(m.pg, { remote: true });
        else S.pendingPg = m.pg;
      }
    }
    // カーソル（相手のペン・指・マウスの位置）
    if (m.cn && m.cn !== (S.cursors[uid] && S.cursors[uid].n)) {
      const first = !S.cursors[uid];
      S.cursors[uid] = { x: m.cx, y: m.cy, pg: m.cp, n: m.cn, t: first ? -1e9 : now };
      dirtyLive = true;
    }
    // レーザー
    if (m.lzn && m.lzn !== (S.lasers[uid] && S.lasers[uid].n)) {
      const L = S.lasers[uid] || (S.lasers[uid] = { n: 0, pts: [] });
      L.n = m.lzn;
      const [pg, body] = String(m.lz || "").split("|");
      if (pg === S.pid && body) {
        if (body.startsWith("!")) L.pts.push(null); // 新しい線のはじまり
        for (const t of body.replace(/^!/, "").split(";")) {
          const a = t.split(","); if (a.length === 2) L.pts.push({ x: +a[0], y: +a[1], t: now });
        }
        dirtyLive = true;
      }
    }
  }
  renderMembers();
}
function renderMembers() {
  const box = $("#members");
  box.innerHTML = "";
  const list = Object.entries(S.members).sort(([a], [b]) => (a === S.uid ? -1 : b === S.uid ? 1 : 0));
  for (const [uid, m] of list) {
    const el = document.createElement("div");
    el.className = "mem" + (uid === S.uid ? " me" : "");
    const pi = S.pages.findIndex((p) => p.id === m.pg);
    const where = uid !== S.uid && pi >= 0 && m.pg !== S.pid ? ` p${pi + 1}` : "";
    el.innerHTML = `<i></i><span></span>`;
    el.querySelector("span").textContent = `${m.n}（${m.r === "teacher" ? "先生" : "生徒"}）${uid === S.uid ? "" : where}`;
    box.appendChild(el);
  }
}

// ---------- 表示の位置と大きさ ----------
const stage = $("#stage"), baseC = $("#base"), liveC = $("#live");
const bctx = baseC.getContext("2d"), lctx = liveC.getContext("2d");
let dpr = 1, vw = 0, vh = 0, topInset = 56;

function resize() {
  dpr = Math.min(window.devicePixelRatio || 1, 3);
  vw = stage.clientWidth; vh = stage.clientHeight;
  for (const c of [baseC, liveC]) { c.width = Math.round(vw * dpr); c.height = Math.round(vh * dpr); }
  topInset = $("#bar").getBoundingClientRect().bottom;
  if (!S.fitted) fitView(); else clampView();
  dirtyBase = dirtyLive = true;
}
function fitView() {
  if (!vw) return;
  const s = Math.min((vw - 24) / W, 1.6 * (vw / 1100));
  S.view.s = s;
  S.view.x = (vw - W * s) / 2;
  S.view.y = topInset + 12;
  S.fitted = true;
  dirtyBase = dirtyLive = true;
}
function clampView() {
  const v = S.view, pw = W * v.s, ph = pageH() * v.s, m = 80;
  v.x = Math.min(Math.max(v.x, m - pw), vw - m);
  v.y = Math.min(Math.max(v.y, m - ph + topInset), vh - m);
}
function zoomAt(cx, cy, f) {
  const v = S.view, base = (vw - 24) / W;
  const ns = Math.min(Math.max(v.s * f, base * 0.35), base * 8);
  const k = ns / v.s;
  v.x = cx - (cx - v.x) * k; v.y = cy - (cy - v.y) * k; v.s = ns;
  clampView(); dirtyBase = dirtyLive = true;
}
function toPage(e) {
  const r = stage.getBoundingClientRect();
  return [(e.clientX - r.left - S.view.x) / S.view.s, (e.clientY - r.top - S.view.y) / S.view.s];
}
function toScreen(x, y) { return [x * S.view.s + S.view.x, y * S.view.s + S.view.y]; }

// ---------- 線の形 ----------
function strokeOpts(s, last) {
  if (s.k === "hl") return { size: s.w, thinning: 0, smoothing: 0.5, streamline: 0.3, simulatePressure: false, last };
  return { size: s.w, thinning: s.pr ? 0.62 : 0.45, smoothing: 0.55, streamline: 0.22, simulatePressure: !s.pr, last,
    start: { taper: 0, cap: true }, end: { taper: 0, cap: true } };
}
function outlinePath(pts, opts, hl) {
  const input = hl ? pts.map((p) => [p[0], p[1], 0.5]) : pts;
  const o = getStroke(input, opts);
  const path = new Path2D();
  if (!o.length) return path;
  path.moveTo(o[0][0], o[0][1]);
  for (let i = 0; i < o.length; i++) {
    const a = o[i], b = o[(i + 1) % o.length];
    path.quadraticCurveTo(a[0], a[1], (a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
  }
  path.closePath();
  return path;
}
function strokePath(s) {
  if (s.path && s.pathN === s.pts.length) return s.path;
  s.path = outlinePath(s.pts, strokeOpts(s, true), s.k === "hl");
  s.pathN = s.pts.length;
  return s.path;
}
function bbox(s) {
  if (s.bb && s.bbN === s.pts.length) return s.bb;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of s.pts) { if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0]; if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1]; }
  const h = s.w / 2 + 1;
  s.bb = [x0 - h, y0 - h, x1 + h, y1 + h]; s.bbN = s.pts.length;
  return s.bb;
}
function fillStroke(ctx, s, path) {
  if (s.k === "hl") { ctx.globalAlpha = HL_ALPHA; ctx.fillStyle = s.c; ctx.fill(path); ctx.globalAlpha = 1; }
  else { ctx.fillStyle = s.c; ctx.fill(path); }
}

// ---------- 描画 ----------
function drawPaper(ctx, page, img) {
  const H = page.h;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, W, H);
  if (img) { ctx.drawImage(img, 0, 0, W, H); return; }
  ctx.strokeStyle = "#dbe2ea"; ctx.fillStyle = "#c9d2dc"; ctx.lineWidth = 1;
  if (page.bg === "grid") {
    ctx.beginPath();
    for (let x = 25; x < W; x += 25) { ctx.moveTo(x, 0); ctx.lineTo(x, H); }
    for (let y = 25; y < H; y += 25) { ctx.moveTo(0, y); ctx.lineTo(W, y); }
    ctx.stroke();
  } else if (page.bg === "lines") {
    ctx.beginPath();
    for (let y = 80; y < H - 20; y += 40) { ctx.moveTo(40, y); ctx.lineTo(W - 40, y); }
    ctx.stroke();
  } else if (page.bg === "dots") {
    for (let x = 25; x < W; x += 25) for (let y = 25; y < H; y += 25) ctx.fillRect(x - 1, y - 1, 2, 2);
  }
}
function drawPageInk(ctx, skip) {
  // 蛍光ペンを下に、ペンを上に
  for (const pass of ["hl", "pen"]) {
    for (const s of S.strokes.values()) {
      if (s.k !== pass || !s.d || !s.pts.length || (skip && skip.has(s.id))) continue;
      fillStroke(ctx, s, strokePath(s));
    }
  }
}
function drawBase() {
  const c = bctx, v = S.view, page = curPage();
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.fillStyle = "#e7e6e1";
  c.fillRect(0, 0, baseC.width, baseC.height);
  if (!page) return;
  c.setTransform(dpr * v.s, 0, 0, dpr * v.s, dpr * v.x, dpr * v.y);
  c.save();
  c.shadowColor = "rgba(0,0,0,.18)"; c.shadowBlur = 12 * dpr; c.shadowOffsetY = 2 * dpr;
  c.fillStyle = "#fff"; c.fillRect(0, 0, W, page.h);
  c.restore();
  c.save();
  c.beginPath(); c.rect(0, 0, W, page.h); c.clip();
  drawPaper(c, page, S.imgs.get(page.id));
  drawPageInk(c, S.move ? S.sel.ids : null);
  c.restore();
}

function drawLaserTrail(c, pts, now, color) {
  // 1秒で消える。古い点は捨てる
  while (pts.length && (pts[0] === null || now - pts[0].t > 1000)) pts.shift();
  if (pts.length < 1) return false;
  c.lineCap = "round"; c.lineJoin = "round";
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    if (!a || !b) continue;
    const age = (now - b.t) / 1000;
    c.globalAlpha = Math.max(0, 1 - age);
    c.strokeStyle = color; c.lineWidth = 5 / S.view.s;
    c.shadowColor = color; c.shadowBlur = 10 * dpr;
    c.beginPath(); c.moveTo(a.x, a.y); c.lineTo(b.x, b.y); c.stroke();
  }
  const last = pts[pts.length - 1];
  if (last) {
    c.globalAlpha = Math.max(0, 1 - (now - last.t) / 1000);
    c.fillStyle = color; c.beginPath(); c.arc(last.x, last.y, 5 / S.view.s, 0, Math.PI * 2); c.fill();
  }
  c.globalAlpha = 1; c.shadowBlur = 0;
  return true;
}

function drawLive() {
  const c = lctx, v = S.view, now = performance.now();
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.clearRect(0, 0, liveC.width, liveC.height);
  c.setTransform(dpr * v.s, 0, 0, dpr * v.s, dpr * v.x, dpr * v.y);
  let anim = false;
  // 書いている途中の線（自分と相手）
  for (const s of S.strokes.values()) {
    if (s.d || !s.pts.length) continue;
    let pts = s.pts;
    if (S.drawing && S.drawing.s === s && S.drawing.pred.length) pts = pts.concat(S.drawing.pred);
    fillStroke(c, s, outlinePath(pts, strokeOpts(s, false), s.k === "hl"));
  }
  // 動かしている選択
  if (S.move && S.sel) {
    c.save(); c.translate(S.move.dx, S.move.dy);
    for (const pass of ["hl", "pen"]) for (const id of S.sel.ids) {
      const s = S.strokes.get(id); if (s && s.k === pass) fillStroke(c, s, strokePath(s));
    }
    c.restore();
  }
  // なげなわ
  if (S.lasso && S.lasso.length > 1) {
    c.setLineDash([6 / v.s, 5 / v.s]); c.lineWidth = 1.5 / v.s; c.strokeStyle = "#005aff";
    c.beginPath(); c.moveTo(S.lasso[0][0], S.lasso[0][1]);
    for (const p of S.lasso) c.lineTo(p[0], p[1]);
    c.stroke(); c.setLineDash([]);
  }
  // 選択の枠
  if (S.sel) {
    const [x0, y0, x1, y1] = S.sel.bb, d = S.move ? [S.move.dx, S.move.dy] : [0, 0];
    c.setLineDash([6 / v.s, 4 / v.s]); c.lineWidth = 1.5 / v.s; c.strokeStyle = "#005aff";
    c.fillStyle = "rgba(0,90,255,.06)";
    c.fillRect(x0 + d[0], y0 + d[1], x1 - x0, y1 - y0);
    c.strokeRect(x0 + d[0], y0 + d[1], x1 - x0, y1 - y0);
    c.setLineDash([]);
  }
  // 消しゴムの円
  if (S.erase && S.erase.cur) {
    const r = WIDTHS.eraser[S.widthIdx.eraser];
    c.lineWidth = 1.5 / v.s; c.strokeStyle = "rgba(0,0,0,.45)"; c.fillStyle = "rgba(255,255,255,.4)";
    c.beginPath(); c.arc(S.erase.cur[0], S.erase.cur[1], r, 0, Math.PI * 2); c.fill(); c.stroke();
  }
  // レーザー
  if (S.myLaser) anim = drawLaserTrail(c, S.myLaser.pts, now, "#ff2d55") || anim;
  for (const L of Object.values(S.lasers)) anim = drawLaserTrail(c, L.pts, now, "#ff2d55") || anim;
  anim = drawCursors(c, now) || anim;
  return anim;
}

let lastFlush = 0, laserAnim = false;
function frame() {
  requestAnimationFrame(frame);
  const now = performance.now();
  if (S.drawing && now - lastFlush >= FLUSH_MS) { flushStroke(false); lastFlush = now; }
  if (S.myLaser && S.myLaser.pending.length) flushLaser();
  if (S.myCursor && now - S.cursorAt >= CURSOR_MS) flushCursor();
  if (dirtyBase) { dirtyBase = false; drawBase(); }
  if (dirtyLive || laserAnim) { dirtyLive = false; laserAnim = drawLive(); }
  if (S.sel) placeSelMenu();
}

// ---------- 書く（自分の線を送る） ----------
function pressureOf(e) { return e.pointerType === "pen" ? (e.pressure > 0 ? e.pressure : 0.5) : 0.5; }

function beginStroke(e) {
  const k = S.tool;
  const id = push(bref(inkPath(S.pid))).key;
  const s = { id, u: S.uid, k, c: S.color[k], w: WIDTHS[k][S.widthIdx[k]], pr: e.pointerType === "pen", v: 0,
    d: false, pts: [], keys: 0, local: true };
  S.strokes.set(id, s);
  S.drawing = { s, pid: S.pid, sent: 0, seq: 0, created: false, pred: [] };
  addPoints(e);
  flushStroke(false); // 最初の点はすぐ送る
  lastFlush = performance.now();
}
function addPoints(e) {
  const D = S.drawing; if (!D) return;
  const list = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
  const evs = list.length ? list : [e];
  for (const ev of evs) {
    const [x, y] = toPage(ev);
    const last = D.s.pts[D.s.pts.length - 1];
    const p = [x, y, pressureOf(ev)];
    if (last && Math.hypot(x - last[0], y - last[1]) < 0.3 / Math.max(S.view.s, 0.3)) { last[2] = Math.max(last[2], p[2]); continue; }
    D.s.pts.push(p);
  }
  // 予測点（表示だけに使い、送らない）で手元の遅れを小さく見せる
  D.pred = [];
  if (e.getPredictedEvents) for (const ev of e.getPredictedEvents()) { const [x, y] = toPage(ev); D.pred.push([x, y, pressureOf(ev)]); }
  dirtyLive = true;
}
function flushStroke(final, D = S.drawing) {
  if (!D) return;
  const s = D.s, upd = {};
  if (D.sent < s.pts.length) {
    // 送った点の最後は確定扱い（以後書き換えない）
    upd[`p/${chunkKey(D.seq++)}`] = encode(s.pts.slice(D.sent));
    D.sent = s.pts.length;
  }
  if (!D.created) { Object.assign(upd, { u: s.u, k: s.k, c: s.c, w: s.w, pr: s.pr ? 1 : 0, v: 0, at: serverTimestamp() }); D.created = true; }
  if (final) upd.d = true;
  if (!Object.keys(upd).length) return;
  if (DEBUG) dbg.sent.push({ id: s.id, n: D.sent, d: !!final, t: Date.now() });
  update(bref(inkPath(D.pid, s.id)), upd);
}
function endStroke(cancel) {
  const D = S.drawing; if (!D) return;
  S.drawing = null;
  if (cancel) {
    S.strokes.delete(D.s.id);
    if (D.created) set(bref(inkPath(D.pid, D.s.id)), null);
    dirtyLive = true;
    return;
  }
  D.pred = [];
  flushStroke(true, D);
  D.s.d = true;
  pushUndo({ t: "add", pid: D.pid, items: [{ id: D.s.id, data: toData(D.s) }] });
  dirtyBase = dirtyLive = true;
}

// ---------- 消しゴム（線ごと消す） ----------
function distSeg(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, l = dx * dx + dy * dy;
  let t = l ? ((px - ax) * dx + (py - ay) * dy) / l : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
// 消しゴム：「部分」は当たった所だけ切り取り、残りを新しい線に分ける。「線ごと」は線をまるごと消す
function densify(pts, step) {
  const out = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i], n = Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / step);
    for (let k = 1; k <= n; k++) {
      const t = k / n;
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]);
    }
  }
  return out;
}
function eraseAlong(a, b) {
  const r = WIDTHS.eraser[S.widthIdx.eraser], E = S.erase;
  const x0 = Math.min(a[0], b[0]) - r, x1 = Math.max(a[0], b[0]) + r;
  const y0 = Math.min(a[1], b[1]) - r, y1 = Math.max(a[1], b[1]) + r;
  const upd = {};
  for (const s of [...S.strokes.values()]) {
    if (!s.d || !s.pts.length) continue; // 書いている途中の線は消さない
    const bb = bbox(s);
    if (bb[2] < x0 || bb[0] > x1 || bb[3] < y0 || bb[1] > y1) continue;
    const reach = r + s.w * 0.4;
    const pts = s.pts.length > 1 ? densify(s.pts, Math.max(1.5, r / 3)) : s.pts;
    const keep = pts.map((p) => distSeg(p[0], p[1], a[0], a[1], b[0], b[1]) > reach);
    if (keep.every(Boolean)) continue;
    // 消す前の線を覚える（このひとなぞりで生まれたかけらなら、かけらの記録を取り消すだけ）
    if (E.added.has(s.id)) E.added.delete(s.id); else E.orig.set(s.id, toData(s));
    upd[inkPath(S.pid, s.id)] = null;
    S.strokes.delete(s.id);
    if (E.whole) continue;
    // 残った部分を新しい線にする
    let run = [];
    const flush = () => {
      if (run.length >= 2) {
        const id = push(bref(inkPath(S.pid))).key;
        const piece = { id, u: s.u, k: s.k, c: s.c, w: s.w, pr: s.pr, v: 0, d: true, pts: run, keys: 1, local: true };
        S.strokes.set(id, piece);
        const data = toData(piece);
        E.added.set(id, data);
        upd[inkPath(S.pid, id)] = data;
      }
      run = [];
    };
    pts.forEach((p, i) => { if (keep[i]) run.push(p); else flush(); });
    flush();
  }
  if (Object.keys(upd).length) { update(ref(db, `boards/${S.bid}`), upd); dirtyBase = true; }
}
function endErase() {
  const E = S.erase; S.erase = null;
  const items = [];
  for (const [id, data] of E.orig) items.push({ id, before: data, after: E.added.get(id) || null });
  for (const [id, data] of E.added) if (!E.orig.has(id)) items.push({ id, before: null, after: data });
  if (items.length) pushUndo({ t: "multi", pid: S.pid, items });
}

// ---------- なげなわ ----------
function inPoly(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function endLasso() {
  const poly = S.lasso; S.lasso = null;
  if (!poly || poly.length < 3) { dirtyLive = true; return; }
  const ids = new Set();
  for (const s of S.strokes.values()) {
    if (!s.d || !s.pts.length) continue;
    let n = 0; for (const p of s.pts) if (inPoly(p[0], p[1], poly)) n++;
    if (n / s.pts.length >= 0.5) ids.add(s.id);
  }
  if (ids.size) setSel(ids); else clearSel();
  dirtyLive = true;
}
function selBox(ids) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const id of ids) { const s = S.strokes.get(id); if (!s) continue; const b = bbox(s); x0 = Math.min(x0, b[0]); y0 = Math.min(y0, b[1]); x1 = Math.max(x1, b[2]); y1 = Math.max(y1, b[3]); }
  return [x0 - 6, y0 - 6, x1 + 6, y1 + 6];
}
function setSel(ids) { S.sel = { ids, bb: selBox(ids) }; $("#selmenu").hidden = false; placeSelMenu(); dirtyLive = true; }
function clearSel() { if (!S.sel) return; S.sel = null; S.move = null; $("#selmenu").hidden = true; dirtyBase = dirtyLive = true; }
function placeSelMenu() {
  if (!S.sel) return;
  const d = S.move ? [S.move.dx, S.move.dy] : [0, 0];
  const [x0, y0, x1] = S.sel.bb;
  const [sx, sy] = toScreen((x0 + x1) / 2 + d[0], y0 + d[1]);
  const m = $("#selmenu");
  m.style.left = Math.min(Math.max(sx, 90), vw - 90) + "px";
  m.style.top = Math.max(sy, topInset + 50) + "px";
}
function inSel(p) {
  if (!S.sel) return false;
  const [x0, y0, x1, y1] = S.sel.bb;
  return p[0] >= x0 && p[0] <= x1 && p[1] >= y0 && p[1] <= y1;
}
function endMove() {
  const M = S.move; S.move = null;
  if (!M || !S.sel) return;
  if (Math.hypot(M.dx, M.dy) < 0.5) { dirtyBase = dirtyLive = true; return; }
  const upd = {}, items = [];
  for (const id of S.sel.ids) {
    const s = S.strokes.get(id); if (!s) continue;
    const before = toData(s);
    const after = toData(s, s.pts.map((p) => [p[0] + M.dx, p[1] + M.dy, p[2]]), (s.v || 0) + 1);
    items.push({ id, before, after });
    upd[inkPath(S.pid, id)] = after;
  }
  update(ref(db, `boards/${S.bid}`), upd);
  pushUndo({ t: "move", pid: S.pid, items });
  S.sel.bb = selBox(S.sel.ids);
  dirtyBase = dirtyLive = true;
}
function selDelete() {
  if (!S.sel) return;
  const upd = {}, items = [];
  for (const id of S.sel.ids) { const s = S.strokes.get(id); if (!s) continue; items.push({ id, data: toData(s) }); upd[inkPath(S.pid, id)] = null; }
  clearSel();
  update(ref(db, `boards/${S.bid}`), upd);
  pushUndo({ t: "del", pid: S.pid, items });
}
function selDuplicate() {
  if (!S.sel) return;
  const upd = {}, items = [], ids = new Set();
  for (const id of S.sel.ids) {
    const s = S.strokes.get(id); if (!s) continue;
    const nid = push(bref(inkPath(S.pid))).key;
    const data = toData({ ...s, u: S.uid }, s.pts.map((p) => [p[0] + 20, p[1] + 20, p[2]]), 0);
    upd[inkPath(S.pid, nid)] = data; items.push({ id: nid, data }); ids.add(nid);
  }
  update(ref(db, `boards/${S.bid}`), upd);
  pushUndo({ t: "add", pid: S.pid, items });
  setSel(ids);
}

// ---------- 元に戻す・やり直す ----------
function pushUndo(en) { S.undo.push(en); if (S.undo.length > 200) S.undo.shift(); S.redo = []; }
function applyEntry(en, dir) {
  const upd = {};
  for (const it of en.items) {
    const p = inkPath(en.pid, it.id);
    if (en.t === "add") upd[p] = dir === "undo" ? null : it.data;
    if (en.t === "del") upd[p] = dir === "undo" ? it.data : null;
    if (en.t === "move" || en.t === "multi") upd[p] = dir === "undo" ? it.before : it.after;
  }
  if (en.pid !== S.pid && S.pages.find((p) => p.id === en.pid)) gotoPage(en.pid);
  update(ref(db, `boards/${S.bid}`), upd);
}
function undo() {
  if (S.drawing) return;
  const en = S.undo.pop(); if (!en) return toast("これ以上戻せません");
  clearSel(); applyEntry(en, "undo"); S.redo.push(en);
}
function redo() {
  if (S.drawing) return;
  const en = S.redo.pop(); if (!en) return;
  clearSel(); applyEntry(en, "redo"); S.undo.push(en);
}

// ---------- レーザー ----------
function laserAdd(p, startNew) {
  const L = S.myLaser || (S.myLaser = { n: 0, pts: [], pending: [], start: false });
  if (startNew) { L.pts.push(null); L.start = true; }
  L.pts.push({ x: p[0], y: p[1], t: performance.now() });
  L.pending.push(p);
  dirtyLive = true;
}
function flushLaser() {
  const L = S.myLaser;
  const body = (L.start ? "!" : "") + L.pending.map((p) => `${r1(p[0])},${r1(p[1])}`).join(";");
  L.pending = []; L.start = false; L.at = performance.now();
  setPresence({ lz: `${S.pid}|${body}`, lzn: ++L.n });
}

// ---------- 相手のカーソルと名前 ----------
const CURSOR_MS = 50;         // 送る間隔（1秒に20回まで。線の同期より控えめ）
const ROLE_COLOR = { teacher: "#ff4b00", student: "#005aff" };
function queueCursor(e) {
  if (!S.bid || !S.pid) return;
  S.myCursor = toPage(e);
  if (performance.now() - S.cursorAt >= CURSOR_MS) flushCursor();
}
function flushCursor() {
  const p = S.myCursor; S.myCursor = null;
  if (!p) return;
  S.cursorAt = performance.now();
  setPresence({ cx: r1(p[0]), cy: r1(p[1]), cp: S.pid, cn: ++S.cursorN });
}
function drawCursors(c, now) {
  let anim = false;
  c.save();
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.font = "600 12px -apple-system, 'Hiragino Sans', sans-serif";
  c.textBaseline = "middle";
  for (const [uid, k] of Object.entries(S.cursors)) {
    const m = S.members[uid];
    if (!m || uid === S.uid || k.pg !== S.pid || k.x == null) continue;
    const age = now - k.t;
    if (age > 3000) continue;
    anim = true;
    c.globalAlpha = age < 2000 ? 1 : 1 - (age - 2000) / 1000;
    const [x, y] = toScreen(k.x, k.y), col = ROLE_COLOR[m.r] || "#555";
    c.fillStyle = col; c.strokeStyle = "#fff"; c.lineWidth = 2;
    c.beginPath(); c.arc(x, y, 6, 0, Math.PI * 2); c.fill(); c.stroke();
    const label = m.n || (m.r === "teacher" ? "先生" : "生徒");
    const tw = c.measureText(label).width, bx = x + 10, by = y + 10;
    c.beginPath(); c.roundRect(bx, by - 10, tw + 12, 20, 10); c.fill();
    c.fillStyle = "#fff"; c.fillText(label, bx + 6, by + 0.5);
  }
  c.restore();
  return anim;
}

// ---------- 入力（Apple Pencil・指・マウス） ----------
const touches = new Map();
let active = null;      // { id, type, mode }
let nav = null;         // ピンチ・スクロール
let tap = null;         // 2本指・3本指タップ
let spaceDown = false;

function fingerDraws() { return S.fingerMode === "on" || (S.fingerMode === "auto" && !S.penSeen); }

function startTool(e) {
  const p = toPage(e);
  active = { id: e.pointerId, type: e.pointerType, mode: null };
  if (S.tool === "lasso" && inSel(p)) { active.mode = "move"; S.move = { start: p, dx: 0, dy: 0 }; dirtyBase = true; return; }
  clearSel();
  if (S.tool === "pen" || S.tool === "hl") { active.mode = "draw"; beginStroke(e); }
  else if (S.tool === "eraser") { active.mode = "erase"; S.erase = { last: p, cur: p, orig: new Map(), added: new Map(), whole: S.eraseMode === "whole" }; eraseAlong(p, p); }
  else if (S.tool === "lasso") { active.mode = "lasso"; S.lasso = [p]; }
  else if (S.tool === "laser") { active.mode = "laser"; laserAdd(p, true); }
  dirtyLive = true;
}
function moveTool(e) {
  if (!active) return;
  const m = active.mode;
  if (m === "draw") {
    addPoints(e);
    // 画面の更新が遅いとき（省電力モードなど）も送れるように
    if (performance.now() - lastFlush >= FLUSH_MS * 2) { flushStroke(false); lastFlush = performance.now(); }
    return;
  }
  const p = toPage(e);
  if (m === "erase") { eraseAlong(S.erase.last, p); S.erase.last = p; S.erase.cur = p; }
  else if (m === "lasso") { const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : []; for (const ev of (evs.length ? evs : [e])) S.lasso.push(toPage(ev)); }
  else if (m === "move") { S.move.dx = p[0] - S.move.start[0]; S.move.dy = p[1] - S.move.start[1]; }
  else if (m === "laser") { laserAdd(p); if (performance.now() - (S.myLaser.at || 0) > FLUSH_MS * 2) flushLaser(); }
  dirtyLive = true;
}
function endActiveTool(cancel) {
  if (!active) return;
  const m = active.mode; active = null;
  if (m === "draw") endStroke(cancel);
  else if (m === "erase") endErase();
  else if (m === "lasso") { if (cancel) S.lasso = null; else endLasso(); }
  else if (m === "move") { if (cancel) { S.move = null; dirtyBase = true; } else endMove(); }
  dirtyLive = true;
}

function navStart() {
  const pts = [...touches.values()];
  if (!pts.length) { nav = null; return; }
  const mid = pts.reduce((a, p) => [a[0] + p.x / pts.length, a[1] + p.y / pts.length], [0, 0]);
  const dist = pts.length > 1 ? Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) : 0;
  nav = { mid, dist, view: { ...S.view }, n: pts.length };
}
function navMove() {
  const pts = [...touches.values()];
  if (!nav || !pts.length) return;
  if (pts.length !== nav.n) return navStart();
  const mid = pts.reduce((a, p) => [a[0] + p.x / pts.length, a[1] + p.y / pts.length], [0, 0]);
  const v0 = nav.view, base = (vw - 24) / W;
  let s = v0.s;
  if (pts.length > 1 && nav.dist > 0) {
    const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
    s = Math.min(Math.max(v0.s * dist / nav.dist, base * 0.35), base * 8);
  }
  const px = (nav.mid[0] - v0.x) / v0.s, py = (nav.mid[1] - v0.y) / v0.s;
  S.view.s = s; S.view.x = mid[0] - px * s; S.view.y = mid[1] - py * s;
  clampView(); dirtyBase = dirtyLive = true;
}

function localXY(e) { const r = stage.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }

liveC.addEventListener("pointerdown", (e) => {
  e.preventDefault();
  closeMenu();
  try { liveC.setPointerCapture(e.pointerId); } catch {}
  if (e.pointerType === "touch") {
    const pt = localXY(e);
    touches.set(e.pointerId, { ...pt, sx: pt.x, sy: pt.y });
    if (touches.size === 1) tap = { t: performance.now(), max: 1, moved: false };
    else if (tap) tap.max = Math.max(tap.max, touches.size);
    if (active && active.type === "pen") return; // ペンで書いている間の手のひらは無視
    if (touches.size === 1 && fingerDraws() && !nav) { startTool(e); queueCursor(e); return; }
    if (active && active.type === "touch") endActiveTool(true); // 2本目の指 → 書きかけを取り消してズームへ
    navStart();
    return;
  }
  if (e.pointerType === "pen") {
    S.penSeen = true;
    // ペンを置いたら、指で始めた線は取り消す（手のひらの誤書き）
    if (active && active.type === "touch") endActiveTool(true);
    nav = null;
  }
  if (e.pointerType === "mouse" && (e.button === 1 || e.button === 2 || spaceDown)) {
    nav = { mouse: true, x: e.clientX, y: e.clientY, view: { ...S.view } };
    return;
  }
  if (active) return;
  startTool(e);
  queueCursor(e);
});
liveC.addEventListener("pointermove", (e) => {
  // マウスとペン（ホバーも）は動かすだけで、指は触れている間だけ位置を送る（ピンチ中は送らない）
  if (e.pointerType !== "touch" || (touches.has(e.pointerId) && !nav)) queueCursor(e);
  if (e.pointerType === "touch" && touches.has(e.pointerId)) {
    const t = touches.get(e.pointerId), pt = localXY(e);
    t.x = pt.x; t.y = pt.y;
    if (tap && Math.hypot(t.x - t.sx, t.y - t.sy) > 12) tap.moved = true;
    if (nav && !nav.mouse) { navMove(); return; }
  }
  if (nav && nav.mouse) {
    S.view.x = nav.view.x + e.clientX - nav.x; S.view.y = nav.view.y + e.clientY - nav.y;
    clampView(); dirtyBase = dirtyLive = true; return;
  }
  if (active && e.pointerId === active.id) moveTool(e);
});
function pointerEnd(e) {
  if (e.pointerType === "touch") {
    touches.delete(e.pointerId);
    if (nav && !nav.mouse) { if (touches.size) navStart(); else nav = null; }
    if (!touches.size && tap) {
      const quick = performance.now() - tap.t < 350 && !tap.moved;
      if (quick && tap.max === 2) undo();
      else if (quick && tap.max === 3) redo();
      tap = null;
    }
  }
  if (nav && nav.mouse && e.pointerType === "mouse") { nav = null; return; }
  if (active && e.pointerId === active.id) {
    if (active.mode === "draw" && e.type === "pointerup") addPoints(e);
    endActiveTool(e.type === "pointercancel" && active.type === "touch");
  }
}
liveC.addEventListener("pointerup", pointerEnd);
liveC.addEventListener("pointercancel", pointerEnd);
liveC.addEventListener("contextmenu", (e) => e.preventDefault());
// iPad Safari のページ拡大・長押しメニューを止める
for (const ev of ["gesturestart", "gesturechange", "gestureend"]) document.addEventListener(ev, (e) => e.preventDefault());
liveC.addEventListener("touchstart", (e) => e.preventDefault(), { passive: false });
liveC.addEventListener("touchmove", (e) => e.preventDefault(), { passive: false });

stage.addEventListener("wheel", (e) => {
  e.preventDefault();
  if (e.ctrlKey || e.metaKey) zoomAt(e.clientX, e.clientY - stage.getBoundingClientRect().top, Math.exp(-e.deltaY * 0.01));
  else { S.view.x -= e.deltaX; S.view.y -= e.deltaY; clampView(); dirtyBase = dirtyLive = true; }
}, { passive: false });

document.addEventListener("keydown", (e) => {
  if (e.target.tagName === "INPUT") return;
  const mod = e.metaKey || e.ctrlKey;
  if (mod && e.key.toLowerCase() === "z") { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
  if (mod && e.key.toLowerCase() === "y") { e.preventDefault(); redo(); return; }
  if (e.key === " ") spaceDown = true;
  if (mod) return;
  const t = { p: "pen", h: "hl", e: "eraser", l: "lasso", k: "laser" }[e.key.toLowerCase()];
  if (t) setTool(t);
  if ((e.key === "Backspace" || e.key === "Delete") && S.sel) selDelete();
  if (e.key === "ArrowRight" || e.key === "PageDown") stepPage(1);
  if (e.key === "ArrowLeft" || e.key === "PageUp") stepPage(-1);
});
document.addEventListener("keyup", (e) => { if (e.key === " ") spaceDown = false; });

// ---------- 道具の UI ----------
function setTool(t) {
  if (S.tool === t) return;
  endActiveTool(false);
  if (t !== "lasso") clearSel();
  S.tool = t;
  renderToolbar();
}
function renderToolbar() {
  for (const b of document.querySelectorAll(".tool")) b.classList.toggle("on", b.dataset.tool === S.tool);
  const cbox = $("#colors"), wbox = $("#widths");
  cbox.innerHTML = ""; wbox.innerHTML = "";
  const kind = S.tool === "hl" ? "hl" : S.tool === "pen" ? "pen" : null;
  cbox.style.display = kind ? "" : "none";
  if (kind) {
    const list = COLORS[kind];
    for (const [c, name] of list) {
      const b = document.createElement("button");
      b.className = "sw" + (S.color[kind] === c ? " on" : "");
      b.style.background = c; b.title = name; b.setAttribute("aria-label", name);
      b.onclick = () => { S.color[kind] = c; store.set(kind + "Color", c); renderToolbar(); };
      cbox.appendChild(b);
    }
    const custom = !list.some(([c]) => c === S.color[kind]);
    const lab = document.createElement("label");
    lab.className = "sw custom" + (custom ? " on" : ""); lab.title = "ほかの色";
    if (custom) lab.style.background = S.color[kind];
    const inp = document.createElement("input"); inp.type = "color"; inp.value = S.color[kind];
    inp.oninput = () => { S.color[kind] = inp.value; store.set(kind + "Color", inp.value); };
    inp.onchange = () => renderToolbar();
    lab.appendChild(inp); cbox.appendChild(lab);
  }
  const wk = S.tool === "eraser" ? "eraser" : kind;
  wbox.style.display = wk ? "" : "none";
  if (wk) {
    WIDTHS[wk].forEach((w, i) => {
      const b = document.createElement("button");
      b.className = "wd" + (S.widthIdx[wk] === i ? " on" : "");
      b.title = ["細い", "ふつう", "太い"][i];
      const h = wk === "pen" ? [2, 3.5, 6][i] : [4, 7, 10][i];
      b.innerHTML = `<i style="height:${h}px"></i>`;
      b.onclick = () => { S.widthIdx[wk] = i; renderToolbar(); };
      wbox.appendChild(b);
    });
  }
  if (S.tool === "eraser") {
    for (const [v, label] of [["part", "部分"], ["whole", "線ごと"]]) {
      const b = document.createElement("button");
      b.className = "em" + (S.eraseMode === v ? " on" : "");
      b.textContent = label;
      b.title = v === "part" ? "なぞった所だけ消す" : "触れた線をまるごと消す";
      b.onclick = () => { S.eraseMode = v; store.set("eraseMode", v); renderToolbar(); };
      wbox.appendChild(b);
    }
  }
}

function toast(msg, ms = 1600, stay = false) {
  const t = $("#toast");
  t.textContent = msg; t.hidden = false; t.classList.toggle("stay", stay);
  clearTimeout(toast.tm);
  if (!stay) toast.tm = setTimeout(() => (t.hidden = true), ms);
}

// メニュー
function openMenu() { syncMenu(); $("#menu").hidden = false; }
function closeMenu() { $("#menu").hidden = true; }
function syncMenu() {
  const page = curPage();
  const vals = { bg: page ? page.bg : "", finger: S.fingerMode, follow: S.follow };
  for (const seg of document.querySelectorAll(".seg")) {
    for (const b of seg.children) b.classList.toggle("on", b.dataset.v === vals[seg.dataset.seg]);
  }
}
document.querySelectorAll(".seg").forEach((seg) => seg.addEventListener("click", (e) => {
  const v = e.target.dataset.v; if (!v) return;
  const k = seg.dataset.seg;
  if (k === "bg" && S.pid) update(bref(`pages/${S.pid}`), { bg: v });
  if (k === "finger") { S.fingerMode = v; store.set("finger", v); }
  if (k === "follow") { S.follow = v; store.set("follow", v); }
  syncMenu();
}));

const actions = {
  menu: () => ($("#menu").hidden ? openMenu() : closeMenu()),
  undo, redo,
  prev: () => stepPage(-1), next: () => stepPage(1), addPage,
  selDel: selDelete, selDup: selDuplicate,
  copyLink: async () => {
    const url = location.origin + location.pathname + location.search + "#" + S.bid;
    try { await navigator.clipboard.writeText(url); toast("招待リンクをコピーしました"); }
    catch { prompt("このリンクを相手に送ってください", url); }
  },
  addImage: () => { closeMenu(); $("#file").click(); },
  addPdf: () => { closeMenu(); pdfNoRed = false; $("#pdf").click(); },
  addPdfNoRed: () => { closeMenu(); pdfNoRed = true; $("#pdf").click(); },
  removeImage: () => { if (S.pid) { set(bref(`img/${S.pid}`), null); update(bref(`pages/${S.pid}`), { h: A4H }); } closeMenu(); },
  exportPng: () => { closeMenu(); exportPng(); },
  clearPage: () => {
    closeMenu();
    const items = [...S.strokes.values()].filter((s) => s.d).map((s) => ({ id: s.id, data: toData(s) }));
    if (!items.length || !confirm("このページの書き込みを全部消しますか？（元に戻すで戻せます）")) return;
    const upd = {}; for (const it of items) upd[inkPath(S.pid, it.id)] = null;
    update(ref(db, `boards/${S.bid}`), upd);
    pushUndo({ t: "del", pid: S.pid, items });
  },
  deletePage: () => {
    closeMenu();
    if (S.pages.length < 2) return toast("最後の1ページは削除できません");
    if (!confirm("このページを削除しますか？（元に戻せません）")) return;
    const pid = S.pid;
    S.undo = S.undo.filter((u) => u.pid !== pid); S.redo = S.redo.filter((u) => u.pid !== pid);
    update(ref(db, `boards/${S.bid}`), { [`pages/${pid}`]: null, [`ink/${pid}`]: null, [`img/${pid}`]: null });
  },
  leave: () => { closeMenu(); leaveBoard(); },
};
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-act]");
  if (b && actions[b.dataset.act]) { actions[b.dataset.act](); return; }
  const t = e.target.closest("[data-tool]");
  if (t) setTool(t.dataset.tool);
});

// 画像を JPEG にして小さくする（データベースに入れるので 1.3MB 未満に）
function toJpeg(src, w, h) {
  let mw = 1600, q = 0.82, url = "";
  for (let i = 0; i < 6; i++) {
    const k = Math.min(1, mw / w);
    const c = document.createElement("canvas");
    c.width = Math.round(w * k); c.height = Math.round(h * k);
    const x = c.getContext("2d"); x.fillStyle = "#fff"; x.fillRect(0, 0, c.width, c.height);
    x.drawImage(src, 0, 0, c.width, c.height);
    url = c.toDataURL("image/jpeg", q);
    c.width = c.height = 0;
    if (url.length < 1_300_000) break;
    mw *= 0.8; q -= 0.08;
  }
  return url;
}
const pageHeightFor = (w, h) => Math.round(Math.min(Math.max(W * h / w, 300), 6000));

// 画像をページに貼る
$("#file").addEventListener("change", async (e) => {
  const f = e.target.files[0]; e.target.value = "";
  if (!f || !S.pid) return;
  if (f.type === "application/pdf" || /\.pdf$/i.test(f.name)) return importPdf(f);
  toast("画像を入れています…", 10000);
  try {
    const bmp = await createImageBitmap(f);
    const url = toJpeg(bmp, bmp.width, bmp.height);
    await update(ref(db, `boards/${S.bid}`), { [`img/${S.pid}`]: url, [`pages/${S.pid}/h`]: pageHeightFor(bmp.width, bmp.height) });
    toast("画像を貼りました");
  } catch (err) { console.error(err); toast("画像を入れられませんでした"); }
});

// PDF を読み込む：1ページずつ画像にして、今のページの後ろにページとして足す
// （今のページが白紙なら、そこに1ページ目を入れる）
const PDFJS = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.4.168/";
const PDF_MAX = 120;
let pdfNoRed = false;
$("#pdf").addEventListener("change", (e) => {
  const f = e.target.files[0]; e.target.value = "";
  if (f && S.pid) importPdf(f, { noRed: pdfNoRed });
});
// 赤い字（答えなど）を白で消す。黒・灰色の字や図は残る
function removeRed(ctx, w, h) {
  const im = ctx.getImageData(0, 0, w, h), d = im.data;
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i], g = d[i + 1], b = d[i + 2];
    if (r > 110 && r - Math.max(g, b) > 8) { d[i] = d[i + 1] = d[i + 2] = 255; }
  }
  ctx.putImageData(im, 0, 0);
}
async function importPdf(file, opt = {}) {
  toast("PDF を開いています…", 60000, true);
  let doc;
  try {
    const pdfjs = await import(PDFJS + "build/pdf.min.mjs");
    pdfjs.GlobalWorkerOptions.workerSrc = PDFJS + "build/pdf.worker.min.mjs";
    doc = await pdfjs.getDocument({ data: await file.arrayBuffer(), cMapUrl: PDFJS + "cmaps/", cMapPacked: true, standardFontDataUrl: PDFJS + "standard_fonts/" }).promise;
  } catch (err) {
    console.error(err);
    toast(err && err.name === "PasswordException" ? "パスワード付きの PDF は読み込めません" : "PDF を開けませんでした", 3000);
    return;
  }
  let n = doc.numPages;
  if (n > PDF_MAX) {
    if (!confirm(`${n}ページあります。最初の${PDF_MAX}ページだけ読み込みますか？`)) { toast("やめました"); doc.destroy(); return; }
    n = PDF_MAX;
  }
  // 入れる先のページを決める
  const i = S.pages.findIndex((p) => p.id === S.pid);
  const cur = S.pages[i], next = S.pages[i + 1];
  const curBlank = cur && !S.imgs.has(cur.id) && ![...S.strokes.values()].some((s) => s.d);
  const startO = cur ? cur.o : 0, endO = next ? next.o : startO + n + 1;
  const targets = [];
  for (let k = 0; k < n; k++) {
    if (k === 0 && curBlank) targets.push({ id: cur.id, o: null });
    else targets.push({ id: push(bref("pages")).key, o: startO + (endO - startO) * (targets.length + 1) / (n + 1) });
  }
  let done = 0;
  try {
    for (let k = 0; k < n; k++) {
      toast(`PDF を読み込んでいます… ${k + 1} / ${n}`, 60000, true);
      const page = await doc.getPage(k + 1);
      const vp0 = page.getViewport({ scale: 1 });
      const scale = Math.min(1600 / vp0.width, 9600 / vp0.height, 4);
      const vp = page.getViewport({ scale });
      const c = document.createElement("canvas");
      c.width = Math.ceil(vp.width); c.height = Math.ceil(vp.height);
      const x = c.getContext("2d"); x.fillStyle = "#fff"; x.fillRect(0, 0, c.width, c.height);
      // intent "print" にすると、画面が裏にあっても止まらずに描ける
      await page.render({ canvasContext: x, viewport: vp, intent: "print" }).promise;
      if (opt.noRed) removeRed(x, c.width, c.height);
      const url = toJpeg(c, c.width, c.height);
      const h = pageHeightFor(c.width, c.height);
      c.width = c.height = 0; page.cleanup();
      const t = targets[k], upd = { [`img/${t.id}`]: url };
      if (t.o === null) upd[`pages/${t.id}/h`] = h;
      else upd[`pages/${t.id}`] = { o: t.o, bg: "blank", h };
      await update(ref(db, `boards/${S.bid}`), upd);
      done++;
      if (k === 0 && t.id !== S.pid) { S.pendingPg = t.id; S.followBlockUntil = performance.now() + 1200; }
    }
    toast(`PDF を ${done} ページ読み込みました`);
  } catch (err) {
    console.error(err);
    toast(`PDF の読み込みが途中で止まりました（${done} / ${n} ページ）`, 4000);
  } finally { doc.destroy(); }
}

function exportPng() {
  const page = curPage(); if (!page) return;
  const k = 2, c = document.createElement("canvas");
  c.width = W * k; c.height = page.h * k;
  const x = c.getContext("2d"); x.scale(k, k);
  drawPaper(x, page, S.imgs.get(page.id)); drawPageInk(x, null);
  c.toBlob((blob) => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    const i = S.pages.findIndex((p) => p.id === page.id) + 1;
    a.download = `nobiboard_${S.bid}_p${i}.png`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  });
}

// ---------- 参加画面 ----------
function initJoin() {
  const nameIn = $("#nameIn"), codeIn = $("#codeIn");
  nameIn.value = S.name;
  codeIn.value = (location.hash.slice(1) || "").toUpperCase();
  const roleBtns = document.querySelectorAll("[data-role]");
  const paint = () => roleBtns.forEach((b) => b.classList.toggle("on", b.dataset.role === S.role));
  roleBtns.forEach((b) => (b.onclick = () => { S.role = b.dataset.role; paint(); }));
  paint();
  const go = async (create) => {
    const err = $("#joinErr"); err.textContent = "";
    S.name = nameIn.value.trim() || (S.role === "teacher" ? "先生" : "生徒");
    store.set("name", S.name); store.set("role", S.role);
    if (!store.get("penColor", null)) S.color.pen = S.role === "teacher" ? COLORS.pen[1][0] : COLORS.pen[0][0];
    renderToolbar();
    const code = codeIn.value.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!create && !/^[A-Z2-9]{8}$/.test(code)) { err.textContent = "8文字の招待コードを入れてください"; return; }
    try {
      await authReady;
      await enterBoard(create ? genCode() : code, create);
    } catch (e2) { console.error(e2); err.textContent = "つながりませんでした：" + (e2.code || e2.message); }
  };
  $("#joinForm").onsubmit = (e) => { e.preventDefault(); go(false); };
  $("#createBtn").onclick = () => go(true);
}

// ---------- 接続の見張り ----------
function watchConnection() {
  onValue(ref(db, ".info/connected"), (snap) => {
    const ok = !!snap.val();
    S.connected = ok;
    const el = $("#conn");
    el.className = "conn " + (ok ? "ok" : "wait");
    el.title = ok ? "つながっています" : "つなぎ直しています…";
    if (ok) {
      if (S.everConnected) toast("つながりました");
      S.everConnected = true;
      setPresence(); // 切れていた間に消えた参加者情報を戻す
    } else if (S.everConnected) {
      toast("通信が切れました。つなぎ直しています…（書いた線はあとで送られます）", 0, true);
    }
  });
  // iPad がスリープから戻ったときなど、すぐにつなぎ直す
  document.addEventListener("visibilitychange", () => { if (!document.hidden) goOnline(db); });
  window.addEventListener("online", () => goOnline(db));
}

// ---------- はじめ ----------
let authReady;
function main() {
  initFirebase();
  if (DEBUG) Object.assign(window.__nb, { offline: () => goOffline(db), online: () => goOnline(db), undo, redo, setTool, addPage, gotoPage, importPdf, boardUpdate: (u) => update(ref(db, `boards/${S.bid}`), u) });
  // 同じ端末の2つのウィンドウでも別の人として数えるため、ログインIDとは別に開くたびの ID を使う
  S.uid = genCode() + Date.now().toString(36);
  authReady = signInAnonymously(auth);
  window.addEventListener("resize", resize);
  new ResizeObserver(resize).observe(stage);
  resize();
  renderToolbar();
  initJoin();
  watchConnection();
  requestAnimationFrame(frame);
  // 招待リンクで来たら、名前が保存済みならそのまま入る
  const code = (location.hash.slice(1) || "").toUpperCase();
  if (/^[A-Z2-9]{8}$/.test(code) && params.has("auto")) {
    if (S.name) $("#joinBtn").click();
    else { $("#nameIn").focus(); $("#joinErr").textContent = "名前を入れて「参加する」を押してください"; }
  }
}
main();
