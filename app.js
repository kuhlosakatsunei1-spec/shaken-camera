// 車検証撮影ページ（スマホ用）
// PCの拡張機能が表示したQRコードから開く。URLの # 以降に「接続先ID.暗号鍵」が入っている。
// # 以降はブラウザの外（このページの配信元や取り次ぎサーバー）には送られない。
// QRコードの読み取り結果（または写真）はこの鍵で暗号化（AES-GCM）してから、WebRTCでPCへ直接送る。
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
  let sentOnce = false; // 一度でもPCが受け取ったか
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
          setStatus("✅ PCに接続しました。車検証のQRコードを読み取ってください。", "ok");
          $("shoot").hidden = false;
        } else if (msg.t === "received") {
          sentOnce = true;
          stopScan();
          $("shoot").hidden = true;
          $("done").hidden = false;
          $("again").hidden = false;
          $("againHint").hidden = false;
          setStatus("✅ PCが受け取りました。PCの画面で確認してください。", "ok");
        } else if (msg.t === "rejected") {
          rejected = true;
          setStatus(msg.reason || "PCに接続を断られました。もう一度QRコードを読み取ってください。", "err");
        }
      });
      conn.on("close", () => {
        ready = false;
        $("send").disabled = true;
        stopScan();
        if (rejected) return; // 断られた理由の表示を残す
        if (sentOnce) {
          // 送信が済んだあとにPCの読み取り画面が閉じられた（正常な終わり方）
          $("shoot").hidden = true;
          $("done").hidden = false;
          $("again").hidden = true;
          $("againHint").hidden = true;
          setStatus("✅ 送信は完了しています。PCの読み取り画面が閉じられたので、接続を終了しました。\n別の車検証を読むときは、PCで新しいQRコードを出して読み取ってください。", "ok");
          return;
        }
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
    found.clear();
    renderProgress();
    $("done").hidden = true;
    $("shoot").hidden = false;
    setStatus(ready ? "✅ PCに接続しています。もう一度読み取ってください。" : "PCとの接続が切れています。PCに表示されたQRコードを読み取り直してください。", ready ? "ok" : "err");
  });

  // ---- 車検証のQRコードをカメラ映像から読み取る ----
  // 車検証のQRは「二次元コード2（2分割）」と「二次元コード3（3分割）」の計5つ。
  // 1つずつ読めればよく、そろったら文字データだけを送る（画像は送らない）。
  const GROUPS = [2, 3];
  const found = new Map(); // "分割数-番号" -> { text, sequenceSize, sequenceIndex, sequenceId }
  let stream = null;
  let scanning = false;
  let zxingReady = null;

  function prepareZXing() {
    if (!zxingReady) {
      const { prepareZXingModule } = window.ZXingWASM;
      // 読み取り部品（wasm）はこのページと同じ場所から読み込む（外部CDNは使わない）
      zxingReady = prepareZXingModule({ overrides: { locateFile: p => p }, fireImmediately: true });
    }
    return zxingReady;
  }

  const groupDone = size => [...Array(size).keys()].every(i => found.has(`${size}-${i}`));
  const allDone = () => GROUPS.every(groupDone);

  function renderProgress() {
    for (const size of GROUPS) {
      const el = $("prog" + size);
      el.replaceChildren();
      for (let i = 0; i < size; i++) {
        const d = document.createElement(found.has(`${size}-${i}`) ? "b" : "span");
        d.textContent = found.has(`${size}-${i}`) ? "●" : "○";
        el.append(d);
      }
      if (groupDone(size)) {
        const ok = document.createElement("span");
        ok.className = "all";
        ok.textContent = "OK";
        el.append(ok);
      }
    }
    $("sendPartial").hidden = !(found.size && GROUPS.some(groupDone)) || allDone();
  }

  function addSymbol(r) {
    if (!r.text || !GROUPS.includes(r.sequenceSize) || r.sequenceIndex < 0 || r.sequenceIndex >= r.sequenceSize) return false;
    // 別の車検証のQRが混ざったら、その組は読み直す
    for (const [k, v] of found) if (v.sequenceSize === r.sequenceSize && v.sequenceId !== r.sequenceId) found.delete(k);
    const k = `${r.sequenceSize}-${r.sequenceIndex}`;
    if (found.has(k)) return false;
    found.set(k, { text: r.text, sequenceSize: r.sequenceSize, sequenceIndex: r.sequenceIndex, sequenceId: r.sequenceId });
    return true;
  }

  async function startScan() {
    if (!ready) {
      setStatus("PCとの接続が切れています。PCで「スマホで読み取り」を開き直し、表示されたQRコードを読み取ってください。", "err");
      return;
    }
    $("scanStart").disabled = true;
    setStatus("カメラを起動しています…", "wait");
    try {
      await prepareZXing();
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } }
      });
    } catch (e) {
      $("scanStart").disabled = false;
      const denied = e?.name === "NotAllowedError";
      setStatus(denied
        ? "カメラの使用が許可されませんでした。ブラウザの設定でカメラを許可するか、下の「写真で送る」を使ってください。"
        : "カメラを起動できませんでした（" + (e?.message || e) + "）。下の「写真で送る」を使ってください。", "err");
      return;
    }
    // ピントを合わせ続ける（対応している端末のみ）
    const track = stream.getVideoTracks()[0];
    try { await track.applyConstraints({ advanced: [{ focusMode: "continuous" }] }); } catch {}
    const video = $("video");
    video.srcObject = stream;
    await video.play().catch(() => {});
    $("scanIntro").hidden = true;
    $("photoMode").hidden = true;
    $("scanner").hidden = false;
    $("scanStart").disabled = false;
    renderProgress();
    setStatus("📷 QRコードにかざしてください", "ok");
    scanning = true;
    scanLoop();
  }

  function stopScan() {
    scanning = false;
    stream?.getTracks().forEach(t => t.stop());
    stream = null;
    $("video").srcObject = null;
    $("scanner").hidden = true;
    $("scanIntro").hidden = false;
    $("photoMode").hidden = false;
  }

  async function scanLoop() {
    const { readBarcodes } = window.ZXingWASM;
    const video = $("video");
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    let flip = false;
    while (scanning) {
      const w = video.videoWidth, h = video.videoHeight;
      if (!w || !h) { await new Promise(r => setTimeout(r, 100)); continue; }
      // 交互に「映像全体」と「中央を拡大」を試す（遠くの小さなQRも拾うため）
      flip = !flip;
      const cw = flip ? w : Math.round(w * 0.6), ch = flip ? h : Math.round(h * 0.6);
      const scale = flip ? 1 : 1.5;
      canvas.width = Math.round(cw * scale);
      canvas.height = Math.round(ch * scale);
      ctx.drawImage(video, (w - cw) / 2, (h - ch) / 2, cw, ch, 0, 0, canvas.width, canvas.height);
      let results = [];
      try {
        results = await readBarcodes(ctx.getImageData(0, 0, canvas.width, canvas.height), { formats: ["QRCode"], tryHarder: true, maxNumberOfSymbols: 5 });
      } catch {}
      if (!scanning) break;
      let added = false;
      for (const r of results) if (addSymbol(r)) added = true;
      if (added) {
        renderProgress();
        const wrap = video.parentElement;
        wrap.classList.add("hit");
        setTimeout(() => wrap.classList.remove("hit"), 400);
        if (navigator.vibrate) navigator.vibrate(60);
        if (allDone()) { await sendQr(); return; }
        const left = GROUPS.reduce((n, s) => n + [...Array(s).keys()].filter(i => !found.has(`${s}-${i}`)).length, 0);
        setStatus(`📷 あと${left}つ。残りのQRコードにかざしてください`, "ok");
      }
      await new Promise(r => setTimeout(r, 30));
    }
  }

  async function sendQr() {
    if (!ready || !found.size) return;
    scanning = false;
    setStatus("送信しています…", "wait");
    try {
      const body = JSON.stringify({ symbols: [...found.values()] });
      conn.send({ t: "qr", item: await encrypt(new TextEncoder().encode(body)) });
      stopScan();
      $("shoot").hidden = true;
    } catch (e) {
      setStatus("送信できませんでした: " + (e?.message || e), "err");
    }
  }

  $("scanStart").addEventListener("click", startScan);
  $("scanStop").addEventListener("click", () => { stopScan(); setStatus("✅ PCに接続しています。", "ok"); });
  $("sendPartial").addEventListener("click", sendQr);

  if (!window.isSecureContext || !crypto.subtle) {
    setStatus("このブラウザでは使えません（https で開いてください）。", "err");
    return;
  }
  connect().catch(e => setStatus("接続できませんでした: " + (e?.message || e), "err"));
})();
