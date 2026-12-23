// ノビボード：先生と生徒の2台で同じ紙に書き込むリアルタイムのホワイトボード
// - 生徒ごとの「部屋」（ノビノートの生徒ID）に、ボードが何枚か入っている
// - ボードはどれも無限に広がる紙。徹底基礎演習のボードは、問題のページが縦に並んだ紙
// - 同期は Firebase Realtime Database。1画を細かいかたまりに分けて、書いている途中から送る
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth, signInAnonymously, connectAuthEmulator } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getDatabase, connectDatabaseEmulator, ref, push, set, update, get, onValue, onChildAdded,
  onChildChanged, onChildRemoved, onDisconnect, serverTimestamp, goOnline, goOffline, runTransaction,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js";
import { firebaseConfig } from "./firebase-config.js";
import { loadKatex, loadKaisetsu, renderItem } from "./kai.js";
const FIRESTORE_LITE = "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore-lite.js";

// ---------- 定数 ----------
const W = 1000;            // 1ページの幅（紙の座標）。A4 縦 = 1000 x 1414
const GAP = 40;            // 問題のページどうしのすき間
const params = new URLSearchParams(location.search);
const hashParams = new URLSearchParams(location.hash.slice(1));
const qp = (k) => hashParams.get(k) ?? params.get(k);
const EMU = params.has("emu");      // ローカルの Firebase エミュレーターにつなぐ（試験用）
const DEBUG = params.has("debug");
// 徹底基礎演習（あらかじめ用意した問題）。templates/{src} に問題のページ画像が入る
const TEMPLATES = [
  { src: "1a", name: "徹底基礎演習（数学ⅠA）" },
  { src: "2b", name: "徹底基礎演習（数学ⅡB）" },
  { src: "3c", name: "徹底基礎演習（数学ⅢC）" },
  // 入試問題の「解答・解説」のページ（問題の次のページ）だけ、赤い解答を消さずに出す。解き方の型の例題・練習の答えは消す
  { src: "ny", name: "入試演習（数学ⅠAⅡBⅢC）", keepRed: (tx) => /第.章問\d+解答・解説/.test(tx) },
];
// 色覚の違いがあっても見分けやすい配色（カラーユニバーサルデザイン推奨配色をもとに）
const COLORS = {
  // 黒・赤・青・黄は必ず置く色
  pen: [["#1f2328", "黒"], ["#ff4b00", "赤"], ["#005aff", "青"], ["#f2b700", "黄"], ["#03af7a", "緑"]],
  hl: [["#ffe14d", "黄"], ["#8ec8ff", "水色"], ["#ffa6d5", "ピンク"], ["#9be7a7", "緑"], ["#ffc266", "オレンジ"]],
};
const WIDTHS = { pen: [1.8, 3.2, 6], hl: [16, 26, 40], eraser: [10, 24, 48] };
const HL_ALPHA = 0.38;
const FLUSH_MS = 14;       // 書いている途中の点を送る間隔（ほぼ毎フレーム）
const ID_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const ROOM_RE = /^[A-Za-z0-9_-]{4,64}$/;

const $ = (s) => document.querySelector(s);
const store = {
  get(k, d) { try { const v = localStorage.getItem("nb_" + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem("nb_" + k, JSON.stringify(v)); } catch {} },
};
function randId(n) {
  const a = new Uint32Array(n); crypto.getRandomValues(a);
  return Array.from(a, (x) => ID_CHARS[x % ID_CHARS.length]).join("");
}

// ---------- 状態 ----------
const S = {
  uid: null, name: "", role: "teacher", room: null, presenceOn: false,
  tool: "pen",
  color: { pen: store.get("penColor", null), hl: store.get("hlColor", COLORS.hl[0][0]) },
  widthIdx: { pen: 1, hl: 1, eraser: 1 },
  boards: [], bid: null, pg: -1, key: null, boardPg: new Map(), layout: null, strokes: new Map(), views: new Map(),
  view: { s: 1, x: 0, y: 0 },
  undo: [], redo: [],
  drawing: null, sel: null, lasso: null, erase: null, move: null,
  penSeen: false, scribble: store.get("scribble", "on"), laserMode: store.get("laserMode", "trail"), eraseMode: store.get("eraseMode", "part"), fingerMode: store.get("finger", "auto"), follow: store.get("follow", "on"),
  members: {}, lastBd: {}, followBlockUntil: 0, pendingBd: null,
  imgs: new Map(), tplIndex: {}, tplLayouts: new Map(), tplWait: new Map(), lasers: {}, myLaser: null, cursors: {}, myCursor: null, cursorAt: 0, cursorN: 0,
  connected: false, everConnected: false,
};
// ノビノートから開いたとき：#s=生徒ID&role=teacher|student&name=名前
// 名前と役割は入力しない：ノビノートから ?s=生徒ID&role=teacher|student で受け取る
const urlRole = qp("role");
S.role = urlRole === "teacher" || urlRole === "student" ? urlRole : store.get("role", "teacher");
store.set("role", S.role);
S.name = (qp("name") || "").slice(0, 12) || (S.role === "teacher" ? "先生" : "生徒"); // ノビノートが名前を渡したらそれを使う
if (!S.color.pen) S.color.pen = S.role === "teacher" ? COLORS.pen[1][0] : COLORS.pen[0][0];

let app, db, auth;
let unsubs = [];        // 部屋全体の購読
let boardUnsubs = [];   // 今のボードの購読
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
const rpath = (p) => `rooms/${S.room}` + (p ? `/${p}` : "");
const rref = (p) => ref(db, rpath(p));
const inkPath = (bid, id) => `ink/${bid}` + (id ? `/${id}` : "");
const roomUpdate = (upd) => update(rref(), upd);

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
  const d = { u: s.u, k: s.k, c: s.c, w: s.w, pr: s.pr ? 1 : 0, v, d: true, p: { [chunkKey(0)]: encode(pts) } };
  if (s.sh) d.sh = 1; // 図形（角をとがらせて描く）
  return d;
}

// ---------- 受信（相手と自分の書き込み） ----------
function onInk(snap) {
  const id = snap.key, v = snap.val();
  if (!v || !v.k) return;
  let s = S.strokes.get(id);
  const ver = v.v || 0;
  if (s && s.local && s.v === ver) return; // 自分が書いた線のこだま
  if (!s || s.v !== ver) {
    s = { id, u: v.u, k: v.k, c: v.c, w: v.w, pr: !!v.pr, sh: !!v.sh, v: ver, d: false, pts: [], keys: 0 };
    S.strokes.set(id, s);
  }
  s.c = v.c; s.w = v.w;
  const keys = v.p ? Object.keys(v.p).sort() : [];
  for (let i = s.keys; i < keys.length; i++) for (const p of decode(v.p[keys[i]])) s.pts.push(p);
  s.keys = keys.length;
  const was = s.d;
  // 書き手がもういない書きかけの線（途中で閉じた等）は書き終わり扱い
  s.d = !!v.d || (S.membersLoaded && !S.members[v.u]);
  s.shape = null; s.bb = null;
  if (DEBUG) dbg.recv.push({ id, n: s.pts.length, d: s.d, t: Date.now() });
  if (s.d || was) dirtyBase = true;
  if (S.sel && S.sel.ids.has(id) && !S.move) { S.sel.bb = selBox(S.sel.ids); placeSelMenu(); }
  dirtyLive = true;
}
function onInkRemoved(snap) {
  if (S.strokes.delete(snap.key)) {
    if (S.sel) { S.sel.ids.delete(snap.key); if (!S.sel.ids.size) clearSel(); }
    dirtyBase = dirtyLive = true;
  }
}

// ---------- 部屋に入る ----------
async function enterRoom() {
  await authReady;
  loadStudentName();
  await ensureDefaults();
  unsubs.push(onValue(ref(db, "tplIndex"), (snap) => { S.tplIndex = snap.val() || {}; renderBoardList(); }));
  unsubs.push(onValue(rref("boards"), (snap) => {
    const v = snap.val() || {};
    S.boards = Object.entries(v).map(([id, b]) => ({ id, ...b })).sort((a, b) => (a.o || 0) - (b.o || 0) || (a.id < b.id ? -1 : 1));
    if (!S.boards.length) return;
    const want = S.pendingBd && S.boards.find((b) => b.id === S.pendingBd) ? S.pendingBd : null;
    if (want) { S.pendingBd = null; gotoBoard(want, { remote: true }); }
    else if (!S.bid || !curBoard()) {
      const last = store.get("lastBoard_" + S.room, null);
      const pick = S.boards.find((b) => b.id === last) || S.boards[0];
      S.bid = null; gotoBoard(pick.id, { remote: true });
    }
    dirtyBase = true; renderBoardName(); renderBoardList(); syncMenu();
    if (HW && !hwStarted) { hwStarted = true; hwStart(); }
  }));
  unsubs.push(onValue(rref("who"), (snap) => { S.members = snap.val() || {}; onMembers(); }));
  unsubs.push(onValue(rref("share/mode"), (snap) => { shareMode = snap.val() === "a" ? "a" : "q"; renderShareBtn(); }));
  setPresence();
}

// 生徒の名前はノビノート（同じ Firebase の Firestore の students/{生徒ID}.name）から読む
async function loadStudentName() {
  if (S.role !== "student" || EMU || !qp("s") || qp("name")) return;
  try {
    const fs = await import(FIRESTORE_LITE);
    const snap = await fs.getDoc(fs.doc(fs.getFirestore(app), "students", S.room));
    const n = snap.exists() && snap.data().name;
    if (n) { S.name = String(n).slice(0, 12); setPresence({ n: S.name }); }
  } catch (e) { console.warn("name", e); }
}
const curColor = () => (S.tool === "hl" ? S.color.hl : S.color.pen);

// はじめて開いた部屋には、フリーボードと、用意できている徹底基礎演習のボードを入れる
async function ensureDefaults() {
  const res = await runTransaction(rref("init"), (cur) => (cur ? undefined : Date.now()));
  if (!res.committed) return;
  const idx = (await get(ref(db, "tplIndex"))).val() || {};
  const upd = {}; let o = 1;
  upd[`boards/${push(rref("boards")).key}`] = { o: o++, name: "フリーボード", kind: "free", bg: "grid" };
  for (const t of TEMPLATES) if (idx[t.src]) upd[`boards/${push(rref("boards")).key}`] = { o: o++, name: t.name, kind: "tpl", src: t.src };
  await roomUpdate(upd);
}

function setPresence(extra) {
  if (!S.room || !S.uid) return;
  const r = rref(`who/${S.uid}`);
  if (extra) { if (S.presenceOn) update(r, extra); return; }
  onDisconnect(r).remove();
  S.presenceOn = true;
  set(r, { n: S.name, r: S.role, bd: S.bid || "", pg: S.pg, pc: curColor(), at: serverTimestamp() });
}

// ---------- ボード ----------
const curBoard = () => S.boards.find((b) => b.id === S.bid);

