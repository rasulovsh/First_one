// «Итоги» — диктофон в одно касание: запись → облако → расшифровка → итоги встречи.
const $ = (s) => document.querySelector(s);
const recBtn = $("#rec"), timerEl = $("#timer"), hintEl = $("#hint"), statusEl = $("#status");

let token = localStorage.getItem("appToken") || "";
let recorder = null, stream = null, chunks = [], startedAt = 0, tick = null, wakeLock = null, sessionId = null;
let audioCtx = null, analyser = null, rafId = null;

/* ---------- Локальная страховка (IndexedDB): запись не теряется при обрыве сети ---------- */
const dbp = new Promise((res, rej) => {
  const r = indexedDB.open("itogi", 1);
  r.onupgradeneeded = () => {
    r.result.createObjectStore("chunks", { autoIncrement: true }).createIndex("sid", "sid");
    r.result.createObjectStore("pending", { keyPath: "sid" });
  };
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});
async function tx(store, mode, fn) {
  const db = await dbp;
  return new Promise((res, rej) => {
    const t = db.transaction(store, mode);
    const out = fn(t.objectStore(store));
    t.oncomplete = () => res(out?.result ?? out);
    t.onerror = () => rej(t.error);
  });
}
const idbAll = (store) => tx(store, "readonly", (s) => s.getAll());

// Если приложение закрылось посреди записи — собираем куски в готовую запись.
async function recoverOrphanChunks() {
  const db = await dbp;
  const all = await new Promise((res) => {
    const out = [];
    db.transaction("chunks").objectStore("chunks").openCursor().onsuccess = (e) => {
      const c = e.target.result;
      if (c) { out.push(c.value); c.continue(); } else res(out);
    };
  });
  const bySid = {};
  for (const c of all) (bySid[c.sid] ||= []).push(c);
  for (const [sid, list] of Object.entries(bySid)) {
    if (sid === sessionId) continue;
    const blob = new Blob(list.map((c) => c.blob), { type: list[0].blob.type });
    await tx("pending", "readwrite", (s) => s.put({ sid, blob, durationSec: null, recovered: true }));
    await clearChunks(sid);
  }
}
async function clearChunks(sid) {
  const db = await dbp;
  await new Promise((res) => {
    const t = db.transaction("chunks", "readwrite");
    t.objectStore("chunks").index("sid").openCursor(IDBKeyRange.only(sid)).onsuccess = (e) => {
      const c = e.target.result;
      if (c) { c.delete(); c.continue(); }
    };
    t.oncomplete = res;
  });
}

/* ---------- API ---------- */
async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { ...(opts.headers || {}), "x-app-token": token } });
  if (res.status === 401) { await askToken(); return api(path, opts); }
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `Ошибка ${res.status}`);
  return res.json();
}
function askToken() {
  return new Promise((resolve) => {
    const dlg = $("#tokenDlg");
    $("#tokenInput").value = "";
    dlg.onclose = () => { token = $("#tokenInput").value.trim(); localStorage.setItem("appToken", token); resolve(); };
    dlg.showModal();
  });
}

/* ---------- Запись ---------- */
function pickMime() {
  for (const t of ["audio/mp4;codecs=mp4a.40.2", "audio/mp4", "audio/webm;codecs=opus", "audio/webm"])
    if (window.MediaRecorder?.isTypeSupported?.(t)) return t;
  return "";
}

async function start() {
  if (!window.MediaRecorder) { setStatus("Этот браузер не умеет записывать звук. Обновите iOS до 14.3+."); return; }
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  } catch {
    setStatus("Нет доступа к микрофону. Разрешите его: Настройки → Safari → Микрофон.");
    return;
  }
  const mimeType = pickMime();
  recorder = new MediaRecorder(stream, mimeType ? { mimeType, audioBitsPerSecond: 64000 } : undefined);
  chunks = [];
  sessionId = `s${Date.now()}`;
  const sid = sessionId;
  recorder.ondataavailable = (e) => {
    if (!e.data.size) return;
    chunks.push(e.data);
    tx("chunks", "readwrite", (s) => s.add({ sid, blob: e.data })).catch(() => {});
  };
  recorder.onstop = () => finish(sid);
  recorder.start(5000); // кусок каждые 5 с — сохраняется на телефоне на случай сбоя

  startedAt = Date.now();
  tick = setInterval(renderTimer, 250);
  renderTimer();
  recBtn.classList.add("on");
  hintEl.textContent = "Идёт запись · нажмите, чтобы закончить";
  setStatus("Не блокируйте экран во время записи");
  navigator.vibrate?.(30);
  startMeter();
  try { wakeLock = await navigator.wakeLock?.request("screen"); } catch {}
}

