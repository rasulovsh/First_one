import express from "express";
import multer from "multer";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { putObject, getObject, putJson, getJson, listKeys, storageKind } from "./lib/storage.js";
import { transcribe } from "./lib/transcribe.js";
import { summarize } from "./lib/summarize.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const upload = multer({ storage: multer.memoryStorage(), defParamCharset: "utf8", limits: { fileSize: 1024 * 1024 * 1024 } });
const APP_TOKEN = process.env.APP_TOKEN || "";

app.use(express.static(path.join(__dirname, "public")));

// Простая защита: без кода доступа никто чужой не потратит ваши кредиты.
function auth(req, res, next) {
  if (!APP_TOKEN) return next();
  const token = req.get("x-app-token") || req.query.token;
  if (token && crypto.timingSafeEqual(hash(token), hash(APP_TOKEN))) return next();
  res.status(401).json({ error: "Неверный код доступа" });
}
const hash = (s) => crypto.createHash("sha256").update(String(s)).digest();

const EXT = { "audio/mp4": "m4a", "audio/x-m4a": "m4a", "audio/m4a": "m4a", "audio/aac": "aac", "audio/webm": "webm", "audio/ogg": "ogg", "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/wav": "wav", "audio/x-wav": "wav", "audio/flac": "flac", "video/mp4": "mp4", "video/quicktime": "mov" };
const MIME_BY_EXT = { m4a: "audio/mp4", mp4: "video/mp4", aac: "audio/aac", mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", opus: "audio/ogg", webm: "audio/webm", flac: "audio/flac", mov: "video/quicktime", caf: "audio/x-caf", amr: "audio/amr" };

// Быстрые команды iOS часто присылают файл как application/octet-stream — определяем тип по расширению.
function detectMime(file) {
  const ext = path.extname(file.originalname || "").slice(1).toLowerCase();
  const declared = (file.mimetype || "").split(";")[0].toLowerCase();
  if (EXT[declared]) return { mime: declared, ext: EXT[declared] };
  if (MIME_BY_EXT[ext]) return { mime: MIME_BY_EXT[ext], ext };
  if (declared.startsWith("audio/") || declared.startsWith("video/")) return { mime: declared, ext: ext || "bin" };
  return null;
}
const metaKey = (id) => `meta/${id}.json`;

app.get("/api/ping", auth, (req, res) => res.json({ ok: true }));

// Приём записи: сразу кладём аудио в облако, отвечаем, а расшифровку и итоги делаем в фоне.
// Приём записи из приложения, загрузки файла или быстрой команды iOS (имя поля любое).
app.post("/api/recordings", auth, upload.any(), async (req, res) => {
  req.file = (req.files || [])[0];
  if (!req.file) return res.status(400).json({ error: "Нет аудиофайла" });
  const type = detectMime(req.file);
  if (!type) return res.status(415).json({ error: `Это не похоже на аудио: ${req.file.originalname || req.file.mimetype}` });
  const { mime } = type;
  // Приложение само сообщает источник; запросы без него — из быстрой команды «Поделиться».
  const source = ["app", "upload"].includes(req.body.source) ? req.body.source : "shortcut";
  const sourceName = (req.file.originalname || "").replace(/\.[^.]+$/, "").slice(0, 120) || null;
  const id = `${new Date().toISOString().replace(/[:.]/g, "-")}_${crypto.randomBytes(3).toString("hex")}`;
  const audioKey = `audio/${id}.${type.ext}`;
  const meta = {
    id,
    createdAt: new Date().toISOString(),
    durationSec: Number(req.body.durationSec) || null,
    audioKey,
    mime,
    source,
    sourceName,
    status: "processing",
    title: "Обработка…",
  };
  try {
    await putObject(audioKey, req.file.buffer, mime);
    await putJson(metaKey(id), meta);
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "Не удалось сохранить в облако: " + e.message });
  }
  res.json(meta);
  processRecording(meta, req.file.buffer);
});

async function processRecording(meta, buffer) {
  try {
    const { text, language } = await transcribe(buffer, path.basename(meta.audioKey), meta.mime);
    Object.assign(meta, { transcript: text, language, status: "summarizing" });
    await putJson(metaKey(meta.id), meta);
    const { title, markdown } = await summarize(text);
    Object.assign(meta, { title, summary: markdown, status: "done" });
  } catch (e) {
    console.error(`[${meta.id}]`, e);
    Object.assign(meta, { status: "error", title: meta.title === "Обработка…" ? "Ошибка обработки" : meta.title, error: String(e.message || e) });
  }
  await putJson(metaKey(meta.id), meta).catch(console.error);
}

app.get("/api/recordings", auth, async (req, res) => {
  const keys = (await listKeys("meta/")).filter((k) => k.endsWith(".json")).sort().reverse().slice(0, 100);
  const items = await Promise.all(keys.map((k) => getJson(k).catch(() => null)));
  res.json(
    items.filter(Boolean).map(({ id, createdAt, durationSec, status, title }) => ({ id, createdAt, durationSec, status, title }))
  );
});

app.get("/api/recordings/:id", auth, async (req, res) => {
  try {
    res.json(await getJson(metaKey(safeId(req.params.id))));
  } catch {
    res.status(404).json({ error: "Не найдено" });
  }
});

// Повторить обработку (например, если упала расшифровка).
app.post("/api/recordings/:id/retry", auth, async (req, res) => {
  try {
    const meta = await getJson(metaKey(safeId(req.params.id)));
    const buffer = await getObject(meta.audioKey);
    Object.assign(meta, { status: "processing", error: undefined });
    await putJson(metaKey(meta.id), meta);
    res.json(meta);
    processRecording(meta, buffer);
  } catch {
    res.status(404).json({ error: "Не найдено" });
  }
});

app.get("/api/recordings/:id/audio", auth, async (req, res) => {
  try {
    const meta = await getJson(metaKey(safeId(req.params.id)));
    res.type(meta.mime).send(await getObject(meta.audioKey));
  } catch {
    res.status(404).end();
  }
});

function safeId(id) {
  if (!/^[\w-]+$/.test(id)) throw new Error("bad id");
  return id;
}

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`Диктофон запущен: http://localhost:${port}  | хранилище: ${storageKind}`));
