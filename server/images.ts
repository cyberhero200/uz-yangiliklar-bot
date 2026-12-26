// Finds the picture that belongs to a story: og:image from the article page, else the picture in the RSS item.
import { decode } from "./feeds.ts";

export function httpsImage(raw: string | undefined, base?: string): string {
  const src = decode(raw || "").trim();
  if (!src) return "";
  try {
    const u = new URL(src, base);
    if (u.protocol === "http:") u.protocol = "https:";
    if (u.protocol !== "https:" || /\.(svg|gif|ico)$/i.test(u.pathname) || u.href.length > 1500) return "";
    return u.href;
  } catch {
    return "";
  }
}

function attr(el: string, name: string): string {
  const m = el.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i"));
  return m ? (m[1] ?? m[2]) : "";
}

export function pageImage(html: string, base: string): string {
  const found: Record<string, string> = {};
  for (const el of html.match(/<meta\s[^>]*>/gi) || []) {
    const key = (attr(el, "property") || attr(el, "name")).toLowerCase();
    if (!found[key]) found[key] = httpsImage(attr(el, "content"), base);
  }
  return found["og:image:secure_url"] || found["og:image"] || found["og:image:url"] || found["twitter:image"] || found["twitter:image:src"] || "";
}

// Reads the page only until its og:image tag is complete. Some sites (Daryo) put it after </head>, so </head> is not the end.
async function readMeta(res: Response, max = 400_000): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const dec = new TextDecoder();
  let html = "";
  while (html.length < max) {
    const { done, value } = await reader.read();
    if (done) break;
    const from = Math.max(0, html.length - 2000);
    html += dec.decode(value, { stream: true });
    if (/<meta\s[^>]*og:image["'][^>]*>/i.test(html.slice(from))) break;
  }
  await reader.cancel().catch(() => {});
  return html;
}

// Throws when the page can't be loaded, so the caller can try again later. "" means the page has no picture.
export async function findImage(link: string, timeoutMs = 6000): Promise<string> {
  const res = await fetch(link, {
    headers: { "user-agent": "Mozilla/5.0 (compatible; news-bot/1.0)", accept: "text/html,*/*" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`HTTP ${res.status}`);
  }
  return pageImage(await readMeta(res), res.url || link);
}

// Length as Telegram counts it: after the HTML tags and entities are parsed.
export const visibleLength = (html: string) => decode(html.replace(/<[^>]*>/g, "")).length;