function stop() {
  if (!recorder || recorder.state === "inactive") return;
  recBtn.classList.add("busy");
  recorder.requestData?.();
  recorder.stop();
  stream.getTracks().forEach((t) => t.stop());
  clearInterval(tick);
  stopMeter();
  wakeLock?.release?.().catch(() => {});
  wakeLock = null;
  navigator.vibrate?.([20, 40, 20]);
}

async function finish(sid) {
  const durationSec = Math.round((Date.now() - startedAt) / 1000);
  const blob = new Blob(chunks, { type: recorder.mimeType || "audio/mp4" });
  recorder = null;
  sessionId = null;
  await tx("pending", "readwrite", (s) => s.put({ sid, blob, durationSec }));
  await clearChunks(sid);
  recBtn.classList.remove("on", "busy");
  hintEl.textContent = "Нажмите, чтобы начать запись";
  timerEl.textContent = "00:00";
  const item = await uploadPending(sid);
  if (item) openDetail(item.id);
}

async function uploadPending(onlySid) {
  const list = (await idbAll("pending")).filter((p) => !onlySid || p.sid === onlySid);
  let last = null;
  for (const p of list) {
    const ext = p.blob.type.includes("webm") ? "webm" : "m4a";
    const fd = new FormData();
    fd.append("audio", p.blob, p.name || `${p.sid}.${ext}`);
    fd.append("source", p.source || "app");
    if (p.durationSec) fd.append("durationSec", p.durationSec);
    setStatus(`Сохраняю в облако… (${(p.blob.size / 1048576).toFixed(1)} МБ)`);
    try {
      last = await api("/api/recordings", { method: "POST", body: fd });
      await tx("pending", "readwrite", (s) => s.delete(p.sid));
      setStatus("Сохранено ✓ Готовлю итоги…");
    } catch (e) {
      setStatus(`Не удалось отправить: ${e.message}. Запись сохранена на телефоне — отправлю, когда появится сеть.`);
      break;
    }
  }
  renderPending();
  return last;
}

/* ---------- Загрузка готового файла (например, из «Диктофона» или «Файлов») ---------- */
$("#fileInput").onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  if (recorder) { setStatus("Сначала остановите текущую запись"); return; }
  const sid = `f${Date.now()}`;
  const durationSec = await mediaDuration(file);
  // Сначала кладём на телефон — если сеть пропадёт, файл отправится позже.
  await tx("pending", "readwrite", (s) => s.put({ sid, blob: file, name: file.name, durationSec, source: "upload" }));
  const item = await uploadPending(sid);
  if (item) openDetail(item.id);
};
function mediaDuration(file) {
  return new Promise((resolve) => {
    const el = document.createElement("audio");
    const url = URL.createObjectURL(file);
    const done = (v) => { URL.revokeObjectURL(url); resolve(v); };
    el.preload = "metadata";
    el.onloadedmetadata = () => done(Number.isFinite(el.duration) ? Math.round(el.duration) : null);
    el.onerror = () => done(null);
    setTimeout(() => done(null), 5000);
    el.src = url;
  });
}

