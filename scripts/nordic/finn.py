#!/usr/bin/env python3
"""Ingest cheap Norwegian houses from FINN.no (server-rendered HTML cards) -> Worker.

The search asks FINN for price_to up front and walks every page, so the weekly sweep
refreshes the whole budget stock. Each ad's detail page (coords, build year, tenure, plot)
is fetched once (at most DETAIL_BUDGET new ones a run) and cached in
~/.local/state/kontu/finn_details.json, so later weeks send
the same enriched record and the Worker's unchanged-listing path writes one row."""
import re, json, os, subprocess, time, random
from kontu_api import UA, budget_eur, post_listings
BUDGET_EUR=budget_eur()
FX = 11.2  # NOK per EUR
PTYPE = [("enebolig","detached"),("tomannsbolig","semi"),("vertikaldelt","semi"),("rekkehus","terraced"),
         ("leilighet","apartment"),("gårdsbruk","farm"),("småbruk","farm"),("hytte","leisure"),
         ("fritidsbolig","leisure"),("fritidstomt","plot"),("tomt","plot")]
VOLATILE=re.compile(r"(Visning|Nyhet|Ny pris|Solgt)[^∙]*?(kl\.\s*\d{1,2}[:.]\d{2}|∙|$)")
MAX_PAGES=40
DETAIL_BUDGET=300
STATE=os.path.expanduser("~/.local/state/kontu/finn_details.json")
def ptype(text):
    t=text.lower()
    for k,v in PTYPE:
        if k in t: return v
    return None
def tenure(text):
    t=text.lower()
    if "selveier" in t: return "kiinteisto"
    if "andel" in t or "aksje" in t or "borettslag" in t: return "asunto_osake"
    return None
def fetch(url):
    return subprocess.run(["curl","-sL","-m","25","--http2","-H",f"User-Agent: {UA}",
        "-H","Accept-Language: nb-NO,nb;q=0.9","-H",'sec-ch-ua-platform: "Linux"',url],
        capture_output=True,text=True,timeout=35).stdout
def parse(html):
    out=[]
    for block in re.split(r'<article', html)[1:]:
        mk=re.search(r'finnkode=(\d+)', block)
        if not mk: continue
        fk=mk.group(1)
        text=re.sub(r'\s+',' ',re.sub(r'<[^>]+>',' ',block)).strip()
        ma=re.search(r'(\d+)\s*m²', text)
        mp=re.search(r'(\d[\d  ]{4,})\s*kr', text)
        if not mp: continue
        mh=re.search(r'href="(/realestate/[a-z]+/ad\.html\?finnkode=\d+)"', block)
        mimg=re.search(r'https://images\.finncdn\.no/dynamic/[^"\\ ]+\.(?:jpg|jpeg|png|webp)', block)
        price_nok=int(re.sub(r'[\s ]','',mp.group(1)))
        price_eur=round(price_nok/FX)
        if price_eur>BUDGET_EUR or price_eur<2000: continue
        mb=re.search(r'(\d+)\s*soverom', text)
        # place = token sequence right before the m²/price; use heading's last place-ish word
        place=None
        mpl=re.search(r'([A-ZÆØÅ][\wæøåÆØÅ\- ]{2,30}?)\s+\d+\s*m²', text)
        if mpl: place=mpl.group(1).strip().split()[-1]
        out.append({
            "portal":"finn","portal_listing_id":fk,
            "url":"https://www.finn.no"+mh.group(1) if mh else f"https://www.finn.no/realestate/leisuresale/ad.html?finnkode={fk}","country":"NO",
            "property_type":ptype(text),"holding_form":tenure(text),
            "municipality":place,"price_eur":price_eur,
            "living_area_m2":int(ma.group(1)) if ma else None,
            "room_count":(int(mb.group(1))+1) if mb else None,
            "raw_json":VOLATILE.sub("",text)[:1500],
            "photo_urls":[mimg.group(0)] if mimg else [],
        })
    return out
cheap=[]
for vert in ("leisuresale","homes"):
    pages=0
    for page in range(1,MAX_PAGES+1):
        html=fetch(f"https://www.finn.no/realestate/{vert}/search.html?price_to={int(BUDGET_EUR*FX)}&page={page}")
        rows=parse(html)
        if not rows: break
        pages=page
        cheap+=[r for r in rows if r["property_type"] not in ("plot",None)]
        time.sleep(2.0+random.random())
    print(f"  {vert}: {pages} pages under {int(BUDGET_EUR*FX)} NOK")
seen={r["portal_listing_id"]:r for r in cheap}; cheap=list(seen.values())
print(f"NO houses under {BUDGET_EUR} EUR: {len(cheap)}")

# FINN search cards carry almost nothing structured; the per-ad detail page has the
# coordinates (in the static-map URL lat=..&lon=..) AND the build year, tenure and plot
# ownership — the fields the matcher gate (leased-plot) and the risk model (era flags)
# need but that are null on the card. One detail fetch per listing pulls them all.
# Best-effort + paced to stay human; a miss leaves a field null and COALESCE keeps prior.
def detail_fields(url):
    raw=fetch(url).replace('\\u0026','&')
    out={}
    mc=re.search(r'lat=(-?\d+\.\d+)&lon=(-?\d+\.\d+)&zoom=', raw)
    if mc: out["lat"],out["lon"]=float(mc.group(1)),float(mc.group(2))
    text=re.sub(r'\s+',' ',re.sub(r'<[^>]+>',' ',raw))
    my=re.search(r'Byggeår\s+((?:18|19|20)\d{2})', text)
    if my: out["year_built"]=int(my.group(1))
    me=re.search(r'Eieform\s+([A-Za-zæøåÆØÅ]+)', text)
    if me:
        t=me.group(1).lower()
        out["holding_form"]="asunto_osake" if any(x in t for x in ("andel","aksje","borett")) else "kiinteisto"
    mt=re.search(r'Tomteareal\b.{0,40}?\((eiet|festet)\)', text)
    if mt: out["plot_ownership"]="vuokra" if mt.group(1)=="festet" else "oma"
    return out
try:
    known=json.load(open(STATE))
except (OSError, ValueError):
    known={}
fetched=0
for r in cheap:
    fk=r["portal_listing_id"]
    if fk not in known and fetched<DETAIL_BUDGET:
        f=detail_fields(r["url"])
        fetched+=1
        if f.get("lat") is not None: known[fk]=f
        time.sleep(1.0+random.random())
    for k in ("lat","lon","year_built","holding_form","plot_ownership"):
        if known.get(fk,{}).get(k) is not None: r[k]=known[fk][k]
live={r["portal_listing_id"] for r in cheap}
known={k:v for k,v in known.items() if k in live}
os.makedirs(os.path.dirname(STATE),exist_ok=True)
json.dump(known,open(STATE,"w"))
print(f"  detail pages: {fetched} fetched this run, {sum(r['portal_listing_id'] in known for r in cheap)}/{len(cheap)} enriched")
print("  upload:", json.dumps(post_listings(cheap)))
