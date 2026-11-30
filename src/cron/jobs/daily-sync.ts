/**
 * 每日定时全量同步与自动续期核心调度任务
 */

import { DatabaseManager, UpstreamSubdomain } from "../../db";
import { DNSHEClient, type DnsRecordInfo } from "../../dnshe";
import { CloudflareClient } from "../../cloudflare";
import { syncCloudflareSlice } from "../../services/cloudflare-sync-service";
import { DigitalPlatClient } from "../../digitalplat";
import { syncDigitalPlatDomains } from "../../services/account-sync-service";
import { AccountObservation, BindingChanged } from "../../db/dao/account-observation";
import { computeDnsState } from "../../dns-provider";

import {
  type WebhookType,
} from "../notification";
import { notificationTargets } from "../../services/notification-service";
import { sha256Hex } from "../../db/crypto";
import { getBeijingNow } from "../../db/time-utils";
import { batchedPromiseAll, isSubrequestLimitError } from "../utils";
import {
  DNS_RECORDS_CACHE_MODE_KEY,
  collectManagedCfZones,
} from "../cf-helpers";
import {
  SYNC_ACCOUNT_BATCH_SIZE,
  ACCOUNT_CURSOR_KEY,
  readAccountCursor,
  pickAccountBatch,
} from "../account-batch";
import { runExpiryReminderSlice } from "./expiry-check";
import { listUpstreamDomains, fetchAllSubdomainsFromClient } from "./upstream-sync";
import { summarizeAccountSync, type AccountSyncResult, type AccountSyncSummary } from "../../services/sync-results";

/**
 * 核心定时任务：全量同步所有账号的域名并自动续期即将到期的域名
 */
