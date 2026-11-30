import type { DatabaseManager } from "../db";
import { DNSHEClient } from "../dnshe";
import { BindingChanged } from "../db/dao/account-observation";
import { DomainObservation, afterAcknowledgement, UNPUBLISHED } from "../db/dao/domain-observation";
import { ConflictError } from "../errors";

const uncertain = () => new ConflictError("续期结果待核对。再次查询会先读取上游到期日，不会重复提交。", "renewal_unconfirmed");

/** Shares the daily/queue journal. A lost response, process exit, or second
 * caller with the same expiry may result in a GET, never a speculative POST. */
export async function renewManually(db: DatabaseManager, op: DomainObservation, expectedExpiry?: string) {
  const { id, full_domain, account_id, expires_at } = op.domain, fence = op.fence;
  const client = await op.client();
  if (op.provider !== "dnshe" || !(client instanceof DNSHEClient)) throw new Error("仅 DNSHE 域名支持在本面板续期");
  const identity = [account_id,id,full_domain];
  let original = expectedExpiry ?? expires_at, token: string | null = crypto.randomUUID(), next: string | undefined;
  const prior = await db.firstRaw<{ original_expiry: string; request_token: string | null }>(`SELECT original_expiry,request_token
    FROM sync_renew_journal WHERE account_id=? AND domain_id=? AND full_domain=?
    AND (status='attempting' OR (status='confirmed' AND (original_expiry=? OR julianday(original_expiry)=julianday(?))))
    ORDER BY (status='attempting') DESC,updated_at DESC LIMIT 1`, [...identity,original,original]);
  if (prior) {
    original = prior.original_expiry; token = prior.request_token;
    const probe = await client.getSubdomain(id);
    if (probe.success && probe.subdomain?.id === id && probe.subdomain.full_domain.toLowerCase() === full_domain.toLowerCase())
      next = probe.subdomain.expires_at;
    if (!next || !(Date.parse(next) > Date.parse(original))) throw uncertain();
  } else {
    if (expectedExpiry !== undefined && expectedExpiry !== expires_at) throw new ConflictError("域名到期日已改变，请刷新核对", "expiry_changed");
    const claim = await db.firstRaw(`INSERT INTO sync_renew_journal(account_id,domain_id,full_domain,original_expiry,status,updated_at,request_token)
      SELECT ?,?,?,?,'attempting',?,? WHERE ${fence.sql}
      AND EXISTS(SELECT 1 FROM domains_cache WHERE id=? AND expires_at=?)
      AND NOT EXISTS(SELECT 1 FROM sync_renew_journal WHERE account_id=? AND domain_id=? AND full_domain=? AND status='attempting')
      ON CONFLICT DO UPDATE SET status='attempting',request_token=excluded.request_token,updated_at=excluded.updated_at
      WHERE sync_renew_journal.status='failed' RETURNING request_token`,
      [...identity,original,Date.now(),token,...fence.bindings,id,original,...identity]);
    if (!claim) { await op.assertCurrent(); throw uncertain(); }
    const owned = `account_id=? AND domain_id=? AND full_domain=? AND original_expiry=? AND request_token=? AND status='attempting' AND ${fence.sql}`;
    const args = [...identity,original,token,...fence.bindings];
    client.beforeRequest = async () => {
      if (!await db.firstRaw(`SELECT 1 FROM sync_renew_journal WHERE ${owned}
        AND EXISTS(SELECT 1 FROM domains_cache WHERE id=? AND expires_at=?)`, [...args,id,original])) throw new BindingChanged();
    };
    let res;
    try { res = await client.renewSubdomain(id); }
    catch (e) { if (e instanceof BindingChanged) throw e; throw uncertain(); }
    if (res.success === false) {
      await db.executeRaw(`UPDATE sync_renew_journal SET status='failed',updated_at=? WHERE ${owned}`, [Date.now(),...args]);
      throw new Error(res.message || "续期失败");
    }
    next = res.new_expires_at;
    if (res.success !== true || !next || !Number.isFinite(Date.parse(next)) || Date.parse(next) <= Date.parse(original)) throw uncertain();
  }
  const expiry = next;
  const updated = await afterAcknowledgement(() => op.confirmRenewal(original, token, expiry));
  return { local_updated: updated, new_expires_at: updated ? expiry : undefined, message: updated ? "续期成功" : UNPUBLISHED };
}
