// ノビノートと同じ Firebase プロジェクト（nobinote-58d0c）を使う。
// 使うのは Realtime Database（ノビノートの Firestore とは別の場所）と匿名ログインだけ。
export const firebaseConfig = {
  apiKey: "AIzaSyA4yPjXgY_II5K-tTSt00mFPgYtXfM_mvQ",
  authDomain: "nobinote-58d0c.firebaseapp.com",
  // 日本から近いシンガポール（asia-southeast1）に作る前提の住所
  databaseURL: "https://nobinote-58d0c-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "nobinote-58d0c",
  storageBucket: "nobinote-58d0c.firebasestorage.app",
  messagingSenderId: "237445907771",
  appId: "1:237445907771:web:c914aaf0960017e07c631e"
};
