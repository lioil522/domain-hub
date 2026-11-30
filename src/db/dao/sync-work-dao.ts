import { ConflictError, ValidationError, NotFoundError } from "../../errors";
import { canonicalJson } from "../../../shared/restore-wire";
import { bindingFence, bindingSetFence, credentialFingerprint, type AccountClientRow } from "../account-binding";
import type { UpstreamSubdomain } from "../types";
import { stagedDomainWrites } from "./domain-dao";
import { SYNC_CLEANUP_KEY } from "./maintenance-hints";

export const SYNC_LEASE_MS = 90000;
export const SYNC_MAX_FAILURES = 5;
export interface SyncCursor {
  phase: string; page?: number; total?: number; expectedTotal?: number;
  rows?: UpstreamSubdomain[]; offset?: number; checked?: number;
}
export interface SyncWork {
  id: string; action_id: string; account_id: number; alias: string; fingerprint: string;
  renew: number; scheduled: number; status: string; cursor: string; failures: number;
  lease_token: string | null; lease_until: number; not_before: number; deadline_at: number; error: string | null;
}
export type SyncWorkOptions = { label: string; accountIds: number[]; renew?: boolean; scheduled?: boolean };
export interface SyncFence { sql: string; bindings: unknown[] }
export interface SyncCheckpoint {
  guard: SyncFence;
  statement(db: D1Database, guard?: SyncFence): D1PreparedStatement;
  committed(): void;
}

/** SQL-only work queue: no serialized callback, credential or session token. */
export class SyncWorkQueue {
  private readonly accountFences = new WeakMap<SyncWork, SyncFence>();
  constructor(private readonly db: D1Database, private readonly now = Date.now) {}
  statement(sql: string, bindings: unknown[] = []) { return this.db.prepare(sql).bind(...bindings); }
  async nextWake() {
    return this.db.prepare("SELECT MIN(not_before) AS due FROM sync_work WHERE status='queued'").first<{ due: number | null }>();
  }