// 徹底基礎演習・PDF のボードは1ページずつ。書き込みもページごとに分ける（ink/{ボードID}_p{番号}）
const isDoc = (b) => b && (b.kind === "tpl" || b.kind === "pdf");
// 書き込みはページの「ID」にひもづける。教材を登録し直してページがずれても、同じ中身のページに出る。
// ID がまだない教材は p0, p1 …（前と同じ保存場所）
const pidOf = (bid, pg) => { const L = S.tplLayouts.get(bid); return (L && L.pid && L.pid[pg]) || `p${pg}`; };
const keyOf = (bid, pg) => (pg >= 0 ? `${bid}_${pidOf(bid, pg)}` : bid);
// 徹底基礎演習などの教材のページの並び（ID つき）を読んでおく。読めるまでボードは開かない
function loadTplLayout(b) {
  if (!S.tplWait.has(b.id)) S.tplWait.set(b.id, get(ref(db, docBase(b) + "/meta")).then((s) => {
    const m = s.val() || {}, hs = m.hs || [];
    S.tplLayouts.set(b.id, { id: b.id, base: docBase(b), hs, n: hs.length, pid: m.pid || null });
  }).catch(() => S.tplLayouts.set(b.id, { id: b.id, base: docBase(b), hs: [], n: 0, pid: null })));
  return S.tplWait.get(b.id);
}
function gotoBoard(bid, opts = {}) {
  if (!bid) return;
  if (!opts.remote && coaching() && bid !== teacherNow().bd) { toast("授業中は、先生が開いているボードになります", 2200); return; }
  if (!opts.remote && opts.pg !== undefined && bid === S.bid && !hwPageOK(opts.pg)) { toast("宿題の問題のページだけ開けます", 1800); return; }
  const b = S.boards.find((x) => x.id === bid);
  const doc = isDoc(b);
  if (b && b.kind === "tpl" && !S.tplLayouts.has(bid)) { loadTplLayout(b).then(() => gotoBoard(bid, opts)); return; }
  let pg = doc ? (opts.pg ?? S.boardPg.get(bid) ?? store.get("pg_" + S.room + "_" + bid, 0)) : -1;
  const tl = S.tplLayouts.get(bid);
  if (tl && tl.n) pg = Math.max(0, Math.min(tl.n - 1, pg));
  else if (doc && S.layout && S.layout.id === bid) pg = Math.max(0, Math.min(S.layout.n - 1, pg));
  // 宿題（授業中ではないとき）：宿題の教材のボードは、宿題の問題があるページにしか入れない
  const L = hwLimitFor(b);
  if (L && !L.has(pg)) pg = hwPageOf(HW.ids[hwState.i]) ?? Math.min(...L);
  if (bid === S.bid && pg === S.pg) return;
  endActiveTool(true);
  clearSel();
  if (S.key) S.views.set(S.key, { ...S.view });
  for (const u of boardUnsubs) u();
  boardUnsubs = [];
  S.strokes.clear();
  for (const L of Object.values(S.lasers)) L.strokes = [];
  const boardChanged = bid !== S.bid;
  S.bid = bid; S.pg = pg; S.key = keyOf(bid, pg);
  if (doc) { S.boardPg.set(bid, pg); store.set("pg_" + S.room + "_" + bid, pg); }
  if (boardChanged) {
    store.set("lastBoard_" + S.room, bid);
    S.layout = null;
    if (tl && tl.n) { S.layout = tl; dirtyBase = true; } else if (doc) loadLayout(b);
    if (S.role === "teacher" && shareMode === "a" && S.room) set(rref("share/mode"), "q");
  }
  const r = rref(inkPath(S.key));
  boardUnsubs.push(onChildAdded(r, onInk), onChildChanged(r, onInk), onChildRemoved(r, onInkRemoved));
  if (!opts.remote) S.followBlockUntil = performance.now() + 1200;
  S.lastBd[S.uid] = S.key;
  const saved = S.views.get(S.key);
  if (saved) { Object.assign(S.view, saved); relayout(); dirtyBase = dirtyLive = true; } else fitView();
  renderBoardName(); renderBoardList(); syncMenu(); renderPageBar(); teachKai();
  setPresence({ bd: bid, pg });
}
function gotoPage(pg) { if (S.bid) gotoBoard(S.bid, { pg }); }
// ページ一覧（サムネイル）
const urlCache = new Map();
function pageUrl(base, i) {
  const k = base + "/" + i;
  if (!urlCache.has(k)) urlCache.set(k, get(ref(db, `${base}/img/${i}`)).then((s) => s.val()).catch(() => null));
  return urlCache.get(k);
}
function openThumbs() {
  const L = S.layout; if (!L || L.id !== S.bid) return;
  const grid = $("#thumbGrid"); grid.innerHTML = "";
  const io = new IntersectionObserver((ents) => {
    for (const en of ents) if (en.isIntersecting) {
      const img = en.target.querySelector("img"); io.unobserve(en.target);
      pageUrl(L.base, +en.target.dataset.i).then((u) => { if (u) img.src = u; });
    }
  }, { root: grid, rootMargin: "300px" });
  for (let i = 0; i < L.n; i++) {
    const cell = document.createElement("button");
    cell.className = "thumb" + (i === S.pg ? " cur" : "") + (hwPageOK(i) ? "" : " off"); cell.dataset.i = i;
    if (!hwPageOK(i)) cell.disabled = true;
    cell.innerHTML = `<img alt=""><span>${i + 1}</span>`;
    cell.querySelector("img").style.aspectRatio = `${W} / ${L.hs[i] || 1414}`;
    cell.onclick = () => { $("#thumbs").hidden = true; gotoPage(i); };
    grid.appendChild(cell); io.observe(cell);
  }
  $("#thumbTitle").textContent = curBoard().name;
  $("#thumbs").hidden = false;
  const cur = grid.children[S.pg]; if (cur) cur.scrollIntoView({ block: "center" });
}
function renderPageBar() {
  const bar = $("#pagebar"), b = curBoard();
  if (!isDoc(b)) { bar.hidden = true; return; }
  bar.hidden = false;
  const n = S.layout && S.layout.id === S.bid ? S.layout.n : 0;
  $("#pageNum").textContent = n ? `${S.pg + 1} / ${n}` : `${S.pg + 1}`;
  $("#pagePrev").disabled = stepPg(-1) === null;
  $("#pageNext").disabled = stepPg(1) === null;
  hwRender();
  // 相手が別のページを開いているときは「先生のページ」（先生には「生徒のページ」）のボタンを出す
  const o = otherPage(), btn = $("#toOther");
  btn.hidden = !o;
  if (o) { btn.textContent = `${o.who}のページ（${o.pg + 1}）へ`; btn.onclick = () => gotoPage(o.pg); }
}
// 問題のページの並び（高さ）を読む。画像は見える所だけあとから読む
function docBase(b) { return b.kind === "tpl" ? `templates/${b.src}` : rpath(`pdf/${b.id}`); }
async function loadLayout(b) {
  const base = docBase(b);
  const meta = (await get(ref(db, base + "/meta"))).val();
  if (S.bid !== b.id || !meta) return;
  const hs = meta.hs || [];
  S.layout = { id: b.id, base, hs, n: hs.length };
  if (S.pg >= hs.length) gotoPage(hs.length - 1);
  dirtyBase = true; renderPageBar();
}
function pageImage(base, i) {
  const key = base + "/" + i;
  let e = S.imgs.get(key);
  if (!e) {
    e = { img: null };
    S.imgs.set(key, e);
    get(ref(db, `${base}/img/${i}`)).then((snap) => {
      const url = snap.val(); if (!url) return;
      const im = new Image();
      im.onload = () => { e.img = im; dirtyBase = true; };
      im.src = url;
    }).catch(() => S.imgs.delete(key));
  }
  return e.img;
}
function addBoard(kind, extra = {}, pg) {
  const id = push(rref("boards")).key;
  if (pg !== undefined) S.boardPg.set(id, pg);
  const o = Math.max(0, ...S.boards.map((b) => b.o || 0)) + 1;
  S.pendingBd = id;
  S.followBlockUntil = performance.now() + 1200;
  return set(rref(`boards/${id}`), { o, kind, ...extra }).then(() => id);
}
function deleteBoard(id) {
  const b = S.boards.find((x) => x.id === id); if (!b) return;
  if (coaching()) return toast("授業中は、ボードの削除は先生がします", 2200);
  if (S.boards.length < 2) return toast("最後の1枚は削除できません");
  if (!confirm(`「${b.name}」を削除しますか？\n書き込みも消え、元に戻せません。`)) return;
  S.undo = S.undo.filter((u) => u.bid !== id); S.redo = S.redo.filter((u) => u.bid !== id);
  const upd = { [`boards/${id}`]: null, [`ink/${id}`]: null, [`pdf/${id}`]: null };
  const finish = (n, pid) => { for (let i = 0; i < n; i++) { upd[`ink/${id}_p${i}`] = null; if (pid && pid[i]) upd[`ink/${id}_${pid[i]}`] = null; } roomUpdate(upd); };
  if (isDoc(b)) get(ref(db, docBase(b) + "/meta")).then((m) => { const v = m.val() || {}; finish((v.hs || []).length || 200, v.pid); }).catch(() => finish(200));
  else finish(0);
  if (id === S.bid) { const other = S.boards.find((x) => x.id !== id); S.bid = null; gotoBoard(other.id); }
}
function stepBoard(d) {
  const i = S.boards.findIndex((b) => b.id === S.bid);
  const b = S.boards[i + d];
  if (b) gotoBoard(b.id);
}
function renderBoardName() {
  const b = curBoard();
  // バーの中では短く出す（iPad の縦でも、右のボタンまで入るように）
  $("#boardName").textContent = b ? b.name.replace(/^徹底基礎演習（数学(.+)）$/, "徹底基礎 $1").replace(/^入試演習（.+）$/, "入試演習") : "ボード";
  renderShareBtn();
}
function renderBoardList() {
  const list = $("#boardList"); if (!list) return;
  list.innerHTML = "";
  for (const b of S.boards) {
    const row = document.createElement("div");
    row.className = "brow" + (b.id === S.bid ? " cur" : "");
    const open = document.createElement("button");
    open.className = "open";
    open.innerHTML = "<span></span><i></i>";
    open.querySelector("span").textContent = b.name;
    open.querySelector("i").textContent = b.kind === "free" ? "フリー" : b.kind === "tpl" ? "問題" : "PDF";
    open.onclick = () => { gotoBoard(b.id); closePops(); };
    const del = document.createElement("button");
    del.className = "del"; del.title = "削除"; del.setAttribute("aria-label", b.name + "を削除");
    del.innerHTML = '<svg viewBox="0 0 24 24"><path d="M5 7h14M10 7V4.5h4V7M7 7l1 13h8l1-13"/></svg>';
    del.onclick = () => deleteBoard(b.id);
    row.append(open, del);
    list.appendChild(row);
  }
  const add = $("#boardAdd"); add.innerHTML = "";
  if (coaching()) {
    // 授業中の生徒：ボードは先生が決める
    for (const row of list.querySelectorAll(".brow:not(.cur)")) row.classList.add("locked");
    for (const d of list.querySelectorAll(".del")) d.hidden = true;
    add.innerHTML = '<p class="lock-note">授業中は、先生が開いているボードになります。</p>';
    return;
  }
  const mk = (label, fn) => { const x = document.createElement("button"); x.textContent = label; x.onclick = () => { closePops(); fn(); }; add.appendChild(x); };
  mk("＋ フリーボード", () => addBoard("free", { name: "フリーボード", bg: "grid" }));
  for (const t of TEMPLATES) if (S.tplIndex[t.src] && !S.boards.some((b) => b.kind === "tpl" && b.src === t.src)) mk("＋ " + t.name, () => addBoard("tpl", { name: t.name, src: t.src }));
  mk("＋ PDF・画像から", () => { pickNoRed = false; $("#file").click(); });
  mk("＋ PDF・画像から（赤字の答えを消す）", () => { pickNoRed = true; $("#file").click(); });
}

