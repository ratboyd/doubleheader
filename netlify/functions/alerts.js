import { createClient } from "@supabase/supabase-js";
import { sendDigest } from "../lib/digest.js";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY;
const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false }
});

const BASE = 'https://doubleheader.app';

// Same metro aliases as the website — keeps email alerts consistent with UI results
const METRO_ALIASES = {
  "New York":      ["Newark","Wantagh","East Hartford","Uncasville","Elmont","Queens","Flushing","Bronx","East Rutherford"],
  "Los Angeles":   ["Inglewood","Anaheim","Carson","Roseville","Hollywood","Burbank","Chula Vista","Long Beach"],
  "Chicago":       ["Milwaukee","Rosemont","Tinley Park","Hoffman Estates"],
  "San Francisco": ["Oakland","San Jose","Sacramento","Mountain View","Concord"],
  "Washington":    ["Baltimore","Norfolk","Columbia","Bristow","Clarksburg"],
  "Boston":        ["Mansfield","Providence","Foxborough","Lowell","Gilford"],
  "Dallas":        ["Fort Worth","Arlington","Frisco","Irving","Grand Prairie"],
  "Houston":       ["The Woodlands","Sugar Land","Baytown"],
  "Miami":         ["Fort Lauderdale","West Palm Beach","Sunrise"],
  "Philadelphia":  ["Camden","Allentown","Bethlehem","Wilmington","Atlantic City","Chester"],
  "Atlanta":       ["Duluth","Alpharetta","Stone Mountain","Gainesville"],
  "Seattle":       ["Tacoma","Auburn","Renton","Everett","Redmond"],
  "Denver":        ["Morrison","Commerce City","Loveland","Broomfield"],
  "Phoenix":       ["Glendale","Tempe","Scottsdale","Mesa","Peoria"],
  "Minneapolis":   ["Saint Paul","Shakopee","Prior Lake","Eagan"],
  "Toronto":       ["Mississauga","Brampton","Hamilton","Oshawa","Vaughan"],
  "Vancouver":     ["Burnaby","Surrey","Abbotsford","Langley","Coquitlam"],
};

