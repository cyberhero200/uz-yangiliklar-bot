import postgres from "npm:postgres@3.4.5";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { FEEDS, fetchAll } from "./feeds.ts";
import { type Fact, type Topic, dykTopics, factHtml, loadPage, vitalTopics, writeFact } from "./facts.ts";
import { findImage, visibleLength } from "./images.ts";
import { type Story, geminiArticle, hash, templateArticle } from "./writer.ts";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 3, idle_timeout: 20 });
const FN_URL = `${Deno.env.get("SUPABASE_URL")}/functions/v1/newsbot`;
const LANGS = ["uz", "en", "ru"];
const CONTENT = ["mix", "news", "facts"];
const DEFAULT_SETTINGS = { langs: ["uz"], content: "mix", intervalHours: 1, storiesPerPost: 1, paused: true, termsAccepted: false };

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { ...cors, "content-type": "application/json" } });
const sha256 = (s: string) => createHash("sha256").update(s).digest();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- storage helpers ----------
async function kvGet<T = unknown>(key: string): Promise<T | null> {
  const [row] = await sql`select value from newsbot.kv where key = ${key}`;
  return row ? (row.value as T) : null;
}
async function kvSet(key: string, value: unknown) {
  await sql`insert into newsbot.kv (key, value, updated_at) values (${key}, ${sql.json(value as never)}, now())
            on conflict (key) do update set value = excluded.value, updated_at = now()`;
}
async function getSecret(name: string): Promise<string> {
  const [row] = await sql`select decrypted_secret from vault.decrypted_secrets where name = ${name}`;
  return row?.decrypted_secret || "";
}
async function setSecret(name: string, value: string) {
  const [row] = await sql`select id from vault.secrets where name = ${name}`;
  if (row) await sql`select vault.update_secret(${row.id}::uuid, ${value})`;
  else await sql`select vault.create_secret(${value}, ${name})`;
}

let tokenCache = "";
async function token(): Promise<string> {
  if (!tokenCache) tokenCache = await getSecret("nb_bot_token");
  return tokenCache;
}
async function webhookSecret() {
  return createHmac("sha256", await token()).update("webhook").digest("hex").slice(0, 48);
}

