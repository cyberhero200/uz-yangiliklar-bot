// News sources by language. A source that fails to load is skipped for that run.
export type Feed = { name: string; url: string; lang: string; kind: string };
export const FEEDS: Feed[] = [
  { name: "Kun.uz", url: "https://kun.uz/news/rss", lang: "uz", kind: "society" },
  { name: "Gazeta.uz", url: "https://www.gazeta.uz/oz/rss/", lang: "uz", kind: "society" },
  { name: "Daryo.uz", url: "https://daryo.uz/feed/", lang: "uz", kind: "society" },
  { name: "Kun.uz", url: "https://kun.uz/ru/news/rss", lang: "ru", kind: "society" },
  { name: "Gazeta.uz", url: "https://www.gazeta.uz/ru/rss/", lang: "ru", kind: "society" },
  { name: "Daryo.uz", url: "https://daryo.uz/ru/feed/", lang: "ru", kind: "society" },
  { name: "Kun.uz", url: "https://kun.uz/en/news/rss", lang: "en", kind: "society" },
  { name: "BBC News", url: "https://feeds.bbci.co.uk/news/world/rss.xml", lang: "en", kind: "world" },
  { name: "The Guardian", url: "https://www.theguardian.com/world/rss", lang: "en", kind: "world" },
  { name: "Al Jazeera", url: "https://www.aljazeera.com/xml/rss/all.xml", lang: "en", kind: "world" },
  { name: "The Verge", url: "https://www.theverge.com/rss/index.xml", lang: "en", kind: "tech" },
  { name: "TechCrunch", url: "https://techcrunch.com/feed/", lang: "en", kind: "tech" },
];

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

export function decode(s = ""): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m: string, e: string) => {
      if (e[0] === "#") {
        const code = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : m;
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    });
}

export function stripTags(s = ""): string {
  return decode(decode(s).replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}

function tag(block: string, name: string): string {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i"));
  return m ? m[1] : "";
}

// Picture given in the feed item itself: the widest media tag, an image enclosure, or the first <img> in the text.
export function feedImage(block: string): string {
  let best = "";
  let bestWidth = -1;
  for (const el of block.match(/<(?:media:content|media:thumbnail|enclosure)\s[^>]*>/gi) || []) {
    const url = el.match(/\surl=["']([^"']+)["']/i)?.[1];
    const type = el.match(/\s(?:type|medium)=["']([^"']+)["']/i)?.[1] || "image";
    const width = Number(el.match(/\swidth=["'](\d+)["']/i)?.[1] || 0);
    if (url && /^image/i.test(type) && width > bestWidth) { best = url; bestWidth = width; }
  }
  if (!best) best = decode(block).match(/<img\s[^>]*?src=["']([^"']+)["']/i)?.[1] || "";
  best = decode(best).trim().replace(/^http:/, "https:");
  return /^https:\/\/\S+$/.test(best) ? best : "";
}

// Small RSS 2.0 + Atom parser, no dependencies.
export type Item = { title: string; link: string; desc: string; date: number | null; source: string; lang: string; kind: string; image: string };
export function parseFeed(xml: string, feed: Feed): Item[] {
  const items: Item[] = [];
  const blocks = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) || xml.match(/<entry[\s>][\s\S]*?<\/entry>/gi) || [];
  for (const b of blocks) {
    const title = stripTags(tag(b, "title"));
    let link = stripTags(tag(b, "link"));
    if (!link) {
      const alt = b.match(/<link[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["']/i) || b.match(/<link[^>]*href=["']([^"']+)["']/i);
      link = alt ? decode(alt[1]) : "";
    }
    const desc = stripTags(tag(b, "description") || tag(b, "summary") || tag(b, "content"));
    const dateStr = stripTags(tag(b, "pubDate") || tag(b, "published") || tag(b, "updated") || tag(b, "dc:date"));
    const date = dateStr ? Date.parse(dateStr) : NaN;
    if (title && /^https?:\/\//.test(link)) {
      items.push({ title, link, desc, date: Number.isFinite(date) ? date : null, source: feed.name, lang: feed.lang, kind: feed.kind, image: feedImage(b) });
    }
  }
  return items;
}

export async function fetchAll(feeds: Feed[] = FEEDS, timeoutMs = 7000) {
  const results = await Promise.allSettled(
    feeds.map(async (feed) => {
      const res = await fetch(feed.url, {
        headers: { "user-agent": "Mozilla/5.0 (compatible; news-bot/1.0)", accept: "application/rss+xml, application/xml, text/xml, */*" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return parseFeed(await res.text(), feed);
    })
  );
  const items: Item[] = [];
  const errors: string[] = [];
  const counts: Record<string, number> = {};
  results.forEach((r, i) => {
    if (r.status === "fulfilled") { items.push(...r.value); counts[feeds[i].url] = r.value.length; }
    else errors.push(`${feeds[i].url}: ${(r.reason as Error)?.message || r.reason}`);
  });
  return { items, errors, counts };
}
