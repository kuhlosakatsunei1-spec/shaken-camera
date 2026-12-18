// 車検証撮影ページ（スマホ用）
// PCの拡張機能が表示したQRコードから開く。URLの # 以降に「接続先ID.暗号鍵」が入っている。
// # 以降はブラウザの外（このページの配信元や取り次ぎサーバー）には送られない。
// 写真はこの鍵で暗号化（AES-GCM）してから、WebRTCでPCへ直接送る。
(() => {
  "use strict";

  const MAX_PHOTOS = 3;
  const MAX_LONG_SIDE = 4000; // これ以上大きい写真は縮小（QRは十分読める）
  const $ = id => document.getElementById(id);
  const statusEl = $("status");

  function setStatus(text, kind) {
    statusEl.textContent = text;
    statusEl.className = "status " + (kind || "wait");
  }

  function b64urlToBytes(s) {
    s = s.replace(/-/g, "+").replace(/_/g, "/");
    while (s.length % 4) s += "=";
    const bin = atob(s);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  // ---- URLから接続先と鍵を取り出す ----
  const m = /^#([A-Za-z0-9_-]{16,64})\.([A-Za-z0-9_-]{43})$/.exec(location.hash);
  if (!m) {
    setStatus("このページは、PCの「車検証読込 → スマホで撮影」に表示されるQRコードから開いてください。", "err");
    return;
  }
  const pcId = m[1];
  const keyBytes = b64urlToBytes(m[2]);
  // 鍵がアドレスバーや履歴に残らないように消しておく
  history.replaceState(null, "", location.pathname);

  let key;
  let conn = null;
  let peer = null;
  let ready = false;
  let rejected = false;
  const photos = []; // { blob, url }

  async function encrypt(bytes) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, bytes);
    return { iv: iv.buffer, data };
  }

  // ---- PCへ接続 ----
  async function connect() {
    key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["encrypt"]);
    setStatus("PCに接続しています…", "wait");
    peer = new Peer({ debug: 0 });
    peer.on("open", () => {
      conn = peer.connect(pcId, { reliable: true, serialization: "binary" });
      const timer = setTimeout(() => {
        if (!ready) setStatus("PCに接続できませんでした。\nPCの画面のQRコードの期限が切れていないか確認して、もう一度QRコードを読み取ってください。", "err");
      }, 20000);
      conn.on("open", async () => {
        // 同じ鍵を持っていることをPCに示す（鍵の無い第三者は接続できない）
        conn.send({ t: "hello", ...(await encrypt(new TextEncoder().encode("kuhl-ssr-hello"))) });
      });
      conn.on("data", msg => {
        if (!msg || typeof msg !== "object") return;
        if (msg.t === "ready") {
          clearTimeout(timer);
          ready = true;
          setStatus("✅ PCに接続しました。車検証を撮影してください。", "ok");
          $("shoot").hidden = false;
        } else if (msg.t === "received") {
          $("shoot").hidden = true;
          $("done").hidden = false;
          setStatus("✅ PCが写真を受け取りました。", "ok");
        } else if (msg.t === "rejected") {
          rejected = true;
          setStatus(msg.reason || "PCに接続を断られました。もう一度QRコードを読み取ってください。", "err");
        }
      });
      conn.on("close", () => {
        ready = false;
        $("send").disabled = true;
        if (rejected) return; // 断られた理由の表示を残す
        setStatus("PCとの接続が切れました。もう一度使うときは、PCに表示されたQRコードを読み取り直してください。", "err");
      });
      conn.on("error", e => setStatus("通信エラー: " + (e?.message || e), "err"));
    });
    peer.on("error", e => {
      const t = e?.type;
      setStatus(
        t === "peer-unavailable" ? "PCが見つかりませんでした。PCの画面のQRコードの期限が切れていないか確認して、もう一度読み取ってください。"
        : t === "network" || t === "server-error" || t === "socket-error" ? "通信できませんでした。電波の良い場所で、もう一度QRコードを読み取ってください。"
        : "接続エラー: " + (e?.message || t || e),
        "err"
      );
    });
  }

  // ---- 写真の準備（向きを直して JPEG にそろえる） ----
  async function toJpeg(file) {
    let src;
    try {
      src = await createImageBitmap(file, { imageOrientation: "from-image" });
    } catch {
      src = await new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error("写真を開けませんでした"));
        img.src = URL.createObjectURL(file);
      });
    }
    const w = src.width, h = src.height;
    const s = Math.min(1, MAX_LONG_SIDE / Math.max(w, h));
    const c = document.createElement("canvas");
    c.width = Math.round(w * s);
    c.height = Math.round(h * s);
    c.getContext("2d").drawImage(src, 0, 0, c.width, c.height);
    return await new Promise((resolve, reject) => c.toBlob(b => (b ? resolve(b) : reject(new Error("写真の変換に失敗しました"))), "image/jpeg", 0.92));
  }

  function renderPhotos() {
    const box = $("photos");
    box.replaceChildren(...photos.map((p, i) => {
      const d = document.createElement("div");
      d.className = "photo";
      const img = document.createElement("img");
      img.src = p.url;
      const del = document.createElement("button");
      del.textContent = "×";
      del.setAttribute("aria-label", "この写真を外す");
      del.onclick = () => { URL.revokeObjectURL(p.url); photos.splice(i, 1); renderPhotos(); };
      d.append(img, del);
      return d;
    }));
    $("send").disabled = !photos.length || !ready;
    $("send").textContent = photos.length ? `PCに送信（${photos.length}枚）` : "PCに送信";
  }

  async function addFiles(list) {
    for (const f of [...list]) {
      if (photos.length >= MAX_PHOTOS) break;
      try {
        setStatus("写真を準備しています…", "wait");
        const blob = await toJpeg(f);
        photos.push({ blob, url: URL.createObjectURL(blob) });
        setStatus(photos.length === 1
          ? "✅ 1枚目OK。右下のQRコードに近づいた写真も追加すると確実です。準備ができたら「PCに送信」を押してください。"
          : "✅ 準備ができたら「PCに送信」を押してください。", "ok");
      } catch (e) {
        setStatus(String(e?.message || e), "err");
      }
    }
    renderPhotos();
  }

  $("camera").addEventListener("change", e => { addFiles(e.target.files); e.target.value = ""; });
  $("album").addEventListener("change", e => { addFiles(e.target.files); e.target.value = ""; });

  $("send").addEventListener("click", async () => {
    if (!ready || !photos.length) return;
    $("send").disabled = true;
    setStatus("送信しています…", "wait");
    try {
      const items = [];
      for (const p of photos) items.push(await encrypt(new Uint8Array(await p.blob.arrayBuffer())));
      conn.send({ t: "photos", items });
    } catch (e) {
      setStatus("送信できませんでした: " + (e?.message || e), "err");
      $("send").disabled = false;
    }
  });

  $("again").addEventListener("click", () => {
    photos.splice(0).forEach(p => URL.revokeObjectURL(p.url));
    renderPhotos();
    $("done").hidden = true;
    $("shoot").hidden = false;
    setStatus(ready ? "✅ PCに接続しています。撮り直してください。" : "PCとの接続が切れています。QRコードを読み取り直してください。", ready ? "ok" : "err");
  });

  if (!window.isSecureContext || !crypto.subtle) {
    setStatus("このブラウザでは使えません（https で開いてください）。", "err");
    return;
  }
  connect().catch(e => setStatus("接続できませんでした: " + (e?.message || e), "err"));
})();
