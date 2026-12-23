/**
 * Token-guarded REST API (SPEC §9). Mounted under `/api` in index.ts. All D1
 * access goes through the typed helpers in db.ts; Plane-B reads (listings,
 * cost-defaults) work fully offline. The cost-defaults shape is the contract
 * with the Rust `CostDefaults` struct.
 */
import { Hono } from "hono";
import type { Env } from "../index";
import {
  createSavedSearch,
  deleteSavedSearch,
  getCostDefaults,
  getCostInputs,
  getDossier,
  getListing,
  getListingEvents,
  getListingPhotos,
  getListingsForProperty,
  getMarketStats,
  getNote,
  getProperty,
  getScore,
  getTags,
  listSavedSearches,
  queryListings,
  setCostInputs,
  setNote,
  setScore,
  setTags,
  updateSavedSearch,
  upsertListing,
  touchIfUnchanged,
  recordDiffEvents,
  recordPhoto,
  isPhotoSeen,
  deletePhotosFrom,
  upsertPublishedPage,
  deletePublishedPage,
  getPublishedPage,
  listPublishedIds,
  type ListingsFilter,
} from "../db";
import { bugPressure } from "../geo";
import { meteredDb, type WriteMeter } from "../writemeter";
import { coverUrlsFromRaw, crawlTick } from "../crawl";
import { enrichBatch, enrichShoreBatch } from "../geo";
import {
  normalizeOikotieCard,
  normalizeEtuoviAnnouncement,
  oikotiePhotoUrls,
  etuoviPhotoUrls,
  oikotieCountry,
  isForeignListing,
  coerceNormalized,
} from "../normalize";
import { forgetScanStats } from "../scan";
import { computeFairness, loadMedians, loadPpm2Medians, marketIsStale, refreshMarketStats, refreshNordicMarketStats } from "../fairprice";

export const api = new Hono<{ Bindings: Env }>();

const INTEGER_DEFAULT_KEYS = new Set(["loan_term_years"]);

/// Every route that takes listings in forgets the public page's counts once it is done.
for (const route of ["/sync", "/import", "/import-normalized"]) {
  api.use(route, async (c, next) => {
    await next();
    await forgetScanStats(c.env.DB);
  });
}

api.get("/listings", async (c) => {
  const filter = parseListingsFilter(c.req.query.bind(c.req), c.req.queries.bind(c.req));
  const { listings, total } = await queryListings(c.env.DB, filter);
  const medians = await loadMedians(c.env.DB);
  const ppm2Medians = await loadPpm2Medians(c.env.DB);
  const enriched = listings.map((l) => ({
    ...l,
    risk_structures: parseJsonArray(l.risk_structures),
    days_on_market: daysOnMarket(l.first_seen),
    price_per_m2: l.price_per_m2 ?? derivePpm2(l.price_eur, l.living_area_m2),
    fairness: computeFairness(medians, l.country, l.municipality, l.price_eur, ppm2Medians, l.living_area_m2),
  }));
  return c.json(total === null ? { listings: enriched } : { listings: enriched, total });
});

api.get("/listings/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "bad id" }, 400);
  const listing = await getListing(c.env.DB, id);
  if (!listing) return c.json({ error: "not found" }, 404);

  const [events, photos, costInputs, note, score, tags] = await Promise.all([
    getListingEvents(c.env.DB, id),
    getListingPhotos(c.env.DB, id),
    getCostInputs(c.env.DB, id),
    getNote(c.env.DB, id),
    getScore(c.env.DB, id),
    getTags(c.env.DB, id),
  ]);
  const dossier = listing.property_id != null ? await getDossier(c.env.DB, listing.property_id) : null;
  const medians = await loadMedians(c.env.DB);
  const ppm2Medians = await loadPpm2Medians(c.env.DB);

  return c.json({
    listing: {
      ...listing,
      risk_structures: parseJsonArray(listing.risk_structures),
      days_on_market: daysOnMarket(listing.first_seen),
      price_per_m2: listing.price_per_m2 ?? derivePpm2(listing.price_eur, listing.living_area_m2),
      fairness: computeFairness(medians, listing.country, listing.municipality, listing.price_eur, ppm2Medians, listing.living_area_m2),
    },
    events,
    photos,
    dossier,
    cost_inputs: costInputs,
    note,
    score,
    tags,
  });
});