/* ---------- Индикаторы ---------- */
function renderTimer() {
  const s = Math.floor((Date.now() - startedAt) / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const p = (n) => String(n).padStart(2, "0");
  timerEl.textContent = h ? `${h}:${p(m)}:${p(sec)}` : `${p(m)}:${p(sec)}`;
}
function startMeter() {
  try {
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 256;
    audioCtx.createMediaStreamSource(stream).connect(analyser);
  } catch { return; }
  const cv = $("#wave"), g = cv.getContext("2d"), data = new Uint8Array(analyser.fftSize), bars = [];
  const draw = () => {
    analyser.getByteTimeDomainData(data);
    let peak = 0;
    for (const v of data) peak = Math.max(peak, Math.abs(v - 128));
    bars.push(peak / 128);
    if (bars.length > 60) bars.shift();
    g.clearRect(0, 0, cv.width, cv.height);
    g.fillStyle = "#ff3b30";
    bars.forEach((b, i) => {
      const h = Math.max(4, b * cv.height * 1.6);
      g.fillRect(i * 10, (cv.height - h) / 2, 6, Math.min(h, cv.height));
    });
    rafId = requestAnimationFrame(draw);
  };
  draw();
}
function stopMeter() {
  cancelAnimationFrame(rafId);
  audioCtx?.close().catch(() => {});
  const cv = $("#wave");
  cv.getContext("2d").clearRect(0, 0, cv.width, cv.height);
}
const setStatus = (t) => (statusEl.textContent = t);

/* ---------- Экраны ---------- */
function show(id) {
  for (const s of document.querySelectorAll(".screen")) s.hidden = s.id !== id;
  window.scrollTo(0, 0);
}
let pollTimer = null;
async function openHistory() {
  clearTimeout(pollTimer);
  show("history");
  history.replaceState(null, "", "#list");
  await renderPending();
  try {
    const items = await api("/api/recordings");
    $("#empty").hidden = items.length > 0;
    $("#list").replaceChildren(
      ...items.map((it) => {
        const li = document.createElement("li");
        li.innerHTML = `<span class="dot ${it.status}"></span><div style="flex:1;min-width:0"><div class="t"></div><div class="d"></div></div>`;
        li.querySelector(".t").textContent = it.title || "Запись";
        li.querySelector(".d").textContent = fmtDate(it.createdAt) + (it.durationSec ? ` · ${fmtDur(it.durationSec)}` : "");
        li.onclick = () => openDetail(it.id);
        return li;
      })
    );
    if (items.some((i) => i.status === "processing" || i.status === "summarizing"))
      pollTimer = setTimeout(() => !$("#history").hidden && openHistory(), 4000);
  } catch (e) {
    $("#list").innerHTML = `<p class="muted">${esc(e.message)}</p>`;
  }
}
async function renderPending() {
  const list = await idbAll("pending");
  const badge = $("#badge");
  badge.hidden = !list.length;
  badge.textContent = list.length;
  $("#pending").replaceChildren(
    ...list.map((p) => {
      const d = document.createElement("div");
      d.className = "pending-card";
      d.innerHTML = `<span></span><button>Отправить</button>`;
      d.querySelector("span").textContent = `${p.recovered ? "Восстановленная запись" : p.name || "Не отправлено"} · ${(p.blob.size / 1048576).toFixed(1)} МБ`;
      d.querySelector("button").onclick = async () => { await uploadPending(p.sid); openHistory(); };
      return d;
    })
  );
}

let currentShare = null;
async function openDetail(id, attempt = 0) {
  clearTimeout(pollTimer);
  show("detail");
  history.replaceState(null, "", `#r=${id}`);
  const body = $("#detailBody");
  let it;
  try { it = await api(`/api/recordings/${id}`); } catch (e) {
    if (attempt < 3) { pollTimer = setTimeout(() => openDetail(id, attempt + 1), 1500); return; }
    body.innerHTML = `<p class="muted">${esc(e.message)}</p>`; return;
  }
  const audioSrc = `/api/recordings/${id}/audio?token=${encodeURIComponent(token)}`;
  const from = it.source === "shortcut" ? "через «Поделиться»" : it.source === "upload" ? "загружено из файла" : "";
  const meta = `<div class="meta">${fmtDate(it.createdAt)}${it.durationSec ? " · " + fmtDur(it.durationSec) : ""}${from ? " · " + from : ""}${it.source !== "app" && it.sourceName ? ` · ${esc(it.sourceName)}` : ""}</div>`;
  currentShare = null;

  if (it.status === "done") {
    currentShare = { title: it.title, text: it.summary };
    body.innerHTML = `<div class="summary">${md(it.summary)}</div>${meta}<audio controls preload="none" src="${audioSrc}"></audio>
      <details><summary>Полная расшифровка</summary><pre></pre></details>`;
    body.querySelector("pre").textContent = it.transcript || "";
  } else if (it.status === "error") {
    body.innerHTML = `<h1>Не получилось обработать</h1>${meta}<p class="muted"></p>
      <p>Аудио сохранено в облаке.</p><button class="btn" id="retry">Повторить</button><audio controls preload="none" src="${audioSrc}"></audio>`;
    body.querySelector("p.muted").textContent = it.error || "";
    $("#retry").onclick = async () => { await api(`/api/recordings/${id}/retry`, { method: "POST" }); openDetail(id); };
  } else {
    const stage = it.status === "summarizing" ? "Пишу итоги встречи…" : "Расшифровываю запись…";
    body.innerHTML = `<div class="working"><div style="font-size:40px">⏳</div><p>${stage}</p><p class="muted">Обычно это занимает до пары минут. Можно закрыть приложение — результат сохранится.</p></div>${meta}`;
    pollTimer = setTimeout(() => !$("#detail").hidden && openDetail(id), 3000);
  }
}

$("#share").onclick = async () => {
  if (!currentShare) return;
  const text = currentShare.text;
  if (navigator.share) navigator.share({ title: currentShare.title, text }).catch(() => {});
  else { await navigator.clipboard.writeText(text); setStatus("Скопировано"); }
};

/* ---------- Утилиты ---------- */
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const fmtDate = (iso) => new Date(iso).toLocaleString("ru-RU", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const fmtDur = (s) => (s < 60 ? "< 1 мин" : (s >= 3600 ? `${Math.floor(s / 3600)} ч ` : "") + `${Math.floor((s % 3600) / 60)} мин`);
// Маленький безопасный Markdown → HTML (заголовки, списки, задачи, жирный).
function md(src) {
  const inline = (t) => esc(t).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/(^|\W)_(.+?)_(?=\W|$)/g, "$1<i>$2</i>");
  let html = "", inList = false;
  for (const raw of (src || "").split("\n")) {
    const line = raw.trimEnd();
    const li = line.match(/^\s*[-*]\s+(.*)$/);
    if (!li && inList) { html += "</ul>"; inList = false; }
    let m;
    if ((m = line.match(/^#\s+(.*)/))) html += `<h1>${inline(m[1])}</h1>`;
    else if ((m = line.match(/^#{2,6}\s+(.*)/))) html += `<h2>${inline(m[1])}</h2>`;
    else if (li) {
      if (!inList) { html += "<ul>"; inList = true; }
      const task = li[1].match(/^\[( |x)\]\s*(.*)$/i);
      html += task ? `<li class="task${task[1] !== " " ? " done" : ""}">${inline(task[2])}</li>` : `<li>${inline(li[1])}</li>`;
    } else if (line.trim()) html += `<p>${inline(line)}</p>`;
  }
  return html + (inList ? "</ul>" : "");
}

/* ---------- Запуск ---------- */
recBtn.onclick = () => (recorder ? stop() : start());
$("#openHistory").onclick = openHistory;
document.querySelectorAll("[data-back]").forEach((b) =>
  (b.onclick = () => (b.closest("#detail") ? openHistory() : (show("home"), history.replaceState(null, "", "./"))))
);
window.addEventListener("online", () => uploadPending());
window.addEventListener("hashchange", () => {
  if (location.hash.startsWith("#r=")) openDetail(location.hash.slice(3));
  else if (location.hash === "#list") openHistory();
});
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});

(async () => {
  await recoverOrphanChunks();
  await renderPending();
  if (!token) { try { await api("/api/ping"); } catch {} }
  uploadPending();
  const hash = location.hash;
  if (hash.startsWith("#r=")) openDetail(hash.slice(3));
  else if (hash === "#list") openHistory();
  // Ярлык с ?go=1 (например, через «Быстрые команды» или кнопку Action) — сразу начинает запись.
  else if (new URLSearchParams(location.search).has("go")) start();
})();
