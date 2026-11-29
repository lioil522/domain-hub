/**
 * 域名缓存表数据访问（domains_cache 表的 CRUD + 同步）
 */

import { getBeijingNow } from "../time-utils";
import type { DBDomain, UpstreamSubdomain, AccountProvider } from "../types";
import { THREE_STATE_STATUSES, nonDnsheProviderSqlList } from "../types";

/**
 * 跨账号列出域名（包含所属账户别名），支持搜索与状态过滤
 */
export async function getDomains(
  db: D1Database,
  search = "",
  status = "",
  accountId?: number,
  provider?: AccountProvider
): Promise<DBDomain[]> {
  let query = `
    SELECT d.*, a.alias as account_alias, a.provider as account_provider
    FROM domains_cache d
    LEFT JOIN accounts a ON d.account_id = a.id
    WHERE 1=1
  `;
  const binds: (string | number)[] = [];

  if (search) {
    query += " AND (d.subdomain LIKE ? OR d.rootdomain LIKE ? OR d.full_domain LIKE ?)";
    const searchPattern = `%${search}%`;
    binds.push(searchPattern, searchPattern, searchPattern);
  }

  if (status) {
    query += " AND d.status = ?";
    binds.push(status);
  }

  if (accountId) {
    query += " AND d.account_id = ?";
    binds.push(accountId);
  }

  if (provider === "cloudflare") {
    query += " AND a.provider = 'cloudflare'";
  } else if (provider === "digitalplat") {
    query += " AND a.provider = 'digitalplat'";
  } else if (
    provider === "dnspod" ||
    provider === "alidns" ||
    provider === "huaweicloud" ||
    provider === "vercel"
  ) {
    query += " AND a.provider = ?";
    binds.push(provider);
  } else if (provider === "dnshe") {
    query += ` AND IFNULL(a.provider, 'dnshe') NOT IN (${nonDnsheProviderSqlList()})`;
  } else {
    query += ` AND IFNULL(a.provider, 'dnshe') NOT IN (${nonDnsheProviderSqlList()})`;
  }

  query += " ORDER BY d.expires_at ASC";

  const { results } = await db.prepare(query).bind(...binds).all<DBDomain & { account_provider?: string }>();
  return results || [];
}

/**
 * 按主键查询单条域名记录
 */
export async function getDomainById(db: D1Database, id: number): Promise<DBDomain | null> {
  const result = await db.prepare(`
    SELECT d.*, a.alias as account_alias
    FROM domains_cache d
    LEFT JOIN accounts a ON d.account_id = a.id
    WHERE d.id = ?
  `).bind(id).first<DBDomain>();
  return result || null;
}

/**
 * 构造单条域名的 UPSERT 语句
 *
 * NOTE: 只有当调用方带上 dns_state_known 时，才允许覆盖已有行的 status / has_dns / dns_provider。
 */
export function buildDomainUpsert(
  db: D1Database,
  accountId: number,
  sub: UpstreamSubdomain,
  guard?: { sql: string; bindings: unknown[] },
): D1PreparedStatement {
  let hasDnsVal = 1;
  if (sub.dns_state_known) {
    hasDnsVal = sub.has_dns ? 1 : 0;
  } else if (sub.disable_ns_management) {
    hasDnsVal = 0;
  } else if (sub.ns1 || sub.ns2) {
    const ns1 = (sub.ns1 || "").toLowerCase();
    const ns2 = (sub.ns2 || "").toLowerCase();
    const isDefault = ns1.includes("dnshe.com") || ns2.includes("dnshe.com");
    hasDnsVal = isDefault ? 1 : 0;
  } else if (sub.has_dns !== undefined) {
    hasDnsVal = sub.has_dns ? 1 : 0;
  }
  const dnsProvider = sub.dns_provider ?? null;

  const providerAccountId =
    sub.provider_account_id === undefined || sub.provider_account_id === null
      ? null
      : String(sub.provider_account_id);

  const dnsStateAssignments = sub.dns_state_known
    ? `status = excluded.status,
          has_dns = excluded.has_dns,
          dns_provider = COALESCE(excluded.dns_provider, domains_cache.dns_provider),`
    : "";

  const statusVal = sub.dns_state_known || THREE_STATE_STATUSES.has(sub.status)
    ? sub.status
    : "未解析";

  return db.prepare(`
    INSERT INTO domains_cache (id, account_id, subdomain, rootdomain, full_domain, status, created_at, expires_at, has_dns, dns_provider, provider_account_id, remote_id, updated_at)
    ${guard ? `SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard.sql}` : "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"}
    ON CONFLICT(id) DO UPDATE SET
      account_id = excluded.account_id,
      provider_account_id = COALESCE(excluded.provider_account_id, domains_cache.provider_account_id),
      remote_id = COALESCE(excluded.remote_id, domains_cache.remote_id),
      ${dnsStateAssignments}
      created_at = COALESCE(NULLIF(excluded.created_at, ''), domains_cache.created_at),
      expires_at = excluded.expires_at,
      updated_at = excluded.updated_at
  `).bind(
    sub.id,
    accountId,
    sub.subdomain,
    sub.rootdomain,
    sub.full_domain,
    statusVal,
    sub.created_at || "",
    sub.expires_at || "",
    hasDnsVal,
    dnsProvider,
    providerAccountId,
    sub.remote_id || null,
    getBeijingNow(),
    ...(guard?.bindings || [])
  );
}