// ---------- 宿題（ノビノートから ?hw=1a:C3,C4,C5 で開く） ----------
// その教材の問題ボードの、最初の問題のページを開く。上に細い帯、右に解説パネル（問題ごとのタブ）
const HW = (() => {
  const v = qp("hw"); if (!v) return null;
  const [src, list] = v.split(":");
  const ids = (list || "").split(",").map((x) => x.trim()).filter((x) => /^[A-Z][0-9]{1,3}$/.test(x));
  return TEMPLATES.find((t) => t.src === src) && ids.length ? { src, ids } : null;
})();
let hwStarted = false;
const hwState = { i: 0, kai: null, open: false, tab: null, done: {} };
const hwLabel = (id) => { const it = hwState.kai && hwState.kai.items[id]; return (it ? it.t : id.replace(/^([A-Z])/, "$1 問")).replace(/\s+/g, ""); };
function hwPageOf(id) {
  const k = hwState.kai; if (!k) return undefined;
  const p = k.pages.findIndex((ids) => ids.includes(id));
  return p < 0 ? undefined : (k.qp ? k.qp[p] : p);
}
// 宿題の「やった」：rooms/{部屋}/hw/{教材}/{問題ID} = { r: 役割, at: 時刻 }。ノビノートもここを読む
function hwDoneToggle() {
  const id = HW.ids[hwState.i]; if (!id) return;
  set(rref(`hw/${HW.src}/${id}`), hwState.done[id] ? null : { r: S.role, at: serverTimestamp() });
}
async function hwStart() {
  unsubs.push(onValue(rref(`hw/${HW.src}`), (snap) => { hwState.done = snap.val() || {}; hwRender(); }));
  hwState.kai = await loadKaisetsu(HW.src);
  $("#hwbar").hidden = false; resize();
  hwGo(0, true);
}
// 宿題の i 番目の問題のページへ（授業中の生徒は先生のボードが優先）
function hwGo(i, first) {
  hwState.i = Math.max(0, Math.min(HW.ids.length - 1, i));
  const id = HW.ids[hwState.i], pg = hwPageOf(id);
  hwState.tab = id;
  if (coaching()) { hwRender(); return; }
  const b = S.boards.find((x) => x.kind === "tpl" && x.src === HW.src);
  if (b) gotoBoard(b.id, { pg: pg ?? (first ? 0 : S.pg) });
  else if (S.tplIndex[HW.src] || first) {
    const t = TEMPLATES.find((x) => x.src === HW.src);
    addBoard("tpl", { name: t.name, src: HW.src }, pg ?? 0);
  }
  hwRender();
}
// 宿題のとき（授業中ではないとき）は、宿題の問題があるページだけ開ける
function hwLimit() { return hwLimitFor(curBoard()); }
function hwLimitFor(b) {
  if (!HW || !hwState.kai || coaching()) return null;
  if (!b || b.kind !== "tpl" || b.src !== HW.src) return null;
  const set = new Set();
  hwState.kai.pages.forEach((ids, p) => { if (ids.some((id) => HW.ids.includes(id))) set.add(p); });
  return set.size ? set : null;
}
function hwPageOK(p) { const L = hwLimit(); return !L || L.has(p); }
// 今のページから d の向きに、開けるいちばん近いページ（なければ null）
function stepPg(d) {
  const n = S.layout && S.layout.id === S.bid ? S.layout.n : Infinity;
  for (let p = S.pg + d; p >= 0 && p < n; p += d) { if (hwPageOK(p)) return p; if (!hwLimit()) return p; }
  return null;
}
function hwRender() {
  if (!HW) return;
  const ids = HW.ids;
  $("#hwTitle").textContent = `宿題　${hwLabel(ids[0])}${ids.length > 1 ? "〜" + hwLabel(ids[ids.length - 1]) : ""}`;
  $("#hwNow").textContent = `${hwLabel(ids[hwState.i])}（${hwState.i + 1}/${ids.length}）`;
  $("#hwPrev").disabled = hwState.i <= 0;
  $("#hwNext").disabled = hwState.i >= ids.length - 1;
  $("#hwKai").classList.toggle("on", hwState.open);
  const did = !!hwState.done[ids[hwState.i]];
  $("#hwDone").classList.toggle("on", did);
  $("#hwDone").textContent = did ? "やった" : "やった？";
  $("#hwCount").textContent = `${ids.filter((x) => hwState.done[x]).length}/${ids.length}問`;
  $("#kaipanel").hidden = !hwState.open;
  panelLayout();
  if (hwState.open) renderKaiPanel();
}
function renderKaiPanel() {
  const k = hwState.kai, tabs = $("#kaiTabs"), body = $("#kaiBody");
  tabs.innerHTML = "";
  if (!k) { body.innerHTML = '<div class="empty">この教材の解説は準備中です</div>'; return; }
  const b = curBoard();
  const keys = b && b.kind === "tpl" && b.src === HW.src && S.pg >= 0 ? (k.pages[S.pg] || []) : [];
  if (!keys.length) { body.innerHTML = '<div class="empty">このページの解説はありません</div>'; return; }
  if (!keys.includes(hwState.tab)) hwState.tab = keys[0];
  for (const id of keys) {
    const t = document.createElement("button");
    t.textContent = hwLabel(id).replace(/^[A-Z]/, "");
    t.className = id === hwState.tab ? "on" : "";
    if (HW.ids.includes(id)) t.classList.add("hw");
    t.onclick = () => { hwState.tab = id; renderKaiPanel(); };
    tabs.appendChild(t);
  }
  renderItem(body, k.items[hwState.tab]);
  body.scrollTop = 0;
}

// ---------- 先生の解説パネル（宿題でないとき、先生の画面の右に小さく出し続ける） ----------
// 今のページの問題ごと・小問（1）（2）…ごとに、答えと解説を出す
const tk = { open: store.get("teachKai", true), tab: null, sub: 0, src: null, kai: null };
async function teachKai() {
  if (HW || S.role !== "teacher") return;
  const b = curBoard(), panel = $("#kaipanel");
  const src = b && b.kind === "tpl" && S.pg >= 0 ? b.src : null;
  if (src && tk.src !== src) { tk.src = src; tk.kai = await loadKaisetsu(src); loadKatex(); }
  const keys = src && tk.kai ? (tk.kai.pages[S.pg] || []) : [];
  const show = keys.length > 0;
  panel.classList.add("teach");
  panel.hidden = !(show && tk.open);
  $("#kaiOpen").hidden = !(show && !tk.open);
  panelLayout();
  if (!show || !tk.open) return;
  if (!keys.includes(tk.tab)) { tk.tab = keys[0]; tk.sub = 0; }
  const tabs = $("#kaiTabs"), body = $("#kaiBody");
  tabs.innerHTML = "";
  for (const id of keys) {
    const t = document.createElement("button");
    t.textContent = hwLabelOf(tk.kai, id).replace(/^[A-Z]/, "");
    t.className = id === tk.tab ? "on" : "";
    t.onclick = () => { tk.tab = id; tk.sub = 0; teachKai(); };
    tabs.appendChild(t);
  }
  const it = tk.kai.items[tk.tab];
  if (!it) { renderItem(body, null); return; }
  // 小問ごとに分ける：<h3>(1) …</h3> から次の <h3> まで
  const parts = it.h.split(/(?=<h3>)/), head = parts[0].startsWith("<h3>") ? "" : parts.shift();
  if (tk.sub >= parts.length) tk.sub = 0;
  if (parts.length > 1) {
    const row = document.createElement("div"); row.className = "subtabs";
    parts.forEach((p, i) => {
      const m = p.match(/^<h3>\s*(\([^)]*\)|（[^）]*）)/);
      const t = document.createElement("button");
      t.textContent = m ? m[1].replace(/[（）]/g, (c) => (c === "（" ? "(" : ")")) : String(i + 1);
      t.className = i === tk.sub ? "on" : "";
      t.onclick = () => { tk.sub = i; teachKai(); };
      row.appendChild(t);
    });
    tabs.appendChild(row);
  }
  renderItem(body, { t: it.t, s: it.s, h: head + (parts.length ? parts[tk.sub] : "") });
  body.scrollTop = 0;
}
const hwLabelOf = (k, id) => { const it = k && k.items[id]; return (it ? it.t : id.replace(/^([A-Z])/, "$1 問")).replace(/\s+/g, ""); };
// ---------- 参加者・ボード合わせ・消えるペン・カーソル ----------
// 授業中の先生（いないときは null）。生徒は授業中だけボードを先生に合わせる。いないときは自由
function teacherNow() {
  for (const [uid, m] of Object.entries(S.members)) if (uid !== S.uid && m.r === "teacher" && m.bd) return m;
  return null;
}
const coaching = () => S.role === "student" && !!teacherNow();
// 同じボードで、自分と違うページを開いている相手（生徒には先生、先生には生徒）
function otherPage() {
  for (const [uid, m] of Object.entries(S.members)) {
    if (uid === S.uid || m.r === S.role || m.bd !== S.bid) continue;
    if (typeof m.pg === "number" && m.pg >= 0 && m.pg !== S.pg) return { pg: m.pg, who: m.r === "teacher" ? "先生" : (m.n || "生徒") };
  }
  return null;
}
function onMembers() {
  const now = performance.now();
  S.membersLoaded = true;
  for (const s of S.strokes.values()) if (!s.d && !s.local && !S.members[s.u]) { s.d = true; dirtyBase = dirtyLive = true; }
  for (const [uid, m] of Object.entries(S.members)) {
    if (uid === S.uid) continue;
    // 授業中（先生がいるとき）：生徒のボードは必ず先生と同じにする。
    // ページは生徒が自由に変えられる。先生がページを変えたときだけ、そのページに合わせる
    if (S.role === "student" && m.r === "teacher" && m.bd) {
      const pg = typeof m.pg === "number" && m.pg >= 0 ? m.pg : undefined;
      const mk = keyOf(m.bd, pg ?? -1);
      const changed = mk !== S.lastBd[uid];
      S.lastBd[uid] = mk;
      if (m.bd !== S.bid) {
        if (S.boards.find((b) => b.id === m.bd)) gotoBoard(m.bd, { remote: true, pg });
        else { S.pendingBd = m.bd; if (pg !== undefined) S.boardPg.set(m.bd, pg); }
      } else if (changed && pg !== undefined && pg !== S.pg) gotoBoard(m.bd, { remote: true, pg });
    }
    // カーソル
    if (m.cn && m.cn !== (S.cursors[uid] && S.cursors[uid].n)) {
      const first = !S.cursors[uid];
      S.cursors[uid] = { x: m.cx, y: m.cy, bd: m.cb, n: m.cn, t: first ? -1e9 : now };
      dirtyLive = true;
    }
    // 消えるペン
    if (m.lzn && m.lzn !== (S.lasers[uid] && S.lasers[uid].n)) {
      const L = S.lasers[uid] || (S.lasers[uid] = { n: 0, strokes: [], last: 0 });
      L.n = m.lzn;
      const parts = String(m.lz || "").split("|");
      const bd = parts[0], mode = parts.length > 2 ? parts[1] : "trail", body = parts[parts.length - 1];
      L.mode = mode;
      if (bd === S.key && body) {
        if (mode === "dot") L.strokes = [];
        if (body.startsWith("!") || !L.strokes.length) L.strokes.push([]);
        const cur = L.strokes[L.strokes.length - 1];
        for (const t of body.replace(/^!/, "").split(";")) { const a = t.split(","); if (a.length === 2) cur.push([+a[0], +a[1]]); }
        L.last = now;
        dirtyLive = true;
      }
    }
  }
  if (HW && hwStarted && S.bid && !hwPageOK(S.pg)) gotoBoard(S.bid, { pg: S.pg });
  renderMembers();
  renderPageBar();
  if (!$("#boards").hidden) renderBoardList();
}
// 右下：相手を小さな丸（頭文字）で出す。押すと名前
function renderMembers() {
  const box = $("#members");
  box.innerHTML = "";
  for (const [uid, m] of Object.entries(S.members)) {
    if (uid === S.uid) continue;
    const el = document.createElement("button");
    const away = m.bd && (m.bd !== S.bid || (typeof m.pg === "number" && m.pg !== S.pg));
    el.className = "av" + (away ? " away" : "");
    el.textContent = (m.n || "?").slice(0, 1);
    el.style.borderColor = ROLE_COLOR[m.r] || "#888";
    el.style.setProperty("--pc", m.pc || "#1f2328");
    const label = `${m.n}${away ? "（別のページ）" : ""}`;
    el.title = label; el.setAttribute("aria-label", label);
    el.onclick = () => toast(label, 1500);
    box.appendChild(el);
  }
}

// ---------- 表示の位置と大きさ（無限に広がる紙） ----------
const stage = $("#stage"), baseC = $("#base"), liveC = $("#live");
const bctx = baseC.getContext("2d"), lctx = liveC.getContext("2d");
let dpr = 1, vw = 0, vh = 0, topInset = 56;