/**
 * Publish (or refresh) a public listing page from a CLI-computed snapshot. The
 * payload is stored verbatim and rendered at `/h/:id`; the Worker never
 * recomputes cost/risk. Auto-called per gate-passer + pin during `watch run`.
 */
api.post("/publish", async (c) => {
  const body = await c.req.json<{ id?: number; tier?: string; payload?: unknown }>().catch(() => null);
  const id = Number(body?.id);
  if (!body || !Number.isInteger(id) || body.payload == null) {
    return c.json({ error: "bad request: need { id, payload }" }, 400);
  }
  // The site shows three tiers: gate-passers (validated), the near-miss / pinned
  // "almost" set, and off-spec "value outliers" (priced as a steal). All are
  // published; anything else is rejected.
  const tier = body.tier ?? "";
  if (tier !== "gate" && tier !== "near_miss" && tier !== "pin" && tier !== "outlier") {
    return c.json({ ok: false, skipped: "unknown tier (expected gate | near_miss | pin | outlier)" }, 422);
  }
  const prior = await getPublishedPage(c.env.DB, id);
  const payload = await withBugPressure(body.payload, false, prior, c.env.MML_API_KEY);
  await upsertPublishedPage(c.env.DB, id, tier, JSON.stringify(payload));
  return c.json({ ok: true, id, tier, path: `/kontu/${id}` });
});

/// Re-derive the open-geodata bug-pressure for an already-published page (used to
/// backfill pages published before the signal existed). Token-guarded like /publish.
api.post("/publish/:id/reenrich", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "bad id" }, 400);
  const raw = await getPublishedPage(c.env.DB, id);
  if (!raw) return c.json({ error: "not found" }, 404);
  const payload = JSON.parse(raw) as Record<string, unknown>;
  const enriched = await withBugPressure(payload, true, null, c.env.MML_API_KEY);
  await upsertPublishedPage(c.env.DB, id, "gate", JSON.stringify(enriched));
  return c.json({ ok: true, id, bug_pressure: (enriched as Record<string, unknown>).bug_pressure });
});

/// Run geometric (OSM) shore detection on demand for listings that have coordinates
/// but no shore yet — the same pass the cron runs, exposed so a fresh cross-Nordic
/// ingest can be enriched immediately instead of waiting a day. Token-guarded.
api.post("/enrich-shores", async (c) => {
  // Bounded per call (each probe is a paced Overpass request — keep within the Worker
  // request budget). Most recent listings first, so a fresh cross-Nordic ingest is
  // classified before the long tail; call repeatedly / let the Sunday crawl rounds finish.
  const limit = Math.min(40, Math.max(1, Number(c.req.query("limit") ?? 40)));
  const enriched = await enrichShoreBatch(c.env.DB, limit);
  return c.json({ ok: true, enriched });
});

/// Write coordinate-derived shores computed off-box. The Worker's egress IP is rate
/// -limited by the public Overpass API under load, so the residential radar (whose IP
/// Overpass serves freely) can run the same geometric detection and post results here.
/// Only touches shore/water_body — never the source fields. Token-guarded.
const SHORE_VALUES = new Set(["oma_ranta", "ei_rantaa", "rantaoikeus", "water_view"]);

api.post("/set-shore", async (c) => {
  const body = await c.req
    .json<{ updates?: Array<{ id?: number; shore?: string; water_body?: string | null }> }>()
    .catch(() => null);
  const updates = body?.updates ?? [];
  let updated = 0;
  for (const u of updates) {
    // Validate the verdict, and only ever FILL a missing shore — never overwrite an
    // existing (possibly portal-authoritative) value, so a stray client can't poison it.
    if (!Number.isInteger(u.id) || typeof u.shore !== "string" || !SHORE_VALUES.has(u.shore)) continue;
    const res = await c.env.DB.prepare(
      "UPDATE listings SET shore = ?, water_body = ? WHERE id = ? AND shore IS NULL",
    )
      .bind(u.shore, u.water_body ?? null, u.id)
      .run();
    if (res.meta.changes > 0) updated++;
  }
  return c.json({ ok: true, updated });
});

