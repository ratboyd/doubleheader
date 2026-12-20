// netlify/lib/digest.js
// Builds and sends the daily match digest email. Called IN-PROCESS by the
// scheduled alerts function — deliberately NOT exposed as an HTTP endpoint.
//
// Security history: this used to be a public function (/api/send-digest) that
// emailed whatever user id it was given, with whatever event names and links
// it was given, and accepted a hardcoded test password from the public repo.
// Since user ids were readable from seen_events, anyone could send email "from
// alerts@doubleheader.app" to any user with arbitrary links. Living outside
// netlify/functions means there is no URL to call at all; the only caller is
// the cron, whose data comes from our own Ticketmaster proxy.
//
// Everything interpolated into the email is still escaped and every link is
// checked (defense in depth: event titles come from a third party).

import { Resend } from "resend";
import { createClient } from "@supabase/supabase-js";

const FROM_EMAIL = process.env.ALERT_FROM_EMAIL || "alerts@doubleheader.app";

let _supabase, _resend;
function supabase() {
  return _supabase ||= createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}
function resend() {
  return _resend ||= new Resend(process.env.RESEND_API_KEY);
}

// ── Escaping ─────────────────────────────────────────────────────────────────
export function esc(v) {
  return String(v ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

// Only https links to the sites the digest actually links to. Anything else
// (javascript:, data:, http:, look-alike domains) is dropped.
const LINK_HOSTS = [
  "ticketmaster.com", "ticketmaster.ca", "livenation.com", "seatgeek.com",
  "skyscanner.net", "skyscanner.ca", "skyscanner.com", "booking.com", "doubleheader.app",
];
export function safeUrl(raw) {
  try {
    const u = new URL(String(raw || ""));
    if (u.protocol !== "https:") return "";
    const h = u.hostname.toLowerCase();
    if (!LINK_HOSTS.some(d => h === d || h.endsWith("." + d))) return "";
    return u.toString();
  } catch (e) { return ""; }
}

// Impact.com affiliate tag for Ticketmaster (publisher 7318540)
function tmAffiliateUrl(url) {
  try {
    const u = new URL(url);
    if (/(^|\.)ticketmaster\.(com|ca)$/.test(u.hostname)) u.searchParams.set("impactid", "7318540");
    return u.toString();
  } catch (e) { return url; }
}

// Stable dedup key for seen_events: TM/SeatGeek id, else URL path, else name|date|city
export function stableEventId(e) {
  if (e.id) return String(e.id);
  if (e.url) {
    try { return new URL(e.url).pathname; } catch (_) { return String(e.url).split("?")[0]; }
  }
  return (e.name + "|" + e.date + "|" + e.city).toLowerCase();
}

function fmtDate(str) {
  if (!str) return "";
  return new Date(str + "T12:00:00").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric" });
}
function fmtDateShort(str) {
  if (!str) return "";
  return new Date(str + "T12:00:00").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
}

export function buildDigestHtml(windows, homeCity) {
  const cards = windows.map(w => {
    const firstDate = w.events[0]?.date;
    const lastDate  = w.events[w.events.length - 1]?.date;
    const dateRange = firstDate === lastDate ? fmtDate(firstDate) : fmtDate(firstDate) + " – " + fmtDate(lastDate);

    const eventRows = w.events.map(ev => {
      const ticket = safeUrl(ev.url);
      return `
      <div style="padding:8px 0;border-bottom:1px solid #1a1a1a;">
        <div style="font-size:14px;font-weight:700;color:#fff;">${esc(ev.name)}</div>
        <div style="font-size:12px;color:#d4a843;margin-top:2px;font-weight:600;">${esc(fmtDateShort(ev.date))}</div>
        <div style="font-size:12px;color:#777;margin-top:1px;">${esc(ev.venue || "")}${ev.venue ? ", " : ""}${esc(ev.city)}</div>
        ${ticket ? `<a href="${esc(tmAffiliateUrl(ticket))}" style="display:inline-block;margin-top:5px;padding:4px 12px;background:#d4a843;color:#000;font-size:11px;font-weight:700;border-radius:3px;text-decoration:none;">Get tickets</a>` : ""}
      </div>`;
    }).join("");

    const flightUrl = safeUrl(w.flightUrl), hotelUrl = safeUrl(w.hotelUrl);
    const hours = Number(w.flightHours) > 0 ? Number(w.flightHours) : null;
    const drive = Number(w.driveHours) > 0 ? Number(w.driveHours) : null;
    const hotelLink = hotelUrl ? `<a href="${esc(hotelUrl)}" style="font-size:11px;color:#d4a843;font-weight:600;text-decoration:none;">Hotels →</a>` : "";
    const route = homeCity
      ? `${drive ? "🚗" : "✈"} ${esc(homeCity)} → ${esc(w.city)}`
      : `${esc(w.city)}`;
    const timeTag = drive ? `${drive}h drive` : hours ? `${hours}h flight` : "";
    const flightRow = (flightUrl || hotelUrl) ? `
      <div style="margin-top:10px;padding:8px 12px;background:#111;border-radius:6px;display:flex;align-items:center;gap:10px;">
        <span style="font-size:12px;color:#aaa;">${route}</span>
        ${timeTag ? `<span style="font-size:12px;color:#555;">·</span><span style="font-size:12px;color:#888;">${timeTag}</span>` : ""}
        ${flightUrl ? `<a href="${esc(flightUrl)}" style="margin-left:auto;font-size:11px;color:#d4a843;font-weight:600;text-decoration:none;">Search flights →</a>` : '<span style="margin-left:auto;"></span>'}
        ${hotelLink}
      </div>` : "";

    const tier = w.hasSameDay ? "Same-day Double" : w.score >= 4 ? "Grand Slam" : w.score >= 3 ? "Triple" : w.score >= 2 ? "Double" : "Single";
    return `
    <div style="margin-bottom:20px;padding:16px;background:#111;border-radius:10px;border:1px solid #222;">
      <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:10px;">
        <div>
          <div style="font-size:20px;font-weight:900;color:#fff;letter-spacing:-0.5px;">${esc(w.city)}</div>
          <div style="font-size:12px;color:#666;margin-top:2px;">${esc(dateRange)}</div>
        </div>
        <div style="text-align:right;">
          <div style="font-size:12px;font-weight:900;color:#d4a843;text-transform:uppercase;letter-spacing:.05em;">${tier}</div>
        </div>
      </div>
      ${eventRows}
      ${flightRow}
    </div>`;
  }).join("");

  return `<!DOCTYPE html>
<html><body style="margin:0;padding:0;background:#0a0a0a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
<div style="max-width:580px;margin:0 auto;padding:32px 20px;">
  <div style="margin-bottom:24px;">
    <span style="font-size:26px;font-weight:900;color:#fff;letter-spacing:-1px;">double</span><span style="font-size:26px;font-weight:900;color:#d4a843;letter-spacing:-1px;">header</span>
    <span style="display:block;font-size:11px;color:#444;letter-spacing:2px;text-transform:uppercase;margin-top:4px;">New matches for you</span>
  </div>
  <p style="color:#666;font-size:13px;margin:0 0 20px;line-height:1.5;">
    ${windows.length} trip${windows.length !== 1 ? "s" : ""} matching your artists &amp; teams —
    <a href="https://doubleheader.app" style="color:#d4a843;">view on doubleheader.app</a>
  </p>
  ${cards}
  <div style="margin-top:24px;padding-top:16px;border-top:1px solid #1a1a1a;font-size:11px;color:#333;line-height:1.6;">
    You're subscribed to alerts at <a href="https://doubleheader.app" style="color:#444;">doubleheader.app</a>
  </div>
</div></body></html>`;
}

// Filter to unseen, email the user, record what was sent. Returns {sent, reason}.
export async function sendDigest({ userId, windows, homeCity }) {
  if (!userId || !windows?.length) return { sent: 0, reason: "nothing to send" };
  const db = supabase();

  // Dedup: look up seen status only for this run's candidate ids, in chunks.
  // (A blanket SELECT is capped at 1000 rows by PostgREST; .limit() can't raise it.)
  const candidateIds = [...new Set(windows.flatMap(w => (w.events || []).map(stableEventId)))];
  const seenIds = new Set();
  for (let i = 0; i < candidateIds.length; i += 150) {
    const { data, error } = await db.from("seen_events").select("tm_event_id")
      .eq("user_id", userId).in("tm_event_id", candidateIds.slice(i, i + 150));
    if (error) { console.error("[digest] seen_events read error:", error.message); continue; }
    for (const r of data || []) seenIds.add(r.tm_event_id);
  }

  const today = new Date().toISOString().split("T")[0];
  const fresh = windows.map(w => ({
    ...w,
    events: w.events.filter(e => !(e.date && e.date < today) && !seenIds.has(stableEventId(e))),
  })).filter(w => w.events.length > 0);
  console.log(`[digest] user ${userId}: ${candidateIds.length} candidates, ${seenIds.size} seen, ${fresh.length} windows to send`);
  if (!fresh.length) return { sent: 0, reason: "no new events" };

  const { data: ud } = await db.auth.admin.getUserById(userId);
  const to = ud?.user?.email;
  if (!to) return { sent: 0, reason: "no email on account" };

  await resend().emails.send({
    from: `Doubleheader <${FROM_EMAIL}>`,
    to,
    subject: `${fresh.length} new match${fresh.length !== 1 ? "es" : ""} on Doubleheader`,
    html: buildDigestHtml(fresh, homeCity),
  });

  // Record as seen. Batch insert is atomic, so on any error retry row-by-row
  // (a single already-seen row would otherwise drop the genuinely new ones).
  const now = new Date().toISOString();
  const seenInRun = new Set();
  const rows = fresh.flatMap(w => w.events.map(e => ({
    user_id: userId, tm_event_id: stableEventId(e),
    event_name: e.name, event_city: e.city, alerted_at: now,
  }))).filter(r => !seenInRun.has(r.tm_event_id) && seenInRun.add(r.tm_event_id));

  const { error: insertErr } = await db.from("seen_events").insert(rows);
  if (insertErr) {
    console.error("[digest] batch insert failed, retrying row-by-row:", insertErr.code, insertErr.message);
    for (const row of rows) {
      const { error } = await db.from("seen_events").insert(row);
      if (error && error.code !== "23505" && !error.message?.includes("duplicate")) {
        console.error("[digest] row insert failed for", row.tm_event_id, ":", error.message);
      }
    }
  }

  // Drop seen rows older than 13 months — past seasons don't need to stay
  const cutoff = new Date(); cutoff.setMonth(cutoff.getMonth() - 13);
  const { error: cleanErr } = await db.from("seen_events").delete()
    .eq("user_id", userId).lt("alerted_at", cutoff.toISOString());
  if (cleanErr) console.error("[digest] seen_events cleanup error:", cleanErr.message);

  return { sent: 1 };
}