function resize() {
  dpr = Math.min(window.devicePixelRatio || 1, 3);
  vw = stage.clientWidth; vh = stage.clientHeight;
  for (const c of [baseC, liveC]) { c.width = Math.round(vw * dpr); c.height = Math.round(vh * dpr); }
  topInset = $("#bar").getBoundingClientRect().bottom;
  document.documentElement.style.setProperty("--bar-h", topInset + "px");
  if (!$("#hwbar").hidden) topInset = $("#hwbar").getBoundingClientRect().bottom;
  document.documentElement.style.setProperty("--panel-top", topInset + "px");
  if (!S.fitted) fitView(); else panelLayout();
  dirtyBase = dirtyLive = true;
}
// 紙に使える幅：右に解説パネルが出ているときは、その分を引く（スマホの幅では下に出るので引かない）
const freeW = () => { const p = $("#kaipanel"); return p.hidden || vw <= 640 ? vw : vw - p.offsetWidth; };
const scaleFor = (w) => Math.min((w - 24) / W, 1.6 * (w / 1100));
const baseScale = () => scaleFor(vw);
function fitView() {
  if (!vw) return;
  const w = freeW(), s = scaleFor(w);
  S.view.s = s;
  S.view.x = (w - W * s) / 2;
  S.view.y = topInset + 12;
  S.view.w = w; S.view.t = topInset;
  S.fitted = true;
  dirtyBase = dirtyLive = true;
}
// 使える幅が変わったとき（解説パネルの開け閉め・iPad の向き）に、問題のページが隠れないように合わせ直す。
// 幅いっぱいに出していたら新しい幅いっぱいに、自分で拡大していたら大きさはそのままで横にずらすだけ
function relayout() {
  const v = S.view, w = freeW(), old = v.w ?? vw, oldT = v.t ?? topInset;
  if (!vw || (w === old && topInset === oldT)) return;
  v.w = w; v.t = topInset;
  v.y += topInset - oldT;
  if (w === old || !isDoc(curBoard())) { dirtyBase = dirtyLive = true; return; }
  const fit = scaleFor(old);
  if (Math.abs(v.s / fit - 1) < 0.03 && Math.abs(v.x - (old - W * v.s) / 2) < 60) {
    const s = scaleFor(w);
    v.y = topInset + (v.y - topInset) * (s / v.s);
    v.s = s; v.x = (w - W * s) / 2;
  } else v.x += (w - old) / 2;
  dirtyBase = dirtyLive = true;
}
// 下のページ送り・お知らせ・相手の丸を、解説パネルに重ならない所に置く
function panelLayout() {
  const p = $("#kaipanel"), root = document.documentElement.style, bottom = !p.hidden && vw <= 640;
  root.setProperty("--free-w", freeW() + "px");
  root.setProperty("--panel-w", vw - freeW() + "px");
  root.setProperty("--panel-b", (bottom ? p.offsetHeight : 0) + "px");
  relayout();
}
function zoomTo(ns, cx, cy) {
  const v = S.view, b = baseScale();
  ns = Math.min(Math.max(ns, b * 0.12), b * 8);
  const k = ns / v.s;
  v.x = cx - (cx - v.x) * k; v.y = cy - (cy - v.y) * k; v.s = ns;
  dirtyBase = dirtyLive = true;
}
function toPage(e) {
  const r = stage.getBoundingClientRect();
  return [(e.clientX - r.left - S.view.x) / S.view.s, (e.clientY - r.top - S.view.y) / S.view.s];
}
function toScreen(x, y) { return [x * S.view.s + S.view.x, y * S.view.s + S.view.y]; }
function visibleRect() {
  const v = S.view;
  return [-v.x / v.s, -v.y / v.s, (vw - v.x) / v.s, (vh - v.y) / v.s];
}

// ---------- 線の形 ----------
// ペンは「太さごとにまとめた線」を丸い端で重ねて描く。輪郭を塗る方式で出ていた細い切れ目が出ない
function widthAt(s, p) {
  if (s.k === "hl") return s.w;
  if (!s.pr) return s.w * 0.85;
  return s.w * Math.min(1.35, Math.max(0.35, 0.3 + 1.0 * p));
}
function inkShape(s, pts) {
  const n = pts.length, out = [];
  if (!n) return out;
  if (n === 1) {
    const path = new Path2D(), r = widthAt(s, pts[0][2]) / 2;
    path.arc(pts[0][0], pts[0][1], Math.max(r, 0.5), 0, Math.PI * 2);
    return [{ fill: true, path }];
  }
  const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  if (s.sh) {
    // 図形：点をまっすぐつなぎ、角はとがらせる（閉じた形は閉じる）
    const path = new Path2D();
    path.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < n; i++) path.lineTo(pts[i][0], pts[i][1]);
    const closed = Math.hypot(pts[0][0] - pts[n - 1][0], pts[0][1] - pts[n - 1][1]) < 1;
    if (closed) path.closePath();
    return [{ w: s.k === "hl" ? s.w : widthAt(s, pts[0][2]), path, sharp: true }];
  }
  if (s.k === "hl") {
    const path = new Path2D();
    path.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < n; i++) {
      if (i < n - 1) { const e = mid(pts[i], pts[i + 1]); path.quadraticCurveTo(pts[i][0], pts[i][1], e[0], e[1]); }
      else path.lineTo(pts[i][0], pts[i][1]);
    }
    return [{ w: s.w, path }];
  }
  const step = Math.max(0.1, s.w * 0.05), map = new Map();
  let start = pts[0];
  for (let i = 1; i < n; i++) {
    const end = i < n - 1 ? mid(pts[i], pts[i + 1]) : pts[i];
    const pr = (pts[i - 1][2] + pts[i][2] * 2 + (pts[i + 1] || pts[i])[2]) / 4;
    const w = Math.round(widthAt(s, pr) / step) * step;
    let path = map.get(w);
    if (!path) { path = new Path2D(); map.set(w, path); }
    path.moveTo(start[0], start[1]);
    if (i < n - 1) path.quadraticCurveTo(pts[i][0], pts[i][1], end[0], end[1]);
    else path.lineTo(end[0], end[1]);
    start = end;
  }
  for (const [w, path] of map) out.push({ w, path });
  return out;
}
function strokeShape(s) {
  if (s.shape && s.shapeN === s.pts.length) return s.shape;
  s.shape = inkShape(s, s.pts); s.shapeN = s.pts.length;
  return s.shape;
}
function drawInk(ctx, s, shape) {
  ctx.save();
  if (s.k === "hl") { ctx.globalAlpha = HL_ALPHA; ctx.lineCap = "square"; } else ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.strokeStyle = s.c; ctx.fillStyle = s.c;
  for (const part of shape) {
    if (part.fill) ctx.fill(part.path);
    else {
      if (part.sharp) { ctx.lineJoin = "miter"; ctx.miterLimit = 10; } else ctx.lineJoin = "round";
      ctx.lineWidth = part.w; ctx.stroke(part.path);
    }
  }
  ctx.restore();
}
function bbox(s) {
  if (s.bb && s.bbN === s.pts.length) return s.bb;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of s.pts) { if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0]; if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1]; }
  const h = s.w * 0.7 + 1;
  s.bb = [x0 - h, y0 - h, x1 + h, y1 + h]; s.bbN = s.pts.length;
  return s.bb;
}

// ---------- 描画 ----------
function drawBackground(c, rect) {
  const b = curBoard(), [x0, y0, x1, y1] = rect, s = S.view.s;
  c.fillStyle = "#fff";
  c.fillRect(x0, y0, x1 - x0, y1 - y0);
  if (!b) return;
  if (b.kind === "free") {
    let g = 25;
    while (g * s < 7) g *= 5;
    c.lineWidth = 1 / s;
    if (b.bg === "grid") {
      c.strokeStyle = "#dde3ea"; c.beginPath();
      for (let x = Math.floor(x0 / g) * g; x < x1; x += g) { c.moveTo(x, y0); c.lineTo(x, y1); }
      for (let y = Math.floor(y0 / g) * g; y < y1; y += g) { c.moveTo(x0, y); c.lineTo(x1, y); }
      c.stroke();
    } else if (b.bg === "lines") {
      const lg = g * 1.6; c.strokeStyle = "#d5dde6"; c.beginPath();
      for (let y = Math.floor(y0 / lg) * lg; y < y1; y += lg) { c.moveTo(x0, y); c.lineTo(x1, y); }
      c.stroke();
    } else if (b.bg === "dots") {
      c.fillStyle = "#c3ccd6"; const r = 1.4 / s;
      if ((x1 - x0) / g * (y1 - y0) / g < 40000)
        for (let x = Math.floor(x0 / g) * g; x < x1; x += g) for (let y = Math.floor(y0 / g) * g; y < y1; y += g) c.fillRect(x - r, y - r, 2 * r, 2 * r);
    }
    return;
  }
  // 問題のページ（1ページずつ）。まわりの余白にも書ける
  const L = S.layout; if (!L || L.id !== S.bid) return;
  const i = S.pg, ph = L.hs[i] || 1414;
  c.save();
  c.shadowColor = "rgba(0,0,0,.16)"; c.shadowBlur = 10 * dpr; c.shadowOffsetY = 2 * dpr;
  c.fillStyle = "#fff"; c.fillRect(0, 0, W, ph);
  c.restore();
  c.strokeStyle = "#e2e0da"; c.lineWidth = 1 / s; c.strokeRect(0, 0, W, ph);
  const img = pageImage(L.base, i);
  if (img) c.drawImage(img, 0, 0, W, ph);
  else { c.fillStyle = "#b8b6ae"; c.font = `${16 / Math.max(s, 0.3)}px sans-serif`; c.fillText("読み込み中…", 40, 60); }
  // となりのページを先に読んでおく
  if (i + 1 < L.n) pageImage(L.base, i + 1);
  if (i > 0) pageImage(L.base, i - 1);
}
function drawInkAll(ctx, skip) {
  // 蛍光ペンを下に、ペンを上に
  for (const pass of ["hl", "pen"]) {
    for (const s of S.strokes.values()) {
      if (s.k !== pass || !s.d || !s.pts.length || (skip && skip.has(s.id))) continue;
      drawInk(ctx, s, strokeShape(s));
    }
  }
}
function drawBase() {
  const c = bctx, v = S.view;
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.fillStyle = "#fff";
  c.fillRect(0, 0, baseC.width, baseC.height);
  c.setTransform(dpr * v.s, 0, 0, dpr * v.s, dpr * v.x, dpr * v.y);
  drawBackground(c, visibleRect());
  drawInkAll(c, S.move ? S.sel.ids : null);
}

// 先生だけ：授業の画面共有ページに「問題」と「解答・解説」のどちらを映すか
let shareMode = "q";
function renderShareBtn() {
  const b = curBoard(), btn = $("#shareBtn");
  const show = S.role === "teacher" && b && b.kind === "tpl";
  btn.hidden = !show;
  btn.classList.toggle("on", shareMode === "a");
  btn.querySelector("span").textContent = shareMode === "a" ? "共有：解説" : "共有：問題";
  btn.title = shareMode === "a" ? "画面共有に解答・解説を映しています（押すと問題に戻す）" : "画面共有に問題を映しています（押すと解答・解説に変える）";
}
function toggleShareMode() {
  set(rref("share/mode"), shareMode === "a" ? "q" : "a");
}

// 消えるペン（GoodNotes のレーザーポインターに合わせる）
// 「線」：赤く光る線が残り、ペンを離して約1秒で消える。「点」：ペン先に赤く光る点だけ出る
const LASER_HOLD = 650, LASER_FADE = 350;
function laserPath(pts) {
  const path = new Path2D();
  path.moveTo(pts[0][0], pts[0][1]);
  if (pts.length === 1) path.lineTo(pts[0][0] + 0.01, pts[0][1]);
  for (let i = 1; i < pts.length; i++) {
    if (i < pts.length - 1) path.quadraticCurveTo(pts[i][0], pts[i][1], (pts[i][0] + pts[i + 1][0]) / 2, (pts[i][1] + pts[i + 1][1]) / 2);
    else path.lineTo(pts[i][0], pts[i][1]);
  }
  return path;
}
function laserDot(c, p, s) {
  c.shadowColor = "rgba(255,0,0,.95)"; c.shadowBlur = 18 * dpr;
  c.fillStyle = "rgba(255,30,30,.55)"; c.beginPath(); c.arc(p[0], p[1], 9 / s, 0, Math.PI * 2); c.fill();
  c.shadowBlur = 8 * dpr;
  c.fillStyle = "#ff1f1f"; c.beginPath(); c.arc(p[0], p[1], 5.5 / s, 0, Math.PI * 2); c.fill();
  c.shadowBlur = 0;
  c.fillStyle = "rgba(255,240,240,.95)"; c.beginPath(); c.arc(p[0], p[1], 2.2 / s, 0, Math.PI * 2); c.fill();
}
function drawLaser(c, L, now, holding) {
  if (!L || !L.strokes.length) return false;
  const age = holding ? 0 : now - L.last;
  if (age > LASER_HOLD + LASER_FADE) { L.strokes = []; return false; }
  const a = age < LASER_HOLD ? 1 : 1 - (age - LASER_HOLD) / LASER_FADE;
  const s = S.view.s, live = holding || now - L.last < 150;
  c.save();
  c.globalAlpha = a; c.lineCap = "round"; c.lineJoin = "round";
  const lastStroke = L.strokes[L.strokes.length - 1];
  if (L.mode !== "dot") {
    for (const pts of L.strokes) {
      if (!pts.length) continue;
      const path = laserPath(pts);
      c.shadowColor = "rgba(255,0,0,.9)"; c.shadowBlur = 16 * dpr;
      c.strokeStyle = "rgba(255,30,30,.35)"; c.lineWidth = 9 / s; c.stroke(path);
      c.shadowBlur = 6 * dpr;
      c.strokeStyle = "#ff1f1f"; c.lineWidth = 4 / s; c.stroke(path);
      c.shadowBlur = 0;
      c.strokeStyle = "rgba(255,225,225,.9)"; c.lineWidth = 1.2 / s; c.stroke(path);
    }
  }
  // ペン先の光る点（書いている間・点のとき）
  if (lastStroke && lastStroke.length && (live || L.mode === "dot")) laserDot(c, lastStroke[lastStroke.length - 1], s);
  c.restore();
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
    drawInk(c, s, inkShape(s, pts));
  }
  // 動かしている選択
  if (S.move && S.sel) {
    c.save(); applySelTransform(c, S.move);
    for (const pass of ["hl", "pen"]) for (const id of S.sel.ids) {
      const s = S.strokes.get(id); if (s && s.k === pass) drawInk(c, s, strokeShape(s));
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
    const [x0, y0, x1, y1] = S.sel.bb;
    c.save();
    if (S.move) applySelTransform(c, S.move);
    const lw = 1.5 / v.s / (S.move && S.move.mode === "scale" ? S.move.k : 1);
    c.setLineDash([6 / v.s, 4 / v.s]); c.lineWidth = lw; c.strokeStyle = "#005aff";
    c.fillStyle = "rgba(0,90,255,.06)";
    c.fillRect(x0, y0, x1 - x0, y1 - y0);
    c.strokeRect(x0, y0, x1 - x0, y1 - y0);
    c.setLineDash([]);
    c.restore();
    if (!S.move) {
      // 取っ手：右下＝大きさ、上＝回転
      const r = 7 / v.s, ry = y0 - 30 / v.s, cx = (x0 + x1) / 2;
      c.strokeStyle = "#005aff"; c.lineWidth = 1.5 / v.s;
      c.beginPath(); c.moveTo(cx, y0); c.lineTo(cx, ry); c.stroke();
      for (const [hx, hy] of [[x1, y1], [cx, ry]]) {
        c.fillStyle = "#fff"; c.beginPath(); c.arc(hx, hy, r, 0, Math.PI * 2); c.fill(); c.stroke();
      }
    }
  }
  // 消しゴムの円
  if (S.erase && S.erase.cur) {
    const r = WIDTHS.eraser[S.widthIdx.eraser];
    c.lineWidth = 1.5 / v.s; c.strokeStyle = "rgba(0,0,0,.45)"; c.fillStyle = "rgba(255,255,255,.4)";
    c.beginPath(); c.arc(S.erase.cur[0], S.erase.cur[1], r, 0, Math.PI * 2); c.fill(); c.stroke();
  }
  anim = drawLaser(c, S.myLaser, now, active && active.mode === "laser") || anim;
  for (const L of Object.values(S.lasers)) anim = drawLaser(c, L, now, false) || anim;
  anim = drawCursors(c, now) || anim;
  return anim;
}