  async enqueue(options: SyncWorkOptions): Promise<string> {
    const ids = [...new Set(options.accountIds)].sort((a, b) => a - b);
    if (!ids.length || ids.length > 500 || ids.some(id => !Number.isSafeInteger(id) || id <= 0)) throw new ValidationError("同步任务需要 1–500 个有效账号 ID");
    const accounts = await this.db.prepare("SELECT id,alias,provider,api_key,api_secret FROM accounts WHERE id IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(ids)).all<{ id: number; alias: string; provider: string; api_key: string; api_secret: string }>();
    if (accounts.results.length !== ids.length) throw new NotFoundError("部分账号已删除，未创建同步任务");
    const current = bindingSetFence(accounts.results);
    const fingerprints = await Promise.all(accounts.results.map(async account => ({ id: account.id, fingerprint: await credentialFingerprint(account) })));
    await this.db.prepare(`UPDATE sync_work SET status='cancelled',lease_token=NULL,lease_until=0,error='账号凭据改变，旧同步已取消',updated_at=?
      WHERE status IN ('queued','running','paused') AND account_id IN(SELECT json_extract(value,'$.id') FROM json_each(?))
      AND fingerprint<>(SELECT json_extract(value,'$.fingerprint') FROM json_each(?) WHERE json_extract(value,'$.id')=sync_work.account_id)
      AND ${current.sql}`).bind(this.now(), JSON.stringify(fingerprints), JSON.stringify(fingerprints), current.binding).run();
    await this.refreshActions();
    const active = await this.db.prepare(`SELECT action_id,renew,scheduled FROM sync_work WHERE account_id IN (SELECT value FROM json_each(?))
      AND status IN ('queued','running','paused') AND ${current.sql}`).bind(JSON.stringify(ids), current.binding).all<{ action_id: string; renew: number; scheduled: number }>();
    if (active.results.length) {
      const actions = [...new Set(active.results.map(row => row.action_id))];
      if (actions.length === 1) {
        const existing = await this.db.prepare(`SELECT account_id,fingerprint,status FROM sync_work WHERE action_id=? AND ${current.sql} ORDER BY account_id`)
          .bind(actions[0], current.binding).all<{ account_id: number; fingerprint: string; status: string }>();
        if (canonicalJson(existing.results.map(row => row.account_id)) === canonicalJson(ids) &&
            existing.results.every(row => row.status !== "cancelled" && fingerprints.find(f => f.id === row.account_id)?.fingerprint === row.fingerprint) &&
            active.results.every(row => row.renew === (options.renew ? 1 : 0) && row.scheduled === (options.scheduled ? 1 : 0))) return actions[0];
      }
      throw new ConflictError("部分账号已有排队、运行或暂停任务，请在操作中心继续或取消原任务", "sync_in_progress");
    }
    const actionId = crypto.randomUUID(), now = this.now();
    const jobs = accounts.results.map((account, i) => ({
      id: crypto.randomUUID(), account_id: account.id, alias: account.alias, fingerprint: fingerprints[i].fingerprint,
    }));
    try {
      const [created] = await this.db.batch([
        this.db.prepare(`INSERT INTO actions(id,type,status,progress,started_at,metadata) SELECT ?,'sync','queued',0,?,? WHERE ${current.sql}`)
          .bind(actionId, new Date(now).toISOString(), JSON.stringify({ label: options.label, accountIds: ids,
            renew: options.renew === true, scheduled: options.scheduled === true, durable: true }), current.binding),
        this.db.prepare(`INSERT INTO sync_work(id,action_id,account_id,alias,fingerprint,renew,scheduled,status,cursor,deadline_at,created_at,updated_at)
          SELECT json_extract(value,'$.id'),?,json_extract(value,'$.account_id'),json_extract(value,'$.alias'),
            json_extract(value,'$.fingerprint'),?,?,'queued','{"phase":"start"}',?,?,? FROM json_each(?) WHERE EXISTS(SELECT 1 FROM actions WHERE id=?)`)
          .bind(actionId, options.renew ? 1 : 0, options.scheduled ? 1 : 0, now + 86400000, now, now, JSON.stringify(jobs), actionId),
      ]);
      if (!created.meta.changes) throw new ConflictError("账号绑定已改变，请重新同步", "sync_credentials_changed");
    } catch (error) {
      if (error instanceof Error && /UNIQUE constraint/i.test(error.message)) throw new ConflictError("账号同步创建竞争，请查看已有任务", "sync_in_progress");
      throw error;
    }
    return actionId;
  }

  async recover(): Promise<void> {
    const now = this.now();
    await this.db.batch([
      this.db.prepare(`UPDATE sync_work SET status=CASE WHEN failures+1>=? THEN 'failed' ELSE 'queued' END,
        failures=failures+1,lease_token=NULL,lease_until=0,not_before=?,updated_at=?,error='执行租约过期，已从最后提交检查点回收'
        WHERE status='running' AND lease_until<=?`).bind(SYNC_MAX_FAILURES, now, now, now),
      this.db.prepare(`UPDATE sync_work SET status='failed',lease_token=NULL,lease_until=0,updated_at=?,error='任务超过 24 小时执行期限，请检查上游并重试'
        WHERE status IN ('queued','running','paused') AND deadline_at<=?`).bind(now, now),
      this.db.prepare(`UPDATE actions SET status='failed',finished_at=?,error='旧同步任务没有持久执行器且已失联；请重试或在对应页面重新同步'
        WHERE type='sync' AND status IN ('queued','running')
        AND NOT EXISTS(SELECT 1 FROM sync_work WHERE action_id=actions.id)
        AND COALESCE(julianday(updated_at),julianday(started_at),0)<julianday(?)-15.0/1440`)
        .bind(new Date(now).toISOString(), new Date(now).toISOString()),
    ]);
    const cleanup = await this.db.prepare(`INSERT INTO cache(key,value,expires_at) VALUES('${SYNC_CLEANUP_KEY}','1',?)
      ON CONFLICT(key) DO UPDATE SET expires_at=excluded.expires_at WHERE cache.expires_at<=? RETURNING key`)
      .bind(Math.floor(now / 1000) + 3600, Math.floor(now / 1000)).first();
    const cutoff = now - 86400000;
    if (cleanup && await this.db.prepare("SELECT 1 FROM sync_work WHERE status IN ('completed','failed','cancelled') AND updated_at<? LIMIT 1").bind(cutoff).first()) {
      await this.db.batch([
        this.db.prepare(`DELETE FROM sync_rows WHERE job_id IN(SELECT id FROM sync_work WHERE status IN ('completed','failed','cancelled') AND updated_at<?)`).bind(cutoff),
        this.db.prepare(`DELETE FROM sync_candidates WHERE job_id IN(SELECT id FROM sync_work WHERE status IN ('completed','failed','cancelled') AND updated_at<?)`).bind(cutoff),
        this.db.prepare(`UPDATE sync_work SET cursor=json_remove(cursor,'$.rows')
          WHERE status IN ('completed','failed','cancelled') AND updated_at<?
          AND CASE WHEN json_valid(cursor) THEN json_type(cursor,'$.rows') END IS NOT NULL`).bind(cutoff),
      ]);
    }
    await this.refreshActions();
  }

  async claim(): Promise<SyncWork | null> {
    const now = this.now(), token = crypto.randomUUID();
    return this.db.prepare(`UPDATE sync_work SET status='running',lease_token=?,lease_until=?,updated_at=?
      WHERE id=(SELECT w.id FROM sync_work w JOIN actions a ON a.id=w.action_id
        WHERE w.status='queued' AND w.not_before<=? AND w.deadline_at>? AND a.status IN ('queued','running')
        ORDER BY w.updated_at,w.id LIMIT 1) AND status='queued' RETURNING *`)
      .bind(token, now + SYNC_LEASE_MS, now, now, now).first<SyncWork>();
  }
  async bindAccount(work: SyncWork, row: AccountClientRow) {
    if (row.id !== work.account_id || await credentialFingerprint(row) !== work.fingerprint) {
      throw new ValidationError("账号凭据已改变，请重试以重新建立同步快照");
    }
    this.accountFences.set(work, bindingFence(row.id, row));
  }
  private guard(work: SyncWork, at: number): SyncFence {
    const account = this.accountFences.get(work);
    return { sql: `EXISTS(SELECT 1 FROM sync_work WHERE id=? AND status='running' AND lease_token=? AND lease_until>?)
      ${account ? ` AND ${account.sql}` : ""}`, bindings: [work.id, work.lease_token, at, ...(account?.bindings ?? [])] };
  }
  // Create only after upstream I/O and any async preparation. Every write in
  // this batch checks the live token against the SAME admission timestamp.
  planCheckpoint(work: SyncWork, cursor: SyncCursor): SyncCheckpoint {
    const serialized = JSON.stringify(cursor), at = this.now(), guard = this.guard(work, at);
    return {
      guard,
      statement: (db, fence = guard) => db.prepare(`UPDATE sync_work SET cursor=?,updated_at=?,failures=0 WHERE id=? AND ${fence.sql}`)
        .bind(serialized, at, work.id, ...fence.bindings),
      committed() { work.cursor = serialized; work.failures = 0; },
    };
  }
  async checkpoint(work: SyncWork, cursor: SyncCursor, writes?: (guard: SyncFence) => D1PreparedStatement[], required?: SyncFence) {
    const plan = this.planCheckpoint(work, cursor);
    const guard = required ? { sql: `(${plan.guard.sql}) AND (${required.sql})`, bindings: [...plan.guard.bindings,...required.bindings] } : plan.guard;
    const results = await this.db.batch([...(writes?.(guard) ?? []), plan.statement(this.db,guard)]);
    if (results.at(-1)?.meta.changes !== 1) throw new ConflictError("同步租约已失效，未推进检查点", "sync_lease_expired");
    plan.committed();
  }
  async begin(work: SyncWork, phase: string) {
    await this.checkpoint(work, { phase, page: 1, total: 0 }, guard => [
      this.db.prepare(`DELETE FROM sync_rows WHERE job_id=? AND ${guard.sql}`).bind(work.id, ...guard.bindings),
      this.db.prepare(`DELETE FROM sync_candidates WHERE job_id=? AND ${guard.sql}`).bind(work.id, ...guard.bindings),
      this.db.prepare(`INSERT INTO sync_candidates(job_id,domain_id) SELECT ?,id FROM domains_cache WHERE account_id=? AND ${guard.sql}`)
        .bind(work.id, work.account_id, ...guard.bindings),
    ]);
  }
  async stage(work: SyncWork, rows: UpstreamSubdomain[], cursor: SyncCursor, enriched: boolean) {
    if ((cursor.total || 0) > 10000) throw new ValidationError("单账号同步超过 10,000 行预算，未执行差集删除");
    await this.checkpoint(work, cursor, guard => [
      this.db.prepare(`INSERT INTO sync_rows(job_id,domain_id,payload,enriched)
        SELECT ?,json_extract(value,'$.id'),value,? FROM json_each(?) WHERE ${guard.sql}`)
        .bind(work.id, enriched ? 1 : 0, JSON.stringify(rows), ...guard.bindings),
    ]);
  }
  async pendingRecords(work: SyncWork) {
    return (await this.db.prepare("SELECT domain_id,payload,dns_attempts FROM sync_rows WHERE job_id=? AND enriched=0 ORDER BY domain_id LIMIT 4")
      .bind(work.id).all<{ domain_id: number; payload: string; dns_attempts: number }>()).results;
  }
  async ownsRenewalAttempt(work: SyncWork, domain: UpstreamSubdomain) {
    const fence = this.guard(work, this.now());
    return !!await this.db.prepare(`SELECT 1 FROM sync_renew_journal
      WHERE account_id=? AND domain_id=? AND full_domain=? AND original_expiry=? AND status='attempting'
        AND request_token=? AND ${fence.sql} AND EXISTS(SELECT 1 FROM domains_cache WHERE account_id=? AND id=? AND full_domain=? AND expires_at=?)`)
      .bind(work.account_id, domain.id, domain.full_domain, domain.expires_at || "", work.lease_token, ...fence.bindings,
        work.account_id, domain.id, domain.full_domain, domain.expires_at || "").first();
  }
  async writeDomains(work: SyncWork, next: SyncCursor) {
    await this.checkpoint(work, next, guard => [
      ...stagedDomainWrites(this.db, work.account_id, work.id, guard),
      this.db.prepare(`DELETE FROM domains_cache WHERE account_id=? AND id IN (SELECT domain_id FROM sync_candidates WHERE job_id=?)
        AND id NOT IN(SELECT domain_id FROM sync_rows WHERE job_id=?) AND ${guard.sql}`)
        .bind(work.account_id, work.id, work.id, ...guard.bindings),
    ]);
  }
  async finish(work: SyncWork, status: "queued" | "completed" | "failed", error: string | null = null, delayMs = 1200, failure = false) {
    const now = this.now(), guard = this.guard(work, now);
    const failures = work.failures + (failure ? 1 : 0);
    if (failure && failures >= SYNC_MAX_FAILURES) status = "failed";
    const result = await this.db.prepare(`UPDATE sync_work SET status=?,failures=?,error=?,lease_token=NULL,lease_until=0,not_before=?,updated_at=?
      WHERE id=? AND ${guard.sql}`).bind(status, failures, error, now + delayMs, now, work.id, ...guard.bindings).run();
    const binding = this.accountFences.get(work);
    if (!result.meta.changes && binding) {
      // Also close work invalidated by a business restore, without waiting for lease recovery.
      await this.db.prepare(`UPDATE sync_work SET status='cancelled',error='账号绑定已改变',lease_token=NULL,lease_until=0,updated_at=?
        WHERE id=? AND status='running' AND lease_token=? AND lease_until>? AND NOT ${binding.sql}`)
        .bind(now, work.id, work.lease_token, now, ...binding.bindings).run();
    }
    await this.refreshActions();
  }
  async refreshActions() {
    await this.actionRefresh().run();
  }
  actionRefresh(scope?: SyncFence) {
    return this.db.prepare(`UPDATE actions SET
      status=CASE
        WHEN EXISTS(SELECT 1 FROM sync_work WHERE action_id=actions.id AND status='running') THEN 'running'
        WHEN EXISTS(SELECT 1 FROM sync_work WHERE action_id=actions.id AND status='queued') THEN 'queued'
        WHEN EXISTS(SELECT 1 FROM sync_work WHERE action_id=actions.id AND status='paused') THEN 'paused'
        WHEN EXISTS(SELECT 1 FROM sync_work WHERE action_id=actions.id AND status='failed') THEN 'failed'
        WHEN EXISTS(SELECT 1 FROM sync_work WHERE action_id=actions.id AND status='cancelled') THEN 'cancelled'
        ELSE 'completed' END,
      progress=COALESCE((SELECT 100*SUM(status='completed')/COUNT(*) FROM sync_work WHERE action_id=actions.id),0),
      error=CASE WHEN EXISTS(SELECT 1 FROM sync_work WHERE action_id=actions.id AND status='failed')
        THEN '部分账号同步失败，请查看逐账号结果并重试' ELSE NULL END,
      finished_at=CASE WHEN EXISTS(SELECT 1 FROM sync_work WHERE action_id=actions.id AND status IN ('queued','running','paused'))
        THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:%fZ','now') END,
      metadata=json_set(COALESCE(metadata,'{}'),'$.results',json(COALESCE((SELECT json_group_array(json_object(
        'accountId',account_id,'alias',alias,'status',status,'error',error,'phase',json_extract(cursor,'$.phase'),
        'nextPage',json_extract(cursor,'$.page'),'domainCount',json_extract(cursor,'$.total'),'retryAt',not_before
        ,'checked',json_extract(cursor,'$.checked')
        )) FROM sync_work WHERE action_id=actions.id),'[]'))),
      updated_at=CURRENT_TIMESTAMP
      WHERE type='sync' AND status IN ('queued','running','paused') AND EXISTS(SELECT 1 FROM sync_work WHERE action_id=actions.id)
      ${scope ? ` AND ${scope.sql}` : ""}`).bind(...(scope?.bindings ?? []));
  }
  async hasAction(id: string) {
    return !!await this.db.prepare("SELECT id FROM sync_work WHERE action_id=? LIMIT 1").bind(id).first();
  }
  async control(id: string, operation: "cancel" | "pause" | "retry") {
    if (!await this.hasAction(id)) throw new NotFoundError("任务没有持久同步工作项");
    const now = this.now();
    if (operation === "retry") {
      const rows = await this.db.prepare("SELECT status FROM sync_work WHERE action_id=?").bind(id).all<{ status: string }>();
      if (rows.results.every(row => row.status === "completed")) throw new ConflictError("任务已经完成，请发起新同步");
      const accounts = await this.db.prepare("SELECT id,provider,api_key,api_secret FROM accounts WHERE id IN (SELECT account_id FROM sync_work WHERE action_id=?)")
        .bind(id).all<{ id: number; provider: string; api_key: string; api_secret: string }>();
      const fingerprints = await Promise.all(accounts.results.map(async account => ({ id: account.id, fingerprint: await credentialFingerprint(account) })));
      if (accounts.results.length !== rows.results.length) throw new NotFoundError("重试账号已删除");
      const current = bindingSetFence(accounts.results), hashes = JSON.stringify(fingerprints);
      const retryable = `action_id=? AND status IN ('failed','cancelled','paused') AND ${current.sql}`;
      const hash = "(SELECT json_extract(value,'$.fingerprint') FROM json_each(?) WHERE json_extract(value,'$.id')=sync_work.account_id)";
      const reset = `(status IN ('failed','cancelled') OR fingerprint<>${hash})`;
      const resetJobs = `SELECT id FROM sync_work WHERE ${retryable} AND ${reset}`;
      try {
        const results = await this.db.batch([
          this.db.prepare(`DELETE FROM sync_rows WHERE job_id IN(${resetJobs})`).bind(id, current.binding, hashes),
          this.db.prepare(`DELETE FROM sync_candidates WHERE job_id IN(${resetJobs})`).bind(id, current.binding, hashes),
          this.db.prepare(`UPDATE sync_work SET cursor=CASE WHEN ${reset} THEN '{"phase":"start"}' ELSE cursor END,
            fingerprint=${hash},
            status='queued',failures=0,lease_token=NULL,lease_until=0,not_before=0,deadline_at=?,error=NULL,updated_at=?
            WHERE ${retryable}`).bind(hashes, hashes, now + 86400000, now, id, current.binding),
          this.db.prepare(`UPDATE actions SET status='queued',error=NULL,finished_at=NULL WHERE id=? AND status IN ('failed','cancelled','paused')
            AND ${current.sql} AND EXISTS(SELECT 1 FROM sync_work WHERE action_id=? AND status='queued')`).bind(id, current.binding, id),
        ]);
        if (!results[2].meta.changes) throw new ConflictError("没有可重试的工作或账号绑定已改变，请刷新任务");
      } catch (error) {
        if (error instanceof Error && /UNIQUE constraint/i.test(error.message)) throw new ConflictError("该账号已有另一同步任务，请先取消或完成它", "sync_in_progress");
        throw error;
      }
    } else {
      await this.db.batch([
        this.db.prepare(`UPDATE sync_work SET status=?,lease_token=NULL,lease_until=0,updated_at=?
          WHERE action_id=? AND status IN ('queued','running','paused')`).bind(operation === "cancel" ? "cancelled" : "paused", now, id),
        this.db.prepare("UPDATE actions SET status=?,finished_at=? WHERE id=? AND status IN ('queued','running','paused')")
          .bind(operation === "cancel" ? "cancelled" : "paused", operation === "cancel" ? new Date(now).toISOString() : null, id),
      ]);
    }
    await this.refreshActions();
  }
  async jobs(id: string) { return (await this.db.prepare("SELECT * FROM sync_work WHERE action_id=?").bind(id).all<SyncWork>()).results; }
}
