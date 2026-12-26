// Writes one news story as a short formal article for Telegram (HTML parse mode).
// Templates come first. Gemini, if a key was saved, can rewrite the text; any error falls back to templates.

export type Story = { title: string; link: string; summary: string; source: string; lang: string; kind: string; image?: string | null; image_tries?: number };

const esc = (s = "") => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

const T = {
  uz: {
    intro: [
      "📰 {src} xabar beradi:",
      "🗞 {src} ma'lumotiga ko'ra:",
      "📌 Manba: {src}.",
      "🔎 {src} yozishicha:",
      "📣 Yangi xabar ({src}):",
      "🕐 So'nggi xabarlardan, manba {src}:",
      "📍 {src} e'lon qildi:",
      "ℹ️ {src} ma'lum qilishicha:",
    ],
    outro: [
      "Batafsil ma'lumot manbada.",
      "To'liq matnni manbadan o'qishingiz mumkin.",
      "Voqea rivojini kuzatib boramiz.",
      "Batafsil ma'lumot quyidagi havolada.",
      "Muhim yangiliklarni o'tkazib yubormang.",
      "Yangilik manbasi quyida keltirilgan.",
      "Mavzu bo'yicha yangi ma'lumotlar bo'lsa, xabar beramiz.",
      "To'liq xabar bilan manbada tanishing.",
    ],
    facts: "Asosiy:",
    brief: "Qisqacha",
    source: "Manba",
    tags: { society: "#jamiyat", world: "#dunyo", tech: "#texnologiya" },
  },
  ru: {
    intro: [
      "📰 {src} сообщает:",
      "🗞 По данным {src}:",
      "📌 Источник: {src}.",
      "🔎 Как пишет {src}:",
      "📣 Новое сообщение ({src}):",
      "🕐 Из последних новостей, источник {src}:",
      "📍 {src} сообщил:",
      "ℹ️ По информации {src}:",
    ],
    outro: [
      "Подробности в источнике.",
      "Полный текст можно прочитать в источнике.",
      "Мы следим за развитием событий.",
      "Подробнее по ссылке ниже.",
      "Не пропускайте важные новости.",
      "Источник новости указан ниже.",
      "Сообщим, если появятся новые данные.",
      "С полным материалом можно ознакомиться в источнике.",
    ],
    facts: "Главное:",
    brief: "Коротко",
    source: "Источник",
    tags: { society: "#общество", world: "#мир", tech: "#технологии" },
  },
  en: {
    intro: [
      "📰 {src} reports:",
      "🗞 According to {src}:",
      "📌 Source: {src}.",
      "🔎 As {src} writes:",
      "📣 New report ({src}):",
      "🕐 Latest from {src}:",
      "📍 {src} announced:",
      "ℹ️ {src} says:",
    ],
    outro: [
      "Full details at the source.",
      "You can read the full story at the source.",
      "We will keep following this story.",
      "More at the link below.",
      "Stay tuned for more important news.",
      "The source is linked below.",
      "We will update you if more details come out.",
      "Read the full report at the source.",
    ],
    facts: "Key points:",
    brief: "In brief",
    source: "Source",
    tags: { society: "#society", world: "#world", tech: "#tech" },
  },
} as const;

type Lang = keyof typeof T;

export function sentences(text: string, max = 2): string[] {
  const parts = (text || "").replace(/\s+/g, " ").trim().split(/(?<=[.!?…])\s+/).filter((s) => s.length > 3);
  const out: string[] = [];
  let len = 0;
  for (const p of parts) {
    if (out.length >= max || len + p.length > 320) break;
    out.push(p);
    len += p.length;
  }
  if (!out.length && text) out.push(text.slice(0, 300).trimEnd() + (text.length > 300 ? "…" : ""));
  return out;
}

export function templateArticle(story: Story, seed: string): string {
  const L = T[(story.lang as Lang)] || T.en;
  const h = hash(seed);
  const intro = L.intro[h % L.intro.length].replace("{src}", story.source);
  const outro = L.outro[(h >>> 4) % L.outro.length];
  const layout = (h >>> 8) % 3;
  const tag = (L.tags as Record<string, string>)[story.kind] || "";
  const body = sentences(story.summary);
  const link = `🔗 <a href="${esc(story.link)}">${L.source}: ${esc(story.source)}</a>`;
  const title = esc(story.title);

  if (layout === 1 && body.length) {
    return `<b>${title}</b>\n\n${esc(intro)}\n\n<b>${L.facts}</b>\n${body.map((s) => `• ${esc(s)}`).join("\n")}\n\n${esc(outro)}\n\n${link}\n${tag}`;
  }
  if (layout === 2) {
    return `⚡️ <b>${L.brief}: ${title}</b>\n\n${esc(body.join(" "))}\n\n${link}\n${tag}`;
  }
  return `<b>${title}</b>\n\n${esc(intro)}\n${esc(body.join(" "))}\n\n${esc(outro)}\n\n${link}\n${tag}`;
}

const STYLES = ["formal news style", "calm analytical style", "short and clear style"];
const LANG_NAMES: Record<string, string> = { uz: "Uzbek (Latin script)", ru: "Russian", en: "English" };

// Optional: Gemini rewrite with the owner's own key. Returns null on any problem.
export async function geminiArticle(story: Story, seed: string, key: string, model: string): Promise<string | null> {
  try {
    const style = STYLES[hash(seed) % STYLES.length];
    const prompt =
      `Write a short news article for a Telegram channel in ${LANG_NAMES[story.lang] || "English"}, in a ${style}. ` +
      `Use ONLY the facts below. Do not add names, numbers, quotes or details that are not in them. ` +
      `Format: first line is the headline, then one blank line, then one or two short paragraphs, at most 700 characters in total. Plain text only, no markdown.\n\n` +
      `Headline from the source: ${story.title}\nSummary from the source: ${story.summary}`;
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0.6, maxOutputTokens: 600 } }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const text: string = data?.candidates?.[0]?.content?.parts?.map((p: { text?: string }) => p.text || "").join("") || "";
    const clean = text.replace(/[*#_`]/g, "").trim();
    if (clean.length < 40) return null;
    const [head, ...rest] = clean.split("\n");
    const L = T[(story.lang as Lang)] || T.en;
    const tag = (L.tags as Record<string, string>)[story.kind] || "";
    return `<b>${esc(head.trim())}</b>\n\n${esc(rest.join("\n").trim()).slice(0, 900)}\n\n🔗 <a href="${esc(story.link)}">${L.source}: ${esc(story.source)}</a>\n${tag}`;
  } catch {
    return null;
  }
}
