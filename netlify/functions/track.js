// netlify/functions/track.js
// First-party event logger, written to Supabase with the service role:
//   - outbound clicks (ticket / flight / hotel)  -> outbound_clicks
//   - page views and searches (view / search)    -> page_views
// Cloudflare Web Analytics can't record custom events and is blocked by many ad
// blockers; these come from the site's own domain, so they're a truer count.
//
// Privacy: no cookies and no IP addresses are stored. A visitor is a hash of
// (secret + today's date + IP + browser), so the same person counts once per day,
// the value changes every day, and it can't be reversed into an IP.

import { createClient } from "@supabase/supabase-js";
import { createHash } from "crypto";

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false }
});

const CLICK_KINDS = new Set(["ticket", "flight", "hotel"]);
const VISIT_KINDS = new Set(["view", "search"]);
const BOT_UA = /bot|crawl|spider|slurp|headless|preview|facebookexternalhit|embedly|curl|wget|python|httpclient|monitor/i;

// "https://www.Reddit.com/..." or "Reddit" -> "reddit.com" / "reddit"; junk -> ""
function cleanSource(s) {
  s = String(s || "").trim().toLowerCase().replace(/^https?:\/\//, "").split("/")[0].replace(/^www\./, "");
  return /^[a-z0-9.\-_]{1,64}$/.test(s) ? s : "";
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

export default async (req, context) => {
  if (req.method !== "POST") return new Response("", { status: 405 });

  let b;
  try { b = await req.json(); }
  catch (e) { return new Response("", { status: 400 }); }

  const kind = String(b.kind || "").slice(0, 16);

  if (CLICK_KINDS.has(kind)) {
    const { error } = await supabase.from("outbound_clicks").insert({
      kind,
      domain: String(b.domain || "").slice(0, 128),
      city:   String(b.city   || "").slice(0, 64),
    });
    if (error) console.error("[track] click insert error:", error.message);
    return json({ ok: true, stored: !error });
  }

  if (VISIT_KINDS.has(kind)) {
    const ua = req.headers.get("user-agent") || "";
    if (!ua || BOT_UA.test(ua)) return json({ ok: true, stored: false, reason: "bot" });

    const ip = context?.ip || req.headers.get("x-nf-client-connection-ip") || "";
    const day = new Date().toISOString().slice(0, 10);
    const visitor = createHash("sha256")
      .update(`${process.env.SUPABASE_SERVICE_KEY}|${day}|${ip}|${ua}`)
      .digest("hex").slice(0, 16);

    const w = Number(b.w) || 0;
    const device = /Mobi|Android|iPhone|iPod/i.test(ua) ? "mobile"
      : /iPad|Tablet/i.test(ua) || (w && w < 1100) ? "tablet" : "desktop";

    const { error } = await supabase.from("page_views").insert({
      kind,
      visitor,
      source:  cleanSource(b.src) || cleanSource(b.ref) || null,
      country: String(context?.geo?.country?.code || "").slice(0, 2) || null,
      device,
    });
    if (error) console.error("[track] page view insert error:", error.message);
    return json({ ok: true, stored: !error });
  }

  return new Response("", { status: 400 });
};

export const config = { path: "/api/track" };
