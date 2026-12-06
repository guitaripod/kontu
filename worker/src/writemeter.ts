/** Rows a request has written to D1, as D1 bills them (every index entry counts). */
export interface WriteMeter {
  rows: number;
}

type Metered = { meta?: { rows_written?: number } };

/**
 * A D1 handle that behaves like `db` and adds every statement's billed `rows_written` to
 * `meter`, so an endpoint can report what a request cost against the daily write limit.
 * Statements it hands out are proxies; `batch` swaps them back for the real ones, which
 * the binding requires.
 */
export function meteredDb(db: D1Database, meter: WriteMeter): D1Database {
  const real = new WeakMap<object, D1PreparedStatement>();
  const tally = <T>(r: T): T => {
    meter.rows += (r as Metered | null)?.meta?.rows_written ?? 0;
    return r;
  };
  const wrap = (stmt: D1PreparedStatement): D1PreparedStatement => {
    const proxy = new Proxy(stmt, {
      get(target, prop) {
        if (prop === "bind") return (...values: unknown[]) => wrap(target.bind(...values));
        if (prop === "run" || prop === "all") {
          return async (...args: unknown[]) => tally(await (target[prop] as (...a: unknown[]) => Promise<unknown>).apply(target, args));
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    real.set(proxy, stmt);
    return proxy;
  };
  return new Proxy(db, {
    get(target, prop) {
      if (prop === "prepare") return (query: string) => wrap(target.prepare(query));
      if (prop === "batch") {
        return async (stmts: D1PreparedStatement[]) => {
          const results = await target.batch(stmts.map((s) => real.get(s) ?? s));
          for (const r of results) tally(r);
          return results;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