// ---------- Telegram ----------
class TgError extends Error {
  constructor(msg: string, public code: number) {
    super(msg);
  }
}
async function tg(method: string, body: Record<string, unknown> | FormData = {}, t?: string, timeoutMs = 10000) {
  const tk = t || (await token());
  if (!tk) throw new TgError("Bot tokeni hali saqlanmagan", 0);
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(`https://api.telegram.org/bot${tk}/${method}`, {
      method: "POST",
      ...(body instanceof FormData ? { body } : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await res.json().catch(() => ({}));
    if (data.ok) return data.result;
    const wait = data.parameters?.retry_after;
    if (res.status === 429 && wait && wait <= 10) {
      await sleep(wait * 1000);
      continue;
    }
    throw new TgError(`Telegram ${method}: ${data.description || res.status}`, res.status);
  }
  throw new TgError(`Telegram ${method}: too many requests`, 429);
}

async function appUrl() {
  return (await kvGet<string>("app_url")) || "";
}
async function botUsername() {
  return (await kvGet<string>("bot_username")) || "";
}

async function setupBot() {
  const me = await tg("getMe");
  await kvSet("bot_username", me.username);
  await tg("setWebhook", {
    url: `${FN_URL}/telegram`,
    secret_token: await webhookSecret(),
    allowed_updates: ["message", "my_chat_member", "callback_query"],
  });
  const url = await appUrl();
  if (url) await tg("setChatMenuButton", { menu_button: { type: "web_app", text: "Sozlamalar", web_app: { url } } });
  await tg("setMyCommands", {
    commands: [
      { command: "start", description: "Bosh menyu" },
      { command: "help", description: "Yordam" },
    ],
  });
  await tg("setMyDescription", {
    description: "Kanalingizga O'zbekiston va dunyo yangiliklarini avtomatik yuboradigan bot. Meni kanalga admin qiling va Sozlamalarda til hamda vaqtni tanlang.",
  }).catch(() => {});
  return me;
}

async function isChannelAdmin(channelId: string, userId: number) {
  try {
    const m = await tg("getChatMember", { chat_id: channelId, user_id: userId });
    return m.status === "creator" || m.status === "administrator";
  } catch {
    return false;
  }
}

async function isAdmin(userId: number) {
  const r = await sql`select 1 from newsbot.admins where user_id = ${userId}`;
  return r.length > 0;
}
async function touchUser(u: Record<string, any> | undefined) {
  if (!u?.id || u.is_bot) return;
  await sql`insert into newsbot.users (id, first_name, username, lang) values (${u.id}, ${u.first_name || ""}, ${u.username || ""}, ${u.language_code || ""})
            on conflict (id) do update set first_name = excluded.first_name, username = excluded.username, lang = excluded.lang, last_seen = now()`.catch(() => {});
}

// ---------- ads ----------
const esc = (s = "") => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function cleanAd(a: Record<string, unknown>) {
  const text = String(a.text || "").trim().slice(0, 900);
  const url = (v: unknown) => { const x = String(v || "").trim(); return /^https:\/\/[^\s]{3,300}$/.test(x) ? x : ""; };
  const every = Math.min(100, Math.max(3, Math.round(Number(a.every_n) || 10)));
  const ch = Array.isArray(a.channel_ids) ? (a.channel_ids as string[]).map(String).filter((x) => /^-?\d+$/.test(x)) : null;
  return { text, image_url: url(a.image_url), button_url: url(a.button_url), button_text: String(a.button_text || "").trim().slice(0, 40), every_n: every, channel_ids: ch && ch.length ? ch : null };
}
async function sendAd(chatId: string | number, ad: Record<string, any>, sig = "") {
  const body = `<b>📢 Reklama</b>\n\n${esc(ad.text)}${sig}`;
  const extra: Record<string, unknown> = {};
  if (ad.button_url) extra.reply_markup = { inline_keyboard: [[{ text: ad.button_text || "Batafsil", url: ad.button_url }]] };
  if (ad.image_url) return tg("sendPhoto", { chat_id: chatId, photo: ad.image_url, caption: body.slice(0, 1024), parse_mode: "HTML", ...extra });
  return tg("sendMessage", { chat_id: chatId, text: body, parse_mode: "HTML", link_preview_options: { is_disabled: true }, ...extra });
}

// Channel signature: the channel's own @username, read from Telegram so it follows a rename.
async function channelSig(c: Record<string, any>) {
  let username = c.username || "";
  try {
    const chat = await tg("getChat", { chat_id: c.id });
    const fresh = chat.username ? "@" + chat.username : "";
    if (fresh !== username || (chat.title && chat.title !== c.title)) {
      await sql`update newsbot.channels set username = ${fresh}, title = ${chat.title || c.title || ""} where id = ${c.id}`;
    }
    username = fresh;
  } catch {
    // keep the stored one
  }
  return /^@[A-Za-z0-9_]{4,64}$/.test(username) ? `\n\n👉 ${username}` : "";
}

// Mini App signature check (Telegram docs: "Validating data received via the Mini App").
async function verifyInitData(initData: string) {
  const t = await token();
  if (!t || !initData) return null;
  const params = new URLSearchParams(initData);
  const h = params.get("hash") || "";
  if (!/^[0-9a-f]{64}$/.test(h)) return null;
  params.delete("hash");
  const check = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join("\n");
  const secret = createHmac("sha256", "WebAppData").update(t).digest();
  const calc = createHmac("sha256", secret).update(check).digest();
  if (!timingSafeEqual(calc, new Uint8Array(h.match(/../g)!.map((x) => parseInt(x, 16))))) return null;
  const authDate = Number(params.get("auth_date")) * 1000;
  if (!authDate || Date.now() - authDate > 24 * 3600 * 1000) return null;
  try {
    return JSON.parse(params.get("user") || "null");
  } catch {
    return null;
  }
}

function cleanSettings(input: Record<string, unknown> = {}, current: Record<string, unknown> = DEFAULT_SETTINGS) {
  const out = { ...DEFAULT_SETTINGS, ...current } as typeof DEFAULT_SETTINGS;
  if (Array.isArray(input.langs)) {
    const langs = (input.langs as string[]).filter((l) => LANGS.includes(l));
    if (langs.length) out.langs = [...new Set(langs)];
  }
  if (input.intervalHours !== undefined) {
    const v = Math.round(Number(input.intervalHours));
    if (v >= 1 && v <= 24) out.intervalHours = v;
  }
  if (input.storiesPerPost !== undefined) {
    const v = Math.round(Number(input.storiesPerPost));
    if (v >= 1 && v <= 3) out.storiesPerPost = v;
  }
  if (CONTENT.includes(input.content as string)) out.content = input.content as string;
  if (!CONTENT.includes(out.content)) out.content = "mix";
  out.storiesPerPost = Math.min(3, Math.max(1, out.storiesPerPost || 1));
  if (input.termsAccepted === true) out.termsAccepted = true;
  if (typeof input.paused === "boolean") out.paused = input.paused;
  // Posting can only be switched on after the owner accepts the service rule (free news with a few labeled ads).
  if (!out.termsAccepted) out.paused = true;
  delete (out as Record<string, unknown>).allowAds;
  return out;
}

// ---------- writing ----------
async function article(story: Story, seed: string, useAi: { key: string; model: string } | null) {
  if (useAi) {
    const ai = await geminiArticle(story, seed, useAi.key, useAi.model);
    if (ai) return ai;
  }
  return templateArticle(story, seed);
}
async function aiConfig() {
  const key = await getSecret("nb_gemini_key");
  if (!key) return null;
  return { key, model: (await kvGet<string>("gemini_model")) || "gemini-flash-latest" };
}

const send = (chatId: string | number, text: string, extra: Record<string, unknown> = {}) =>
  tg("sendMessage", { chat_id: chatId, text, parse_mode: "HTML", link_preview_options: { is_disabled: true }, ...extra });

// Sends a story with its picture attached. If Telegram refuses the picture, the news still goes out.
async function sendStory(chatId: string | number, st: Story, text: string) {
  const image = st.image;
  if (!image) return send(chatId, text);
  // Telegram allows 1024 characters under a photo. A longer text gets the picture as a large preview above it.
  if (visibleLength(text) > 1024) {
    return send(chatId, text, { link_preview_options: { url: image, prefer_large_media: true, show_above_text: true } });
  }
  const refused = (e: unknown) => {
    // Only a 400 means the message was not accepted. Any other error must not lead to a second send.
    if (!(e instanceof TgError) || e.code !== 400) throw e;
    console.error("photo refused", image, e.message);
  };
  try {
    const sent = await tg("sendPhoto", { chat_id: chatId, photo: image, caption: text, parse_mode: "HTML" }, undefined, 30000);
    console.log("photo sent", image);
    return sent;
  } catch (e) {
    refused(e);
  }
  // Telegram could not load the address itself, so download the picture and upload it.
  const file = await downloadImage(image);
  if (file) {
    const form = new FormData();
    form.set("chat_id", String(chatId));
    form.set("caption", text);
    form.set("parse_mode", "HTML");
    form.set("photo", file, "photo.jpg");
    try {
      const sent = await tg("sendPhoto", form, undefined, 30000);
      console.log("photo uploaded", image);
      return sent;
    } catch (e) {
      refused(e);
    }
  }
  return send(chatId, text);
}
async function downloadImage(url: string): Promise<Blob | null> {
  try {
    const res = await fetch(url, { headers: { "user-agent": "Mozilla/5.0 (compatible; news-bot/1.0)" }, signal: AbortSignal.timeout(10000) });
    const ok = res.ok && /^image\//.test(res.headers.get("content-type") || "") && Number(res.headers.get("content-length") || 0) < 10_000_000;
    if (!ok) {
      await res.body?.cancel();
      return null;
    }
    const blob = await res.blob();
    return blob.size < 10_000_000 ? blob : null;
  } catch {
    return null;
  }
}

// Looks up the article's own picture and stores it. A page that fails to load is tried up to 3 times.
async function resolveImage(st: { link: string }): Promise<string> {
  try {
    const found = await findImage(st.link);
    await sql`update newsbot.pool set image_url = coalesce(${found || null}, image_url), image_tries = 3 where link = ${st.link}`;
    return found;
  } catch (e) {
    await sql`update newsbot.pool set image_tries = image_tries + 1 where link = ${st.link}`;
    console.error("image lookup failed", st.link, (e as Error).message);
    return "";
  }
}
async function fillImages(limit = 40) {
  const todo = await sql`select link from newsbot.pool
    where image_tries < 3 and coalesce(published_at, fetched_at) > now() - interval '36 hours'
    order by coalesce(published_at, fetched_at) desc limit ${limit}`;
  let found = 0;
  const worker = async () => {
    for (let row = todo.shift(); row; row = todo.shift()) if (await resolveImage(row as { link: string })) found++;
  };
  const checked = todo.length;
  await Promise.all(Array.from({ length: 6 }, worker));
  return { checked, found };
}

async function freshStories(lang: string, limit = 60): Promise<Story[]> {
  return await sql`select title, link, coalesce(summary, '') as summary, source, lang, coalesce(kind, 'society') as kind, image_tries,
                          -- the same picture on 4 or more stories is a site logo, not the story's picture
                          case when (select count(*) from newsbot.pool q where q.image_url = p.image_url) < 4 then image_url end as image
                   from newsbot.pool p
                   where lang = ${lang} and coalesce(published_at, fetched_at) > now() - interval '36 hours'
                   order by coalesce(published_at, fetched_at) desc limit ${limit}` as unknown as Story[];
}

// ---------- facts ----------
const sendFact = (chatId: string | number, f: Fact, lang: string, sig = "") =>
  sendStory(chatId, { image: f.image_url } as Story, factHtml(f, lang) + sig);
const factKey = (f: Fact) => `fact:${f.id}`;
async function readyFacts(limit = 200): Promise<Fact[]> {
  return await sql`select id::int, title, url, image_url, photo_author, photo_license, photo_page, texts from newsbot.facts
                   where status = 'ok' order by id desc limit ${limit}` as unknown as Fact[];
}

// Writes new facts until every posting channel has 15 it has not shown yet.
async function makeFacts(want = 2) {
  const ai = await aiConfig();
  if (!ai) return { skipped: "no Gemini key" };
  const [stock] = await sql`
    select (select count(*) from newsbot.facts where created_at > now() - interval '24 hours')::int as tried,
           coalesce((select min(n) from (
             select count(f.id) as n from newsbot.channels c left join newsbot.facts f on f.status = 'ok' and not ('fact:' || f.id = any(c.posted))
             where c.active and coalesce((c.settings->>'paused')::boolean, true) = false group by c.id) x),
             (select count(*) from newsbot.facts where status = 'ok'))::int as unseen`;
  if (stock.unseen >= 15) return { skipped: "enough facts", ...stock };
  if (stock.tried >= 80) return { skipped: "daily limit", ...stock };
  const result = { made: 0, tried: 0, notes: [] as string[], error: "" };
  try {
    const [dyk, vital] = await Promise.all([dykTopics().catch(() => []), vitalTopics()]);
    const known = new Set((await sql`select title from newsbot.facts`).map((x) => x.title));
    const queue: Topic[] = [];
    const shuffled = (t: Topic[]) => t.filter((x) => !known.has(x.title)).map((x) => ({ x, r: Math.random() })).sort((a, b) => a.r - b.r).map((y) => y.x);
    const a = shuffled(vital), b = shuffled(dyk);
    for (let i = 0; i < 4; i++) queue.push(...[a[i], b[i]].filter(Boolean));
    const started = Date.now();
    for (const t of queue) {
      if (result.made >= want || Date.now() - started > 60000) break;
      result.tried++;
      const page = await loadPage(t.title);
      const w = page && await writeFact(page, t.hook, ai.key);
      const note = !page ? "no free photo" : w!.problem;
      await sql`insert into newsbot.facts (title, origin, url, image_url, photo_author, photo_license, photo_page, texts, score, status, note)
        values (${t.title}, ${t.origin}, ${page?.url || null}, ${page?.image_url || null}, ${page?.photo_author || null}, ${page?.photo_license || null},
                ${page?.photo_page || null}, ${w ? sql.json(w.texts as never) : null}, ${w?.score ?? null}, ${note ? "skipped" : "ok"}, ${note || null})
        on conflict (title) do nothing`;
      if (note) result.notes.push(`${t.title}: ${note}`);
      else result.made++;
    }
  } catch (e) {
    result.error = (e as Error).message;
    console.error("facts failed", result.error);
  }
  await kvSet("last_facts", { at: new Date().toISOString(), ...result });
  return result;
}

// ---------- jobs ----------
async function collect() {
  const { items, errors, counts } = await fetchAll(FEEDS, 7000);
  let added = 0;
  for (const i of items) {
    const r = await sql`insert into newsbot.pool (link, title, summary, source, lang, kind, image_url, published_at)
      values (${i.link}, ${i.title.slice(0, 400)}, ${i.desc.slice(0, 1200)}, ${i.source}, ${i.lang}, ${i.kind}, ${i.image || null},
              ${i.date ? new Date(Math.min(i.date, Date.now())) : null})
      on conflict (link) do update set image_url = excluded.image_url
        where pool.image_url is null and excluded.image_url is not null
      returning (xmax = 0) as fresh`;
    if (r[0]?.fresh) added++;
  }
  await sql`delete from newsbot.pool where fetched_at < now() - interval '4 days'`;
  const images = await fillImages();
  const result = { at: new Date().toISOString(), seen: items.length, added, images, counts, errors };
  await kvSet("last_collect", result);
  return result;
}

async function postDue() {
  if ((await kvGet<boolean>("posting_enabled")) !== true) return { skipped: "posting is off" };
  if (!(await token())) return { skipped: "no token" };
  const channels = await sql`select * from newsbot.channels where active = true`;
  const now = Date.now();
  const hourSeed = String(Math.floor(now / 3600000));
  const ai = await aiConfig();
  const pools: Record<string, Story[]> = {};
  const facts = await readyFacts();
  let sent = 0;
  let aiCalls = 0;
  for (const c of channels) {
    const s = cleanSettings({}, c.settings);
    const last = c.last_post_at ? new Date(c.last_post_at).getTime() : 0;
    if (s.paused || now - last < s.intervalHours * 3600000 - 5 * 60000) continue;
    const posted = new Set<string>(c.posted || []);
    const picks: { key: string; send: (sig: string) => Promise<unknown> }[] = [];
    // "mix" with one post at a time: news and a fact take turns. With more posts at a time, one of them is a fact.
    const lastWasFact = String((c.posted || []).at(-1) || "").startsWith("fact:");
    const factCount = s.content === "facts" ? s.storiesPerPost : s.content === "news" || (s.storiesPerPost === 1 && lastWasFact) ? 0 : 1;
    const myFacts = facts
      .filter((f) => !posted.has(factKey(f)))
      .sort((a, b) => hash(c.id + factKey(a)) - hash(c.id + factKey(b)))
      .slice(0, factCount);
    const newsCount = s.content === "facts" ? 0 : s.storiesPerPost - myFacts.length;
    for (const lang of s.langs) {
      pools[lang] ??= await freshStories(lang);
      // Each channel sorts the pool its own way, so channels rarely get the same story at the same time.
      const unseen = pools[lang].filter((st) => !posted.has(st.link));
      const withImage = unseen.filter((st) => st.image);
      const mine = (withImage.length >= newsCount ? withImage : unseen)
        .map((st, idx) => ({ st, score: idx * 1000 + (hash(c.id + st.link + hourSeed) % 4000) }))
        .sort((a, b) => a.score - b.score)
        .slice(0, newsCount)
        .map((x) => x.st);
      for (const st of mine) {
        picks.push({
          key: st.link,
          send: async (sig) => {
            const useAi = ai && aiCalls < 30 ? ai : null;
            if (useAi) aiCalls++;
            if (!st.image && (st.image_tries ?? 0) < 3) st.image = await resolveImage(st);
            return sendStory(c.id, st, (await article(st, c.id + st.link + hourSeed, useAi)) + sig);
          },
        });
      }
      for (const f of myFacts) picks.push({ key: factKey(f), send: (sig) => sendFact(c.id, f, lang, sig) });
    }
    if (!picks.length) continue;
    const sig = await channelSig(c);
    try {
      for (const p of picks) {
        await p.send(sig);
        posted.add(p.key);
        sent++;
        await sleep(80);
      }
      let since = (c.news_since_ad || 0) + picks.length;
      {
        const ads = await sql`select * from newsbot.ads where active = true and (channel_ids is null or ${c.id} = any(channel_ids)) order by sent_count asc, id asc`;
        const ad = ads.find((a) => since >= a.every_n);
        if (ad) {
          await sleep(80);
          await sendAd(c.id, ad, sig);
          await sql`update newsbot.ads set sent_count = sent_count + 1 where id = ${ad.id}`;
          since = 0;
          sent++;
        }
      }
      await sql`update newsbot.channels set posted = ${[...posted].slice(-1500)}, last_post_at = now(), last_error = null, news_since_ad = ${since} where id = ${c.id}`;
    } catch (e) {
      const err = e as TgError;
      await sql`update newsbot.channels set last_error = ${err.message}, active = ${err.code === 403 ? false : true},
                posted = ${[...posted].slice(-1500)} where id = ${c.id}`;
    }
  }
  return { channels: channels.length, sent, aiCalls };
}

// ---------- bot chat ----------
function mainKeyboard(app: string, username: string, admin = false) {
  const rows: unknown[][] = [];
  if (app) rows.push([{ text: "⚙️ Sozlamalar", web_app: { url: app } }]);
  if (app && admin) rows.push([{ text: "🛠 Admin panel", web_app: { url: app + "#admin" } }]);
  if (username) rows.push([{ text: "➕ Kanalga qo'shish", url: `https://t.me/${username}?startchannel&admin=post_messages` }]);
  rows.push([{ text: "📰 Namuna", callback_data: "sample" }, { text: "💡 Fakt", callback_data: "fact" }, { text: "❓ Yordam", callback_data: "help" }]);
  return { inline_keyboard: rows };
}
const START_TEXT =
  "🗞 <b>Assalomu alaykum!</b>\n\nMen kanalingizga O'zbekiston va dunyo yangiliklarini hamda dunyodagi qiziqarli faktlarni rasmi bilan avtomatik yuboraman.\n\n" +
  "1️⃣ «Kanalga qo'shish» tugmasini bosing va meni admin qiling.\n2️⃣ «Sozlamalar»da tilni va necha soatda post chiqishini tanlang.\n3️⃣ Tamom! Qolganini men qilaman.\n\nℹ️ Bot bepul. Yangiliklar orasida ba'zan «📢 Reklama» belgili e'lonlar chiqadi.";
const HELP_TEXT =
  "❓ <b>Yordam</b>\n\n• Meni kanalingizga admin qilib qo'shing (faqat «Post yuborish» huquqi kerak).\n" +
  "• «Sozlamalar»da: til (O'zbekcha, English, Русский), har necha soatda post, bir vaqtda nechta maqola, vaqtincha to'xtatish.\n" +
  "• Har bir kanal o'z sozlamalariga ega, va har kanalga yangiliklar boshqacha tartibda va uslubda chiqadi.\n" +
  "• Har bir maqola ostida manba havolasi bo'ladi.\n" +
  "• 💡 Qiziqarli faktlar Vikipediyadan olinadi va yangiliklar bilan navbatma-navbat chiqadi.\n" +
  "• Bot bepul: taxminan har 10 ta yangilikka 1 ta «📢 Reklama» belgili e'lon chiqadi. Bu xizmat sharti.";

function userLang(code?: string) {
  if (code?.startsWith("ru")) return "ru";
  if (code?.startsWith("en")) return "en";
  return "uz";
}

async function sendSample(chatId: number, lang: string, sig = "") {
  const list = await freshStories(lang, 10);
  if (!list.length) return send(chatId, "Hozircha yangi xabar yo'q, birozdan keyin urinib ko'ring.");
  const withImage = list.filter((x) => x.image);
  const from = withImage.length ? withImage : list;
  const st = from[hash(String(Date.now())) % from.length];
  await send(chatId, "👇 Kanalingizda shunday ko'rinadi (bu faqat sizga yuborildi):");
  await sendStory(chatId, st, (await article(st, String(chatId) + st.link + Date.now(), await aiConfig())) + sig);
}

async function sendFactSample(chatId: number, lang: string, sig = "") {
  const list = await readyFacts(30);
  if (!list.length) return send(chatId, "Hozircha tayyor fakt yo'q, birozdan keyin urinib ko'ring.");
  return sendFact(chatId, list[Math.floor(Math.random() * list.length)], lang, sig);
}

async function handleUpdate(u: Record<string, any>) {
  const app = await appUrl();
  const username = await botUsername();
  const m = u.my_chat_member;
  if (m && m.chat?.type === "channel") {
    const status = m.new_chat_member?.status;
    if (status === "administrator") {
      await sql`insert into newsbot.channels (id, title, username, active, added_by)
        values (${String(m.chat.id)}, ${m.chat.title || ""}, ${m.chat.username ? "@" + m.chat.username : ""}, true, ${String(m.from?.id || "")})
        on conflict (id) do update set title = excluded.title, username = excluded.username, active = true`;
      await send(
        m.from.id,
        `✅ <b>${(m.chat.title || "Kanal").replace(/[<>&]/g, "")}</b> ulandi!\n\nPostlar hozircha o'chiq. «Sozlamalar»da tilni va vaqtni tanlang, keyin «Kanalga post yuborish»ni yoqing.\n\nℹ️ Xizmat sharti: bot bepul, yangiliklar orasida taxminan har 10 ta yangilikka 1 ta «📢 Reklama» belgili e'lon chiqadi. Postlarni yoqayotganda shu shartga rozilik berasiz.`,
        { reply_markup: mainKeyboard(app, username) },
      ).catch(() => {});
    } else {
      await sql`update newsbot.channels set active = false where id = ${String(m.chat.id)}`;
    }
    return;
  }
  const cb = u.callback_query;
  if (cb) {
    await touchUser(cb.from);
    await tg("answerCallbackQuery", { callback_query_id: cb.id }).catch(() => {});
    if (cb.data === "sample") await sendSample(cb.from.id, userLang(cb.from.language_code));
    if (cb.data === "fact") await sendFactSample(cb.from.id, userLang(cb.from.language_code));
    if (cb.data === "help") await send(cb.from.id, HELP_TEXT, { reply_markup: mainKeyboard(app, username, await isAdmin(cb.from.id)) });
    return;
  }
  const msg = u.message;
  if (msg?.chat?.type === "private") {
    await touchUser(msg.from);
    const text = typeof msg.text === "string" ? msg.text : "";
    await send(msg.chat.id, text.startsWith("/help") ? HELP_TEXT : START_TEXT, { reply_markup: mainKeyboard(app, username, await isAdmin(msg.from?.id)) });
  }
}

// ---------- HTTP ----------
async function cronOk(req: Request) {
  const s = await getSecret("nb_cron_secret");
  const got = req.headers.get("x-cron-secret") || "";
  return s.length > 20 && got.length === s.length && timingSafeEqual(sha256(got), sha256(s));
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const action = new URL(req.url).pathname.split("/").filter(Boolean).pop() || "";
  try {
    if (action === "collect" || action === "post" || action === "facts" || action === "fact_sample") {
      if (!(await cronOk(req))) return json({ error: "forbidden" }, 403);
      if (action === "facts") return json(await makeFacts());
      if (action === "fact_sample") {
        for (const a of await sql`select user_id from newsbot.admins`) await sendFactSample(Number(a.user_id), "uz");
        return json({ ok: true });
      }
      return json(action === "collect" ? await collect() : await postDue());
    }

    if (action === "telegram") {
      const t = await token();
      if (!t || req.headers.get("x-telegram-bot-api-secret-token") !== (await webhookSecret())) return json({ error: "forbidden" }, 403);
      const u = await req.json();
      try {
        await handleUpdate(u);
      } catch (e) {
        console.error("update failed", (e as Error).message);
      }
      return json({ ok: true });
    }

    if (req.method !== "POST") return json({ ok: true, service: "newsbot" });
    const body = await req.json().catch(() => ({}));

    // One-time setup: the owner pastes the BotFather token on the private setup page.
    if (action === "claim") {
      const code = String(body.code || "");
      const stored = (await kvGet<string>("setup_hash")) || "";
      if (stored.length !== 64 || !code) return json({ error: "Havola noto'g'ri." }, 403);
      const given = createHash("sha256").update(code).digest("hex");
      if (!timingSafeEqual(sha256(given), sha256(stored))) return json({ error: "Havola noto'g'ri." }, 403);
      if ((await kvGet<string>("setup_used")) === stored) return json({ error: "Bu havola allaqachon ishlatilgan." }, 410);
      const newToken = String(body.token || "").trim();
      if (!/^\d{5,}:[A-Za-z0-9_-]{30,}$/.test(newToken)) return json({ error: "Token noto'g'ri ko'rinishda." }, 400);
      try {
        await tg("getMe", {}, newToken);
      } catch {
        return json({ error: "Telegram bu tokenni qabul qilmadi. BotFather'dan yangisini oling." }, 400);
      }
      await setSecret("nb_bot_token", newToken);
      const gem = String(body.gemini || "").trim();
      if (gem) await setSecret("nb_gemini_key", gem);
      tokenCache = "";
      await kvSet("setup_used", stored);
      const me = await setupBot();
      return json({ ok: true, bot: "@" + me.username, link: `https://t.me/${me.username}` });
    }

    // Mini app calls, signed by Telegram.
    const user = await verifyInitData(String(body.initData || ""));
    if (!user?.id) return json({ error: "Bu sahifani Telegram'dagi bot ichidan oching." }, 401);

    await touchUser(user);
    const admin = await isAdmin(user.id);

    // ---------- admin panel ----------
    if (action.startsWith("admin_")) {
      if (!admin) return json({ error: "Faqat admin uchun." }, 403);
      if (action === "admin_stats") {
        const [u] = await sql`select count(*)::int as total, count(*) filter (where last_seen > now() - interval '7 days')::int as week from newsbot.users`;
        const chans = await sql`select id, title, username, active, settings, last_post_at, last_error, added_at from newsbot.channels order by added_at desc`;
        const users = await sql`select id, first_name, username, lang, first_seen, last_seen from newsbot.users order by last_seen desc limit 200`;
        const ads = await sql`select * from newsbot.ads order by id desc`;
        const [pool] = await sql`select count(*)::int as n from newsbot.pool where fetched_at > now() - interval '24 hours'`;
        return json({ users: u, userList: users, channels: chans.map((c) => ({ ...c, settings: cleanSettings({}, c.settings) })), ads, storiesToday: pool.n });
      }
      if (action === "admin_ad_save") {
        const a = cleanAd(body.ad || {});
        if (a.text.length < 5) return json({ error: "Reklama matni juda qisqa." }, 400);
        const id = Number(body.ad?.id) || 0;
        const [row] = id
          ? await sql`update newsbot.ads set text = ${a.text}, image_url = ${a.image_url || null}, button_text = ${a.button_text || null}, button_url = ${a.button_url || null}, every_n = ${a.every_n}, channel_ids = ${a.channel_ids} where id = ${id} returning *`
          : await sql`insert into newsbot.ads (text, image_url, button_text, button_url, every_n, channel_ids, created_by) values (${a.text}, ${a.image_url || null}, ${a.button_text || null}, ${a.button_url || null}, ${a.every_n}, ${a.channel_ids}, ${user.id}) returning *`;
        return json({ ok: true, ad: row });
      }
      const [ad] = await sql`select * from newsbot.ads where id = ${Number(body.id) || 0}`;
      if (!ad) return json({ error: "Reklama topilmadi." }, 404);
      if (action === "admin_ad_preview") { await sendAd(user.id, ad); return json({ ok: true }); }
      if (action === "admin_ad_toggle") {
        const [row] = await sql`update newsbot.ads set active = ${Boolean(body.active)} where id = ${ad.id} returning *`;
        return json({ ok: true, ad: row });
      }
      if (action === "admin_ad_delete") { await sql`delete from newsbot.ads where id = ${ad.id}`; return json({ ok: true }); }
      return json({ error: "unknown action" }, 404);
    }

    if (action === "status") {
      const all = await sql`select id, title, username, settings, last_post_at, last_error from newsbot.channels where active = true`;
      const checks = await Promise.all(all.map((c) => isChannelAdmin(c.id, user.id)));
      const mine = all.filter((_, i) => checks[i]).map((c) => ({
        id: c.id, title: c.title, username: c.username, settings: cleanSettings({}, c.settings),
        lastPostAt: c.last_post_at, lastError: c.last_error || "",
      }));
      return json({
        me: user.first_name,
        channels: mine,
        langs: { uz: { name: "O'zbekcha" }, en: { name: "English" }, ru: { name: "Русский" } },
        postingSwitchOn: (await kvGet<boolean>("posting_enabled")) === true,
        isAdmin: admin,
        addLink: (await botUsername()) ? `https://t.me/${await botUsername()}?startchannel&admin=post_messages` : "",
      });
    }

    const [channel] = await sql`select * from newsbot.channels where id = ${String(body.channelId || "")} and active = true`;
    if (!channel) return json({ error: "Kanal topilmadi. Botni kanalga admin qilib qo'shing." }, 404);
    if (!(await isChannelAdmin(channel.id, user.id))) return json({ error: "Bu kanalni faqat uning adminlari sozlay oladi." }, 403);

    if (action === "save") {
      const s = cleanSettings(body.settings || {}, channel.settings);
      await sql`update newsbot.channels set settings = ${sql.json(s)} where id = ${channel.id}`;
      return json({ ok: true, settings: s });
    }
    if (action === "preview") {
      const s = cleanSettings({}, channel.settings);
      const sig = await channelSig(channel);
      if (s.content !== "facts") await sendSample(user.id, s.langs[0], sig);
      if (s.content !== "news") await sendFactSample(user.id, s.langs[0], sig);
      return json({ sent: 1 });
    }
    return json({ error: "unknown action" }, 404);
  } catch (e) {
    console.error(action, (e as Error).message);
    return json({ error: "Server xatosi, birozdan keyin urinib ko'ring." }, 500);
  }
});