/// Backfill cover photos for listings whose raw_json embeds image URLs but which the
/// incremental crawl hasn't photo-ingested yet (the cross-Nordic portals ship covers in
/// their card JSON). Records the source URL under a lazy R2 key — no download. Bounded.
api.post("/backfill-photos", async (c) => {
  const limit = Math.min(800, Math.max(1, Number(c.req.query("limit") ?? 300)));
  const { results } = await c.env.DB.prepare(
    "SELECT id, raw_json FROM listings l WHERE raw_json IS NOT NULL AND status = 'active' " +
      "AND (raw_json LIKE '%.jpg%' OR raw_json LIKE '%.jpeg%' OR raw_json LIKE '%.webp%' OR raw_json LIKE '%.png%') " +
      "AND NOT EXISTS (SELECT 1 FROM listing_photos p WHERE p.listing_id = l.id) LIMIT ?",
  )
    .bind(limit)
    .all<{ id: number; raw_json: string }>();
  let recorded = 0;
  for (const r of results) {
    const urls = coverUrlsFromRaw(r.raw_json);
    if (urls.length > 0) {
      await recordCoverPhoto(c.env.DB, r.id, urls);
      recorded++;
    }
  }
  return c.json({ ok: true, scanned: results.length, recorded });
});

/// Recompute the non-FI self-benchmark (median asking price per country+municipality)
/// from current listings, so the cross-Nordic value lane has an area signal; the weekly
/// radar calls it once after the Sunday crawl rounds. Token-guarded.
api.post("/refresh-nordic-stats", async (c) => {
  const written = await refreshNordicMarketStats(c.env.DB);
  return c.json({ ok: true, benchmarks: written });
});

/// Fill detail-page fields a residential enricher pulled off-box (build year, coords,
/// plot ownership, tenure) for open portals whose search cards omit them (IS visir).
/// COALESCE-style: only fills a currently-NULL field, never overwrites source data.
api.post("/enrich-listing", async (c) => {
  const body = await c.req
    .json<{
      updates?: Array<{
        id?: number;
        year_built?: number;
        lat?: number;
        lon?: number;
        plot_ownership?: string;
        holding_form?: string;
        kiinteistovero_eur_yr?: number;
      }>;
    }>()
    .catch(() => null);
  const updates = body?.updates ?? [];
  let updated = 0;
  for (const u of updates) {
    if (!Number.isInteger(u.id)) continue;
    const res = await c.env.DB.prepare(
      "UPDATE listings SET year_built = COALESCE(year_built, ?), lat = COALESCE(lat, ?), " +
        "lon = COALESCE(lon, ?), plot_ownership = COALESCE(plot_ownership, ?), " +
        "holding_form = COALESCE(holding_form, ?), kiinteistovero_eur_yr = COALESCE(kiinteistovero_eur_yr, ?) WHERE id = ?",
    )
      .bind(
        Number.isInteger(u.year_built) ? u.year_built : null,
        typeof u.lat === "number" ? u.lat : null,
        typeof u.lon === "number" ? u.lon : null,
        typeof u.plot_ownership === "string" ? u.plot_ownership : null,
        typeof u.holding_form === "string" ? u.holding_form : null,
        typeof u.kiinteistovero_eur_yr === "number" ? u.kiinteistovero_eur_yr : null,
        u.id,
      )
      .run();
    if (res.meta.changes > 0) updated++;
  }
  return c.json({ ok: true, updated });
});

/// List the listing ids currently on the public site (so the CLI can prune pages
/// for listings that sold / left the showcase). Token-guarded like /publish.
api.get("/published-ids", async (c) => {
  const ids = await listPublishedIds(c.env.DB);
  return c.json({ ids });
});

api.delete("/publish/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "bad id" }, 400);
  await deletePublishedPage(c.env.DB, id);
  return c.json({ ok: true });
});