export async function runDailySyncAndRenewal(
  dbManager: DatabaseManager,
  webhookUrl?: string,
  webhookType: WebhookType = "custom",
  // 是否为定时触发（true=每日 Cron 任务，false=手动「同步域名」/账号绑定后的后台同步）
  isScheduled = false
): Promise<AccountSyncSummary> {
  if (!await dbManager.ensureTables()) throw new Error("数据库初始化失败，未开始同步");
  await dbManager.writeLog("info", "system", "自动定时任务启动：开始执行域名同步与到期检测续期任务");

  // 读取数据库应用配置（优先级高于环境变量）
  const appCfg = await dbManager.getAllAppSettings();
  const renewThresholdDays = (() => {
    const v = parseInt(appCfg["renew_threshold_days"] || "", 10);
    return isNaN(v) || v <= 0 ? 90 : v;
  })();
  const autoRenewEnabled = appCfg["auto_renew"] !== "0"; // 默认开启
  const targets = notificationTargets(appCfg, { webhookUrl, webhookType });
  const outbox = dbManager.notificationOutbox();
  async function confirmRenewal(observation: AccountObservation, domainId: number, fullDomain: string, alias: string,
    originalExpiry: string, nextExpiry: string, requestToken: string | null) {
    const accountId = observation.id, fence = observation.fence;
    const msg = `域名 [${fullDomain}] (账户: ${alias}) 自动续期成功！新有效期至: ${nextExpiry}`;
    const key = await sha256Hex(JSON.stringify([accountId, domainId, fullDomain, originalExpiry]));
    const identity = [accountId, domainId, fullDomain, originalExpiry, requestToken, nextExpiry, ...fence.bindings, accountId, domainId, fullDomain];
    const match = `account_id=? AND domain_id=? AND full_domain=? AND original_expiry=? AND request_token IS ?
      AND (status='attempting' OR (status='confirmed' AND new_expiry=?)) AND ${fence.sql}
      AND EXISTS(SELECT 1 FROM domains_cache WHERE account_id=? AND id=? AND full_domain=?)`;
    const timestamp = getBeijingNow();
    const results = await outbox.enqueue([{ key: `daily-renew:${key}`, message: `【DNSHE 域名自动续期报告】\n✅ ${msg}` }], targets, [
      outbox.statement(`UPDATE domains_cache SET expires_at=?,last_renewed_at=?,updated_at=? WHERE id=? AND account_id=?
        AND EXISTS(SELECT 1 FROM sync_renew_journal WHERE ${match})`, [nextExpiry, timestamp, timestamp, domainId, accountId, ...identity]),
      outbox.statement(`UPDATE sync_renew_journal SET status='confirmed',new_expiry=?,updated_at=? WHERE ${match}`,
        [nextExpiry, Date.now(), ...identity]),
    ], { sql: `EXISTS(SELECT 1 FROM sync_renew_journal WHERE ${match} AND status='confirmed' AND new_expiry=?)`,
      bindings: [...identity, nextExpiry] });
    if (results[1].meta.changes !== 1) throw new BindingChanged();
    return msg;
  }

  // 定时任务是否只读解析记录缓存（默认开启；手动同步永远全额回源）
  const dnsCacheOnlyOnScheduled = isScheduled && appCfg[DNS_RECORDS_CACHE_MODE_KEY] !== "always";

  let accounts: Array<{ id: number; alias: string }> = [];
  try {
    accounts = await dbManager.getAccounts();
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "未知错误";
    await dbManager.writeLog("error", "system", "同步任务失败：无法获取绑定的账户列表", message);
    throw e;
  }

  let totalSynced = 0;
  let totalRenewSuccess = 0;
  let totalRenewFail = 0;
  const syncResults: AccountSyncResult[] = [];

  // 到期提醒统一前置（与账号分批解耦）
  await runExpiryReminderSlice(dbManager, { webhookUrl, webhookType, config: appCfg });

  // 账号分批轮转：本轮只处理 SYNC_ACCOUNT_BATCH_SIZE 个账号，从游标处继续，环状推进
  const cursorBefore = isScheduled
    ? await readAccountCursor(dbManager)
    : { lastId: 0, rounds: 0 };
  const { batch: accountsThisRun, nextCursor } = isScheduled
    ? pickAccountBatch(accounts, cursorBefore, SYNC_ACCOUNT_BATCH_SIZE)
    : { batch: accounts, nextCursor: cursorBefore };

  if (isScheduled && accounts.length > SYNC_ACCOUNT_BATCH_SIZE) {
    await dbManager.writeLog(
      "info",
      "sync",
      `定时同步按批次轮转：本轮处理 ${accountsThisRun.length}/${accounts.length} 个账号（第 ${cursorBefore.rounds + 1} 轮，从账号 id ${
        accountsThisRun[0]?.id ?? "-"
      } 开始），其余账号将在后续轮次继续`
    );
  }

  let lastProcessedId = cursorBefore.lastId;
  let quotaExhausted = false;

  for (const acc of accountsThisRun) {
    lastProcessedId = acc.id;
    try {
      const { client, alias, provider, observation } = await dbManager.openAccountObservation(acc.id);

      // 1. Cloudflare 账号
      if (provider === "cloudflare") {
        if (!(client instanceof CloudflareClient)) {
          throw new Error("Cloudflare 账号客户端异常");
        }

        const result = await syncCloudflareSlice(dbManager, acc.id, client);
        syncResults.push({ accountId: acc.id, alias, status: result.completed ? "completed" : "paused", domainCount: result.totalSynced, nextPage: result.nextPage });
        if (result.completed) totalSynced += result.totalSynced;
        await dbManager.writeLog("info", "sync", result.completed
          ? `Cloudflare 账号 [${alias}] zone 列表同步完成，本账号共 ${result.totalSynced} 个 zone`
          : `Cloudflare 账号 [${alias}] 本周期已同步 ${result.totalSynced} 个 zone，后续定时任务将从第 ${result.nextPage} 页续拉`);
        continue;
      }

      // 2. DigitalPlat 账号
      if (provider === "digitalplat") {
        if (!(client instanceof DigitalPlatClient)) {
          throw new Error("DigitalPlat 账号客户端异常");
        }
        if (isScheduled) {
          syncResults.push({ accountId: acc.id, alias, status: "skipped" });
          continue;
        }
        const count = await syncDigitalPlatDomains(observation, client);
        totalSynced += count;
        syncResults.push({ accountId: acc.id, alias, status: "completed", domainCount: count });
        continue;
      }

      // 3. 自定义服务商分组
      if (provider === "custom") {
        syncResults.push({ accountId: acc.id, alias, status: "skipped" });
        continue;
      }

      // 4. 只托管解析的四家（DNSPod / 阿里云 / 华为云 / Vercel）
      if (
        provider === "dnspod" ||
        provider === "alidns" ||
        provider === "huaweicloud" ||
        provider === "vercel"
      ) {
        if (isScheduled) {
          syncResults.push({ accountId: acc.id, alias, status: "skipped" });
          continue;
        }
        const list = await listUpstreamDomains(client);
        await observation.commit(list);
        totalSynced += list.length;
        syncResults.push({ accountId: acc.id, alias, status: "completed", domainCount: list.length });
        continue;
      }

      if (!(client instanceof DNSHEClient)) {
        throw new Error("未知的账号提供商");
      }

      // 5. DNSHE 系统全量域名拉取
      const subdomains = await fetchAllSubdomainsFromClient(client);
      let failedRecords = 0;

      const cfZones = await collectManagedCfZones(dbManager);
      const cfFastPath = new Map<number, { alias: string; zoneId: string }>();

      for (const sub of subdomains) {
        const host = String(sub.full_domain || "").trim().toLowerCase();
        const zone = host ? cfZones.get(host) : undefined;
        if (!zone) continue;
        cfFastPath.set(sub.id, zone);
      }

      const dnsRecordsCache = dnsCacheOnlyOnScheduled
        ? await dbManager.getDnsRecordsCacheBatch(
            subdomains.filter((sub) => !cfFastPath.has(sub.id)).map((sub) => sub.id)
          )
        : new Map<number, unknown[]>();
      const cacheFastPath = new Set<number>(dnsRecordsCache.keys());

      const needDnsFetch = subdomains.filter(
        (sub) => !cfFastPath.has(sub.id) && !cacheFastPath.has(sub.id)
      );
      const subdomainsWithDnsInfo: UpstreamSubdomain[] = await batchedPromiseAll(
        needDnsFetch,
        async (sub): Promise<UpstreamSubdomain> => {
          let records: DnsRecordInfo[];
          try {
            const recordsRes = await client.listDnsRecords(sub.id);
            if (recordsRes.success !== true || !Array.isArray(recordsRes.records)) throw new Error(recordsRes.message || "解析记录响应无效");
            records = recordsRes.records;
          } catch (e) {
            if (isSubrequestLimitError(e)) throw e;
            failedRecords++;
            return { ...sub };
          }
          await observation.warm(`api_cache:dns:${sub.id}`, JSON.stringify(records));
          return { ...sub, ...computeDnsState(records) };
        },
        5
      );

      for (const sub of subdomains) {
        const records = dnsRecordsCache.get(sub.id);
        if (!records) continue;
        subdomainsWithDnsInfo.push({
          ...sub,
          ...computeDnsState(records as Array<{ type?: string; content?: unknown }>),
        });
      }

      for (const sub of subdomains) {
        const zone = cfFastPath.get(sub.id);
        if (!zone) continue;
        subdomainsWithDnsInfo.push({
          ...sub,
          status: "已委派",
          has_dns: 0,
          dns_provider: "Cloudflare",
          dns_state_known: true,
          provider_account_id: sub.provider_account_id ?? zone.alias,
          remote_id: zone.zoneId || undefined,
        });
      }

      await observation.commit(subdomainsWithDnsInfo);
      totalSynced += subdomains.length;

      if (cfFastPath.size > 0 || cacheFastPath.size > 0) {
        const parts: string[] = [];
        if (cfFastPath.size > 0) parts.push(`${cfFastPath.size} 个已委派到本面板 CF 账号`);
        if (cacheFastPath.size > 0) parts.push(`${cacheFastPath.size} 个命中记录缓存`);
        await dbManager.writeLog(
          "info",
          "sync",
          `账号 [${alias}] 共 ${subdomains.length} 个域名，其中 ${parts.join("、")}，跳过解析记录拉取（本次实际拉取 ${needDnsFetch.length} 次，节省 ${subdomains.length - needDnsFetch.length} 次子请求）`
        );
      }

      // 6. 扫描 DNSHE 域名是否需要自动续期
      for (const sub of subdomains) {
        const expiresAt = sub.expires_at as string | undefined;
        if (!expiresAt) continue;

        const expiresTime = new Date(expiresAt).getTime();
        const nowTime = Date.now();
        const remainingDays = (expiresTime - nowTime) / (1000 * 60 * 60 * 24);

        if (autoRenewEnabled && remainingDays >= 0 && remainingDays <= renewThresholdDays) {
          const subId = sub.id as number;
          const fullDomain = sub.full_domain as string;

          try {
            const fence = observation.fence;
            const journal = await dbManager.firstRaw<{ original_expiry: string; status: string; new_expiry: string | null; request_token: string | null }>(
              `SELECT original_expiry,status,new_expiry,request_token FROM sync_renew_journal WHERE account_id=? AND domain_id=? AND full_domain=?
                AND (status='attempting' OR (status='confirmed' AND julianday(original_expiry)=julianday(?))) LIMIT 1`,
              [acc.id, subId, fullDomain, expiresAt]);
            if (journal) {
               // Historical journal rows survive a rebind. Only the current
               // client's matching domain can establish the current expiry.
               const probe = await client.getSubdomain(subId);
               const confirmed = probe.success && probe.subdomain?.id === subId && probe.subdomain.full_domain === fullDomain
                 ? probe.subdomain.expires_at : undefined;
              if (confirmed && Date.parse(confirmed) > Date.parse(journal.original_expiry)) {
                await confirmRenewal(observation, subId, fullDomain, alias, journal.original_expiry, confirmed, journal.request_token);
              } else await dbManager.writeLog("warning", "renew", `域名 [${fullDomain}] 有未确认续期，仅核对结果，不重复提交`);
              continue;
            }
            const requestToken = crypto.randomUUID();
            const claimed = await dbManager.firstRaw<{ request_token: string }>(`INSERT INTO sync_renew_journal
              (account_id,domain_id,full_domain,original_expiry,status,updated_at,request_token)
               SELECT ?,?,?,?,'attempting',?,? WHERE ${fence.sql}
                 AND EXISTS(SELECT 1 FROM domains_cache WHERE account_id=? AND id=? AND full_domain=?)
                 AND NOT EXISTS(SELECT 1 FROM sync_renew_journal WHERE account_id=? AND domain_id=? AND full_domain=? AND status='attempting')
               ON CONFLICT DO UPDATE SET status='attempting',
                updated_at=excluded.updated_at,request_token=excluded.request_token
                WHERE sync_renew_journal.status='failed' RETURNING request_token`,
               [acc.id, subId, fullDomain, expiresAt, Date.now(), requestToken, ...fence.bindings, acc.id, subId, fullDomain, acc.id, subId, fullDomain]);
            if (claimed?.request_token !== requestToken) { await observation.assertCurrent(); continue; }
            const owned = await dbManager.firstRaw(`SELECT 1 FROM sync_renew_journal WHERE account_id=? AND domain_id=? AND full_domain=?
              AND original_expiry=? AND request_token=? AND status='attempting' AND ${fence.sql}
              AND EXISTS(SELECT 1 FROM domains_cache WHERE account_id=? AND id=? AND full_domain=?)`,
              [acc.id, subId, fullDomain, expiresAt, requestToken, ...fence.bindings, acc.id, subId, fullDomain]);
            if (!owned) throw new BindingChanged();
            const renewResult = await client.renewSubdomain(subId);
            if (renewResult && renewResult.success && Date.parse(renewResult.new_expires_at || "") > Date.parse(expiresAt)) {
              const newExpiresAt = renewResult.new_expires_at || "";
               const msg = await confirmRenewal(observation, subId, fullDomain, alias, expiresAt, newExpiresAt, requestToken);
              totalRenewSuccess++;
              await dbManager.writeLog("success", "renew", msg, renewResult);
            } else {
               if (renewResult?.success === false) await dbManager.executeRaw(`UPDATE sync_renew_journal SET status='failed',updated_at=?
                 WHERE request_token=? AND status='attempting' AND ${fence.sql}`, [Date.now(), requestToken, ...fence.bindings]);
              throw new Error(renewResult.message || "续期结果未知，后续只读核对，不重复提交");
            }
          } catch (err: unknown) {
            if (err instanceof BindingChanged) throw err;
            await observation.assertCurrent();
            const errMsg = err instanceof Error ? err.message : "";
            if (errMsg.includes("renewal_not_yet_available") || errMsg.includes("not yet available")) {
              await dbManager.writeLog(
                "info",
                "renew",
                `域名 [${fullDomain}] 自动续期请求已提交，但因尚未进入免费续期窗口被拦截，将在后续定时任务中重试。`
              );
            } else {
              totalRenewFail++;
              const msg = `域名 [${fullDomain}] (账户: ${alias}) 自动续期失败：${errMsg}`;
              await dbManager.writeLog("error", "renew", msg, err instanceof Error ? err.stack || errMsg : errMsg);
              await outbox.enqueue([{
                key: `daily-renew-failure:${new Date().toISOString().slice(0, 10)}:${await sha256Hex(JSON.stringify([acc.id, subId, fullDomain, expiresAt]))}`,
                message: `【DNSHE 域名自动续期报告】\n❌ 域名 [${fullDomain}]（账户: ${alias}）续期失败或结果未确认，请查看操作日志。`,
               }], targets, [], observation.fence);
            }
          }
        }
      }
      syncResults.push({ accountId: acc.id, alias, status: failedRecords ? "failed" : "completed", domainCount: subdomains.length,
        error: failedRecords ? `${failedRecords} 个解析状态未知，需重试` : undefined });
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : "未知错误";
      const stack = e instanceof Error ? e.stack || message : message;
      await dbManager.writeLog("error", "sync", `同步账号 [${acc.alias}] 的域名数据失败：${message}`, stack);
      syncResults.push({ accountId: acc.id, alias: acc.alias, status: "failed", error: message });
      if (isSubrequestLimitError(e)) {
        await dbManager.writeLog(
          "warning",
          "sync",
          "检测到 Worker 子请求配额已耗尽（免费计划单次调用硬限 50 次），已跳过本批次剩余账号。下一轮定时任务会从本轮中断处继续，不会漏掉账号。可尝试：把域名较多的账号拆分成多个 API Token 绑定，或升级到 Workers 付费计划"
        );
        quotaExhausted = true;
        const index = accountsThisRun.findIndex(item => item.id === acc.id);
        lastProcessedId = accountsThisRun[index - 1]?.id ?? cursorBefore.lastId;
        break;
      }
    }
  }

  for (const account of accountsThisRun) {
    if (!syncResults.some(result => result.accountId === account.id)) {
      syncResults.push({ accountId: account.id, alias: account.alias, status: "paused", error: "本轮预算耗尽，尚未处理" });
    }
  }

  if (isScheduled && accounts.length > 0) {
    const advancedCursor = quotaExhausted
      ? { lastId: lastProcessedId, rounds: cursorBefore.rounds }
      : nextCursor;
    if (advancedCursor.lastId > 0) {
      await dbManager.setCache(ACCOUNT_CURSOR_KEY, JSON.stringify(advancedCursor));
    }
  }

  const summaryMsg = `自动同步任务结束。本次同步域名数: ${totalSynced} 个，自动续期成功: ${totalRenewSuccess} 个，续期失败: ${totalRenewFail} 个。`;
  await dbManager.writeLog("info", "system", summaryMsg);

  // 清理任务
  await dbManager.pruneExpiredLogs();
  const purgedCache = await dbManager.purgeExpiredCache();
  if (purgedCache > 0) {
    await dbManager.writeLog("info", "system", `已清理 ${purgedCache} 条过期缓存记录（含查重池）`);
  }
  const purgedSessions = await dbManager.purgeExpiredSessions();
  if (purgedSessions > 0) {
    await dbManager.writeLog("info", "system", `已清理 ${purgedSessions} 条过期登录会话`);
  }

  // Network delivery is independent; reports were persisted at business commit.
  return { ...summarizeAccountSync(syncResults), error: totalRenewFail ? `${totalRenewFail} 个域名续期失败` : undefined };
}
