import { describe, it, expect } from "vitest";
import { buildListingsWhere, knownTotal, listingHash } from "../src/db";
import { normalizeOikotieCard } from "../src/normalize";

describe("buildListingsWhere", () => {
  it("returns no WHERE clause and no binds for an empty filter", () => {
    const q = buildListingsWhere({});
    expect(q.where).toBe("");
    expect(q.binds).toEqual([]);
  });

  it("builds municipality + price range with bound params in order", () => {
    const q = buildListingsWhere({ municipality: "Outokumpu", price_min: 50000, price_max: 200000 });
    expect(q.where).toContain("l.municipality = ? COLLATE NOCASE");
    expect(q.where).toContain("l.price_eur >= ?");
    expect(q.where).toContain("l.price_eur <= ?");
    expect(q.binds).toEqual(["Outokumpu", 50000, 200000]);
  });

  it("maps size, rooms, year, shore, heating and plot filters", () => {
    const q = buildListingsWhere({
      m2_min: 80,
      m2_max: 200,
      rooms_min: 3,
      year_min: 1980,
      shore: "oma_ranta",
      heating_type: "maalampo",
      plot_ownership: "oma",
    });
    expect(q.binds).toEqual([80, 200, 3, 1980, "oma_ranta", "maalampo", "oma"]);
  });

  it("translates energy_class_max into an A..G rank bound", () => {
    const q = buildListingsWhere({ energy_class_max: "C" });
    expect(q.where).toContain("instr('ABCDEFG', UPPER(l.energy_class))");
    expect(q.binds).toEqual([3]);
  });

  it("ignores an invalid energy_class_max", () => {
    const q = buildListingsWhere({ energy_class_max: "Z" });
    expect(q.where).toBe("");
    expect(q.binds).toEqual([]);
  });

  it("computes a first_seen cutoff for max_days_on_market", () => {
    const q = buildListingsWhere({ max_days_on_market: 14 });
    expect(q.where).toContain("l.first_seen >= ?");
    expect(q.binds).toHaveLength(1);
    const cutoff = q.binds[0] as number;
    const expected = Math.floor(Date.now() / 1000) - 14 * 86400;
    expect(Math.abs(cutoff - expected)).toBeLessThan(5);
  });

  it("adds three LIKE binds for free-text search", () => {
    const q = buildListingsWhere({ text: "ranta" });
    expect(q.where).toContain("l.address LIKE ?");
    expect(q.binds).toEqual(["%ranta%", "%ranta%", "%ranta%"]);
  });

  it("adds NOT LIKE binds per exclude keyword and skips empties", () => {
    const q = buildListingsWhere({ exclude: ["vuokra", "", "loma"] });
    expect(q.binds).toEqual(["%vuokra%", "%vuokra%", "%loma%", "%loma%"]);
  });

  it("adds a price_dropped EXISTS subquery without binds", () => {
    const q = buildListingsWhere({ price_dropped: true });
    expect(q.where).toContain("e.new_price_eur < e.old_price_eur");
    expect(q.binds).toEqual([]);
  });

  it("joins all clauses with AND and prefixes WHERE", () => {
    const q = buildListingsWhere({ municipality: "Joensuu", shore: "ei_rantaa" });
    expect(q.where.startsWith("WHERE ")).toBe(true);
    expect(q.where).toContain(" AND ");
  });

  it("keeps placeholder count equal to bind count", () => {
    const q = buildListingsWhere({
      municipality: "Kuopio",
      price_min: 100000,
      text: "sauna",
      exclude: ["vuokratontti"],
      energy_class_max: "D",
    });
    const placeholders = (q.where.match(/\?/g) ?? []).length;
    expect(placeholders).toBe(q.binds.length);
  });
});

describe("knownTotal", () => {
  it("takes a short page as the end of the matches", () => {
    expect(knownTotal(12, 50, 0)).toBe(12);
    expect(knownTotal(7, 50, 100)).toBe(107);
  });

  it("takes an empty first page as no matches", () => {
    expect(knownTotal(0, 50, 0)).toBe(0);
  });

  it("leaves a full page or an empty page past the start to the count", () => {
    expect(knownTotal(50, 50, 0)).toBeNull();
    expect(knownTotal(50, 50, 200)).toBeNull();
    expect(knownTotal(0, 50, 300)).toBeNull();
  });
});

describe("missing", () => {
  it("queues the listings an enrichment pass still has to fill", () => {
    expect(buildListingsWhere({ country: "dk", missing: "shore" }).where).toBe(
      "WHERE l.country = ? AND l.shore IS NULL AND l.lat IS NOT NULL AND l.lon IS NOT NULL",
    );
    expect(buildListingsWhere({ missing: "year" }).where).toBe("WHERE l.year_built IS NULL");
    expect(buildListingsWhere({ missing: "colour" }).where).toBe("");
  });
});

describe("listingHash", () => {
  const card = { id: 1, price: "100000", city: "Kuopio", size: "80", rooms: "3", url: "https://a" };

  it("is stable for identical portal data", async () => {
    expect(await listingHash(normalizeOikotieCard(card))).toBe(await listingHash(normalizeOikotieCard({ ...card })));
  });

  it("changes when any stored value changes, not only the price", async () => {
    const base = await listingHash(normalizeOikotieCard(card));
    expect(await listingHash(normalizeOikotieCard({ ...card, price: "110000" }))).not.toBe(base);
    expect(await listingHash(normalizeOikotieCard({ ...card, url: "https://b" }))).not.toBe(base);
  });

  it("produces 24 hex characters", async () => {
    expect(await listingHash(normalizeOikotieCard(card))).toMatch(/^[0-9a-f]{24}$/);
  });
});