/// Merge a soft bug-pressure signal into a publish payload from its coordinates.
/// Best-effort: never throws, leaves the payload untouched on failure.
async function withBugPressure(
  payload: unknown,
  force = false,
  prior?: string | null,
  mmlKey?: string,
): Promise<unknown> {
  if (payload == null || typeof payload !== "object") return payload;
  const p = payload as Record<string, unknown>;
  if (!force && p.bug_pressure != null) return p;
  if (!force && prior) {
    try {
      const old = JSON.parse(prior) as Record<string, unknown>;
      if (old.bug_pressure != null && old.lat === p.lat && old.lon === p.lon) {
        p.bug_pressure = old.bug_pressure;
        return p;
      }
    } catch {
      /* recompute below */
    }
  }
  if (typeof p.lat === "number" && typeof p.lon === "number") {
    try {
      p.bug_pressure = await bugPressure(p.lat, p.lon, mmlKey);
    } catch (err) {
      console.warn("bugPressure enrich failed", String(err));
    }
  }
  return p;
}

api.get("/properties/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "bad id" }, 400);
  const property = await getProperty(c.env.DB, id);
  if (!property) return c.json({ error: "not found" }, 404);
  const listings = await getListingsForProperty(c.env.DB, id);
  const dossier = await getDossier(c.env.DB, id);
  return c.json({
    property,
    dossier,
    listings: listings.map((l) => ({
      ...l,
      risk_structures: parseJsonArray(l.risk_structures),
      days_on_market: daysOnMarket(l.first_seen),
      price_per_m2: l.price_per_m2 ?? derivePpm2(l.price_eur, l.living_area_m2),
    })),
  });
});

api.post("/sync", async (c) => {
  const tick = await crawlTick(c.env.DB, c.env.PHOTOS);
  const enriched = await enrichBatch(c.env.DB, 3);
  try {
    if (await marketIsStale(c.env.DB)) await refreshMarketStats(c.env.DB);
  } catch {
    /* best-effort: never block a sync on Plane-B benchmark refresh */
  }
  return c.json({ tick, enriched });
});

api.post("/import", async (c) => {
  const body: { source?: string; cards?: unknown[]; announcements?: unknown[] } = await c.req
    .json<{ source?: string; cards?: unknown[]; announcements?: unknown[] }>()
    .catch(() => ({}));
  const isEtuovi =
    body.source === "etuovi" ||
    (body.source !== "oikotie" && !Array.isArray(body.cards) && Array.isArray(body.announcements));
  const items = isEtuovi
    ? Array.isArray(body.announcements)
      ? body.announcements
      : []
    : Array.isArray(body.cards)
      ? body.cards
      : [];
  const normalize = isEtuovi ? normalizeEtuoviAnnouncement : normalizeOikotieCard;

  let inserted = 0;
  let updated = 0;
  let skipped = 0;
  for (const item of items) {
    try {
      const n = normalize(item);
      if (!n.portal_listing_id) {
        skipped++;
        continue;
      }
      if (isForeignListing(n.municipality, isEtuovi ? null : oikotieCountry(item))) {
        skipped++;
        continue;
      }
      const res = await upsertListing(c.env.DB, n);
      await recordDiffEvents(c.env.DB, res);
      if (res.inserted) inserted++;
      else updated++;
      await recordCoverPhoto(c.env.DB, res.listingId, isEtuovi ? etuoviPhotoUrls(item) : oikotiePhotoUrls(item));
    } catch {
      skipped++;
    }
  }

  try {
    if (await marketIsStale(c.env.DB)) await refreshMarketStats(c.env.DB);
  } catch {
    /* best-effort: warm Plane-B benchmarks after a pull */
  }

  return c.json({
    source: body.source ?? (isEtuovi ? "etuovi" : "oikotie"),
    received: items.length,
    inserted,
    updated,
    skipped,
  });
});

/**
 * Import pre-normalized listings produced OUTSIDE the Worker — the path for
 * portals the datacenter IP can't reach (Swedish Booli, Norwegian Finn), which
 * the CLI fetches + normalizes on the user's residential Nordic IP and POSTs
 * here. Body: `{ listings: Partial<NormalizedListing>[] }`, each row optionally
 * carrying `photo_urls: string[]`.
 */
