// netlify/functions/concerts.js
// Proxies Ticketmaster Discovery API v2 for both music AND sports events

// Standard geohash (base32), used for Ticketmaster's geoPoint parameter.
function geohash(lat, lon, precision) {
  const B32 = "0123456789bcdefghjkmnpqrstuvwxyz";
  const latR = [-90, 90], lonR = [-180, 180];
  let hash = "", bit = 0, ch = 0, evenBit = true;
  while (hash.length < precision) {
    const r = evenBit ? lonR : latR, v = evenBit ? lon : lat, mid = (r[0] + r[1]) / 2;
    if (v >= mid) { ch = (ch << 1) | 1; r[0] = mid; } else { ch = ch << 1; r[1] = mid; }
    evenBit = !evenBit;
    if (++bit === 5) { hash += B32[ch]; bit = 0; ch = 0; }
  }
  return hash;
}

export default async (req, context) => {
  const url    = new URL(req.url);
  const artist  = url.searchParams.get("artist");
  const team    = url.searchParams.get("team");
  const genre   = url.searchParams.get("genre");
  const league  = url.searchParams.get("league");
  const comedy  = url.searchParams.get("comedy");
  const city    = url.searchParams.get("city");
  const page    = url.searchParams.get("page") || "0";
  const startDate = url.searchParams.get("startDate");
  const endDate   = url.searchParams.get("endDate");

  if (!artist && !team && !genre && !league && !comedy && !city) {
    return new Response(JSON.stringify({ error: `Provide at least one search param` }), {
      status: 400, headers: { "Content-Type": "application/json" }
    });
  }

  const TM_KEY = process.env.TICKETMASTER_KEY;
  if (!TM_KEY) {
    return new Response(JSON.stringify({ error: `TICKETMASTER_KEY not configured` }), {
      status: 500, headers: { "Content-Type": "application/json" }
    });
  }

  const GENRE_IDS = {
    "country":"KnvZfZ7vAv6","rock":"KnvZfZ7vAeJ","pop":"KnvZfZ7vAev",
    // edm/electronic intentionally absent — handled by GENRE_CLASSNAME below
    "hiphop":"KnvZfZ7vAv1","hip-hop":"KnvZfZ7vAv1",
    "rnb":"KnvZfZ7vAvv","r&b":"KnvZfZ7vAvv",
    "jazz":"KnvZfZ7vAvE","classical":"KnvZfZ7vAeI","metal":null,
    "folk":null,"indie":"KnvZfZ7vAeJ","alternative":"KnvZfZ7vAeJ",
  };

  // Genres where classificationName beats genreId because TM tags many of these
  // acts under a *different* parent genre with this as a subgenre.
  // classificationName matches at segment, genre, AND subgenre level.
  // EDM: Mau P / Dom Dolla / Chris Lake etc. are often "Pop > Electronic" on TM,
  // so genreId=Electronic (genre-level only) misses them entirely.
  const GENRE_CLASSNAME = {
    "edm":        "Electronic",
    "electronic": "Electronic",
  };

  // NOTE: no subGenreId map here on purpose — see the league branch below.

  // Build date window
  const now = new Date();
  const startDT = startDate
    ? new Date(startDate + "T00:00:00").toISOString().split(".")[0] + "Z"
    : now.toISOString().split(".")[0] + "Z";
  const endDT = endDate
    ? new Date(endDate + "T23:59:59").toISOString().split(".")[0] + "Z"
    : (() => { const d = new Date(now); d.setDate(d.getDate() + 365); return d.toISOString().split(".")[0] + "Z"; })();

  const params = new URLSearchParams({
    apikey: TM_KEY,
    countryCode: "US,CA",
    size: "100",
    page,
    sort: "date,asc",
    startDateTime: startDT,
    endDateTime: endDT,
  });

  if (artist) {
    params.set("keyword", artist);
  } else if (team) {
    params.set("classificationName", "Sports");
    params.set("keyword", team);
  } else if (genre) {
    const cl    = genre.toLowerCase();
    const cname = GENRE_CLASSNAME[cl];
    const gid   = GENRE_IDS[cl];
    if (cname) {
      // classificationName matches across all TM hierarchy levels (subgenre too)
      params.set("classificationName", cname);
    } else if (gid) {
      params.set("classificationName", "Music");
      params.set("genreId", gid);
    } else {
      // Keyword fallback for genres without a reliable TM ID (metal, folk, etc.)
      params.set("classificationName", "Music");
      params.set("keyword", genre);
    }
  } else if (comedy) {
    // Arts & Theatre segment, Comedy genre
    // classificationName=Comedy matches at any TM hierarchy level (most reliable)
    params.set("classificationName", "Comedy");
  } else if (league) {
    // Use classificationName for EVERY league — never hardcoded subGenreIds.
    // TM subGenreId values rot silently: the NHL/NBA/NFL ids previously hardcoded
    // here had started returning ZERO events with no error. Verified live:
    //   subGenreId      -> mlb 374, nba 0, nfl 0, nhl 0
    //   classificationName -> mlb 374, nba 455, nfl 166, nhl 329
    // classificationName matches at segment, genre AND subgenre level, so
    // "NHL"/"NBA"/"NFL"/"MLB"/"MLS" all resolve without an id that can go stale.
    params.set("classificationName", league.toUpperCase());
  }

  if (city && (genre || league || comedy)) params.set("city", city);

  // Metro-area search: ?latlong=lat,lon&radius=km replaces one query per suburb
  // (Bronx, Flushing, Elmont, Newark...) with ONE query for the whole metro, and
  // catches suburbs no alias list knows about. TM's supported form is geoPoint
  // (a geohash); its older latlong param is deprecated.
  const latlong = url.searchParams.get("latlong");
  if (latlong && (genre || league || comedy)) {
    const m = latlong.match(/^(-?\d{1,2}(?:\.\d+)?),(-?\d{1,3}(?:\.\d+)?)$/);
    if (m) {
      const km = Math.min(Math.max(parseInt(url.searchParams.get("radius"), 10) || 50, 5), 150);
      params.delete("city");
      params.set("geoPoint", geohash(parseFloat(m[1]), parseFloat(m[2]), 7));
      params.set("radius", String(km));
      params.set("unit", "km");
    }
  }

  try {
    // Auto-paginate. TM returns 100 events/page sorted by date; a single team's
    // full season or a global league search runs to many pages. Fetching only
    // page 0 means we see just the soonest ~100 raw listings, so the daily email
    // cron sees a SLIDING date-window: as today advances, schedule games that
    // were beyond the cap scroll into view and get alerted as "new" even though
    // the schedule never changed. Fetch up to MAX_PAGES, stopping at the last
    // page or an empty page. (TM hard-caps deep paging at page*size <= 1000.)
    // 10 = Ticketmaster's deep-paging ceiling (page*size <= 1000). Most queries
    // stop after 1-2 pages; only big metros (e.g. NYC MLB: Yankees + Mets = 7
    // pages) need more, and stopping at 5 silently dropped their late-season games.
    const MAX_PAGES = 10;
    const startPage = parseInt(page) || 0;
    let rawEvents = [];
    let totalPages = 1;
    for (let p = startPage; p < startPage + MAX_PAGES && p <= 9; p++) {
      params.set("page", String(p));
      // TM allows ~5 req/s. A 429 used to come back as an empty result — which
      // is indistinguishable from "this team has no games" — so back off and
      // retry a couple of times before giving up.
      let resp;
      for (let attempt = 0; attempt < 3; attempt++) {
        resp = await fetch(`https://app.ticketmaster.com/discovery/v2/events.json?${params}`);
        if (resp.status !== 429) break;
        await new Promise(r => setTimeout(r, 700 * (attempt + 1)));
      }
      if (!resp.ok) {
        // First page failing is a real error; a later page failing should keep
        // the pages we already have rather than discarding everything.
        if (p === startPage) throw new Error(`TM ${resp.status}`);
        console.warn(`[concerts] page ${p} failed (${resp.status}); returning ${rawEvents.length} events from earlier pages`);
        break;
      }
      const data = await resp.json();
      const pageEvents = data._embedded?.events || [];
      rawEvents = rawEvents.concat(pageEvents);
      totalPages = data.page?.totalPages || 1;
      if (pageEvents.length === 0 || p >= totalPages - 1) break;
    }

    const events = rawEvents.map(ev => {
      const venue = ev._embedded?.venues?.[0];
      const cls   = ev.classifications?.[0];
      return {
        id:       ev.id,
        name:     ev.name,
        date:     ev.dates?.start?.localDate,
        time:     ev.dates?.start?.localTime,
        venue:    venue?.name || "",
        city:     venue?.city?.name || "",
        state:    venue?.state?.stateCode || "",
        country:  venue?.country?.countryCode || "",
        // Venue coordinates: lets the site measure distances (metro radius,
        // flight vs drive) instead of relying only on city-name lists.
        lat:      venue?.location?.latitude  ? +venue.location.latitude  : null,
        lon:      venue?.location?.longitude ? +venue.location.longitude : null,
        url:      ev.url,
        artist:   ev._embedded?.attractions?.[0]?.name || ev.name,
        type:     comedy ? "comedy" : (cls?.segment?.name === "Sports" ? "team" : "artist"),
        genre:    cls?.genre?.name || "",
        subgenre: cls?.subGenre?.name || "",
        broadMatch: !!(genre || league),
      };
    });

    // Ã¢ÂÂÃ¢ÂÂ POST-FILTERS Ã¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂÃ¢ÂÂ
    // 1. Drop tribute/cover acts for artist searches
    // Classical/orchestral events that TM miscategorizes under Rock/Pop etc.
    const CLASSICAL_WORDS = ['symphony', 'orchestra', 'philharmonic', 'ballet',
      'opera ', 'chamber music', 'concerto', 'symphony orchestra'];
    // Filter these out entirely regardless of search type
    const isClassical = ev => CLASSICAL_WORDS.some(w => ev.name.toLowerCase().includes(w));

    const TRIBUTE_WORDS = [
      'tribute', 'salute to', 'experience', 'vs.', 'presents',
      'a night of', 'the music of', 'performs ', 'legacy', 'orchestral',
      'featuring songs of', 'celebration of', 'dance night',
      'ticket + hotel', 'hotel deal', 'hotel package', 'vip package',
      'allstars', 'all stars', 'all-stars', 'best of the', 'greatest hits of',
    ];
    let filteredEvents = events.filter(ev => {
      if (isClassical(ev)) return false;
      // For genre keyword searches (null genreId), validate the returned event
      // actually matches the genre Ã¢ÂÂ prevents Blake Shelton showing up for "metal"
      // Skip synonym validation for classificationName searches — TM already filtered accurately
      if (genre && !GENRE_IDS[genre.toLowerCase()] && !GENRE_CLASSNAME[genre.toLowerCase()]) {
        const evGenre = (ev.genre + " " + ev.subgenre).toLowerCase();
        const searchGenre = genre.toLowerCase();
        const GENRE_SYNONYMS = {
          metal: ["metal", "hard rock", "heavy metal", "punk", "alternative"],
          folk: ["folk", "acoustic", "americana", "bluegrass", "country folk"],
        };
        const validTerms = GENRE_SYNONYMS[searchGenre] || [searchGenre];
        if (!validTerms.some(t => evGenre.includes(t))) return false;
      }
      const nameLower = ev.name.toLowerCase();
      const artistLower = (ev.artist || '').toLowerCase();
      // For artist searches: drop if name contains tribute words
      if (artist) {
        // Drop tribute/cover/package words Ã¢ÂÂ but only check event name, not attraction
        const ARTIST_TRIBUTE = ['tribute', 'salute to', 'a night of', 'the music of',
          'performs ', 'symphony', 'orchestral', 'featuring songs of', 'celebration of',
          'dance night', 'ticket + hotel', 'hotel deal', 'hotel package', 'vip package',
          'allstars', 'all stars', 'all-stars', 'best of the', 'greatest hits of',
          'punk brunch', 'vs ', 'vs.'];
        if (ARTIST_TRIBUTE.some(w => nameLower.includes(w))) return false;
        // Require artist name match Ã¢ÂÂ attraction must start with or equal search term
        // (prevents "The Long Run: Experience the Eagles" matching "Eagles")
        const searchLower = artist.toLowerCase();
        // Check ALL attractions, not just the first — catches co-headliner and support
        // act events where the searched artist isn't billed first (e.g. "Three Days Grace
        // & Seether", "Nickelback with Seether").
        const allAttractions = (ev._embedded?.attractions || []).map(a => (a.name || '').toLowerCase());
        const attractionMatch = allAttractions.some(al =>
          al === searchLower || al.startsWith(searchLower) || al.startsWith('the ' + searchLower)
        );
        // Also accept if event name contains the artist name in common multi-act formats
        const nameExact = nameLower.startsWith(searchLower) ||
          nameLower.includes(': ' + searchLower) ||
          nameLower.includes('& ' + searchLower) ||
          nameLower.includes('and ' + searchLower) ||
          nameLower.includes('with ' + searchLower);
        if (!attractionMatch && !nameExact) return false;
        // Drop if the first attraction contains tribute indicators and no direct match
        const TRIBUTE_ATTRACTION = ['experience', 'tribute', 'salute', 'legacy', 'allstar', 'all star'];
        if (!attractionMatch && TRIBUTE_ATTRACTION.some(w => artistLower.includes(w))) return false;
      }
      // Non-game junk filter — applies to BOTH team and league searches.
      // TM classifies stadium tours, pregame experiences and VIP packages under
      // Sports / the relevant league subgenre, so they appear in both paths.
      if (team || league) {
        const NON_GAME = [
          'stadium tour', 'ballpark tour', 'arena tour', 'field tour', 'park tour',
          'pregame', 'pre-game', 'glimpse', 'behind the scenes', 'behind-the-scenes',
          'fan experience', 'fan fest', 'fanfest', 'batting practice',
          'classic tour', 'premium experience', 'vip experience',
          'hospitality package', 'club access', 'guided tour',
          // Experience/package products that recur on their own daily schedule and
          // get fresh dates added continuously — these were the bulk of the bogus
          // "new MLB date" email alerts (e.g. "Hands On History At Yankee Stadium",
          // "Pinstripe Pass * Yankees v. Orioles").
          'hands on history', 'hands-on history', 'pinstripe pass', ' pass *', '* pass',
          'clubhouse tour', 'on-field', 'on field experience', 'first pitch',
          'sing the anthem', 'season membership', 'season ticket', 'ballpark experience',
        ];
        if (NON_GAME.some(w => nameLower.includes(w))) return false;
      }

      // League searches have no team-name check (below) to lean on, so require a
      // real matchup token. Actual games read "Home vs. Away" (TM's schedule
      // convention), occasionally "v." or "@"; stadium tours and experiences have
      // no matchup, so this positive check catches whatever the denylist misses.
      if (league) {
        // Accept "vs", "vs.", "v", "v." and "@". A BARE "v" is common on TM —
        // "Colorado Avalanche v Detroit Red Wings", "Luxury & Suites: Miami
        // Dolphins v Detroit Lions" — and an earlier version of this check that
        // required "v." silently dropped ~half of some teams' home games
        // (37/66 Avalanche, 37/72 Nuggets, 6/10 Dolphins).
        if (!/ vs\.? | v\.? | @ /.test(' ' + nameLower + ' ')) return false;
      }

      // Team-specific checks (not needed for broad league searches)
      if (team) {
        const teamLower = team.toLowerCase();
        const subgenreLower = (ev.subgenre || '').toLowerCase();

        // Drop minor/wrong league subgenres
        const MINOR_LEAGUES = ['ahl', 'echl', 'chl', 'ohl', 'whl', 'qmjhl', 'nll',
          'nba g league', 'usl', 'usl championship', 'usl league one', 'nwsl'];
        if (MINOR_LEAGUES.some(ml => subgenreLower.includes(ml))) return false;

        // Require ALL significant words of the team name in the event title.
        // Use length > 2 (not > 3) so 3-char words like "Sox", "Red", "Bay" are
        // included — otherwise "Red Sox" produces an empty array and the check
        // is skipped entirely, letting every Sports event through.
        const teamWords = teamLower.split(/\s+/).filter(w => w.length > 2);
        if (teamWords.length > 0 && !teamWords.every(w => nameLower.includes(w))) return false;
      }
      return true;
    });


    // Deduplicate by artist+date+city: for each group, prefer the canonical show
    // (exact artist name match) over suite reservations, 2-day bundle tickets, etc.
    const BUNDLE_WORDS = ['suite reservation', '2-day ticket', '2day ticket', 'cannot split',
      'hotel package', 'vip package', 'pre-sale', 'meet & greet', 'meet and greet',
      'premium seating', 'premium package', 'platinum package', '* premium', 'premium *',
      // Alternate listings of a real game. These are NOT filtered out — for some
      // teams (e.g. Miami Dolphins) they're the only listing TM returns — but when
      // the plain listing of the same game exists, prefer it so "Get tickets"
      // doesn't land the user on a luxury-suite or third-party resale page.
      'luxury & suites', 'luxury suite', 'half price'];
    const dedupMap = new Map();
    for (const ev of filteredEvents) {
      const key = (ev.artist||'').toLowerCase() + '|' + ev.date + '|' + ev.city.toLowerCase();
      const isBundle = BUNDLE_WORDS.some(w => ev.name.toLowerCase().includes(w));
      if (!dedupMap.has(key)) {
        dedupMap.set(key, ev);
      } else {
        const existing = dedupMap.get(key);
        const existingIsBundle = BUNDLE_WORDS.some(w => existing.name.toLowerCase().includes(w));
        // Prefer non-bundle over bundle; prefer TM link over 3rd party
        if (existingIsBundle && !isBundle) dedupMap.set(key, ev);
        else if (!existingIsBundle && !isBundle) {
          // Both non-bundle: prefer ticketmaster.com over gofevo etc
          if (ev.url?.includes('ticketmaster.com') && !existing.url?.includes('ticketmaster.com'))
            dedupMap.set(key, ev);
        }
      }
    }
    const dedupedEvents = Array.from(dedupMap.values());

    return new Response(JSON.stringify({
      events: dedupedEvents, total: dedupedEvents.length, pages: totalPages,
    }), {
      status: 200,
      headers: { "Content-Type":"application/json","Cache-Control":"public, max-age=3600","Access-Control-Allow-Origin":"*" }
    });

  } catch (err) {
    return new Response(JSON.stringify({ error: err.message, events: [] }), {
      status: 200, headers: { "Content-Type":"application/json","Access-Control-Allow-Origin":"*" }
    });
  }
};

export const config = { path: "/api/concerts" };