let lastFlush = 0, liveAnim = false;
function frame() {
  requestAnimationFrame(frame);
  const now = performance.now();
  if (S.drawing && !S.drawing.snapped && now - S.drawing.holdAt > SNAP_HOLD_MS && S.drawing.s.pts.length > 4) trySnap();
  if (S.drawing && now - lastFlush >= FLUSH_MS) { flushStroke(false); lastFlush = now; }
  if (S.myLaser && S.myLaser.pending.length) flushLaser();
  if (S.myCursor && now - S.cursorAt >= CURSOR_MS) flushCursor();
  if (dirtyBase) { dirtyBase = false; drawBase(); }
  if (dirtyLive || liveAnim) { dirtyLive = false; liveAnim = drawLive(); }
  if (S.sel) placeSelMenu();
}

// ---------- 書く（自分の線を送る） ----------
function pressureOf(e) { return e.pointerType === "pen" ? (e.pressure > 0 ? e.pressure : 0.5) : 0.5; }

function beginStroke(e) {
  const k = S.tool;
  const id = push(rref(inkPath(S.key))).key;
  const s = { id, u: S.uid, k, c: S.color[k], w: WIDTHS[k][S.widthIdx[k]], pr: e.pointerType === "pen", v: 0,
    d: false, pts: [], keys: 0, local: true };
  S.strokes.set(id, s);
  S.drawing = { s, key: S.key, bid: S.bid, pg: S.pg, sent: 0, seq: 0, created: false, pred: [], snapped: false, holdAt: performance.now(), holdPos: [e.clientX, e.clientY] };
  addPoints(e);
  flushStroke(false); // 最初の点はすぐ送る
  lastFlush = performance.now();
}
function addPoints(e) {
  const D = S.drawing; if (!D || D.snapped) return;
  // ペン先が止まっているかを見る（図形の補正用）。画面で3px以上動いたら時計を戻す
  if (Math.hypot(e.clientX - D.holdPos[0], e.clientY - D.holdPos[1]) > 3) { D.holdAt = performance.now(); D.holdPos = [e.clientX, e.clientY]; }
  const list = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
  for (const ev of (list.length ? list : [e])) {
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
  if (D.rewrite) {
    // 図形に直したときは、線を丸ごと書きかえる（版を上げると相手も読み直す）
    D.rewrite = false;
    upd.p = { [chunkKey(0)]: encode(s.pts) }; upd.v = s.v; if (s.sh) upd.sh = 1;
    D.sent = s.pts.length; D.seq = 1;
  }
  if (D.sent < s.pts.length) {
    upd[`p/${chunkKey(D.seq++)}`] = encode(s.pts.slice(D.sent));
    D.sent = s.pts.length;
  }
  if (!D.created) { Object.assign(upd, { u: s.u, k: s.k, c: s.c, w: s.w, pr: s.pr ? 1 : 0, v: 0, at: serverTimestamp() }); D.created = true; }
  if (final) upd.d = true;
  if (!Object.keys(upd).length) return;
  if (DEBUG) dbg.sent.push({ id: s.id, n: D.sent, d: !!final, t: Date.now() });
  update(rref(inkPath(D.key, s.id)), upd);
}
function endStroke(cancel) {
  const D = S.drawing; if (!D) return;
  S.drawing = null;
  if (cancel) {
    S.strokes.delete(D.s.id);
    if (D.created) set(rref(inkPath(D.key, D.s.id)), null);
    dirtyLive = true;
    return;
  }
  D.pred = [];
  flushStroke(true, D);
  D.s.d = true;
  if (D.s.k === "pen" && !D.snapped && S.scribble === "on" && scribbleErase(D)) { dirtyBase = dirtyLive = true; return; }
  pushUndo({ t: "add", key: D.key, bid: D.bid, pg: D.pg, items: [{ id: D.s.id, data: toData(D.s) }] });
  dirtyBase = dirtyLive = true;
}

// ---------- ぐしゃぐしゃ書いて消す ----------
// ペンで同じ所を何度も行き来すると、その下の線を消す（ぐしゃぐしゃの線も消える）
function isScribble(pts) {
  if (pts.length < 12) return false;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, len = 0;
  for (const p of pts) { x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]); }
  for (let i = 1; i < pts.length; i++) len += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  const diag = Math.hypot(x1 - x0, y1 - y0);
  if (diag < 15 || diag > 420 || len < diag * 4) return false;
  // 線どうしの平均の間かく（面積÷長さ）。斜線で塗るときは間があく、ぐしゃぐしゃは詰まる
  if ((x1 - x0) * (y1 - y0) / len > 7) return false;
  // 一定の間隔に並べ直して、折り返し（120度以上の向きの変化）を数える
  const step = Math.max(2, diag / 25), rs = [pts[0]];
  for (const p of pts) { const q = rs[rs.length - 1]; if (Math.hypot(p[0] - q[0], p[1] - q[1]) >= step) rs.push(p); }
  let turns = 0;
  for (let i = 2; i < rs.length; i++) {
    const ax = rs[i - 1][0] - rs[i - 2][0], ay = rs[i - 1][1] - rs[i - 2][1], bx = rs[i][0] - rs[i - 1][0], by = rs[i][1] - rs[i - 1][1];
    const cos = (ax * bx + ay * by) / (Math.hypot(ax, ay) * Math.hypot(bx, by) || 1);
    if (cos < -0.5) turns++;
  }
  return turns >= 6;
}
function scribbleErase(D) {
  const sc = D.s;
  if (!isScribble(sc.pts)) return false;
  const bb = bbox(sc), pad = 4;
  const targets = [];
  for (const s of S.strokes.values()) {
    if (s === sc || !s.d || !s.pts.length) continue;
    let inside = 0;
    for (const p of s.pts) if (p[0] >= bb[0] - pad && p[0] <= bb[2] + pad && p[1] >= bb[1] - pad && p[1] <= bb[3] + pad) inside++;
    if (inside / s.pts.length < 0.75) continue;
    // 線の大部分が、ぐしゃぐしゃの線に塗りつぶされているか（ふちを1回かすっただけは消さない）
    let hit = 0, tot = 0;
    for (let i = 0; i < s.pts.length; i += 2) {
      tot++;
      for (let j = 1; j < sc.pts.length; j++) {
        if (distSeg(s.pts[i][0], s.pts[i][1], sc.pts[j - 1][0], sc.pts[j - 1][1], sc.pts[j][0], sc.pts[j][1]) < sc.w + s.w + 4) { hit++; break; }
      }
    }
    if (tot && hit / tot >= 0.6) targets.push(s);
  }
  if (!targets.length) return false;
  // 元に戻すと、消えた線とぐしゃぐしゃの線の両方が戻る
  const upd = { [inkPath(D.key, sc.id)]: null }, items = [{ id: sc.id, before: toData(sc), after: null }];
  S.strokes.delete(sc.id);
  for (const s of targets) { items.push({ id: s.id, before: toData(s), after: null }); upd[inkPath(D.key, s.id)] = null; S.strokes.delete(s.id); }
  roomUpdate(upd);
  pushUndo({ t: "multi", key: D.key, bid: D.bid, pg: D.pg, items });
  toast(`${targets.length}本の線を消しました（元に戻すで戻せます）`, 1500);
  return true;
}

// ---------- 図形の補正（描いてペン先を止めると、きれいな形になる） ----------
const SNAP_HOLD_MS = 550;
function trySnap() {
  const D = S.drawing, s = D.s;
  D.holdAt = Infinity; // 1画で1回だけ試す
  const shape = recognize(s.pts);
  if (!shape) return;
  const pr = s.pts.reduce((a, p) => a + p[2], 0) / s.pts.length;
  s.pts = shape.map(([x, y]) => [x, y, pr]);
  s.shape = null; s.bb = null;
  s.v = (s.v || 0) + 1;
  s.sh = true;
  D.snapped = true; D.rewrite = true; D.pred = [];
  flushStroke(false); lastFlush = performance.now();
  dirtyLive = true;
}
function rdp(pts, eps) {
  if (pts.length < 3) return pts.slice();
  let idx = 0, dmax = 0;
  const a = pts[0], b = pts[pts.length - 1];
  for (let i = 1; i < pts.length - 1; i++) {
    const d = distSeg(pts[i][0], pts[i][1], a[0], a[1], b[0], b[1]);
    if (d > dmax) { dmax = d; idx = i; }
  }
  if (dmax <= eps) return [a, b];
  return rdp(pts.slice(0, idx + 1), eps).slice(0, -1).concat(rdp(pts.slice(idx), eps));
}
function lineFill(a, b, n = 24) {
  const out = [];
  for (let i = 0; i <= n; i++) out.push([a[0] + (b[0] - a[0]) * i / n, a[1] + (b[1] - a[1]) * i / n]);
  return out;
}
// 線・円・だ円・三角形・四角形を見分ける。どれでもなければ null
function recognize(raw) {
  const pts = raw.map((p) => [p[0], p[1]]);
  let len = 0;
  for (let i = 1; i < pts.length; i++) len += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  if (len < 25) return null;
  const A = pts[0], B = pts[pts.length - 1];
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of pts) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  const w = x1 - x0, h = y1 - y0, diag = Math.hypot(w, h);
  const gap = Math.hypot(B[0] - A[0], B[1] - A[1]);
  // まっすぐな線
  let dev = 0;
  for (const p of pts) dev = Math.max(dev, distSeg(p[0], p[1], A[0], A[1], B[0], B[1]));
  if (gap > len * 0.85 && dev < Math.max(3, gap * 0.06)) return [A, B];
  // 閉じた形（始まりと終わりが近い）
  if (gap > Math.max(diag * 0.3, 12)) return null;
  // 角を数えて、三角形・四角形
  const ring = pts.slice();
  const corners = rdp(ring, diag * 0.09);
  let poly = corners.slice(0, -1);
  if (poly.length >= 2 && Math.hypot(poly[0][0] - B[0], poly[0][1] - B[1]) < diag * 0.12 && corners.length > 1) poly = corners.slice(0, -1);
  const polyErr = (vs) => {
    let e = 0;
    for (const p of pts) {
      let m = Infinity;
      for (let i = 0; i < vs.length; i++) { const a = vs[i], b = vs[(i + 1) % vs.length]; m = Math.min(m, distSeg(p[0], p[1], a[0], a[1], b[0], b[1])); }
      e += m;
    }
    return e / pts.length;
  };
  if ((poly.length === 3 || poly.length === 4) && polyErr(poly) < diag * 0.045) {
    let vs = poly;
    if (vs.length === 4) {
      // ほぼ水平・垂直なら、まっすぐな長方形にそろえる
      const axis = vs.every((p, i) => { const q = vs[(i + 1) % 4]; const ang = Math.abs(Math.atan2(q[1] - p[1], q[0] - p[0])) % (Math.PI / 2); return ang < 0.2 || ang > Math.PI / 2 - 0.2; });
      if (axis) vs = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
    }
    // 角の点だけにする（まっすぐな辺・とがった角）。最後に始めの点へ戻って閉じる
    return vs.concat([vs[0]]);
  }
  // 円・だ円（枠の中心と半径で、どれだけ合うか）
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  let a = w / 2, b = h / 2;
  if (a < 4 || b < 4) return null;
  let err = 0;
  for (const [x, y] of pts) err += Math.abs(Math.hypot((x - cx) / a, (y - cy) / b) - 1);
  err /= pts.length;
  if (err > 0.12) return null;
  if (Math.abs(a - b) / Math.max(a, b) < 0.15) a = b = (a + b) / 2;
  const out = [];
  // 書き始めの角度から一周する
  const t0 = Math.atan2((A[1] - cy) / b, (A[0] - cx) / a);
  for (let i = 0; i < 96; i++) { const t = t0 + (i / 96) * Math.PI * 2; out.push([cx + a * Math.cos(t), cy + b * Math.sin(t)]); }
  out.push(out[0].slice());
  return out;
}

