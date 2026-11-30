import { ConflictError } from "../../errors";
import { bindingFence, type AccountClientRow } from "../account-binding";
import type { UpstreamSubdomain } from "../types";
import { buildDomainUpsert, planAccountDomains } from "./domain-dao";

export class BindingChanged extends ConflictError {
  constructor() { super("账号绑定已改变，本次观察未提交", "sync_credentials_changed"); }
}

// One legacy sync/registration callback. The client and this writer are built
// from one read. No credential material is enumerable or stored on a job.
export class AccountObservation {
  readonly #db: D1Database;
  readonly #fence: ReturnType<typeof bindingFence>;
  readonly id: number;
  readonly #prefix = `sync_warm:${crypto.randomUUID()}:`;
  #warm: [string, string][] = [];
  #size = 0;
  #spilled = false;
  constructor(db: D1Database, account: AccountClientRow) {
    this.#db = db; this.id = account.id; this.#fence = bindingFence(account.id, account);
  }
  get fence() { return this.#fence; }
  async assertCurrent() {
    if (!await this.#db.prepare(`SELECT 1 WHERE ${this.fence.sql}`).bind(...this.fence.bindings).first()) throw new BindingChanged();
  }
  async commitCreated(row: UpstreamSubdomain) {
    const fence = { sql: `${this.fence.sql} AND NOT EXISTS(SELECT 1 FROM domains_cache WHERE id=?
      AND (account_id<>? OR full_domain<>? COLLATE NOCASE OR (remote_id IS NOT NULL AND remote_id IS NOT ?)))`,
      bindings: [...this.fence.bindings,row.id,this.id,row.full_domain,row.remote_id ?? null] };
    const result = await buildDomainUpsert(this.#db, this.id, row, fence).run();
    if (!result.meta.changes) throw new BindingChanged();
  }
  // Avoid holding an account's entire DNS response history in Worker memory.
  // Overflow is private to this invocation and never matches DNS cache reads.
  async warm(key: string, value: string) {
    const size = 32 + 3 * (key.length + value.length);
    if (this.#size + size <= 256 * 1024) {
      this.#warm.push([key, value]); this.#size += size; return;
    }
    this.#spilled = true;
    const result = await this.#db.prepare(`INSERT INTO cache(key,value,expires_at)
      SELECT ?,?,? WHERE ${this.fence.sql} ON CONFLICT(key) DO UPDATE SET value=excluded.value,expires_at=excluded.expires_at`)
      .bind(this.#prefix + key, value, Math.floor(Date.now() / 1000) + 86400, ...this.fence.bindings).run();
    if (result.meta.changes !== 1) throw new BindingChanged();
  }
  async commit(rows: UpstreamSubdomain[], mode: "snapshot" | "upsert" = "snapshot") {
    const db = this.#db, fence = this.fence, expiry = Math.floor(Date.now() / 1000) + 366 * 86400;
    const writes = mode === "snapshot" ? await planAccountDomains(db, this.id, rows, fence)
      : rows.map(row => buildDomainUpsert(db, this.id, row, fence));
    if (this.#warm.length) writes.push(db.prepare(`INSERT INTO cache(key,value,expires_at)
      SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]'),? FROM json_each(?) WHERE ${fence.sql}
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,expires_at=excluded.expires_at`)
      .bind(expiry, JSON.stringify(this.#warm), ...fence.bindings));
    if (this.#spilled) {
      const range = [this.#prefix, this.#prefix.slice(0, -1) + ";"];
      writes.push(db.prepare(`INSERT INTO cache(key,value,expires_at) SELECT substr(key,?),value,? FROM cache
        WHERE key>=? AND key<? AND ${fence.sql} ON CONFLICT(key) DO UPDATE SET value=excluded.value,expires_at=excluded.expires_at`)
        .bind(this.#prefix.length + 1, expiry, ...range, ...fence.bindings),
      db.prepare("DELETE FROM cache WHERE key>=? AND key<?").bind(...range));
    }
    // An authoritative empty list (or an already-empty DB) must also report
    // loss of its binding, irrespective of affected row counts.
    writes.push(db.prepare(`SELECT 1 WHERE ${fence.sql}`).bind(...fence.bindings));
    const results = await db.batch(writes);
    if (!results.at(-1)?.results.length) throw new BindingChanged();
    this.#warm = []; this.#size = 0; this.#spilled = false;
  }
}
