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

const st = { boards: {}, who: {}, mode: "q", follow: true, bd: null, pg: 0, meta: new Map(), urls: new Map(), shown: "" };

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
  const useAns = st.mode === "a" && b.kind === "tpl" && meta.ans;
  const path = `${base}/${useAns ? "ans" : "img"}/${st.pg}`;
  if (st.shown === path) return;
  const url = await urlOf(path);
  if (!url) return msg("このページの画像がありません");
  st.shown = path;
  $("#main").innerHTML = "";
  const img = new Image(); img.src = url; img.alt = `${b.name} ${st.pg + 1}ページ`;
  $("#main").appendChild(img);
  $("#main").scrollTop = 0;
  // となりのページを先に読んでおく
  for (const d of [1, -1]) if (st.pg + d >= 0 && st.pg + d < n) urlOf(`${base}/${useAns ? "ans" : "img"}/${st.pg + d}`);
  if (b.kind === "tpl" && meta.ans) urlOf(`${base}/${useAns ? "img" : "ans"}/${st.pg}`);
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