// ---------- 消しゴム ----------
function distSeg(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, l = dx * dx + dy * dy;
  let t = l ? ((px - ax) * dx + (py - ay) * dy) / l : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
// 「部分」は当たった所だけ切り取り、残りを新しい線に分ける。「線ごと」は線をまるごと消す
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
    if (E.added.has(s.id)) E.added.delete(s.id); else E.orig.set(s.id, toData(s));
    upd[inkPath(S.key, s.id)] = null;
    S.strokes.delete(s.id);
    if (E.whole) continue;
    let run = [];
    const flush = () => {
      if (run.length >= 2) {
        if (run.length > 8) run = rdp(run, 0.3);
        const id = push(rref(inkPath(S.key))).key;
        const piece = { id, u: s.u, k: s.k, c: s.c, w: s.w, pr: s.pr, sh: s.sh, v: 0, d: true, pts: run, keys: 1, local: true };
        S.strokes.set(id, piece);
        const data = toData(piece);
        E.added.set(id, data);
        upd[inkPath(S.key, id)] = data;
      }
      run = [];
    };
    pts.forEach((p, i) => { if (keep[i]) run.push(p); else flush(); });
    flush();
  }
  if (Object.keys(upd).length) { roomUpdate(upd); dirtyBase = true; }
}
function endErase() {
  const E = S.erase; S.erase = null;
  const items = [];
  for (const [id, data] of E.orig) items.push({ id, before: data, after: E.added.get(id) || null });
  for (const [id, data] of E.added) if (!E.orig.has(id)) items.push({ id, before: null, after: data });
  if (items.length) pushUndo({ t: "multi", key: S.key, bid: S.bid, pg: S.pg, items });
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
function setSel(ids) {
  S.sel = { ids, bb: selBox(ids) }; $("#selmenu").hidden = false; $("#selColors").hidden = true;
  const box = $("#selColors"); box.innerHTML = "";
  for (const [c, name] of COLORS.pen) {
    const b = document.createElement("button"); b.className = "sw"; b.style.background = c; b.title = name; b.setAttribute("aria-label", name);
    b.onclick = () => selColor(c); box.appendChild(b);
  }
  placeSelMenu(); dirtyLive = true;
}
function clearSel() { if (!S.sel) return; S.sel = null; S.move = null; $("#selmenu").hidden = true; dirtyBase = dirtyLive = true; }
function placeSelMenu() {
  if (!S.sel) return;
  const d = S.move && S.move.mode === "move" ? [S.move.dx, S.move.dy] : [0, 0];
  const [x0, y0, x1] = S.sel.bb;
  const [sx, sy] = toScreen((x0 + x1) / 2 + d[0], y0 + d[1]);
  const m = $("#selmenu");
  m.style.left = Math.min(Math.max(sx, 90), vw - 90) + "px";
  // 上（回転の取っ手のさらに上）に出す。上に入らないときは枠の下に出す
  const below = toScreen(0, S.sel.bb[3] + d[1])[1] + 14 + m.offsetHeight + 10;
  m.style.top = (sy - 34 - m.offsetHeight - 10 < topInset ? below : sy - 34) + "px";
}
function inSel(p) {
  if (!S.sel) return false;
  const [x0, y0, x1, y1] = S.sel.bb;
  return p[0] >= x0 && p[0] <= x1 && p[1] >= y0 && p[1] <= y1;
}
// なげなわで選んだものを、動かす・大きさを変える・回す
function applySelTransform(c, M) {
  if (M.mode === "move") c.translate(M.dx, M.dy);
  else if (M.mode === "scale") { c.translate(M.x0, M.y0); c.scale(M.k, M.k); c.translate(-M.x0, -M.y0); }
  else if (M.mode === "rotate") { c.translate(M.cx, M.cy); c.rotate(M.a); c.translate(-M.cx, -M.cy); }
}
function selTransformPoint(M, p) {
  if (M.mode === "move") return [p[0] + M.dx, p[1] + M.dy, p[2]];
  if (M.mode === "scale") return [M.x0 + (p[0] - M.x0) * M.k, M.y0 + (p[1] - M.y0) * M.k, p[2]];
  const cos = Math.cos(M.a), sin = Math.sin(M.a), x = p[0] - M.cx, y = p[1] - M.cy;
  return [M.cx + x * cos - y * sin, M.cy + x * sin + y * cos, p[2]];
}
function selHandle(e) {
  if (!S.sel) return null;
  const [x0, y0, x1, y1] = S.sel.bb;
  const r = stage.getBoundingClientRect(), mx = e.clientX - r.left, my = e.clientY - r.top;
  const [ax, ay] = toScreen(x1, y1), [bx, by] = toScreen((x0 + x1) / 2, y0);
  if (Math.hypot(mx - ax, my - ay) < 18) return "scale";
  if (Math.hypot(mx - bx, my - (by - 30)) < 18) return "rotate";
  return null;
}
function endMove() {
  const M = S.move; S.move = null;
  if (!M || !S.sel) return;
  const still = M.mode === "move" ? Math.hypot(M.dx, M.dy) < 0.5 : M.mode === "scale" ? Math.abs(M.k - 1) < 0.01 : Math.abs(M.a) < 0.01;
  if (still) { dirtyBase = dirtyLive = true; return; }
  const upd = {}, items = [];
  for (const id of S.sel.ids) {
    const s = S.strokes.get(id); if (!s) continue;
    const before = toData(s);
    const w = M.mode === "scale" ? Math.max(0.5, s.w * M.k) : s.w;
    const after = toData({ ...s, w }, s.pts.map((p) => selTransformPoint(M, p)), (s.v || 0) + 1);
    items.push({ id, before, after });
    upd[inkPath(S.key, id)] = after;
  }
  roomUpdate(upd);
  pushUndo({ t: "multi", key: S.key, bid: S.bid, pg: S.pg, items });
  S.sel.bb = selBox(S.sel.ids);
  dirtyBase = dirtyLive = true;
}
function selDelete() {
  if (!S.sel) return;
  const upd = {}, items = [];
  for (const id of S.sel.ids) { const s = S.strokes.get(id); if (!s) continue; items.push({ id, before: toData(s), after: null }); upd[inkPath(S.key, id)] = null; }
  clearSel();
  roomUpdate(upd);
  pushUndo({ t: "multi", key: S.key, bid: S.bid, pg: S.pg, items });
}
function selColor(c) {
  if (!S.sel) return;
  const upd = {}, items = [];
  for (const id of S.sel.ids) {
    const s = S.strokes.get(id); if (!s) continue;
    const after = toData({ ...s, c }, s.pts, (s.v || 0) + 1);
    items.push({ id, before: toData(s), after }); upd[inkPath(S.key, id)] = after;
  }
  roomUpdate(upd);
  pushUndo({ t: "multi", key: S.key, bid: S.bid, pg: S.pg, items });
  $("#selColors").hidden = true;
}
function selDuplicate() {
  if (!S.sel) return;
  const upd = {}, items = [], ids = new Set();
  for (const id of S.sel.ids) {
    const s = S.strokes.get(id); if (!s) continue;
    const nid = push(rref(inkPath(S.key))).key;
    const data = toData({ ...s, u: S.uid }, s.pts.map((p) => [p[0] + 20, p[1] + 20, p[2]]), 0);
    upd[inkPath(S.key, nid)] = data; items.push({ id: nid, before: null, after: data }); ids.add(nid);
  }
  roomUpdate(upd);
  pushUndo({ t: "multi", key: S.key, bid: S.bid, pg: S.pg, items });
  setSel(ids);
}

// ---------- 元に戻す・やり直す ----------
function pushUndo(en) { S.undo.push(en); if (S.undo.length > 200) S.undo.shift(); S.redo = []; }
// 元に戻す・やり直すは、自分がしたことだけを戻す。
// 相手がそのあとで変えた線・消した線には触らない（今の線が、自分が最後に書いた形のままのときだけ戻す）
const sameInk = (cur, exp) => (!cur && !exp) || (!!cur && !!exp && (cur.v || 0) === (exp.v || 0) && (cur.n || null) === (exp.n || null));
async function applyEntry(en, dir) {
  const key = en.key || en.bid;
  if (key !== S.key) {
    if (!S.boards.find((b) => b.id === en.bid)) return "gone";
    gotoBoard(en.bid, { pg: en.pg });
    if (S.key !== key) return "blocked"; // 授業中・宿題で、そのページに移れないときは何もしない
  }
  const upd = {}, plan = [];
  for (const it of en.items) {
    const exp = en.t === "add" ? (dir === "undo" ? it.data : null) : (dir === "undo" ? it.after : it.before);
    let to = en.t === "add" ? (dir === "undo" ? null : it.data) : (dir === "undo" ? it.before : it.after);
    plan.push({ it, exp, to });
  }
  const curs = await Promise.all(plan.map((x) => get(rref(inkPath(key, x.it.id))).then((s) => s.val()).catch(() => undefined)));
  let n = 0;
  plan.forEach((x, i) => {
    const cur = curs[i];
    if (cur === undefined || !sameInk(cur, x.exp)) return; // 相手が変えたので触らない
    let to = x.to;
    if (to) {
      // 書きもどす線には新しい印をつける（相手の画面も読み直す・次の戻すで見分ける）
      to = { ...to, v: Math.max(to.v || 0, cur ? (cur.v || 0) : 0) + 1, n: randId(6) };
      if (en.t === "add") x.it.data = to;
      else if (dir === "undo") x.it.before = to; else x.it.after = to;
    }
    upd[inkPath(key, x.it.id)] = to; n++;
  });
  if (n) await roomUpdate(upd);
  return n ? "ok" : "none";
}
let undoBusy = false;
async function undoRedo(dir) {
  if (S.drawing || undoBusy) return;
  const from = dir === "undo" ? S.undo : S.redo, to = dir === "undo" ? S.redo : S.undo;
  undoBusy = true;
  try {
    for (;;) {
      const en = from.pop();
      if (!en) { if (dir === "undo") toast("これ以上戻せません"); return; }
      clearSel();
      const r = await applyEntry(en, dir);
      if (r === "blocked") { from.push(en); toast("今は、そのページの書き込みを戻せません", 1800); return; }
      if (r === "ok") { to.push(en); return; }
      // 相手がもう変えていて戻すものがなかったときは、その1つは飛ばして次を戻す
    }
  } finally { undoBusy = false; }
}
function undo() { undoRedo("undo"); }
function redo() { undoRedo("redo"); }

// ---------- 消えるペン（送る） ----------
function laserAdd(p, startNew) {
  const L = S.myLaser || (S.myLaser = { n: 0, strokes: [], last: 0, pending: [], start: false });
  L.mode = S.laserMode;
  if (L.mode === "dot") { L.strokes = []; L.pending = []; startNew = true; }
  if (startNew || !L.strokes.length) { L.strokes.push([]); L.start = true; }
  L.strokes[L.strokes.length - 1].push(p);
  L.last = performance.now();
  L.pending.push(p);
  dirtyLive = true;
}
function flushLaser() {
  const L = S.myLaser;
  const body = (L.start ? "!" : "") + L.pending.map((p) => `${r1(p[0])},${r1(p[1])}`).join(";");
  L.pending = []; L.start = false; L.at = performance.now();
  setPresence({ lz: `${S.key}|${L.mode || "trail"}|${body}`, lzn: ++L.n });
}

// ---------- 相手のカーソルと名前 ----------
const CURSOR_MS = 50;         // 送る間隔（1秒に20回まで。線の同期より控えめ）
const ROLE_COLOR = { teacher: "#ff4b00", student: "#005aff" };
function queueCursor(e) {
  if (!S.room || !S.bid) return;
  S.myCursor = toPage(e);
  if (performance.now() - S.cursorAt >= CURSOR_MS) flushCursor();
}
function flushCursor() {
  const p = S.myCursor; S.myCursor = null;
  if (!p) return;
  S.cursorAt = performance.now();
  setPresence({ cx: r1(p[0]), cy: r1(p[1]), cb: S.key, cn: ++S.cursorN });
}
function drawCursors(c, now) {
  let anim = false;
  c.save();
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.font = "600 12px -apple-system, 'Hiragino Sans', sans-serif";
  c.textBaseline = "middle";
  for (const [uid, k] of Object.entries(S.cursors)) {
    const m = S.members[uid];
    if (!m || uid === S.uid || k.bd !== S.key || k.x == null) continue;
    const age = now - k.t;
    if (age > 3000) continue;
    anim = true;
    c.globalAlpha = age < 2000 ? 1 : 1 - (age - 2000) / 1000;
    const [x, y] = toScreen(k.x, k.y), col = ROLE_COLOR[m.r] || "#555";
    // マウスの矢印の形（先が相手のペン先の位置）。役割の色で塗り、白いふち＋うすい影
    c.save();
    c.translate(x, y); c.scale(1.35, 1.35);
    c.shadowColor = "rgba(0,0,0,.28)"; c.shadowBlur = 4; c.shadowOffsetY = 1;
    c.beginPath();
    c.moveTo(0, 0); c.lineTo(0, 17); c.lineTo(4.2, 13); c.lineTo(7.2, 19.6); c.lineTo(10, 18.4); c.lineTo(7.1, 12); c.lineTo(12.6, 12); c.closePath();
    c.fillStyle = col; c.fill();
    c.shadowColor = "transparent";
    c.strokeStyle = "#fff"; c.lineWidth = 1.6; c.lineJoin = "round"; c.stroke();
    c.restore();
    // 名前の札（矢印の右下）
    const label = m.n || (m.r === "teacher" ? "先生" : "生徒");
    const tw = c.measureText(label).width, bx = x + 17, by = y + 31;
    c.fillStyle = col; c.beginPath(); c.roundRect(bx, by - 10, tw + 14, 20, 6); c.fill();
    c.fillStyle = "#fff"; c.fillText(label, bx + 7, by + 0.5);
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
  if (!S.bid) return;
  const p = toPage(e);
  active = { id: e.pointerId, type: e.pointerType, mode: null };
  if (S.tool === "lasso" && S.sel) {
    const h = selHandle(e);
    if (h || inSel(p)) {
      const [x0, y0, x1, y1] = S.sel.bb;
      active.mode = "move";
      S.move = { mode: h || "move", start: p, dx: 0, dy: 0, k: 1, a: 0, x0, y0, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 };
      dirtyBase = true; return;
    }
  }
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
  else if (m === "move") {
    const M = S.move;
    if (M.mode === "move") { M.dx = p[0] - M.start[0]; M.dy = p[1] - M.start[1]; }
    else if (M.mode === "scale") {
      const d0 = (M.start[0] - M.x0) + (M.start[1] - M.y0);
      M.k = Math.max(0.15, Math.min(8, ((p[0] - M.x0) + (p[1] - M.y0)) / (d0 || 1)));
    } else if (M.mode === "rotate") {
      M.a = Math.atan2(p[1] - M.cy, p[0] - M.cx) - Math.atan2(M.start[1] - M.cy, M.start[0] - M.cx);
    }
  }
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
  else if (m === "laser" && S.myLaser) S.myLaser.last = performance.now();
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
  const v0 = nav.view, b = baseScale();
  let s = v0.s;
  if (pts.length > 1 && nav.dist > 0) {
    const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
    s = Math.min(Math.max(v0.s * dist / nav.dist, b * 0.12), b * 8);
  }
  const px = (nav.mid[0] - v0.x) / v0.s, py = (nav.mid[1] - v0.y) / v0.s;
  S.view.s = s; S.view.x = mid[0] - px * s; S.view.y = mid[1] - py * s;
  dirtyBase = dirtyLive = true;
}

function localXY(e) { const r = stage.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }

liveC.addEventListener("pointerdown", (e) => {
  e.preventDefault();
  closePops();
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
    if (active && active.type === "touch") endActiveTool(true); // ペンを置いたら、指で始めた線は取り消す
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
    dirtyBase = dirtyLive = true; return;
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
  const r = stage.getBoundingClientRect();
  if (e.ctrlKey || e.metaKey) zoomTo(S.view.s * Math.exp(-e.deltaY * 0.01), e.clientX - r.left, e.clientY - r.top);
  else { S.view.x -= e.deltaX; S.view.y -= e.deltaY; dirtyBase = dirtyLive = true; }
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
  if (e.key === "PageDown" || e.key === "ArrowRight") { const p = isDoc(curBoard()) ? stepPg(1) : null; if (p !== null) gotoPage(p); }
  if (e.key === "PageUp" || e.key === "ArrowLeft") { const p = isDoc(curBoard()) ? stepPg(-1) : null; if (p !== null) gotoPage(p); }
});
document.addEventListener("keyup", (e) => { if (e.key === " ") spaceDown = false; });

// ---------- 道具の UI ----------
function setTool(t) {
  if (S.tool === t) return;
  endActiveTool(false);
  if (t !== "lasso") clearSel();
  S.tool = t;
  renderToolbar();
  // はじめのうちは道具の名前を出す（1つの道具につき3回まで）
  const seen = store.get("toolSeen", {});
  if ((seen[t] || 0) < 3) { seen[t] = (seen[t] || 0) + 1; store.set("toolSeen", seen); toast(TOOL_NAMES[t], 1200); }
}
const TOOL_NAMES = { pen: "ペン", hl: "蛍光ペン（字の下に引ける）", eraser: "消しゴム", lasso: "なげなわ（囲んで選んで動かす）", laser: "消えるペン（少しすると消える）" };
// 道具を長押ししても名前を出す
for (const b of document.querySelectorAll(".tool")) {
  let tm = null;
  b.addEventListener("pointerdown", () => { tm = setTimeout(() => toast(TOOL_NAMES[b.dataset.tool], 1500), 450); });
  for (const ev of ["pointerup", "pointerleave", "pointercancel"]) b.addEventListener(ev, () => clearTimeout(tm));
}
function renderToolbar() {
  for (const b of document.querySelectorAll(".tool")) b.classList.toggle("on", b.dataset.tool === S.tool);
  setPresence({ pc: curColor() });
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
  if (S.tool === "laser") {
    wbox.style.display = "";
    for (const [v, label] of [["trail", "線"], ["dot", "点"]]) {
      const b = document.createElement("button");
      b.className = "em" + (S.laserMode === v ? " on" : "");
      b.textContent = label;
      b.title = v === "trail" ? "光る線が残り、少しすると消える" : "ペン先に光る点だけ出す";
      b.onclick = () => { S.laserMode = v; store.set("laserMode", v); renderToolbar(); };
      wbox.appendChild(b);
    }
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

// メニューとボード一覧
function closePops() {
  $("#menu").hidden = true; $("#boards").hidden = true;
  // 道具のバーが2段のときも重ならないように、バーのすぐ下に出す
  for (const id of ["#menu", "#boards"]) $(id).style.top = Math.round(topInset + 6) + "px";
}
function syncMenu() {
  const b = curBoard();
  $("#bgRow").style.display = b && b.kind === "free" ? "" : "none";
  $("#shareRow").style.display = S.role === "teacher" ? "" : "none"; // 画面共有は先生だけ
  $("[data-act=clearBoard]").textContent = isDoc(b) ? "このページの書き込みを全部消す" : "このボードの書き込みを全部消す";
  const vals = { bg: b ? b.bg || "grid" : "", finger: S.fingerMode, follow: S.follow, scribble: S.scribble };
  for (const seg of document.querySelectorAll(".seg")) {
    for (const x of seg.children) x.classList.toggle("on", x.dataset.v === vals[seg.dataset.seg]);
  }
}
document.querySelectorAll(".seg").forEach((seg) => seg.addEventListener("click", (e) => {
  const v = e.target.dataset.v; if (!v) return;
  const k = seg.dataset.seg;
  if (k === "bg" && S.bid) update(rref(`boards/${S.bid}`), { bg: v });
  if (k === "finger") { S.fingerMode = v; store.set("finger", v); }
  if (k === "follow") { S.follow = v; store.set("follow", v); }
  if (k === "scribble") { S.scribble = v; store.set("scribble", v); }
  syncMenu();
}));

function shareLink() {
  const other = S.role === "teacher" ? "student" : "teacher";
  return `${location.origin}${location.pathname}#s=${encodeURIComponent(S.room)}&role=${other}`;
}
const actions = {
  menu: () => { const open = $("#menu").hidden; closePops(); if (open) { syncMenu(); $("#menu").hidden = false; } },
  boards: () => { const open = $("#boards").hidden; closePops(); if (open) { renderBoardList(); $("#boards").hidden = false; } },
  undo, redo,
  selDel: selDelete, selDup: selDuplicate,
  selColor: () => { $("#selColors").hidden = !$("#selColors").hidden; },
  copyLink: async () => {
    const url = shareLink();
    try { await navigator.clipboard.writeText(url); toast("リンクをコピーしました（相手の端末で開いてください）", 2500); }
    catch { prompt("このリンクを相手の端末で開いてください", url); }
  },
  fit: () => { closePops(); fitView(); },
  addPdf: () => { closePops(); pickNoRed = false; $("#file").click(); },
  shareMode: toggleShareMode,
  hwPrev: () => hwGo(hwState.i - 1),
  hwNext: () => hwGo(hwState.i + 1),
  hwDone: () => hwDoneToggle(),
  hwKai: () => { hwState.open = !hwState.open; if (hwState.open) loadKatex(); hwRender(); },
  kaiClose: () => { if (!HW) { tk.open = false; store.set("teachKai", false); teachKai(); return; } hwState.open = false; hwRender(); },
  kaiOpen: () => { tk.open = true; store.set("teachKai", true); teachKai(); },
  prevPage: () => { const p = stepPg(-1); if (p !== null) gotoPage(p); },
  thumbs: () => { closePops(); openThumbs(); },
  closeThumbs: () => { $("#thumbs").hidden = true; },
  nextPage: () => { const p = stepPg(1); if (p !== null) gotoPage(p); },
  shareLink: async () => {
    closePops();
    if (S.role !== "teacher") return;
    const url = `${location.origin}${location.pathname.replace(/[^/]*$/, "")}share.html?s=${encodeURIComponent(S.room)}`;
    try { await navigator.clipboard.writeText(url); toast("画面共有ページのリンクをコピーしました（Zoom の PC で開いてください）", 3000); }
    catch { prompt("Zoom の PC でこのページを開いて、画面共有してください", url); }
  },
  exportPng: () => { closePops(); exportPng(); },
  clearBoard: () => {
    closePops();
    const items = [...S.strokes.values()].filter((s) => s.d).map((s) => ({ id: s.id, before: toData(s), after: null }));
    if (!items.length || !confirm("このボードの書き込みを全部消しますか？（元に戻すで戻せます）")) return;
    const upd = {}; for (const it of items) upd[inkPath(S.key, it.id)] = null;
    roomUpdate(upd);
    pushUndo({ t: "multi", key: S.key, bid: S.bid, pg: S.pg, items });
  },
};
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-act]");
  if (b && actions[b.dataset.act]) { actions[b.dataset.act](); return; }
  const t = e.target.closest("[data-tool]");
  if (t) setTool(t.dataset.tool);
});

// ---------- PDF・画像を読み込む ----------
// 画像を JPEG にして小さくする（データベースに入れるので 1.3MB 未満に）
function toJpeg(src, w, h) {
  // 問題のページはくっきり見せたいので、大きめ・高画質で保存する（色むらを減らす）
  let mw = 2000, q = 0.93, url = "";
  for (let i = 0; i < 6; i++) {
    const k = Math.min(1, mw / w);
    const c = document.createElement("canvas");
    c.width = Math.round(w * k); c.height = Math.round(h * k);
    const x = c.getContext("2d"); x.fillStyle = "#fff"; x.fillRect(0, 0, c.width, c.height);
    x.drawImage(src, 0, 0, c.width, c.height);
    url = c.toDataURL("image/jpeg", q);
    c.width = c.height = 0;
    if (url.length < 1_300_000) break;
    if (q > 0.85) q -= 0.04; else mw *= 0.85;
  }
  return url;
}
const pageHeightFor = (w, h) => Math.round(Math.min(Math.max(W * h / w, 200), 8000));
// 赤い字（答えなど）を白で消す。黒・灰色の字や図は残る
function removeRed(ctx, w, h) {
  const im = ctx.getImageData(0, 0, w, h), d = im.data;
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i], g = d[i + 1], b = d[i + 2];
    if (r > 110 && r - Math.max(g, b) > 8) { d[i] = d[i + 1] = d[i + 2] = 255; }
  }
  ctx.putImageData(im, 0, 0);
}
const PDFJS = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.4.168/";
const PDF_MAX = 300;
// ファイルを1ページずつ画像にして onPage(番号, 画像, 高さ) に渡す
async function renderDoc(file, opt, onPage) {
  const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name);
  if (!isPdf) {
    const bmp = await createImageBitmap(file);
    const c = document.createElement("canvas"); c.width = bmp.width; c.height = bmp.height;
    const x = c.getContext("2d"); x.fillStyle = "#fff"; x.fillRect(0, 0, c.width, c.height); x.drawImage(bmp, 0, 0);
    if (typeof opt.noRed === "function" ? opt.noRed(0) : opt.noRed) removeRed(x, c.width, c.height);
    await onPage(0, toJpeg(c, c.width, c.height), pageHeightFor(c.width, c.height), 1);
    return 1;
  }
  const pdfjs = await import(PDFJS + "build/pdf.min.mjs");
  pdfjs.GlobalWorkerOptions.workerSrc = PDFJS + "build/pdf.worker.min.mjs";
  const doc = await pdfjs.getDocument({ data: await file.arrayBuffer(), cMapUrl: PDFJS + "cmaps/", cMapPacked: true, standardFontDataUrl: PDFJS + "standard_fonts/" }).promise;
  try {
    const n = Math.min(doc.numPages, PDF_MAX);
    for (let k = 0; k < n; k++) {
      const page = await doc.getPage(k + 1);
      const vp0 = page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale: Math.min(2000 / vp0.width, 12000 / vp0.height, 4) });
      const c = document.createElement("canvas");
      c.width = Math.ceil(vp.width); c.height = Math.ceil(vp.height);
      const x = c.getContext("2d"); x.fillStyle = "#fff"; x.fillRect(0, 0, c.width, c.height);
      // intent "print" にすると、画面が裏にあっても止まらずに描ける
      await page.render({ canvasContext: x, viewport: vp, intent: "print" }).promise;
      if (typeof opt.noRed === "function" ? opt.noRed(k) : opt.noRed) removeRed(x, c.width, c.height);
      const url = toJpeg(c, c.width, c.height), h = pageHeightFor(c.width, c.height);
      c.width = c.height = 0; page.cleanup();
      await onPage(k, url, h, n);
    }
    return n;
  } finally { doc.destroy(); }
}
// PDF・画像から新しいボードを作る
let pickNoRed = false;
$("#file").addEventListener("change", (e) => {
  const f = e.target.files[0]; e.target.value = "";
  if (f && S.room) importDoc(f, { noRed: pickNoRed });
});
async function importDoc(file, opt = {}) {
  const bid = push(rref("boards")).key, base = rpath(`pdf/${bid}`), hs = [];
  toast("読み込んでいます…", 60000, true);
  try {
    await renderDoc(file, opt, async (k, url, h, n) => {
      toast(`読み込んでいます… ${k + 1} / ${n}`, 60000, true);
      await set(ref(db, `${base}/img/${k}`), url);
      hs.push(h);
    });
    await set(ref(db, `${base}/meta`), { n: hs.length, hs });
    const name = file.name.replace(/\.[^.]+$/, "").slice(0, 40) || "PDF";
    await addBoard("pdf", { name });
    toast(`${hs.length} ページ読み込みました`);
  } catch (err) {
    console.error(err);
    toast(err && err.name === "PasswordException" ? "パスワード付きの PDF は読み込めません" : "読み込めませんでした", 3000);
  }
}
// 徹底基礎演習の問題を登録する（管理用。?debug のときだけ使える）
// ---------- ページの ID（登録し直してもずれないように） ----------
// ページの文字を読み、前に登録したページと中身がいちばん近いものに同じ ID を付ける。新しいページには新しい ID
async function pageTexts(file) {
  const pdfjs = await import(PDFJS + "build/pdf.min.mjs");
  pdfjs.GlobalWorkerOptions.workerSrc = PDFJS + "build/pdf.worker.min.mjs";
  const doc = await pdfjs.getDocument({ data: await file.arrayBuffer(), cMapUrl: PDFJS + "cmaps/", cMapPacked: true, standardFontDataUrl: PDFJS + "standard_fonts/" }).promise;
  const out = [];
  try {
    for (let k = 0; k < Math.min(doc.numPages, PDF_MAX); k++) {
      const tc = await (await doc.getPage(k + 1)).getTextContent();
      out.push(tc.items.map((i) => i.str).join("").normalize("NFKC").replace(/\s+/g, "").slice(0, 1500));
    }
  } finally { doc.destroy(); }
  return out;
}
function bigrams(s) { const m = new Map(); for (let i = 0; i < s.length - 1; i++) { const g = s.slice(i, i + 2); m.set(g, (m.get(g) || 0) + 1); } return m; }
function textSim(a, b) {
  if (!a.size && !b.size) return 1;
  let both = 0, na = 0, nb = 0;
  for (const v of a.values()) na += v; for (const v of b.values()) nb += v;
  for (const [g, v] of a) if (b.has(g)) both += Math.min(v, b.get(g));
  return (2 * both) / (na + nb || 1);
}
// ページにある問題（単元の記号＋問題番号）。同じ問題が載っているページどうしは、文字の並びが変わっても同じページとみなしやすくする
const probsOf = (s) => { const u = (s.match(/([A-J])(?=[\u3040-\u9fff])/) || ["", ""])[1]; return new Set([...s.matchAll(/問(\d+)[.．]/g)].map((m) => u + m[1])); };
function matchPages(oldTx, oldPid, newTx) {
  const A = oldTx.map(bigrams), B = newTx.map(bigrams), PA = oldTx.map(probsOf), PB = newTx.map(probsOf), pairs = [];
  for (let j = 0; j < B.length; j++) for (let i = 0; i < A.length; i++) {
    let both = 0; for (const q of PA[i]) if (PB[j].has(q)) both++;
    const s = textSim(A[i], B[j]) + (PA[i].size ? 0.3 * both / PA[i].size : 0);
    if (s >= 0.55) pairs.push([s - Math.abs(i - j) * 1e-4, i, j]); // 同じくらい似ていれば、近い位置のページを選ぶ
  }
  pairs.sort((x, y) => y[0] - x[0]);
  const usedO = new Set(), pid = new Array(newTx.length).fill(null);
  for (const [, i, j] of pairs) { if (usedO.has(i) || pid[j]) continue; usedO.add(i); pid[j] = oldPid[i]; }
  const taken = new Set(pid.filter(Boolean));
  return pid.map((p) => { if (p) return p; let q; do q = "n" + randId(7); while (taken.has(q)); taken.add(q); return q; });
}
async function pageIds(src, file, prevFile) {
  const tx = await pageTexts(file);
  const old = (await get(ref(db, `templates/${src}/meta`))).val() || {};
  const oldN = (old.hs || []).length;
  let oldTx = old.tx, oldPid = old.pid || Array.from({ length: oldN }, (_, i) => `p${i}`);
  if (!oldTx && prevFile) { oldTx = await pageTexts(prevFile); oldPid = old.pid || oldTx.map((_, i) => `p${i}`); }
  // 初めての登録（前のページの文字がない）は p0, p1 …。今までの書き込みの保存場所と同じ
  const pid = oldTx ? matchPages(oldTx, oldPid, tx) : tx.map((_, i) => `p${i}`);
  return { pid, tx };
}
// 今登録してある教材に、画像は入れ直さずにページ ID と文字だけを足す（file は今登録してある PDF）
async function fillPageIds(src, file) {
  const m = (await get(ref(db, `templates/${src}/meta`))).val();
  if (!m) throw new Error("not registered " + src);
  const tx = await pageTexts(file);
  if (tx.length !== (m.hs || []).length) throw new Error(`page count differs: ${tx.length} vs ${(m.hs || []).length}`);
  await update(ref(db, `templates/${src}/meta`), { pid: m.pid || tx.map((_, i) => `p${i}`), tx });
  return tx.length;
}
async function uploadTemplate(src, file, opt = {}) {
  const t = TEMPLATES.find((x) => x.src === src); if (!t) throw new Error("unknown template " + src);
  const { pid, tx } = await pageIds(src, file, opt.prev); // 先に前の登録の文字と比べておく（このあと meta を書きかえる）
  opt = { noRed: typeof t.keepRed === "function" ? (k) => !t.keepRed(tx[k] || "") : !t.keepRed, ...opt };
  const hs = [];
  await renderDoc(file, opt, async (k, url, h, n) => {
    toast(`問題を登録しています… ${k + 1} / ${n}`, 60000, true);
    await set(ref(db, `templates/${src}/img/${k}`), url);
    hs.push(h);
  });
  // 解答つき（赤字を消さない）ページも入れる。授業の画面共有ページで「解説」のときに出す
  let na = 0;
  if (opt.answers !== false) {
    await renderDoc(file, { noRed: false }, async (k, url, h, n) => {
      toast(`解答つきのページを登録しています… ${k + 1} / ${n}`, 60000, true);
      await set(ref(db, `templates/${src}/ans/${k}`), url);
      na++;
    });
  }
  await set(ref(db, `templates/${src}/meta`), { n: hs.length, hs, ans: na, pid, tx });
  await set(ref(db, `tplIndex/${src}`), { name: t.name, n: hs.length, at: serverTimestamp() });
  toast(`${t.name} を ${hs.length} ページ登録しました`);
  return hs.length;
}

