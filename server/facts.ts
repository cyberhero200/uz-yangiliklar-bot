// Interesting facts from Wikipedia, each with a free photo and written in every bot language by Gemini.
// Topics: Wikipedia's own daily "Did you know" list and its list of 10,000 vital articles (science, nature, technology...).
import { stripTags } from "./feeds.ts";

export type FactText = { title: string; body: string; question: string };
export type Fact = {
  id: number;
  title: string;
  url: string;
  image_url: string;
  photo_author: string;
  photo_license: string;
  photo_page: string;
  texts: Record<string, FactText>;
};
export type Topic = { title: string; hook: string; origin: "dyk" | "vital" };
export type Page = Omit<Fact, "id" | "texts"> & { extract: string };

const LANGS = ["uz", "en", "ru"];
const WIKI = "https://en.wikipedia.org/w/api.php?format=json&formatversion=2&";
const VITAL = ["Physical sciences", "Biology and health sciences", "Technology", "Geography", "Everyday life", "History"];

async function getJson(url: string) {
  const res = await fetch(url, { headers: { "user-agent": "news-bot/1.0" }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`Wikipedia HTTP ${res.status}`);
  }
  return await res.json();
}

// ---------- topics ----------
export function parseDyk(items: { html?: string; text?: string }[]): Topic[] {
  const out: Topic[] = [];
  for (const it of items || []) {
    // The bold link is the article that the fact is about.
    const href = (it.html || "").match(/<b[\s>](?:(?!<\/b>)[\s\S])*?href="https:\/\/en\.wikipedia\.org\/wiki\/([^"#?]+)/i)?.[1];
    if (!href || !it.text) continue;
    out.push({ title: decodeURIComponent(href).replace(/_/g, " "), hook: it.text.replace(/^\.\.\.\s*/, "").trim(), origin: "dyk" });
  }
  return out;
}
export async function dykTopics(day = new Date()): Promise<Topic[]> {
  const d = await getJson(`https://api.wikimedia.org/feed/v1/wikipedia/en/featured/${day.toISOString().slice(0, 10).replace(/-/g, "/")}`);
  return parseDyk(d.dyk);
}
export async function vitalTopics(): Promise<Topic[]> {
  const page = VITAL[Math.floor(Math.random() * VITAL.length)];
  const d = await getJson(`${WIKI}action=parse&redirects=1&prop=links&page=${encodeURIComponent("Wikipedia:Vital articles/Level 4/" + page)}`);
  return (d.parse?.links || [])
    .filter((l: { ns: number; exists?: boolean }) => l.ns === 0 && l.exists)
    .map((l: { title: string }) => ({ title: l.title, hook: "", origin: "vital" as const }));
}

// ---------- article and photo ----------
// Returns null when the article has no photo that may be reused with credit.
export async function loadPage(title: string): Promise<Page | null> {
  const d = await getJson(
    `${WIKI}action=query&redirects=1&prop=pageimages|extracts|info&piprop=name&pilicense=free&explaintext=1&exsectionformat=plain&inprop=url&titles=${encodeURIComponent(title)}`,
  );
  const p = d.query?.pages?.[0];
  if (!p?.pageimage || !p.extract || p.extract.length < 300) return null;
  const f = await getJson(
    `${WIKI}action=query&prop=imageinfo&iiprop=url|extmetadata|mime|size&iiurlwidth=1280&iiextmetadatafilter=Artist|LicenseShortName&titles=${encodeURIComponent("File:" + p.pageimage)}`,
  );
  const photo = photoInfo(f.query?.pages?.[0]?.imageinfo?.[0]);
  return photo && { title: p.title, url: p.fullurl, extract: p.extract.slice(0, 12000), ...photo };
}
// deno-lint-ignore no-explicit-any
export function photoInfo(info: any): Pick<Fact, "image_url" | "photo_author" | "photo_license" | "photo_page"> | null {
  if (!info || !/^image\/(jpeg|png|webp)$/.test(info.mime) || info.width < 600 || info.height < 300) return null;
  // Telegram refuses very long or very tall photos.
  if (info.width / info.height > 3 || info.height / info.width > 2) return null;
  const license = stripTags(info.extmetadata?.LicenseShortName?.value);
  const isPublic = /^(public domain|cc0|pd\b|no restrictions)/i.test(license);
  if (!isPublic && !/^cc by/i.test(license)) return null;
  const author = stripTags(info.extmetadata?.Artist?.value).slice(0, 80);
  if (!author && !isPublic) return null;
  return {
    image_url: info.thumburl || info.url,
    photo_author: author || "Wikimedia Commons",
    photo_license: license,
    photo_page: info.descriptionurl,
  };
}

// ---------- writing ----------
const TEXT_SCHEMA = {
  type: "OBJECT",
  properties: { title: { type: "STRING" }, body: { type: "STRING" }, question: { type: "STRING" } },
  required: ["title", "body", "question"],
};
const SCHEMA = {
  type: "OBJECT",
  properties: { suitable: { type: "BOOLEAN" }, score: { type: "INTEGER" }, uz: TEXT_SCHEMA, en: TEXT_SCHEMA, ru: TEXT_SCHEMA },
  required: ["suitable", "score", "uz", "en", "ru"],
};

function prompt(page: Page, hook: string) {
  return `You write short "Did you know?" posts for Telegram channels read by ordinary people of all ages in Uzbekistan.
Find the single most surprising fact, the kind people retell to friends, in the source below${hook ? ` (Wikipedia's editors picked this one: "${hook}")` : ""} and write it as a post in Uzbek (Latin script, natural literary Uzbek), English and Russian. All three say the same thing.

For each language:
- title: the surprising fact itself, stated in full in one sentence of at most 110 characters. No definitions, no "Did you know".
- body: 2 or 3 simple sentences that explain the fact, at most 420 characters. Explain any special term in plain words.
- question: one short question that makes the reader think or answer in the comments, at most 100 characters.

Rules: use ONLY information from the source. Do not add numbers, names, dates or claims that are not in it. Plain text, no markdown, no emoji.
Uzbek spelling: use the standard alphabet with o', g', sh, ch and always write the apostrophe (bo'lib, ko'p, to'g'ri, ma'no, yo'q). Never write ö, ğ, ş or ç. Check every Uzbek word and make sure the sentence sounds natural to a native reader.
score: from 1 to 10, how surprising this is to an ordinary reader. Give 7 or more only if most people do not know it and would want to share it.
suitable: false if it is about sex, drugs, alcohol, killings, war crimes, current politics, religious disputes or gossip about a living person, or if the source holds no interesting fact.

Source article: ${page.title}
${page.extract}`;
}

// Common Uzbek words with the apostrophe lost, or letters from the other alphabet.
const BAD_UZ = /[öğşç]|(?<![\p{L}'])(bol(?:ib|gan|adi|ishi|sa|di)|kor(?:gan|ish|adi|inadi)\p{L}*|kop(?:lab|roq)?|yoq|togri|songgi|mano(?:ni|si)?|malum\p{L}*|oz(?:i|ining|iga)|ozbek\p{L}*|organ(?:ish|gan)\p{L}*|yol(?:i|da)?)(?![\p{L}'])/iu;
const digits = (s: string) => (s.match(/\d[\d.,\u00a0\u202f ]*\d|\d/g) || []).map((n) => n.replace(/\D/g, ""));
// Every longer number in the post must also be in the source, so an invented figure never goes out.
export function inventedNumber(text: string, source: string): string {
  const known = new Set(digits(source).concat(source.match(/\d+/g) || []));
  return digits(text).find((n) => n.length >= 2 && !known.has(n)) || "";
}
export function checkTexts(out: Record<string, unknown>, source: string): string {
  if (out.suitable !== true) return "not suitable";
  if (!(Number(out.score) >= 7)) return `score ${out.score}`;
  for (const lang of LANGS) {
    const t = out[lang] as FactText | undefined;
    if (!t?.title?.trim() || !t.body?.trim() || !t.question?.trim()) return `${lang}: empty text`;
    const all = `${t.title} ${t.body} ${t.question}`;
    if (all.length > 780) return `${lang}: too long`;
    const n = inventedNumber(all, source);
    if (n) return `${lang}: number ${n} is not in the source`;
  }
  const uz = out.uz as FactText;
  const bad = `${uz.title} ${uz.body} ${uz.question}`.replace(/[\u2018\u2019\u02bb\u02bc`]/g, "'").match(BAD_UZ);
  return bad ? `uz: spelling "${bad[0]}"` : "";
}

