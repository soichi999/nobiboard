// 消えるペンの見た目（GoodNotes のレーザーポインターに合わせる）。先生・生徒の画面（app.js）と画面共有（share.js）で共通
// 外から順に：ふんわり広がる赤い光 → 濃い赤の帯 → 白っぽい芯。ペンを離して約1秒で消える
export const LASER_HOLD = 650, LASER_FADE = 350;
export const laserAlpha = (age) => (age < LASER_HOLD ? 1 : Math.max(0, 1 - (age - LASER_HOLD) / LASER_FADE));
const BAND = "#ba001c", CORE = "#ffe8eb", GLOW = "rgb(255,18,48)";

function addLine(path, pts) {
  path.moveTo(pts[0][0], pts[0][1]);
  if (pts.length === 1) path.lineTo(pts[0][0] + 0.01, pts[0][1]);
  for (let i = 1; i < pts.length; i++) {
    if (i < pts.length - 1) path.quadraticCurveTo(pts[i][0], pts[i][1], (pts[i][0] + pts[i + 1][0]) / 2, (pts[i][1] + pts[i + 1][1]) / 2);
    else path.lineTo(pts[i][0], pts[i][1]);
  }
}
// strokes：線の一覧。px：画面の1pxが紙の何目もりか。dpr：画面の細かさ（光の広がりは変換がかからないので掛ける）
// mode "dot" は、ペン先の点だけを同じ作りで少し大きく出す
export function paintLaser(c, strokes, { mode, px, dpr, alpha }) {
  const dot = mode === "dot", path = new Path2D();
  const lines = strokes.filter((p) => p.length);
  if (!lines.length || alpha <= 0) return;
  if (dot) addLine(path, [lines[lines.length - 1].slice(-1)[0]]);
  else for (const p of lines) addLine(path, p); // 全部の線を1つにまとめる（重なった所も芯がつながり、光が濃くならない）
  c.save();
  c.globalAlpha = alpha; c.lineCap = "round"; c.lineJoin = "round";
  c.strokeStyle = BAND; c.lineWidth = (dot ? 11 : 7.2) * px;
  c.shadowColor = GLOW;
  c.shadowBlur = 12 * dpr; c.stroke(path);
  c.shadowBlur = 6 * dpr; c.stroke(path);
  c.shadowBlur = 0; c.shadowColor = "transparent";
  c.strokeStyle = CORE; c.lineWidth = (dot ? 3.2 : 2.4) * px; c.stroke(path);
  c.restore();
}
