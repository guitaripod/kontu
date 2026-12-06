#!/usr/bin/env python3
"""Ingest cheap Swedish houses from Booli (residential IP) -> Worker.

Booli renders search results with the Next.js App Router: the Apollo cache travels inside
the React Server Components flight chunks (`self.__next_f.push([1, "..."])`) as
`initialApolloState`. The search asks Booli for `maxListPrice` up front, so every row is
already within the budget, and the sweep walks every page of each object type: a full
weekly sweep keeps `last_seen` fresh for the whole stock, which the watch's freshness
window relies on. The budget is the spec's price_max (kontu_api). Booli's Cloudflare
challenges a client after about 35 quick page loads, so pages are spaced about 20 seconds apart (a sweep takes roughly half an hour) and a
challenge pauses ten minutes before one retry. Each object type is posted as soon as it is
swept, so a block mid-run keeps what was read. Exits non-zero when a type's first page
carries no search data, so a format change or a block shows up in the radar log.
"""
import json
import random
import re
import subprocess
import sys
import time

from kontu_api import UA, budget_eur, post_listings

FX = 11.3
BUDGET_EUR = budget_eur()
PAGE_SIZE = 35
MAX_PAGES = 120
PAGE_PAUSE = (17.0, 25.0)
CHALLENGE_PAUSE = 600
PTYPE = {"Villa": "detached", "Fritidshus": "leisure", "Radhus": "terraced", "Parhus": "semi",
         "Kedjehus": "terraced", "Lägenhet": "apartment", "Gård": "farm", "Tomt": "plot"}
VOLATILE = ("displayDate", "labels", "primaryStatus", "secondaryStatus", "tracking", "presenter")
FLIGHT = re.compile(r'self\.__next_f\.push\(\[1,(".*?")\]\)</script>', re.S)


def fetch(url):
    r = subprocess.run(["curl", "-s", "-m", "25", "--http2", "-H", f"User-Agent: {UA}",
                        "-H", "Accept-Language: sv-SE,sv;q=0.9", "-H", "Accept: text/html",
                        "-H", 'sec-ch-ua: "Chromium";v="126"', "-H", 'sec-ch-ua-platform: "Linux"', url],
                       capture_output=True, text=True, timeout=35)
    return r.stdout


def apollo_state(html):
    """The page's Apollo cache, or None when the flight data carries none."""
    try:
        flight = "".join(json.loads(m.group(1)) for m in FLIGHT.finditer(html))
    except ValueError:
        return None
    line = next((l for l in flight.split("\n") if "initialApolloState" in l), None)
    if line is None:
        return None
    stack = [json.loads(line.split(":", 1)[1])]
    while stack:
        node = stack.pop()
        if isinstance(node, dict):
            if "initialApolloState" in node:
                return node["initialApolloState"]
            stack.extend(node.values())
        elif isinstance(node, list):
            stack.extend(node)
    return None


def number(text, unit):
    """First number before `unit` in Booli's display text ("2 910 m² tomt", "49,5 m²")."""
    m = re.search(r"(\d[\d\s ]*(?:,\d+)?)\s*" + unit, text or "")
    if not m:
        return None
    v = float(re.sub(r"[\s ]", "", m.group(1)).replace(",", "."))
    return int(v) if v.is_integer() else v


def normalize(L):
    """One ListableProperty from the search page as kontu's normalized listing, or None."""
    listing_id = L.get("listingId")
    price_sek = number(L.get("displayPrice"), "kr")
    if not listing_id or not price_sek:
        return None
    points = {d["key"]: d["value"]["plainText"]
              for d in (L.get("displayAttributes") or {}).get("dataPoints", [])
              if isinstance(d.get("value"), dict)}
    living = number(points.get("livingArea") or points.get("livingAndAdditionalArea"), "m²")
    plot_or_fee = points.get("rentOrPlotAreaText", "")
    fee_sek = number(plot_or_fee, "kr/mån")
    place = (L.get("tracking") or {}).get("properties") or {}
    pos = L.get("position") or {}
    images = L.get('images({"limit":5})') or []
    img_id = images[0]["__ref"].split(":")[-1] if images and isinstance(images[0], dict) else None
    url = L.get("url") or ""
    price_eur = round(price_sek / FX)
    stable = {k: v for k, v in L.items() if k not in VOLATILE}
    return {
        "portal": "booli", "portal_listing_id": str(listing_id),
        "url": "https://www.booli.se" + url if url.startswith("/") else url,
        "country": "SE",
        "property_type": PTYPE.get(L.get("objectType"), (L.get("objectType") or "").lower() or None),
        "holding_form": "asunto_osake" if fee_sek else None,
        "address": L.get("title"),
        "municipality": place.get("municipality"),
        "district": place.get("city"),
        "price_eur": price_eur,
        "price_per_m2": round(price_eur / living) if living else None,
        "maintenance_charge_eur": round(fee_sek / FX) if fee_sek else None,
        "living_area_m2": living,
        "room_count": number(points.get("rooms"), "rum"),
        "plot_area_m2": None if fee_sek else number(plot_or_fee, "m²"),
        "lat": pos.get("latitude"), "lon": pos.get("longitude"),
        "raw_json": json.dumps(stable, ensure_ascii=False, sort_keys=True)[:4000],
        "photo_urls": [f"https://bcdn.se/images/cache/{img_id}_1024x0.webp"] if img_id else [],
    }


def page(otype, n, retry=True):
    """(listings, total) for one search page, or None when it carries no search data."""
    max_sek = int(BUDGET_EUR * FX)
    html = fetch(f"https://www.booli.se/sok/till-salu?objectType={otype}&maxListPrice={max_sek}&page={n}")
    if retry and "<title>Just a moment" in html:
        print(f"  {otype} p{n}: challenged, pausing {CHALLENGE_PAUSE} s", file=sys.stderr)
        time.sleep(CHALLENGE_PAUSE)
        return page(otype, n, retry=False)
    ap = apollo_state(html)
    if not ap:
        return None
    root = ap.get("ROOT_QUERY", {})
    key = next((k for k in root if k.startswith("searchForSaleV2(") and "forceNewConstruction" not in k), None)
    if key is None:
        return None
    search = root[key]
    refs = next((v for k, v in search.items() if k.startswith("items(")), [])
    rows = [normalize(ap.get(r.get("__ref"), {})) for r in refs if isinstance(r, dict)]
    return [r for r in rows if r and r["price_eur"] <= BUDGET_EUR], search.get("totalCount", 0)


failed = False
for otype in ("Fritidshus", "Villa"):
    first = page(otype, 1)
    if first is None:
        print(f"Booli {otype}: page 1 carried no search data (format change or block)", file=sys.stderr)
        failed = True
        continue
    rows, total = first
    found = {r["portal_listing_id"]: r for r in rows}
    pages = min(MAX_PAGES, -(-total // PAGE_SIZE))
    read = 1
    for n in range(2, pages + 1):
        time.sleep(random.uniform(*PAGE_PAUSE))
        got = page(otype, n)
        if got is None:
            print(f"  {otype} p{n}: no search data, stopping this type", file=sys.stderr)
            failed = True
            break
        read = n
        for r in got[0]:
            found[r["portal_listing_id"]] = r
    print(f"  {otype}: {total} under {BUDGET_EUR} EUR, {read}/{pages} pages, {json.dumps(post_listings(list(found.values())))}")
    time.sleep(random.uniform(*PAGE_PAUSE))
sys.exit(1 if failed else 0)
