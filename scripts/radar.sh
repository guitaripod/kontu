#!/usr/bin/env bash
# kontu — one full cross-Nordic detection cycle, weekly. Ingests Sweden (Booli),
# Norway (Finn) and Iceland (visir) from THIS residential Nordic IP, each a full sweep
# of the listings under the spec's price_max, classifies shores, then runs the watch
# cycle: Finland pull + cross-country match + diff vs seen.json + Telegram alert on
# genuinely-new gate matches + publish to the site (perfect matches first).
#
# Denmark is the one market the Worker crawls itself: its Sunday-morning Cron rounds
# page Boligsiden before this runs. Everything else needs the residential IP (Booli
# and Finn bot-block Cloudflare's datacenter IPs, visir refuses some of them).
#
# Schedule it with the weekly systemd-user timer in scripts/nordic/. Safe to re-run:
# ingestion upserts, the watch only alerts on NEW.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
log() { echo "[radar $(date -Is)] $*"; }

SERVER=$(python3 -c 'import tomllib,os;print(tomllib.load(open(os.path.expanduser("~/.config/kontu/config.toml"),"rb"))["server_url"])')
TOKEN=$(python3 -c 'import tomllib,os;print(tomllib.load(open(os.path.expanduser("~/.config/kontu/config.toml"),"rb"))["api_token"])')
api_post() { curl -s -m 60 -X POST -H "Authorization: Bearer $TOKEN" "$SERVER$1"; }

log "ingesting Sweden (Booli, paced, about half an hour) ..."
python3 scripts/nordic/booli.py 2>&1 | tail -4 || log "SE ingest had errors (continuing)"
log "ingesting Norway (Finn) ..."
python3 scripts/nordic/finn.py 2>&1 | tail -4 || log "NO ingest had errors (continuing)"
log "ingesting Iceland (visir) ..."
python3 scripts/nordic/visir.py 2>&1 | tail -3 || log "IS ingest had errors (continuing)"
log "enriching Iceland build-year + coords (visir detail) ..."
python3 scripts/nordic/visir_enrich.py 2>&1 | tail -3 || log "IS enrichment had errors (continuing)"

log "detecting shores (Overpass, residential) ..."
python3 scripts/nordic/shore.py 2>&1 | tail -3 || log "shore detection had errors (continuing)"

log "refreshing the Nordic self-benchmark ..."
log "  $(api_post /api/refresh-nordic-stats)"

log "match + Telegram alerts + publish (incl. Finland pull) ..."
kontu watch run

log "cycle complete."