api.post("/import-normalized", async (c) => {
  const body = await c.req.json<{ listings?: unknown[]; touch_only?: boolean }>().catch(() => null);
  const items = Array.isArray(body?.listings) ? body!.listings : [];
  const touchOnly = body?.touch_only === true;
  const meter: WriteMeter = { rows: 0 };
  const db = meteredDb(c.env.DB, meter);
  let inserted = 0;
  let updated = 0;
  let deferred = 0;
  let skipped = 0;
  for (const raw of items) {
    try {
      if (raw == null || typeof raw !== "object") {
        skipped++;
        continue;
      }
      const rec = raw as Record<string, unknown>;
      const n = coerceNormalized(rec);
      if (!n.portal_listing_id || !n.url || isForeignListing(n.municipality, n.country)) {
        skipped++;
        continue;
      }
      if (touchOnly) {
        if (await touchIfUnchanged(db, n)) updated++;
        else deferred++;
        continue;
      }
      const res = await upsertListing(db, n);
      await recordDiffEvents(db, res);
      if (res.inserted) inserted++;
      else updated++;
      if (Array.isArray(rec.photo_urls)) {
        await recordCoverPhoto(db, res.listingId, rec.photo_urls as string[]);
      }
    } catch {
      skipped++;
    }
  }
  return c.json({ received: items.length, inserted, updated, deferred, skipped, rows_written: meter.rows });
});

/**
 * Record a listing's cover photo(s) WITHOUT downloading them: store the source
 * URL under a URL-derived R2 key. `/api/photos/:key` fetches the bytes lazily on
 * first view (read-through cache), so imports stay fast and only viewed images
 * are ever pulled. Best-effort: a photo failure never breaks an import.
 */
async function recordCoverPhoto(db: D1Database, listingId: number, urls: string[]): Promise<void> {
  if (urls.length === 0) return;
  let position = 0;
  for (const url of urls) {
    position++;
    try {
      // Reuse a key the crawler already cached for this URL; else derive one from
      // the URL so the read-through cache can resolve it lazily on first view.
      const key = (await isPhotoSeen(db, url)) ?? `photos/${await sha256Hex(url)}`;
      await recordPhoto(db, listingId, position, key, url, null);
    } catch {
      /* best-effort: a photo failure must never break an import */
    }
  }
  try {
    await deletePhotosFrom(db, listingId, urls.length);
  } catch {
    /* best-effort */
  }
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

api.get("/cost-defaults", async (c) => {
  const defaults = await getCostDefaults(c.env.DB);
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(defaults)) {
    out[key] = INTEGER_DEFAULT_KEYS.has(key) ? Math.round(value) : value;
  }
  return c.json(out);
});

api.get("/market/:municipality", async (c) => {
  const municipality = c.req.param("municipality");
  const stats = await getMarketStats(c.env.DB, municipality);
  return c.json({ municipality, stats });
});

api.get("/saved-searches", async (c) => {
  const searches = await listSavedSearches(c.env.DB);
  return c.json({
    saved_searches: searches.map((s) => ({ ...s, params: parseJsonObject(s.params_json) })),
  });
});

api.post("/saved-searches", async (c) => {
  const body = await readJson(c);
  if (!body || typeof body.name !== "string" || body.name.trim() === "") {
    return c.json({ error: "name required" }, 400);
  }
  const created = await createSavedSearch(
    c.env.DB,
    body.name.trim(),
    body.params ?? {},
    Boolean(body.is_exact),
  );
  return c.json({ ...created, params: parseJsonObject(created.params_json) }, 201);
});

api.put("/saved-searches/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "bad id" }, 400);
  const body = await readJson(c);
  const updated = await updateSavedSearch(c.env.DB, id, {
    name: typeof body?.name === "string" ? body.name : undefined,
    params: body && "params" in body ? body.params : undefined,
    isExact: body && "is_exact" in body ? Boolean(body.is_exact) : undefined,
  });
  if (!updated) return c.json({ error: "not found" }, 404);
  return c.json({ ...updated, params: parseJsonObject(updated.params_json) });
});