type JsonSource = { from: string; json: string; where: string; bindings: unknown[];
  known?: { sql: string; bindings: unknown[] } };
type WriteGuard = { sql: string; bindings: unknown[] };
// An operator's persistent triggers may observe the UPDATE column list or
// count same-second observations. In that case use the original wide update.
const hasDomainTrigger = "EXISTS(SELECT 1 FROM sqlite_master WHERE type='trigger' AND tbl_name='domains_cache' COLLATE NOCASE)";

/** One wide UPSERT for CF pages. Persisted snapshots additionally have a timestamp-only path. */
export function buildDomainJsonUpsert(
  db: D1Database, accountId: number, source: JsonSource, guard: WriteGuard,
): D1PreparedStatement {
  return jsonUpsert(db, accountId, source, guard);
}

function jsonUpsert(db: D1Database, accountId: number, source: JsonSource, guard: WriteGuard, observedAt?: string) {
  const field = (name: string) => `json_extract(${source.json},'$.${name}')`;
  const known = source.known || { sql: "1", bindings: [] };
  // Drive SET and the null-safe change predicate from the same effective
  // values. Unknown DNS must not overwrite existing state.
  const values = {
    account_id: "excluded.account_id", expires_at: "excluded.expires_at",
    remote_id: "COALESCE(excluded.remote_id,domains_cache.remote_id)",
    provider_account_id: "COALESCE(excluded.provider_account_id,domains_cache.provider_account_id)",
    created_at: "COALESCE(NULLIF(excluded.created_at,''),domains_cache.created_at)",
  };
  const dns = { status: "excluded.status", has_dns: "excluded.has_dns",
    dns_provider: "COALESCE(excluded.dns_provider,domains_cache.dns_provider)" };
  const differs = (fields: Record<string, string>) => Object.entries(fields)
    .map(([col, expr]) => `domains_cache.${col} IS NOT ${expr}`).join(" OR ");
  const where = observedAt ? `WHERE ${hasDomainTrigger} OR ${differs(values)}
    OR ((${differs(dns)}) AND ${known.sql})` : "";
  const timestamp = observedAt ? `CASE WHEN ${hasDomainTrigger} THEN CURRENT_TIMESTAMP ELSE ? END` : "CURRENT_TIMESTAMP";
  return db.prepare(`INSERT INTO domains_cache
    (id,account_id,subdomain,rootdomain,full_domain,status,created_at,expires_at,has_dns,dns_provider,provider_account_id,remote_id,updated_at)
    SELECT ${field("id")},?,COALESCE(${field("subdomain")},''),COALESCE(${field("rootdomain")},''),${field("full_domain")},
      CASE WHEN ${field("dns_state_known")}=1 OR ${field("status")} IN ('已解析','已委派','未解析') THEN COALESCE(${field("status")},'未解析') ELSE '未解析' END,
      COALESCE(${field("created_at")},''),COALESCE(${field("expires_at")},''),COALESCE(${field("has_dns")},1),
      ${field("dns_provider")},CAST(${field("provider_account_id")} AS TEXT),${field("remote_id")},${timestamp}
    FROM ${source.from} WHERE ${source.where} AND ${guard.sql}
    ON CONFLICT(id) DO UPDATE SET ${Object.entries(values).map(([col, expr]) => `${col}=${expr}`).join(",")},
      ${Object.entries(dns).map(([col, expr]) => `${col}=CASE WHEN ${known.sql} THEN ${expr} ELSE domains_cache.${col} END`).join(",")},
      updated_at=excluded.updated_at ${where}`)
    .bind(accountId, ...(observedAt ? [observedAt] : []), ...source.bindings, ...guard.bindings,
      ...known.bindings, ...known.bindings, ...known.bindings, ...(observedAt ? known.bindings : []));
}

