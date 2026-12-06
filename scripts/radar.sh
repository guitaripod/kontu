#!/usr/bin/env bash
# kontu — one full cross-Nordic detection cycle. Ingests the bot-gated portals
# (SE Booli, NO Finn) and the open ones (IS visir) from THIS residential Nordic IP,
# then runs the watch cycle: Finland pull + cross-country match + diff vs seen.json
# + Telegram alert on genuinely-new gate matches + publish to the site (perfect
# matches first). Denmark is auto-crawled by the Worker cron (open API), and the
# Worker cron also runs geometric shore detection — this script covers the rest.
#
# It also drives the Worker's open-API crawl (DK Boligsiden, IS visir) in seven
# crawl rounds, a week of what the old daily Cron Trigger did, then refreshes the
# Nordic self-benchmark once.
#
# Schedule it with the weekly systemd-user timer in scripts/nordic/ (the residential
# machine must do the polling: the Worker's datacenter IP is bot-blocked by
# Booli/Finn). Safe to re-run: ingestion upserts, the watch only alerts on NEW.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
log() { echo "[radar $(date -Is)] $*"; }

# Only the bot-gated portals run here (the residential IP they require). The open
# APIs — Denmark (Boligsiden) and Iceland (visir) — are crawled by the Worker cron,
# which also runs geometric shore detection. scripts/nordic/visir.py exists for a
# manual deep backfill if ever needed.
SERVER=$(python3 -c 'import tomllib,os;print(tomllib.load(open(os.path.expanduser("~/.config/kontu/config.toml"),"rb"))["server_url"])')
TOKEN=$(python3 -c 'import tomllib,os;print(tomllib.load(open(os.path.expanduser("~/.config/kontu/config.toml"),"rb"))["api_token"])')
api_post() { curl -s -m 120 -X POST -H "Authorization: Bearer $TOKEN" "$SERVER$1"; }

log "crawling Denmark + Iceland (Worker, 7 rounds) ..."
for round in 1 2 3 4 5 6 7; do
  log "  round $round: $(api_post /api/crawl-round)"
  sleep 20
done

log "ingesting Sweden (Booli) ..."
python3 scripts/nordic/booli.py 2>&1 | tail -3 || log "SE ingest had errors (continuing)"
log "ingesting Norway (Finn) ..."
python3 scripts/nordic/finn.py 2>&1 | tail -3 || log "NO ingest had errors (continuing)"

# Geometric shore detection from THIS residential IP. The Worker also runs it on its
# cron, but the public Overpass API rate-limits Cloudflare's egress under load; the
# residential IP is served freely, so this is the reliable place to classify fresh
# coordinates into lake/coast shores before the match needs them.
log "enriching Iceland build-year + coords (visir detail) ..."
python3 scripts/nordic/visir_enrich.py 2>&1 | tail -3 || log "IS enrichment had errors (continuing)"

log "detecting shores (Overpass, residential) ..."
python3 scripts/nordic/shore.py 2>&1 | tail -3 || log "shore detection had errors (continuing)"

log "refreshing the Nordic self-benchmark ..."
log "  $(api_post /api/refresh-nordic-stats)"

log "match + Telegram alerts + publish (incl. Finland pull) ..."
kontu watch run

log "cycle complete."
