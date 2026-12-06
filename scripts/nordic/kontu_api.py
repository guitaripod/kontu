"""Shared plumbing for the residential portal scripts: the search budget and the upload.

The budget is the spec's price_max (~/.config/kontu/spec.toml), the same ceiling the watch
matches against, so a script never drops a listing the match would want. Uploads go to the
Worker's /api/import-normalized in small batches: a Workers Free invocation gets about
10 ms of CPU, and a batch of 50 new listings ran past it (error 1102). A failed batch is
split in half and retried, down to single listings, so one heavy row can't sink its
neighbours; upserts are idempotent, so a retry after a partial write is safe.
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


def _post(listings):
    """One POST; the parsed JSON answer, or None when the Worker failed it."""
    with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as f:
        json.dump({"listings": listings}, f)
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
    """Upload every listing; returns summed counts plus how many could not be stored."""
    totals = {"received": 0, "inserted": 0, "updated": 0, "skipped": 0, "failed": 0}
    queue = [listings[i:i + BATCH] for i in range(0, len(listings), BATCH)]
    while queue:
        batch = queue.pop(0)
        res = _post(batch)
        if res is not None:
            for k in ("received", "inserted", "updated", "skipped"):
                totals[k] += res.get(k, 0)
        elif len(batch) > 1:
            time.sleep(2)
            half = len(batch) // 2
            queue[:0] = [batch[:half], batch[half:]]
        else:
            totals["failed"] += 1
            print(f"  upload failed for {batch[0].get('portal')}:{batch[0].get('portal_listing_id')}", file=sys.stderr)
    return totals
