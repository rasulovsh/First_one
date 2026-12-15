// Итоги встречи через Claude.
import Anthropic from "@anthropic-ai/sdk";

const client = new Anthropic(); // читает ANTHROPIC_API_KEY

const SYSTEM = `Ты — ассистент, который делает итоги совещаний и голосовых заметок по расшифровке.
Пиши на том же языке, на котором идёт разговор (русский, узбекский или другой).
Расшифровка сделана автоматически: в ней могут быть ошибки распознавания, а "Спикер N" — это условные метки.
Не выдумывай то, чего не было в разговоре. Если раздел пустой — так и напиши ("не обсуждалось").

Формат ответа — Markdown строго в таком порядке:
# <короткое название встречи, 3–7 слов>
## Коротко
2–4 предложения: о чём говорили и к чему пришли.
## Ключевые решения
- ...
## Задачи
- [ ] Кто — что сделать — срок (если назван)
## Открытые вопросы
- ...
## Важные детали
Цифры, даты, имена, суммы, договорённости, которые стоит не потерять.`;

export async function summarize(transcript) {
  if (!transcript.trim()) return { title: "Пустая запись", markdown: "_В записи не удалось распознать речь._" };

  const stream = client.beta.messages.stream({
    model: process.env.CLAUDE_MODEL || "claude-opus-5-5",
    max_tokens: 16000,
    output_config: { effort: "medium" },
    // Если основная модель откажется отвечать, API сам повторит запрос на запасной модели.
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system: SYSTEM,
    messages: [{ role: "user", content: `Расшифровка записи:\n\n<transcript>\n${transcript}\n</transcript>` }],
  });
  const message = await stream.finalMessage();

  if (message.stop_reason === "refusal") throw new Error("Модель отказалась делать итоги для этой записи");
  const markdown = message.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();
  const title = (markdown.match(/^#\s+(.+)$/m)?.[1] || "Запись").trim();
  return { title, markdown };
}
