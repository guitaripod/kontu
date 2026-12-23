/** What the public page says about the listings behind it. */
export interface ScanStats {
  scanned: number;
  municipalities: number;
  unread: number;
  updated: number | null;
}

const STATS = "SELECT scanned, municipalities, unread, updated FROM scan_stats WHERE id = 1";

/**
 * "Scanned" counts only listings we actually read (detail-enriched). Card-only listings
 * (Etuovi, whose detail API is gated) have no description and can't be evaluated, so
 * counting them would overstate the scan. One statement counts and stores, so an import
 * in between cannot leave an older count behind.
 */
const COUNT =
  "INSERT OR REPLACE INTO scan_stats (id, scanned, municipalities, unread, updated) SELECT 1, " +
  "COALESCE(SUM(description IS NOT NULL AND description != ''), 0), " +
  "COUNT(DISTINCT CASE WHEN description IS NOT NULL AND description != '' THEN municipality END), " +
  "COALESCE(SUM(description IS NULL OR description = ''), 0), MAX(last_seen) FROM listings " +
  "RETURNING scanned, municipalities, unread, updated";

/**
 * The counts for the public page. Counting walks every listing and D1 bills each one, while
 * listings change once a week, so the counts are kept until an import forgets them.
 */
export async function loadScanStats(db: D1Database): Promise<ScanStats> {
  const kept = await db.prepare(STATS).first<ScanStats>();
  if (kept) return kept;
  const { results } = await db.prepare(COUNT).all<ScanStats>();
  return results[0] ?? { scanned: 0, municipalities: 0, unread: 0, updated: null };
}

/**
 * Drops the kept counts once listings were added, changed or seen again.
 */
export async function forgetScanStats(db: D1Database): Promise<void> {
  await db.prepare("DELETE FROM scan_stats").run();
}
