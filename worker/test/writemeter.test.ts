import { describe, it, expect } from "vitest";
import { meteredDb, type WriteMeter } from "../src/writemeter";

class FakeStatement {
  constructor(
    readonly sql: string,
    readonly values: unknown[] = [],
  ) {}
  bind(...values: unknown[]) {
    return new FakeStatement(this.sql, values);
  }
  async run() {
    return { success: true, meta: { rows_written: this.values.length, changes: 1 } };
  }
  async all() {
    return { success: true, results: [], meta: { rows_written: 0 } };
  }
  async first() {
    return { id: 1 };
  }
}

class FakeD1 {
  batched: unknown[] = [];
  prepare(sql: string) {
    return new FakeStatement(sql);
  }
  async batch(stmts: unknown[]) {
    for (const s of stmts) {
      if (!(s instanceof FakeStatement)) throw new Error("batch got a proxy");
    }
    this.batched = stmts;
    return stmts.map(() => ({ success: true, meta: { rows_written: 5 } }));
  }
}

function setup() {
  const fake = new FakeD1();
  const meter: WriteMeter = { rows: 0 };
  return { fake, meter, db: meteredDb(fake as unknown as D1Database, meter) };
}

describe("meteredDb", () => {
  it("adds rows_written from run and all", async () => {
    const { db, meter } = setup();
    await db.prepare("INSERT").bind(1, 2, 3).run();
    await db.prepare("SELECT").all();
    expect(meter.rows).toBe(3);
  });

  it("passes first through without counting", async () => {
    const { db, meter } = setup();
    expect(await db.prepare("SELECT").bind(1).first()).toEqual({ id: 1 });
    expect(meter.rows).toBe(0);
  });

  it("hands batch the real statements and counts each result", async () => {
    const { db, meter, fake } = setup();
    const results = await db.batch([db.prepare("A").bind(1), db.prepare("B")]);
    expect(results).toHaveLength(2);
    expect(fake.batched.every((s) => s instanceof FakeStatement)).toBe(true);
    expect(meter.rows).toBe(10);
  });

  it("keeps a run that carries no meta at zero", async () => {
    const fake = { prepare: () => ({ run: async () => null }) };
    const meter: WriteMeter = { rows: 0 };
    await meteredDb(fake as unknown as D1Database, meter).prepare("X").run();
    expect(meter.rows).toBe(0);
  });
});
