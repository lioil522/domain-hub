import type { DatabaseManager, QuotaEntry } from "../db";
import { nonDnsheProviderSqlList } from "../db";
import { bindingSetFence, type AccountClientRow } from "../db/account-binding";
import { DNSHEClient } from "../dnshe";
import { CACHE_POLICY } from "../cache";

const eligible = `provider NOT IN (${nonDnsheProviderSqlList()})`;
const readAccounts = (db: DatabaseManager) => db.allRaw<AccountClientRow>(
  `SELECT id,alias,provider,api_key,api_secret FROM accounts WHERE ${eligible} ORDER BY id`);

export async function fetchAllQuotas(db: DatabaseManager) {
  const [rows, baseline] = await Promise.all([readAccounts(db), db.firstRaw<{value:string}>("SELECT value FROM cache WHERE key='api_cache:quota'")]);
  const publicRows = (items: AccountClientRow[]) => items.map(({ id, alias }) => ({ id, alias }));
  if (!rows.length) return { accounts: [], quotas: [] };
  const entries = await Promise.all(rows.map(async (a): Promise<QuotaEntry> => {
    try {
      const { client } = await db.getClientForAccount(a.id, a);
      if (!(client instanceof DNSHEClient)) throw new Error();
      const res = await client.getQuota();
      if (!res.success || !res.quota) throw new Error();
      return { ...res.quota, account_id: a.id, alias: a.alias };
    } catch { return { account_id: a.id, alias: a.alias, error: "获取额度失败" }; }
  }));
  const fence = bindingSetFence(rows);
  const saved = await db.firstRaw<{value: string}>(`INSERT INTO cache(key,value,expires_at)
    SELECT 'api_cache:quota',(SELECT json_group_array(json(item)) FROM (SELECT json_set(q.value,'$.alias',a.alias) item
      FROM json_each(?) q JOIN accounts a ON a.id=json_extract(q.value,'$.account_id') ORDER BY a.id)),unixepoch()+?
    WHERE ${fence.sql} AND (SELECT count(*) FROM accounts WHERE ${eligible})=?
      AND (SELECT value FROM cache WHERE key='api_cache:quota') IS ?
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,expires_at=excluded.expires_at RETURNING value`,
    [JSON.stringify(entries),CACHE_POLICY.durable,fence.binding,rows.length,baseline?.value ?? null]);
  if (saved) {
    const quotas = JSON.parse(saved.value) as QuotaEntry[];
    return { accounts: quotas.map(q => ({ id: q.account_id, alias: q.alias })), quotas };
  }
  // No full-array write on membership/binding conflict. Return only still
  // applicable upstream observations, not a stale cache as a forced refresh.
  const current = await readAccounts(db), seen = new Map(rows.map((a,i) => [a.id,{ a, entry: entries[i] }]));
  return { accounts: publicRows(current), quotas: current.map(row => {
    const prev = seen.get(row.id);
    return prev && prev.a.api_key === row.api_key && prev.a.api_secret === row.api_secret && prev.a.provider === row.provider
      ? { ...prev.entry, alias: row.alias } : { account_id: row.id, alias: row.alias, error: "查询期间账号绑定已改变，请刷新配额" };
  }) };
}
