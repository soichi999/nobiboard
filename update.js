// 新しい版が公開されたら気づいて読み込み直す（ホーム画面から開いたままの iPad が古い版で動き続けないように）
// 「いま動いている版」（ブラウザにためてある app.js など）と「公開中の版」の ETag を比べ、違っていたら：
// 画面に戻ってきたときはすぐ読み込み直し、使っている最中は上に「更新する」ボタンを出す
const FILES = ["app.js", "index.html", "style.css", "share.js", "share.html", "laser.js"];

async function stamp(cache) {
  const parts = await Promise.all(FILES.map((f) =>
    fetch(f, { cache }).then((r) => (r.ok ? r.headers.get("etag") || r.headers.get("last-modified") || "" : "")).catch(() => null)));
  if (parts.includes(null)) return null; // 通信できないときは比べない
  return parts.join("|");
}

let base = null, shown = false, busy = false;
// 読み込み直しが止まらなくならないように、自動で読み込み直すのは5分に1回まで
function recentlyReloaded() {
  try { return Date.now() - Number(sessionStorage.getItem("nbReloadAt") || 0) < 5 * 60_000; } catch { return true; }
}
async function refresh() {
  try { sessionStorage.setItem("nbReloadAt", String(Date.now())); } catch {}
  // ためてある古い版を取り直してから読み込み直す（そうしないと古い版がまた使われる）
  await Promise.all(FILES.map((f) => fetch(f, { cache: "reload" }).catch(() => null)));
  location.reload();
}
async function check(reloadNow) {
  if (busy) return; busy = true;
  try {
    if (base == null) { base = await stamp("force-cache"); if (base == null) return; }
    const now = await stamp("no-store");
    if (now == null || now === base) return;
    if (reloadNow && !recentlyReloaded()) return refresh();
    if (shown) return;
    shown = true;
    const b = document.createElement("button");
    b.textContent = "新しい版があります（押して更新）";
    b.style.cssText = "position:fixed;left:50%;top:calc(env(safe-area-inset-top) + 8px);transform:translateX(-50%);z-index:9999;" +
      "padding:8px 16px;border-radius:99px;border:0;background:#005aff;color:#fff;font:600 14px -apple-system,'Hiragino Sans',sans-serif;box-shadow:0 2px 10px rgba(0,0,0,.25)";
    b.onclick = () => { b.textContent = "更新しています…"; refresh(); };
    document.body.appendChild(b);
  } finally { busy = false; }
}

if (!/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) {
  check(true); // 開いた直後に古い版だと分かったら、すぐ新しい版にする
  setInterval(() => { if (document.visibilityState === "visible") check(false); }, 60_000);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") check(true); });
}
