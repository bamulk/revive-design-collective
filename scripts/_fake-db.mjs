// A small in-memory stand-in for the Supabase database, for the plain-node
// test scripts. Enough of PostgREST's query builder for the card payment
// code: select (with embedded to-one / to-many relations and "a:b"
// aliases), insert, update, upsert (ignoreDuplicates), delete, the
// eq / neq / is / in / gt filters, order, limit, single / maybeSingle.
//
//   const db = new FakeDb({ uniques: { stage_payments: [["stripe_session_id"]] } });
//   db.rows("stages").push({ id: "...", ... });
//   const client = db.client();        // pass where a SupabaseClient goes
//   db.failNext("stage_payments", "select", "boom");  // one read fails
//
// Made-up data only. Nothing here talks to a network.

import { randomUUID } from "node:crypto";

const singular = (t) => (t.endsWith("ies") ? `${t.slice(0, -3)}y` : t.replace(/s$/, ""));

/** Split a select list at top-level commas. */
function splitTop(s) {
  const out = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function sameValue(a, b) {
  if (a === null || a === undefined || b === null || b === undefined) return false;
  if (typeof a === "boolean" || typeof b === "boolean") return String(a) === String(b);
  const na = Number(a);
  const nb = Number(b);
  if (a !== "" && b !== "" && Number.isFinite(na) && Number.isFinite(nb)) return na === nb;
  return String(a) === String(b);
}

export class FakeDb {
  constructor({ uniques = {}, foreignKeys = {}, defaults = {}, afterWrite = null } = {}) {
    this.tables = new Map();
    this.uniques = uniques; // table -> [[col, ...], ...]
    this.foreignKeys = foreignKeys; // table -> { col: otherTable }
    this.defaults = defaults; // table -> () => partial row
    this.afterWrite = afterWrite; // (db, table, op, rows) => void (triggers)
    this.failures = []; // { table, op, message, code }
    this.log = []; // { table, op }
  }

  rows(table) {
    if (!this.tables.has(table)) this.tables.set(table, []);
    return this.tables.get(table);
  }

  /** Make the next `op` ("select" | "insert" | "update" | "upsert" | "delete") on `table` fail. */
  failNext(table, op, message = "simulated failure", code = "XX000") {
    this.failures.push({ table, op, message, code });
  }

  takeFailure(table, op) {
    const i = this.failures.findIndex((f) => f.table === table && f.op === op);
    if (i < 0) return null;
    const [f] = this.failures.splice(i, 1);
    return { message: f.message, code: f.code };
  }

  /** A deep copy of a row (so callers can't edit the table by accident). */
  static copy(v) {
    return v === undefined ? v : JSON.parse(JSON.stringify(v));
  }

  project(table, row, select) {
    const sel = (select ?? "*").replace(/\s+/g, " ").trim() || "*";
    const out = {};
    for (const part of splitTop(sel)) {
      const rel = /^(?:([A-Za-z_][\w]*):)?([A-Za-z_][\w]*)(?:!\w+)?\((.*)\)$/s.exec(part);
      if (rel) {
        const [, alias, other, inner] = rel;
        const key = alias ?? other;
        const fk = `${singular(other)}_id`;
        if (fk in row) {
          const target = this.rows(other).find((r) => sameValue(r.id, row[fk]));
          out[key] = target ? this.project(other, target, inner) : null;
        } else {
          const back = `${singular(table)}_id`;
          out[key] = this.rows(other)
            .filter((r) => sameValue(r[back], row.id))
            .map((r) => this.project(other, r, inner));
        }
        continue;
      }
      if (part === "*") {
        Object.assign(out, FakeDb.copy(row));
        continue;
      }
      const alias = /^([A-Za-z_]\w*):([A-Za-z_]\w*)$/.exec(part);
      if (alias) out[alias[1]] = FakeDb.copy(row[alias[2]] ?? null);
      else out[part] = FakeDb.copy(row[part] ?? null);
    }
    return out;
  }

  matches(row, filters) {
    return filters.every(({ op, col, val }) => {
      const v = row[col];
      switch (op) {
        case "eq":
          return sameValue(v, val);
        case "neq":
          return v !== null && v !== undefined && !sameValue(v, val);
        case "is":
          return val === null ? v === null || v === undefined : String(v) === String(val);
        case "notis":
          return val === null ? v !== null && v !== undefined : String(v) !== String(val);
        case "in":
          return val.some((x) => sameValue(v, x));
        case "gt":
          return v !== null && v !== undefined && Number(v) > Number(val);
        default:
          throw new Error(`fake db: unknown filter ${op}`);
      }
    });
  }

  conflict(table, row, except) {
    for (const cols of this.uniques[table] ?? []) {
      if (cols.some((c) => row[c] === null || row[c] === undefined)) continue;
      const hit = this.rows(table).find(
        (r) => r !== except && cols.every((c) => sameValue(r[c], row[c])),
      );
      if (hit) return hit;
    }
    return null;
  }

  missingParent(table, row) {
    for (const [col, other] of Object.entries(this.foreignKeys[table] ?? {})) {
      if (row[col] === null || row[col] === undefined) continue;
      if (!this.rows(other).some((r) => sameValue(r.id, row[col]))) return true;
    }
    return false;
  }

  withDefaults(table, row) {
    return {
      id: randomUUID(),
      created_at: new Date().toISOString(),
      ...(this.defaults[table]?.() ?? {}),
      ...FakeDb.copy(row),
    };
  }

  /** Run one query description. Returns { data, error }. */
  run(q) {
    this.log.push({ table: q.table, op: q.op });
    const fail = this.takeFailure(q.table, q.op);
    if (fail) return { data: null, error: fail };
    const table = this.rows(q.table);
    const ret = (rows) => rows.map((r) => this.project(q.table, r, q.returning ?? "*"));

    if (q.op === "select") {
      let rows = table.filter((r) => this.matches(r, q.filters));
      for (const o of [...q.orders].reverse()) {
        rows = [...rows].sort((a, b) => {
          const x = a[o.col];
          const y = b[o.col];
          if (x === y) return 0;
          if (x === null || x === undefined) return 1;
          if (y === null || y === undefined) return -1;
          const c = String(x).localeCompare(String(y));
          return o.ascending ? c : -c;
        });
      }
      if (q.limit !== null) rows = rows.slice(0, q.limit);
      return { data: rows.map((r) => this.project(q.table, r, q.select)), error: null };
    }

    if (q.op === "insert" || q.op === "upsert") {
      const input = Array.isArray(q.payload) ? q.payload : [q.payload];
      const written = [];
      for (const raw of input) {
        const row = this.withDefaults(q.table, raw);
        const clash = this.conflict(q.table, row, null);
        if (clash) {
          if (q.op === "upsert" && q.ignoreDuplicates) continue;
          if (q.op === "upsert") {
            Object.assign(clash, FakeDb.copy(raw));
            written.push(clash);
            continue;
          }
          return {
            data: null,
            error: { code: "23505", message: `duplicate key value violates unique constraint on ${q.table}` },
          };
        }
        if (this.missingParent(q.table, row)) {
          return {
            data: null,
            error: { code: "23503", message: `insert on ${q.table} violates foreign key constraint` },
          };
        }
        table.push(row);
        written.push(row);
      }
      this.afterWrite?.(this, q.table, "insert", written);
      return { data: q.returning !== null ? ret(written) : null, error: null };
    }

    if (q.op === "update") {
      const hit = table.filter((r) => this.matches(r, q.filters));
      for (const r of hit) {
        const next = { ...r, ...FakeDb.copy(q.payload) };
        if (this.conflict(q.table, next, r)) {
          return { data: null, error: { code: "23505", message: "duplicate key value" } };
        }
      }
      for (const r of hit) Object.assign(r, FakeDb.copy(q.payload));
      this.afterWrite?.(this, q.table, "update", hit);
      return { data: q.returning !== null ? ret(hit) : null, error: null };
    }

    if (q.op === "delete") {
      const hit = table.filter((r) => this.matches(r, q.filters));
      this.tables.set(
        q.table,
        table.filter((r) => !hit.includes(r)),
      );
      this.afterWrite?.(this, q.table, "delete", hit);
      return { data: q.returning !== null ? ret(hit) : null, error: null };
    }
    throw new Error(`fake db: unknown op ${q.op}`);
  }

  /** A SupabaseClient look-alike over this database. */
  client() {
    return {
      from: (table) => new Query(this, table),
    };
  }
}

class Query {
  constructor(db, table) {
    this.db = db;
    this.q = {
      table,
      op: "select",
      select: "*",
      filters: [],
      orders: [],
      limit: null,
      payload: null,
      returning: null,
      ignoreDuplicates: false,
      single: null, // "single" | "maybe"
    };
  }
  select(cols = "*") {
    if (this.q.op === "select") this.q.select = cols;
    else this.q.returning = cols;
    return this;
  }
  insert(payload) {
    Object.assign(this.q, { op: "insert", payload });
    return this;
  }
  upsert(payload, opts = {}) {
    Object.assign(this.q, { op: "upsert", payload, ignoreDuplicates: !!opts.ignoreDuplicates });
    return this;
  }
  update(payload) {
    Object.assign(this.q, { op: "update", payload });
    return this;
  }
  delete() {
    this.q.op = "delete";
    return this;
  }
  eq(col, val) {
    this.q.filters.push({ op: "eq", col, val });
    return this;
  }
  neq(col, val) {
    this.q.filters.push({ op: "neq", col, val });
    return this;
  }
  is(col, val) {
    this.q.filters.push({ op: "is", col, val });
    return this;
  }
  not(col, op, val) {
    if (op !== "is") throw new Error("fake db: only not(col, 'is', …)");
    this.q.filters.push({ op: "notis", col, val });
    return this;
  }
  in(col, vals) {
    this.q.filters.push({ op: "in", col, val: vals });
    return this;
  }
  gt(col, val) {
    this.q.filters.push({ op: "gt", col, val });
    return this;
  }
  order(col, { ascending = true } = {}) {
    this.q.orders.push({ col, ascending });
    return this;
  }
  limit(n) {
    this.q.limit = n;
    return this;
  }
  single() {
    this.q.single = "single";
    return this;
  }
  maybeSingle() {
    this.q.single = "maybe";
    return this;
  }
  exec() {
    const r = this.db.run(this.q);
    if (r.error || !this.q.single) return r;
    const rows = r.data ?? [];
    if (rows.length === 1) return { data: rows[0], error: null };
    if (rows.length === 0 && this.q.single === "maybe") return { data: null, error: null };
    return {
      data: null,
      error: { code: "PGRST116", message: "JSON object requested, multiple (or no) rows returned" },
    };
  }
  then(onOk, onErr) {
    // Asynchronous like the real thing, so racing calls interleave.
    return new Promise((resolve) => setImmediate(() => resolve(this.exec()))).then(onOk, onErr);
  }
}

/**
 * The card payment tables as migration 081 and the schema set them up:
 * unique session ids, the pay tokens, and the two "paid" triggers
 * (stage_payments covering a stage's amount stamps stages.paid_at;
 * invoice_payments covering a custom invoice's total makes it paid).
 */
export function cardPaymentsDb() {
  return new FakeDb({
    uniques: {
      stages: [["id"], ["pay_token"]],
      stage_extensions: [["id"], ["pay_token"]],
      stage_fees: [["id"], ["pay_token"]],
      invoices: [["id"], ["pay_token"]],
      stage_payments: [["id"], ["stripe_session_id"]],
      invoice_payments: [["id"], ["stripe_session_id"]],
      card_checkouts: [["kind", "item_id"]],
      card_payments: [["stripe_session_id"]],
    },
    foreignKeys: {
      stage_payments: { stage_id: "stages" },
      invoice_payments: { invoice_id: "invoices" },
      stage_extensions: { stage_id: "stages" },
      stage_fees: { stage_id: "stages" },
    },
    defaults: {
      stages: () => ({ pay_token: randomUUID() }),
      stage_extensions: () => ({ pay_token: randomUUID() }),
      stage_fees: () => ({ pay_token: randomUUID() }),
      invoices: () => ({ pay_token: randomUUID() }),
    },
    afterWrite(db, table, op, rows) {
      if (table === "stage_payments") {
        for (const sid of new Set(rows.map((r) => r.stage_id))) {
          const stage = db.rows("stages").find((s) => s.id === sid);
          if (!stage) continue;
          const paid = db
            .rows("stage_payments")
            .filter((p) => p.stage_id === sid)
            .reduce((s, p) => s + Math.round(Number(p.amount) * 100), 0);
          const total = Math.round(Number(stage.amount ?? 0) * 100);
          if (total > 0 && paid >= total) stage.paid_at = stage.paid_at ?? new Date().toISOString();
          else if (op === "delete") stage.paid_at = null;
        }
      }
      if (table === "invoice_payments") {
        for (const iid of new Set(rows.map((r) => r.invoice_id))) {
          const inv = db.rows("invoices").find((i) => i.id === iid);
          if (!inv || inv.status === "void") continue;
          const paid = db
            .rows("invoice_payments")
            .filter((p) => p.invoice_id === iid)
            .reduce((s, p) => s + Math.round(Number(p.amount) * 100), 0);
          const total = Math.round(Number(inv.total ?? 0) * 100);
          if (total > 0 && paid >= total) {
            inv.status = "paid";
            inv.paid_at = inv.paid_at ?? new Date().toISOString();
          } else if (inv.status === "paid") {
            inv.status = inv.sent_at ? "sent" : "draft";
            inv.paid_at = null;
          }
        }
      }
    },
  });
}
