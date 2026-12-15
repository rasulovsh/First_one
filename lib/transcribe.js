// Расшифровка аудио через ElevenLabs Speech-to-Text (Scribe): русский, узбекский,
// английский и ещё ~100 языков, с разделением по говорящим.
export async function transcribe(audioBuffer, filename, mimeType) {
  const key = process.env.ELEVENLABS_API_KEY;
  if (!key) throw new Error("Не задан ELEVENLABS_API_KEY");

  const form = new FormData();
  form.append("file", new Blob([audioBuffer], { type: mimeType }), filename);
  form.append("model_id", process.env.STT_MODEL || "scribe_v1");
  form.append("diarize", "true");
  form.append("tag_audio_events", "false");
  if (process.env.STT_LANGUAGE) form.append("language_code", process.env.STT_LANGUAGE);

  const res = await fetch("https://api.elevenlabs.io/v1/speech-to-text", {
    method: "POST",
    headers: { "xi-api-key": key },
    body: form,
  });
  if (!res.ok) throw new Error(`Ошибка расшифровки (${res.status}): ${await res.text()}`);
  const data = await res.json();

  return { text: withSpeakers(data) || data.text || "", language: data.language_code || null };
}

// Собираем текст вида "Спикер 1: ...", если сервис вернул разметку говорящих.
function withSpeakers(data) {
  const words = data.words || [];
  if (!words.some((w) => w.speaker_id)) return null;
  const lines = [];
  let cur = null;
  for (const w of words) {
    if (w.type === "audio_event") continue;
    const sp = w.speaker_id || cur?.speaker;
    if (!cur || cur.speaker !== sp) {
      cur = { speaker: sp, text: "" };
      lines.push(cur);
    }
    cur.text += w.text;
  }
  const names = new Map();
  return lines
    .filter((l) => l.text.trim())
    .map((l) => {
      if (!names.has(l.speaker)) names.set(l.speaker, `Спикер ${names.size + 1}`);
      return `${names.get(l.speaker)}: ${l.text.trim()}`;
    })
    .join("\n");
}