function exportPng() {
  baseC.toBlob((blob) => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    const b = curBoard();
    a.download = `nobiboard_${(b && b.name) || "board"}.png`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  });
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
  if (DEBUG) Object.assign(window.__nb, { offline: () => goOffline(db), online: () => goOnline(db), undo, redo, setTool, gotoBoard, addBoard, deleteBoard, importDoc, uploadTemplate, fillPageIds, pageIds, pageTexts, matchPages, keyOf, roomUpdate, renderNow: () => { drawBase(); drawLive(); }, gotoPage, isScribble, openThumbs, trySnap, recognize });
  // 同じ端末の2つのウィンドウでも別の人として数えるため、ログインIDとは別に開くたびの ID を使う
  S.uid = randId(10) + Date.now().toString(36);
  authReady = signInAnonymously(auth);
  // 部屋：ノビノートから来たら生徒ID（#s=…）。単独で開いたら、この端末の自分用の部屋
  const s = qp("s"), legacy = location.hash.slice(1).toUpperCase();
  if (s && ROOM_RE.test(s)) S.room = s;
  else if (/^[A-Z2-9]{8}$/.test(legacy)) S.room = "code_" + legacy; // 前の形のリンク（#招待コード）でも、同じコードなら同じ部屋に入る
  else {
    let mine = store.get("myRoom", null);
    if (!mine || !ROOM_RE.test(mine)) { mine = "me_" + randId(12); store.set("myRoom", mine); }
    S.room = mine;
  }
  window.addEventListener("resize", resize);
  new ResizeObserver(resize).observe(stage);
  renderToolbar(); // 先に道具のバーを作ってから、高さを測って紙の位置を決める
  resize();
  watchConnection();
  requestAnimationFrame(frame);
  // 入力画面なしで、すぐボードに入る
  enterRoom().catch((e) => { console.error(e); toast("つながりませんでした", 3000); });
}
main();