/** Commit both statements in the checkpoint batch. Avoid listing indexed
 * columns in SET merely to record the observation time of unchanged rows. */
export function stagedDomainWrites(db: D1Database, accountId: number, jobId: string, guard: WriteGuard) {
  // Same UTC/second format as SQLite CURRENT_TIMESTAMP. Use one observation
  // for the whole snapshot even if the two statements straddle a second.
  const observedAt = new Date().toISOString().slice(0, 19).replace("T", " ");
  const source: JsonSource = { from: "sync_rows r", json: "r.payload", where: "r.job_id=?", bindings: [jobId],
    known: { sql: "EXISTS(SELECT 1 FROM sync_rows WHERE job_id=? AND domain_id=excluded.id AND json_extract(payload,'$.dns_state_known')=1)",
      bindings: [jobId] } };
  return [
    jsonUpsert(db, accountId, source, guard, observedAt),
    db.prepare(`UPDATE domains_cache SET updated_at=?
      WHERE id IN (SELECT json_extract(payload,'$.id') FROM sync_rows WHERE job_id=?) AND account_id=?
      AND updated_at IS NOT ? AND NOT ${hasDomainTrigger} AND ${guard.sql}`)
      .bind(observedAt, jobId, accountId, observedAt, ...guard.bindings),
  ];
}

/**
 * 写入/更新单条域名缓存（不做账号级别的清理扫描）
 */
export async function upsertDomain(db: D1Database, accountId: number, sub: UpstreamSubdomain): Promise<void> {
  await buildDomainUpsert(db, accountId, sub).run();
}

/**
 * 同步单个账号名下的域名到缓存表
 */
export async function syncAccountDomains(db: D1Database, accountId: number, subdomains: UpstreamSubdomain[]): Promise<void> {
  const statements = await planAccountDomains(db, accountId, subdomains);
  if (statements.length) await db.batch(statements);
}

export async function planAccountDomains(db: D1Database, accountId: number, subdomains: UpstreamSubdomain[], guard?: WriteGuard) {
  const statements: D1PreparedStatement[] = [];

  const cachedDomains = await db.prepare(
    "SELECT id FROM domains_cache WHERE account_id = ?"
  ).bind(accountId).all();
  const cachedIds = new Set((cachedDomains.results || []).map((d: Record<string, unknown>) => d.id as number));
  const activeIds = new Set(subdomains.map(s => s.id));

  for (const sub of subdomains) {
    statements.push(buildDomainUpsert(db, accountId, sub, guard));
  }

  const deleteIds = [...cachedIds].filter(id => !activeIds.has(id));
  for (const deleteId of deleteIds) {
    statements.push(
      db.prepare(`DELETE FROM domains_cache WHERE id=? AND account_id=?${guard ? ` AND ${guard.sql}` : ""}`)
        .bind(deleteId, accountId, ...(guard?.bindings ?? []))
    );
  }

  return statements;
}

/**
 * 增量写入该账号的一批域名（不删除任何行）
 */
export async function upsertAccountDomains(db: D1Database, accountId: number, subdomains: UpstreamSubdomain[]): Promise<void> {
  if (subdomains.length === 0) return;
  const statements = subdomains.map((sub) => buildDomainUpsert(db, accountId, sub));
  await db.batch(statements);
}

/**
 * 标记域名已续期成功
 */
export async function markDomainRenewed(db: D1Database, id: number, newExpiresAt: string): Promise<void> {
  const beijingNow = getBeijingNow();
  await db.prepare(`
    UPDATE domains_cache
    SET expires_at = ?, last_renewed_at = ?, updated_at = ?
    WHERE id = ?
  `).bind(newExpiresAt, beijingNow, beijingNow, id).run();
}

/**
 * 从本地缓存中移除一条域名记录
 */
export async function deleteDomainFromCache(db: D1Database, id: number): Promise<void> {
  await db.prepare("DELETE FROM domains_cache WHERE id = ?").bind(id).run();
}

/**
 * 实时更新域名的解析状态与 NS 标记 (用于 DNS 增删改后精准即时刷新状态)
 */
export async function updateDomainStatusAndDns(db: D1Database, domainId: number, status: string, hasDns: number, dnsProvider?: string): Promise<void> {
  try {
    const beijingNow = getBeijingNow();
    await db.prepare(
      "UPDATE domains_cache SET status = ?, has_dns = ?, dns_provider = ?, updated_at = ? WHERE id = ?"
    ).bind(status, hasDns, dnsProvider || (hasDns ? "system" : "external"), beijingNow, domainId).run();
  } catch (e) {
    console.error("Failed to update domain status and dns:", e);
  }
}