api.delete("/saved-searches/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isInteger(id)) return c.json({ error: "bad id" }, 400);
  const ok = await deleteSavedSearch(c.env.DB, id);
  if (!ok) return c.json({ error: "not found" }, 404);
  return c.json({ ok: true });
});

api.put("/listings/:id/notes", async (c) => {
  const id = requireListingId(c.req.param("id"));
  if (id == null) return c.json({ error: "bad id" }, 400);
  const body = await readJson(c);
  const note = typeof body?.note === "string" ? body.note : "";
  await setNote(c.env.DB, id, note);
  return c.json({ ok: true, note });
});

api.put("/listings/:id/score", async (c) => {
  const id = requireListingId(c.req.param("id"));
  if (id == null) return c.json({ error: "bad id" }, 400);
  const body = await readJson(c);
  const score = typeof body?.score === "number" ? clampScore(body.score) : null;
  const dealBreaker = Boolean(body?.deal_breaker);
  await setScore(c.env.DB, id, score, dealBreaker, body?.criteria);
  return c.json({ ok: true, score, deal_breaker: dealBreaker });
});

api.put("/listings/:id/cost-inputs", async (c) => {
  const id = requireListingId(c.req.param("id"));
  if (id == null) return c.json({ error: "bad id" }, 400);
  const body = await readJson(c);
  await setCostInputs(c.env.DB, id, body ?? {});
  return c.json({ ok: true, cost_inputs: body ?? {} });
});

api.put("/listings/:id/tags", async (c) => {
  const id = requireListingId(c.req.param("id"));
  if (id == null) return c.json({ error: "bad id" }, 400);
  const body = await readJson(c);
  const tags = Array.isArray(body?.tags) ? body.tags.filter((t: unknown): t is string => typeof t === "string") : [];
  await setTags(c.env.DB, id, tags);
  return c.json({ ok: true, tags });
});

function parseListingsFilter(
  q: (key: string) => string | undefined,
  queries: (key: string) => string[] | undefined,
): ListingsFilter {
  const num = (key: string): number | undefined => {
    const v = q(key);
    if (v == null || v === "") return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  const str = (key: string): string | undefined => {
    const v = q(key);
    return v == null || v === "" ? undefined : v;
  };
  const order = q("order") === "desc" ? "desc" : q("order") === "asc" ? "asc" : undefined;
  return {
    country: str("country"),
    municipality: str("municipality"),
    property_type: str("property_type"),
    holding_form: str("holding_form"),
    price_min: num("price_min"),
    price_max: num("price_max"),
    m2_min: num("m2_min"),
    m2_max: num("m2_max"),
    rooms_min: num("rooms_min"),
    year_min: num("year_min"),
    shore: str("shore"),
    heating_type: str("heating_type"),
    energy_class_max: str("energy_class_max"),
    plot_ownership: str("plot_ownership"),
    max_days_on_market: num("max_days_on_market"),
    exclude: (queries("exclude") ?? []).filter((s) => s !== ""),
    price_dropped: q("price_dropped") === "1" || q("price_dropped") === "true",
    text: str("text"),
    missing: str("missing"),
    sort: str("sort"),
    order,
    limit: num("limit"),
    offset: num("offset"),
    count: q("count") === "none" ? false : undefined,
  };
}

function requireListingId(param: string): number | null {
  const id = Number(param);
  return Number.isInteger(id) ? id : null;
}

function daysOnMarket(firstSeen: number): number {
  const seconds = Math.floor(Date.now() / 1000) - firstSeen;
  return Math.max(0, Math.floor(seconds / 86400));
}

function derivePpm2(price: number | null, m2: number | null): number | null {
  if (price == null || m2 == null || m2 <= 0) return null;
  return Math.round((price / m2) * 100) / 100;
}

function clampScore(n: number): number {
  return Math.max(0, Math.min(100, Math.round(n)));
}

function parseJsonArray(s: string | null): unknown[] {
  if (!s) return [];
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function parseJsonObject(s: string): Record<string, unknown> {
  try {
    const v = JSON.parse(s);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

async function readJson(c: { req: { json: () => Promise<unknown> } }): Promise<Record<string, unknown> | null> {
  try {
    const v = await c.req.json();
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
