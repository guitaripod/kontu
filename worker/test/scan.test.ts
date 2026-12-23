/// <reference types="node" />
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { listPropertiesNeedingEnrichment } from "../src/db";
import { enrichShoreBatch } from "../src/geo";
import { forgetScanStats, loadScanStats } from "../src/scan";

let sqlite: DatabaseSync;
let asked: string[];
let db: D1Database;

/** The migrated schema in memory behind the part of D1's interface the queries use, noting each statement. */
function memoryD1(): D1Database {
  const statement = (query: string, values: unknown[] = []): unknown => {
    const all = async () => {
      asked.push(query);
      return { results: sqlite.prepare(query).all(...(values as never[])) };
    };
    return { bind: (...bound: unknown[]) => statement(query, bound), all, run: all, first: async () => (await all()).results[0] ?? null };
  };
  return { prepare: (query: string) => statement(query) } as unknown as D1Database;
}

function plan(query: string): string {
  return sqlite.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...(query.includes("?") ? [5] : [])).map((row) => String(row.detail)).join("; ");
}

function addListing(id: number, fields: Record<string, string | number | null>): void {
  const row: Record<string, string | number | null> = { id, portal: "booli", portal_listing_id: String(id), url: "u", raw_json: "{}", status: "active", country: "SE", first_seen: id, last_seen: id, ...fields };
  const names = Object.keys(row);
  sqlite.prepare(`INSERT INTO listings (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`).run(...Object.values(row));
}

beforeEach(() => {
  sqlite = new DatabaseSync(":memory:");
  asked = [];
  const folder = join(import.meta.dirname, "..", "migrations");
  for (const file of readdirSync(folder).sort()) sqlite.exec(readFileSync(join(folder, file), "utf8"));
  db = memoryD1();
});

describe("the public page's counts", () => {
  it("count the read listings, their municipalities and the unread ones", async () => {
    expect(await loadScanStats(db)).toEqual({ scanned: 0, municipalities: 0, unread: 0, updated: null });
    await forgetScanStats(db);
    addListing(1, { description: "a", municipality: "Umeå" });
    addListing(2, { description: "b", municipality: "Umeå" });
    addListing(3, { description: "c", municipality: "Luleå", last_seen: 90 });
    addListing(4, { description: "", municipality: "Kiruna" });
    addListing(5, { description: null, municipality: "Kiruna" });
    expect(await loadScanStats(db)).toEqual({ scanned: 3, municipalities: 2, unread: 2, updated: 90 });
  });

  it("are counted once and then kept until an import forgets them", async () => {
    addListing(1, { description: "a", municipality: "Umeå" });
    const first = await loadScanStats(db);
    addListing(2, { description: "b", municipality: "Umeå" });
    asked = [];
    expect(await loadScanStats(db)).toEqual(first);
    expect(asked).toHaveLength(1);
    expect(asked[0]).not.toContain("listings");
    await forgetScanStats(db);
    expect((await loadScanStats(db)).scanned).toBe(2);
  });
});

describe("the weekly queues", () => {
  it("take the newest listings without a shore straight off their index", async () => {
    vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }));
    addListing(1, { lat: 1, lon: 1 });
    await enrichShoreBatch(db, 5);
    const query = asked.find((text) => text.includes("shore IS NULL")) as string;
    expect(plan(query)).toContain("idx_listings_shore_pending");
    expect(plan(query)).not.toContain("TEMP B-TREE");
    vi.unstubAllGlobals();
  });

  it("look for a dossier only among the Finnish properties", async () => {
    await listPropertiesNeedingEnrichment(db, 5);
    expect(plan(asked[0] as string)).toContain("idx_properties_finnish");
  });
});