async function askGemini(text: string, model: string, key: string, timeoutMs: number): Promise<string> {
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({
      contents: [{ parts: [{ text }] }],
      generationConfig: { temperature: 0.7, maxOutputTokens: 8192, responseMimeType: "application/json", responseSchema: SCHEMA },
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Gemini HTTP ${res.status}: ${String(data?.error?.message || "").slice(0, 200)}`);
  const out = (data?.candidates?.[0]?.content?.parts || []).map((p: { text?: string }) => p.text || "").join("");
  if (!out) throw new Error(`Gemini gave no text (${data?.candidates?.[0]?.finishReason || "no candidate"})`);
  return out;
}

// Throws when Gemini does not answer, so the topic can be tried again later.
export async function writeFact(page: Page, hook: string, ai: { key: string; model: string }) {
  // The first model writes better Uzbek. The bot's usual one steps in when the first is overloaded.
  const text = await askGemini(prompt(page, hook), "gemini-3.6-flash", ai.key, 35000).catch((e) => {
    console.error("fact model busy", (e as Error).message);
    return askGemini(prompt(page, hook), ai.model, ai.key, 25000);
  });
  const out = JSON.parse(text);
  const problem = checkTexts(out, `${page.title}\n${page.extract}\n${hook}`);
  return { problem, score: Number(out.score) || 0, texts: Object.fromEntries(LANGS.map((l) => [l, out[l]])) as Record<string, FactText> };
}

// ---------- post ----------
const esc = (s = "") => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const L: Record<string, { head: string; from: string; photo: string; tag: string }> = {
  uz: { head: "Bilasizmi?", from: "Vikipediya asosida", photo: "Foto", tag: "#qiziqarli_fakt" },
  en: { head: "Did you know?", from: "Adapted from Wikipedia", photo: "Photo", tag: "#interesting_fact" },
  ru: { head: "Знаете ли вы?", from: "По материалам Википедии", photo: "Фото", tag: "#интересный_факт" },
};
export function factHtml(f: Fact, lang: string): string {
  const l = L[lang] || L.en;
  const t = f.texts[lang] || f.texts.en;
  const license = /^cc by/i.test(f.photo_license) || /^cc0/i.test(f.photo_license) ? ` · ${esc(f.photo_license)}` : "";
  return (
    `💡 <b>${l.head}</b>\n\n<b>${esc(t.title.trim())}</b>\n\n${esc(t.body.trim())}\n\n🤔 ${esc(t.question.trim())}\n\n` +
    `📖 <a href="${esc(f.url)}">${l.from}</a> · <a href="https://creativecommons.org/licenses/by-sa/4.0/">CC BY-SA 4.0</a>\n` +
    `📷 ${l.photo}: <a href="${esc(f.photo_page)}">${esc(f.photo_author)}</a>${license}\n${l.tag}`
  );
}
