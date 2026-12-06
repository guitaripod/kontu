"""Shared plumbing for the residential portal scripts: the search budget and the upload.

The budget is the spec's price_max (~/.config/kontu/spec.toml), the same ceiling the watch
matches against, so a script never drops a listing the match would want. Uploads go to the
Worker's /api/import-normalized in small batches: a Workers Free invocation gets about
10 ms of CPU, and a batch of 50 new listings ran past it (error 1102). A failed batch is
split in half and retried, down to single listings, so one heavy row can't sink its
neighbours; upserts are idempotent, so a retry after a partial write is safe.

Every script run has a write budget (KONTU_WRITE_BUDGET rows, 15,000 by default) counted
in the rows D1 bills, which the Worker reports per batch. The whole account gets 100,000 a
day, and a first sweep of a new market or a wider price ceiling once wrote 120,000 in an
afternoon. Past the budget the rest goes up touch-only: listings already stored unchanged
keep their last_seen, new and changed ones wait for next week's run, when the ones stored
this week cost one row each and the budget reaches further down the list.
"""
import json
import os
import subprocess
import sys
import tempfile
import time
import tomllib

CONFIG = os.path.expanduser("~/.config/kontu/config.toml")
SPEC = os.path.expanduser("~/.config/kontu/spec.toml")
BATCH = 15
TOUCH_BATCH = 50
WRITE_BUDGET = int(os.environ.get("KONTU_WRITE_BUDGET", "15000"))
FALLBACK_BUDGET_EUR = 100_000
UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"

_cfg = tomllib.load(open(CONFIG, "rb"))
SERVER, TOKEN = _cfg["server_url"], _cfg["api_token"]


def budget_eur():
    """The spec's price ceiling in euros (100,000 when the spec sets none)."""
    try:
        return int(tomllib.load(open(SPEC, "rb")).get("price_max") or FALLBACK_BUDGET_EUR)
    except (OSError, ValueError):
        return FALLBACK_BUDGET_EUR


def _post(listings, touch_only=False):
    """One POST; the parsed JSON answer, or None when the Worker failed it."""
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
        json.dump({"listings": listings, "touch_only": touch_only}, f)
        path = f.name
    try:
        out = subprocess.run(["curl", "-s", "-m", "60", "-X", "POST", "-H", f"Authorization: Bearer {TOKEN}",
                              "-H", "Content-Type: application/json", "-H", f"User-Agent: {UA}",
                              "--data-binary", f"@{path}", f"{SERVER}/api/import-normalized"],
                             capture_output=True, text=True, timeout=70).stdout
    finally:
        os.unlink(path)
    try:
        res = json.loads(out)
    except ValueError:
        return None
    return res if isinstance(res, dict) and "received" in res else None


def post_listings(listings):
    """Upload listings within the write budget; summed counts, rows written and failures."""
    keys = ("received", "inserted", "updated", "deferred", "skipped", "rows_written")
    totals = dict.fromkeys(keys + ("failed",), 0)
    queue = [listings[i:i + BATCH] for i in range(0, len(listings), BATCH)]
    while queue and totals["rows_written"] < WRITE_BUDGET:
        batch = queue.pop(0)
        res = _post(batch)
        if res is not None:
            for k in keys:
                totals[k] += res.get(k, 0)
        elif len(batch) > 1:
            time.sleep(2)
            half = len(batch) // 2
            queue[:0] = [batch[:half], batch[half:]]
        else:
            totals["failed"] += 1
            print(f"  upload failed for {batch[0].get('portal')}:{batch[0].get('portal_listing_id')}", file=sys.stderr)
    rest = [x for b in queue for x in b]
    for i in range(0, len(rest), TOUCH_BATCH):
        res = _post(rest[i:i + TOUCH_BATCH], touch_only=True)
        if res is None:
            totals["failed"] += len(rest[i:i + TOUCH_BATCH])
            continue
        for k in keys:
            totals[k] += res.get(k, 0)
    if rest:
        print(f"  write budget {WRITE_BUDGET} reached: {totals['deferred']} new or changed listings wait for next run", file=sys.stderr)
    return totals