// Metro table shared with the website (public/metros.json): search centre +
// radius per metro, main airport, country. Replaces a Calgary-only flight table.
let METROS = null;
const METRO_BY_NAME = {};
async function loadMetros() {
  if (METROS) return;
  try { METROS = (await (await fetch(`${BASE}/metros.json`)).json()).metros || {}; }
  catch (e) { METROS = {}; console.error('[alerts] could not load metros.json:', e.message); }
  for (const [n, m] of Object.entries(METROS)) {
    METRO_BY_NAME[n.toLowerCase()] = n;
    for (const a of m.alt || []) METRO_BY_NAME[a.toLowerCase()] = n;
  }
}
function metroFor(name) {
  return METRO_BY_NAME[String(name || '').split(',')[0].trim().toLowerCase()] || null;
}
function km(a, b) {
  const R = 6371, r = Math.PI / 180;
  const h = Math.sin((b.lat - a.lat) * r / 2) ** 2 +
            Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin((b.lon - a.lon) * r / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
// Which metro an event belongs to: the area it was searched in, its venue city's
// name (state-checked), a known suburb, or the metro whose radius contains it.
function eventMetro(e) {
  if (e._metro) return e._metro;
  const city = String(e.city || '').toLowerCase().trim();
  const byName = METRO_BY_NAME[city];
  if (byName && (!e.state || !METROS[byName].st || METROS[byName].st === e.state)) return byName;
  for (const [m, als] of Object.entries(METRO_ALIASES)) if (als.some(a => a.toLowerCase() === city)) return m;
  if (e.lat != null && e.lon != null) {
    let best = null, bd = Infinity;
    for (const [n, m] of Object.entries(METROS)) { const d = km(e, m); if (d <= m.r && d < bd) { bd = d; best = n; } }
    if (best) return best;
  }
  return e.city;
}
const SKY_MARKET = { US: ['US', 'en-US', 'USD'], CA: ['CA', 'en-CA', 'CAD'] };

// Artist and team searches are self-scoping (the keyword is the filter) and the
// concerts function now paginates, so a full season comes back complete.
async function fetchEvents(keyword, type) {
  const param = type === 'team' ? 'team' : 'artist';
  try {
    const r = await fetch(`${BASE}/api/concerts?${param}=${encodeURIComponent(keyword)}`);
    const d = await r.json();
    return (d.events || []).map(e => ({ ...e, _keyword: keyword, _type: type }));
  } catch(e) { return []; }
}

// League / genre searches: ONE request per saved city. A known metro is searched
// by centre + radius (every suburb venue in one request); unknown places by exact
// city name. This replaced up to 40 per-suburb requests per league per user every
// morning, the single biggest drain on the Ticketmaster daily allowance.
async function fetchAreas(keyword, type, cityNames) {
  const param = type === 'genre' ? 'genre' : 'league';
  const seen = new Set(), out = [];
  for (const name of cityNames) {
    const base = String(name || '').split(',')[0].trim(); if (!base) continue;
    const m = metroFor(name), key = (m || base).toLowerCase();
    if (seen.has(key)) continue; seen.add(key);
    const q = m ? `&latlong=${METROS[m].lat},${METROS[m].lon}&radius=${METROS[m].r}` : `&city=${encodeURIComponent(base)}`;
    try {
      const d = await (await fetch(`${BASE}/api/concerts?${param}=${encodeURIComponent(keyword.toLowerCase())}${q}`)).json();
      (d.events || []).forEach(e => out.push({ ...e, _keyword: keyword, _type: type, _metro: m || base }));
    } catch (e) {}
  }
  return out;
}

// Canonical identity for a game/show, used to collapse the multiple Ticketmaster
// listings that exist for ONE physical event. TM sells the same game under a
// plain title and under promo variants ("... : Mickey Mouse Bobblehead",
// "... : Saturday Night Fireworks"), which previously produced 3-4 near-identical
// rows for a single game in the digest.
// Pull the two teams out of a Ticketmaster sports title. TM is inconsistent:
// "Home vs. Away", "Home vs Away", "Home v Away", "Home v. Away", "Away @ Home",
// with promo text BEFORE ("Luxury & Suites: …", "HALF PRICE: …",
// "Preseason Game 2 - …") or AFTER ("…: Bobblehead Night"), plus "(Preseason)".
// Same logic as parseMatchup() in public/index.html — keep them in sync.
function parseMatchup(title) {
  const segs = String(title || '').replace(/\([^)]*\)/g, ' ').split(/:|\s[-–]\s/);
  for (const seg of segs) {
    const m = seg.match(/\s+(vs\.?|v\.?|@)\s+/i);
    if (!m) continue;
    const a = seg.slice(0, m.index).trim(), b = seg.slice(m.index + m[0].length).trim();
    if (!a || !b) continue;
    return m[1] === '@' ? { home: b, away: a } : { home: a, away: b };
  }
  return null;
}

function baseEventName(name) {
  // Sports titles: key on the matchup itself so "Luxury & Suites: Dolphins v
  // Lions" and "Miami Dolphins vs. Detroit Lions" on the same date collapse.
  const mu = parseMatchup(name);
  if (mu) name = mu.home + ' vs ' + mu.away;
  return String(name || '')
    .split(':')[0]                  // drop promo/giveaway suffix
    .replace(/\([^)]*\)/g, ' ')     // drop "(Preseason)" style parentheticals
    .replace(/\bvs\.?\b/gi, 'vs')   // normalise "vs." / "vs"
    .replace(/[^a-z0-9 ]/gi, ' ')   // "St. Louis" == "St Louis"
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

// The "act" a window is scored on. For a game the act is the OPPONENT, so a
// six-game homestand against two teams counts as 2 acts, not 6 — mirrors the
// website's scoring so the email tier matches what the site shows.
function eventAct(ev) {
  const raw = String(ev.name || '');
  if (ev.type === 'team' || ev.type === 'league') {
    const mu = parseMatchup(raw);
    if (mu) return mu.away.toLowerCase();
  }
  return raw.split(':')[0].trim().toLowerCase();
}

function groupIntoWindows(events, cities, homeCity) {
  // The user's cities as metros where known (else their typed name)
  const wanted = new Set(cities.map(c => (metroFor(c.name) || String(c.name).split(',')[0].trim()).toLowerCase()));
  const matched = events.filter(e => e.date && wanted.has(String(eventMetro(e)).toLowerCase()));

  matched.sort((a, b) => {
    const cc = a.city.localeCompare(b.city);
    return cc !== 0 ? cc : a.date.localeCompare(b.date);
  });

  const byWin = {};
  for (const e of matched) {
    const d = new Date(e.date + 'T12:00:00');
    // Metro label, so Inglewood / Anaheim / Bronx group under their metro
    const metroName = eventMetro(e);

    // Find open window in same metro within 3 days
    let bestKey = null, bestGap = Infinity;
    for (const k in byWin) {
      const w2 = byWin[k];
      if (w2.metro !== metroName) continue;
      const gap = (d - new Date(w2.lastDate + 'T12:00:00')) / 86400000;
      if (gap >= 0 && gap <= 3 && gap < bestGap) { bestGap = gap; bestKey = k; }
    }
    if (!bestKey) {
      bestKey = metroName + '|' + e.date;
      byWin[bestKey] = {
        city: metroName, metro: metroName,
        start: e.date, lastDate: e.date,
        events: [], nameSeen: {},
        score: 0, hasSameDay: false,
        flightUrl: null, flightHours: null,
      };
    }
    const w = byWin[bestKey];
    if (e.date > w.lastDate) w.lastDate = e.date;
    // Key on the CANONICAL name + date so promo variants of one game collapse
    const nk = baseEventName(e.artist && e._type !== 'team' ? e.artist : e.name) + '|' + e.date;
    const existingIdx = w.nameSeen[nk];
    if (existingIdx === undefined) {
      w.nameSeen[nk] = w.events.length;
      w.events.push({
        id: e.id, name: e.name, date: e.date,
        venue: e.venue || '', city: e.city, url: e.url, type: e._type,
      });
    } else {
      // Duplicate listing of the same event — keep the cleanest title (a plain
      // "Team vs. Team" beats "Team vs. Team: Bobblehead Giveaway").
      const kept = w.events[existingIdx];
      if (kept.name.includes(':') && !String(e.name).includes(':')) {
        kept.name = e.name;
        kept.url  = e.url;
        kept.id   = e.id;
      }
    }
  }

  // Travel is computed from the user's own home metro. (Previously every user
  // was assumed to fly from Calgary, and an unknown home silently became YYC.)
  const home = METROS[metroFor(homeCity)] || null;

  const allWindows = Object.values(byWin);

  // Score each window on UNIQUE ACTS across distinct dates, capped at 4 — the
  // same rule the website uses. Previously score was simply "number of event
  // listings", so a six-game Tigers homestand scored 6 and was labelled a
  // "Grand Slam" even though it is one team playing at one venue. Now that
  // homestand scores 2 (two opponents) and a genuine sports+music overlap
  // outranks it, which is the whole point of the product.
  for (const w of allWindows) {
    const actDate = {};
    for (const ev of w.events) {
      const act = eventAct(ev);
      if (act && !actDate[act]) actDate[act] = ev.date;
    }
    const uniqueActs    = Object.keys(actDate).length;
    const scorableDates = new Set(Object.values(actDate)).size;
    w.score = Math.min(uniqueActs, scorableDates, 4);

    // Same-day double = two DIFFERENT acts on one date (not one game listed twice)
    const actsByDate = {};
    for (const ev of w.events) {
      (actsByDate[ev.date] = actsByDate[ev.date] || new Set()).add(eventAct(ev));
    }
    w.hasSameDay = Object.values(actsByDate).some(s => s.size >= 2);

    // A trip that pairs sport WITH music/comedy is the product's whole premise,
    // so it outranks a same-score pure homestand.
    const hasSport = w.events.some(ev => ev.type === 'team' || ev.type === 'league');
    const hasShow  = w.events.some(ev => ev.type === 'artist' || ev.type === 'genre' || ev.type === 'comedy');
    w.mixed = hasSport && hasShow ? 1 : 0;
  }

  const windows = allWindows.sort((a, b) =>
    (b.mixed - a.mixed) || (b.score - a.score) || a.start.localeCompare(b.start));
  // Affiliate ids — both optional; links render untagged until the programs approve
  const SKY_PARTNER  = process.env.SKYSCANNER_PARTNER_ID;
  const BOOKING_AID  = process.env.BOOKING_AFFILIATE_AID;
  for (const w of windows) {
    w.events.sort((a, b) => a.date.localeCompare(b.date));
    const dest = METROS[w.city] || null;
    const firstDate = w.events[0]?.date;
    const lastDate  = w.events[w.events.length - 1]?.date;
    if (firstDate && lastDate) {
      const d1 = new Date(new Date(firstDate + 'T12:00:00').getTime() - 86400000).toISOString().split('T')[0];
      const d2 = new Date(new Date(lastDate  + 'T12:00:00').getTime() + 86400000).toISOString().split('T')[0];
      const dist = home && dest ? km(home, dest) : null;
      if (dist != null && dist >= 60 && dist < 300) {
        w.driveHours = Math.max(0.5, Math.round(dist * 1.2 / 95 * 2) / 2);
      } else if (dist != null && dist >= 300) {
        const mk = SKY_MARKET[home.cc] || SKY_MARKET.US;
        w.flightHours = Math.round((dist / 830 + 0.5) * 2) / 2;
        w.flightUrl = `https://www.skyscanner.net/g/referrals/v1/flights/day-view/?origin=${home.iata}&destination=${dest.iata}`
          + `&outboundDate=${d1}&inboundDate=${d2}&adults=1&cabinclass=economy&market=${mk[0]}&locale=${mk[1]}&currency=${mk[2]}`
          + (SKY_PARTNER ? `&mediaPartnerId=${encodeURIComponent(SKY_PARTNER)}` : '');
      }
      // Hotel link: check in the day before the first event, out the day after the last
      w.hotelUrl = `https://www.booking.com/searchresults.html?ss=${encodeURIComponent(w.city)}&checkin=${d1}&checkout=${d2}&group_adults=1&no_rooms=1`
        + (BOOKING_AID ? `&aid=${encodeURIComponent(BOOKING_AID)}` : '');
    }
  }
  return windows;
}

export const handler = async () => {
  await loadMetros();
  const { data: prefs } = await supabase.from('user_preferences').select('*');
  if (!prefs?.length) return { sent: 0 };

  let sent = 0;
  for (const pref of prefs) {
    const artists = pref.artists  || [];
    const teams   = pref.teams    || [];
    const genres  = pref.genres   || [];
    const leagues = pref.leagues  || [];
    if (!artists.length && !teams.length && !genres.length && !leagues.length) continue;

    const { data: ud } = await supabase.auth.admin.getUserById(pref.user_id);
    const userEmail = ud?.user?.email;
    if (!userEmail) continue;

    const cities   = (pref.travel_cities || []).map(name => ({ name }));
    const homeCity = pref.home_city ? pref.home_city.split(',')[0].trim() : '';
    // Areas for league/genre searches: the saved travel cities. (The home city
    // used to be searched too, but digests only include travel cities, so those
    // requests were pure waste.)
    const cityNames = pref.travel_cities || [];

    // Fetch events for every saved artist, team, genre, and league
    const allEvents = [];
    for (const artist of artists) allEvents.push(...await fetchEvents(artist, 'artist'));
    for (const team   of teams)   allEvents.push(...await fetchEvents(team,   'team'));
    for (const genre  of genres)  allEvents.push(...await fetchAreas(genre,  'genre',  cityNames));
    for (const league of leagues) allEvents.push(...await fetchAreas(league, 'league', cityNames));

    const windows = groupIntoWindows(allEvents, cities, homeCity);
    if (!windows.length) continue;

    // Called in-process: the old public /api/send-digest endpoint let anyone
    // trigger emails to any user, so it no longer exists.
    try {
      const result = await sendDigest({ userId: pref.user_id, windows, homeCity });
      sent += result.sent;
    } catch (e) {
      console.error('[alerts] digest failed for', pref.user_id, ':', e.message);
    }
  }
  return { sent };
};
