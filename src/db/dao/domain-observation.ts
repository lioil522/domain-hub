import { bindingFence, type AccountClientRow } from "../account-binding";
import { getBeijingNow } from "../time-utils";
import type { AccountProvider, DBDomain, UpstreamClient } from "../types";
import { AccountObservation, BindingChanged } from "./account-observation";
import { CACHE_POLICY } from "../../cache/policies";

type Patch = {
  caches?: { key: string; value: string; ttl?: number }[];
  invalidate?: string[];
  state?: { status?: string; has_dns: number; dns_provider: string };
  remove?: boolean;
};

/** One joined snapshot per interactive request, including for a batch of records.
 * Delay client construction so a cache hit does not require a decrypt or provider I/O. */
export class DomainObservation {
  readonly #db: D1Database;
  readonly #account: AccountClientRow;
  readonly #makeClient: (row: AccountClientRow) => Promise<UpstreamClient>;
  #client?: Promise<UpstreamClient>;
  #lost = false;
  readonly #guard: { sql: string; bindings: unknown[] };
  readonly domain: DBDomain;
  get provider() { return this.#account.provider as AccountProvider; }
  get alias() { return this.#account.alias; }
  get fence() { return this.#guard; }
  static async open(db: D1Database, id: number, makeClient: (row: AccountClientRow) => Promise<UpstreamClient>) {
    const row = await db.prepare(`SELECT d.*,a.alias account_alias,a.provider,a.api_key,a.api_secret
      FROM domains_cache d JOIN accounts a ON a.id=d.account_id WHERE d.id=?`).bind(id).first<DBDomain & AccountClientRow>();
    if (!row) return null;
    const { provider, api_key, api_secret, ...domain } = row;
    return new DomainObservation(db, domain, { id: domain.account_id, alias: domain.account_alias!, provider, api_key, api_secret }, makeClient);
  }
  private constructor(db: D1Database, domain: DBDomain, account: AccountClientRow, makeClient: (row: AccountClientRow) => Promise<UpstreamClient>) {
    this.#db = db; this.domain = domain; this.#account = account; this.#makeClient = makeClient;
    const a = bindingFence(account.id, account);
    this.#guard = { sql: `${a.sql} AND EXISTS(SELECT 1 FROM domains_cache WHERE id=? AND account_id=? AND full_domain=?
      AND remote_id IS ? AND provider_account_id IS ? AND (lower(status)='pendingdelete')=?)`,
      bindings: [...a.bindings, domain.id, account.id, domain.full_domain, domain.remote_id ?? null,
        domain.provider_account_id ?? null, domain.status.toLowerCase() === "pendingdelete" ? 1 : 0] };
  }
  async assertCurrent() {
    if (this.#lost || !await this.#db.prepare(`SELECT 1 WHERE ${this.fence.sql}`).bind(...this.fence.bindings).first()) {
      this.#lost = true; throw new BindingChanged();
    }
  }
  client() {
    return this.#client ??= this.#makeClient(this.#account).then(client => {
      client.beforeRequest = () => this.assertCurrent();
      return client;
    });
  }
  async quotaAccount() {
    const observation = new AccountObservation(this.#db, this.#account);
    await observation.assertCurrent();
    const client = await this.#makeClient(this.#account);
    client.beforeRequest = () => observation.assertCurrent();
    return { observation, client, alias: this.alias, provider: this.provider };
  }
  async cache(key: string) {
    const row = await this.#db.prepare(`SELECT (SELECT value FROM cache WHERE key=? AND expires_at>unixepoch()) value
      WHERE ${this.fence.sql}`).bind(key, ...this.fence.bindings).first<{ value: string | null }>();
    if (!row) throw new BindingChanged();
    return row.value;
  }
  /** Cache changes precede the final row update/delete, while its identity still exists. */
  async apply(patch: Patch) {
    if (this.#lost) throw new BindingChanged();
    const db = this.#db, { sql, bindings } = this.fence;
    const writes = [db.prepare(`SELECT 1 WHERE ${sql}`).bind(...bindings)];
    for (const key of patch.invalidate ?? []) writes.push(db.prepare(`DELETE FROM cache WHERE key=? AND ${sql}`).bind(key,...bindings));
    for (const c of patch.caches ?? []) writes.push(db.prepare(`INSERT INTO cache(key,value,expires_at) SELECT ?,?,unixepoch()+? WHERE ${sql}
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,expires_at=excluded.expires_at`).bind(c.key,c.value,c.ttl ?? CACHE_POLICY.durable,...bindings));
    if (patch.remove) writes.push(db.prepare(`DELETE FROM domains_cache WHERE id=? AND ${sql}`).bind(this.domain.id,...bindings));
    else if (patch.state) writes.push(db.prepare(`UPDATE domains_cache SET status=COALESCE(?,status),has_dns=?,dns_provider=?,updated_at=?
      WHERE id=? AND ${sql}`).bind(patch.state.status ?? null, patch.state.has_dns, patch.state.dns_provider, getBeijingNow(), this.domain.id,...bindings));
    if (!(await db.batch(writes))[0].results.length) throw new BindingChanged();
  }
  async dateOverride(fields: { registered_at: string; expires_at: string; source: string } | null) {
    const { sql, bindings } = this.fence, { account_id, full_domain } = this.domain;
    const write = fields ? this.#db.prepare(`INSERT INTO domain_date_overrides(account_id,full_domain,registered_at,expires_at,source,updated_at)
      SELECT ?,?,?,?,?,CURRENT_TIMESTAMP WHERE ${sql} ON CONFLICT(account_id,full_domain) DO UPDATE SET
      registered_at=excluded.registered_at,expires_at=excluded.expires_at,source=excluded.source,updated_at=excluded.updated_at`)
      .bind(account_id, full_domain, fields.registered_at || null, fields.expires_at || null, fields.source || null, ...bindings)
      : this.#db.prepare(`DELETE FROM domain_date_overrides WHERE account_id=? AND full_domain=? AND ${sql}`).bind(account_id, full_domain, ...bindings);
    if (!(await this.#db.batch([this.#db.prepare(`SELECT 1 WHERE ${sql}`).bind(...bindings), write]))[0].results.length) throw new BindingChanged();
  }
  async confirmRenewal(original: string, token: string | null, next: string) {
    const { account_id, id, full_domain, expires_at } = this.domain, { sql, bindings } = this.fence;
    const match = `account_id=? AND domain_id=? AND full_domain=? AND original_expiry=? AND request_token IS ?
      AND (status='attempting' OR (status='confirmed' AND new_expiry=?))`;
    const identity = [account_id, id, full_domain, original, token, next];
    const now = getBeijingNow();
    // Do not lower a newer inventory expiry or change the journal if the local
    // observation was replaced while the POST/verification GET was outstanding.
    const accepted = `${sql} AND EXISTS(SELECT 1 FROM domains_cache WHERE id=? AND expires_at IN (?,?))`;
    const values = [...bindings, id, expires_at, next];
    const results = await this.#db.batch([
      this.#db.prepare(`UPDATE domains_cache SET expires_at=?,last_renewed_at=?,updated_at=? WHERE id=? AND ${accepted}
        AND EXISTS(SELECT 1 FROM sync_renew_journal WHERE ${match})`).bind(next,now,now,id,...values,...identity),
      this.#db.prepare(`UPDATE sync_renew_journal SET status='confirmed',new_expiry=?,updated_at=? WHERE ${match} AND ${accepted}`)
        .bind(next,Date.now(),...identity,...values),
    ]);
    if (results.some(r => r.meta.changes !== 1)) throw new BindingChanged();
  }
}

/** Once the provider acknowledged a write, local failure cannot undo it. */
export async function afterAcknowledgement(write: () => Promise<unknown>) {
  try { await write(); return true; }
  catch (error) { if (!(error instanceof BindingChanged)) console.error("上游操作已确认，本地回填未完成"); return false; }
}
export const UNPUBLISHED = "上游已确认操作，本地记录未回填；请刷新核对，无需重新提交。";
