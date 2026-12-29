// slikai.me: serves the static files in ../site, emails booking requests (/api/booking), redirects www to the bare domain,
// sends unknown paths to the home page, and adds security and cache headers.
// The home page's default language follows the visitor's country (Cloudflare's request.cf.country):
// Croatian in the countries listed below, English everywhere else. A language the visitor picks
// with the HR/EN switch is kept in their browser and wins over this default. Search engines get Croatian.

// Countries that get Croatian by default: Croatia, Bosnia and Herzegovina, Serbia, Montenegro, Slovenia.
const CROATIAN_COUNTRIES = new Set(["HR", "BA", "RS", "ME", "SI"]);
// Booking requests from the home page form are emailed here. The visitor's address is the Reply-To,
// so answering the email answers the visitor.
const BOOKING_TO = "info@slikai.me";
const BOOKING_FROM = { email: "web@slikai.me", name: "Slikai web" };
const HOME_PATHS = new Set(["/", "/index", "/index.html"]);
// Search engine crawlers always get Croatian, so Google and others index the Croatian page
// wherever they crawl from (Googlebot mostly crawls from the US).
const SEARCH_BOTS = /googlebot|google-inspectiontool|googleother|storebot-google|bingbot|bingpreview|yandex|duckduckbot|applebot|baiduspider|slurp|seznambot|petalbot/i;

const reply = (status, ok) => new Response(JSON.stringify({ ok }), {
  status,
  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" },
});

// A real calendar date (YYYY-MM-DD), not in the past. One day of slack covers time zones.
function validDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + "T00:00:00Z");
  return !isNaN(d) && d.toISOString().slice(0, 10) === s && d.getTime() > Date.now() - 2 * 86400000;
}

async function booking(request, env, url) {
  if (request.method !== "POST") return reply(405, false);
  // Only our own page may post here.
  if (request.headers.get("origin") !== url.origin) return reply(403, false);
  const { success } = await env.BOOKING_LIMIT.limit({ key: request.headers.get("cf-connecting-ip") || "unknown" });
  if (!success) return reply(429, false);

  let data;
  try {
    const raw = await request.text();
    if (raw.length > 10000) return reply(413, false);
    data = JSON.parse(raw);
  } catch { return reply(400, false); }
  if (!data || typeof data !== "object") return reply(400, false);
  const line = (k, max) => String(data[k] ?? "").replace(/\s+/g, " ").trim().slice(0, max);

  // Spam bots fill in the hidden "website" field. Pretend it worked and send nothing.
  if (line("website", 10)) return reply(200, true);

  const email = line("email", 255), date = line("date", 10);
  if (email.length > 254 || !/^[^\s@<>,;:"()]+@[^\s@<>,;:"()]+\.[^\s@<>,;:"()]+$/.test(email)) return reply(400, false);
  if (date && !validDate(date)) return reply(400, false);

  const event = line("event", 60), note = String(data.note ?? "").trim().slice(0, 2000);
  const rows = [
    ["E-mail", email],
    ["Datum", date || "nije odabran"],
    ["Ime", line("name", 100)],
    ["Događaj", event],
    ["Mjesto", line("place", 120)],
    ["Uređaj", line("device", 40)],
    ["Jezik stranice", data.lang === "en" ? "engleski" : "hrvatski"],
  ].filter(([, v]) => v);
  const text = "Novi upit sa slikai.me\n\n" + rows.map(([k, v]) => k + ": " + v).join("\n")
    + (note ? "\n\nPoruka:\n" + note : "") + "\n\nOdgovorite na ovaj e-mail i odgovor ide izravno kupcu.";

  try {
    await env.EMAIL.send({
      to: BOOKING_TO, from: BOOKING_FROM, replyTo: email, text,
      subject: "Upit za najam: " + [date || "bez datuma", event].filter(Boolean).join(", "),
    });
  } catch (e) {
    console.error("booking email failed", e.code, e.message);
    return reply(502, false);
  }
  return reply(200, true);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.hostname === "www.slikai.me") {
      url.hostname = "slikai.me";
      return Response.redirect(url.toString(), 301);
    }
    if (url.pathname === "/api/booking") return booking(request, env, url);
    // AI agents that ask for Markdown (Accept: text/markdown) get the home page as /index.md.
    const wantsMarkdown = (request.headers.get("accept") || "").includes("text/markdown");
    const isHome = HOME_PATHS.has(url.pathname);
    const res = isHome && wantsMarkdown
      ? await env.ASSETS.fetch(new Request(url.origin + "/index.md", request))
      : await env.ASSETS.fetch(request);
    if (res.status === 404) return Response.redirect(url.origin + "/", 302);

    const out = new Response(res.body, res);
    out.headers.set("x-content-type-options", "nosniff");
    out.headers.set("referrer-policy", "strict-origin-when-cross-origin");
    if (url.pathname.endsWith(".md") || (isHome && wantsMarkdown)) out.headers.set("content-type", "text/markdown; charset=utf-8");
    if (url.pathname.endsWith(".txt")) out.headers.set("content-type", "text/plain; charset=utf-8");
    if (isHome) {
      out.headers.set("vary", "accept, cf-ipcountry, user-agent");
      out.headers.set("link", '</index.md>; rel="alternate"; type="text/markdown", </llms.txt>; rel="describedby"; type="text/plain"');
    }
    const type = out.headers.get("content-type") || "";

    if (isHome && type.startsWith("text/html")) {
      const country = (request.cf && request.cf.country) || "";
      const isSearchBot = SEARCH_BOTS.test(request.headers.get("user-agent") || "");
      const lang = isSearchBot || CROATIAN_COUNTRIES.has(country) ? "hr" : "en";
      // The page differs by country, so only the visitor's own browser may cache it.
      out.headers.set("cache-control", "private, max-age=300");
      return new HTMLRewriter()
        .on("html", { element(el) { el.setAttribute("lang", lang); el.setAttribute("data-geo-lang", lang); } })
        .transform(out);
    }

    out.headers.set("cache-control", type.startsWith("image/") ? "public, max-age=86400" : "public, max-age=300");
    return out;
  },
};
