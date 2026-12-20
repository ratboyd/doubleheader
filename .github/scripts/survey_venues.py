#!/usr/bin/env python3
"""
One-off survey: where does every big-4 team actually play, and does each
metro's search radius in public/metros.json cover it?

For each team, the team search returns home + away games; the venue it plays
at most often is its home venue. That venue's coordinates (from Ticketmaster)
are compared to the nearest metro centre in metros.json. Prints each venue's
distance and flags any metro whose radius doesn't cover its own venues with a
safety margin (Ticketmaster's distance maths differs slightly from ours — a
venue 46 km out was excluded by a 50 km search).

  usage: python survey_venues.py path/to/metros.json
"""
import collections, json, math, subprocess, sys, time, urllib.parse
from concurrent.futures import ThreadPoolExecutor

MARGIN_KM = 12
TEAMS = {
 "NHL": ["Anaheim Ducks","Boston Bruins","Buffalo Sabres","Calgary Flames","Carolina Hurricanes","Chicago Blackhawks",
         "Colorado Avalanche","Columbus Blue Jackets","Dallas Stars","Detroit Red Wings","Edmonton Oilers","Florida Panthers",
         "Los Angeles Kings","Minnesota Wild","Montreal Canadiens","Nashville Predators","New Jersey Devils","New York Islanders",
         "New York Rangers","Ottawa Senators","Philadelphia Flyers","Pittsburgh Penguins","San Jose Sharks","Seattle Kraken",
         "St. Louis Blues","Tampa Bay Lightning","Toronto Maple Leafs","Utah Mammoth","Vancouver Canucks","Vegas Golden Knights",
         "Washington Capitals","Winnipeg Jets"],
 "NBA": ["Atlanta Hawks","Boston Celtics","Brooklyn Nets","Charlotte Hornets","Chicago Bulls","Cleveland Cavaliers",
         "Dallas Mavericks","Denver Nuggets","Detroit Pistons","Golden State Warriors","Houston Rockets","Indiana Pacers",
         "LA Clippers","Los Angeles Lakers","Memphis Grizzlies","Miami Heat","Milwaukee Bucks","Minnesota Timberwolves",
         "New Orleans Pelicans","New York Knicks","Oklahoma City Thunder","Orlando Magic","Philadelphia 76ers","Phoenix Suns",
         "Portland Trail Blazers","Sacramento Kings","San Antonio Spurs","Toronto Raptors","Utah Jazz","Washington Wizards"],
 "NFL": ["Arizona Cardinals","Atlanta Falcons","Baltimore Ravens","Buffalo Bills","Carolina Panthers","Chicago Bears",
         "Cincinnati Bengals","Cleveland Browns","Dallas Cowboys","Denver Broncos","Detroit Lions","Green Bay Packers",
         "Houston Texans","Indianapolis Colts","Jacksonville Jaguars","Kansas City Chiefs","Las Vegas Raiders",
         "Los Angeles Chargers","Los Angeles Rams","Miami Dolphins","Minnesota Vikings","New England Patriots",
         "New Orleans Saints","New York Giants","New York Jets","Philadelphia Eagles","Pittsburgh Steelers",
         "San Francisco 49ers","Seattle Seahawks","Tampa Bay Buccaneers","Tennessee Titans","Washington Commanders"],
 "MLB": ["Arizona Diamondbacks","Athletics","Atlanta Braves","Baltimore Orioles","Boston Red Sox","Chicago Cubs",
         "Chicago White Sox","Cincinnati Reds","Cleveland Guardians","Colorado Rockies","Detroit Tigers","Houston Astros",
         "Kansas City Royals","Los Angeles Angels","Los Angeles Dodgers","Miami Marlins","Milwaukee Brewers","Minnesota Twins",
         "New York Mets","New York Yankees","Philadelphia Phillies","Pittsburgh Pirates","San Diego Padres",
         "San Francisco Giants","Seattle Mariners","St. Louis Cardinals","Tampa Bay Rays","Texas Rangers",
         "Toronto Blue Jays","Washington Nationals"],
}


def km(a, b):
    R = 6371.0
    la1, lo1, la2, lo2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    h = math.sin((la2 - la1) / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin((lo2 - lo1) / 2) ** 2
    return 2 * R * math.asin(math.sqrt(h))


def home_venue(team):
    url = "https://doubleheader.app/api/concerts?" + urllib.parse.urlencode({"team": team, "cb": str(time.time())})
    out = subprocess.run(["curl", "-s", "--max-time", "90", url], capture_output=True, text=True, encoding="utf-8").stdout
    try:
        evs = json.loads(out).get("events", [])
    except ValueError:
        return team, None, "bad response"
    evs = [e for e in evs if e.get("lat") and e.get("lon")]
    if not evs:
        return team, None, "no games listed"
    c = collections.Counter((e["venue"], e["city"], e.get("state", ""), round(e["lat"], 4), round(e["lon"], 4)) for e in evs)
    (venue, city, st, lat, lon), n = c.most_common(1)[0]
    return team, {"venue": venue, "city": city, "st": st, "lat": lat, "lon": lon, "games": n, "of": len(evs)}, None


def main(metros_path):
    metros = json.load(open(metros_path, encoding="utf-8"))["metros"]
    jobs = [(lg, t) for lg, ts in TEAMS.items() for t in ts]
    with ThreadPoolExecutor(4) as ex:
        results = list(ex.map(lambda j: (j[0],) + home_venue(j[1]), jobs))

    worst = {}
    problems = []
    for lg, team, v, err in results:
        if not v:
            problems.append(f"  ?? {lg} {team}: {err}")
            continue
        name, m = min(metros.items(), key=lambda kv: km((kv[1]["lat"], kv[1]["lon"]), (v["lat"], v["lon"])))
        d = km((m["lat"], m["lon"]), (v["lat"], v["lon"]))
        need = d + MARGIN_KM
        flag = "OK " if need <= m["r"] else "XX "
        if need > m["r"]:
            problems.append(f"  XX {name}: r={m['r']} but {team} plays {d:.0f} km out ({v['venue']}, {v['city']}) -> need >= {math.ceil(need)}")
        worst[name] = max(worst.get(name, (0, ""))[0:1] + (d,)), team
        print(f"{flag}{lg} {team:26} {v['venue'][:30]:30} {v['city']:16} {d:5.1f} km from {name} (r={m['r']}) [{v['games']}/{v['of']} games]")
    print("\nRADIUS PROBLEMS:" if problems else "\nAll venues covered.")
    for p in problems:
        print(p)
    return 1 if any(p.startswith("  XX") for p in problems) else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
