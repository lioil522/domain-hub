import { CACHE_KEYS } from "../cache";
import { DomainObservation, afterAcknowledgement } from "../db/dao/domain-observation";
import { createDnsProviderAdapter } from "../providers/adapters";
import { computeDnsState } from "../dns-provider";
import type { DnsRecordInput } from "../types/dns";
import { resolveDnsRemoteId } from "./dns-operations";
import { isHuaweiValueId } from "../huaweicloud";

/** One service per request, shared by every batch item and the post-write read. */
export class DnsService {
  constructor(private readonly op: DomainObservation) {}
  private get adapter() { return createDnsProviderAdapter(this.op.provider); }
  private get key() { return CACHE_KEYS.dnsRecord(this.op.domain.id); }
  private async context() { return { domain: this.op.domain, client: await this.op.client() }; }
  private async records() {
    const { client, domain } = await this.context();
    if (this.op.provider === "custom") throw new Error("自定义分组不支持 DNS 查询");
    const res = await client.listDnsRecords(resolveDnsRemoteId(client, domain));
    if (res?.success !== true || !Array.isArray(res.records) || res.records.some(r => !r || typeof r.type !== "string"))
      throw new Error(res?.message || "解析记录结果未知");
    return res.records;
  }
  async list(force: boolean) {
    if (!force) {
      const raw = await this.op.cache(this.key);
      if (raw) {
        try {
          const records: unknown = JSON.parse(raw);
          if (Array.isArray(records) && (this.op.provider !== "huaweicloud" || records.every(r => isHuaweiValueId(r?.id)))) return records;
        } catch { /* fetch on invalid cache */ }
      }
    }
    const records = await this.records();
    await this.op.apply({ caches: [{ key: this.key, value: JSON.stringify(records) }] });
    return records;
  }
  async create(input: DnsRecordInput) {
    const result = await this.adapter.createRecord(await this.context(), input);
    if (!result.success) throw new Error(result.message || "创建 DNS 记录失败");
    return result;
  }
  async update(recordId: string, input: DnsRecordInput) {
    const result = await this.adapter.updateRecord(await this.context(), recordId, input);
    if (!result.success) throw new Error(result.message || "更新 DNS 记录失败");
    return result;
  }
  async remove(recordId: string) {
    const result = await this.adapter.deleteRecord(await this.context(), recordId);
    if (!result.success) throw new Error(result.message || "删除 DNS 记录失败");
  }
  async batchCreate(inputs: DnsRecordInput[], sleep: (ms: number) => Promise<void>) {
    const adapter = this.adapter;
    if (adapter.batchCreateRecords) return adapter.batchCreateRecords(await this.context(), inputs);
    const results = [];
    for (const input of inputs) {
      const label = `${input.type || "?"} ${input.name} → ${input.content || "(空)"}`;
      try {
        if (!input.type || !input.content) throw new Error("记录类型与记录值均不能为空");
        await this.create(input); results.push({ label, success: true, message: "创建成功" });
      } catch (e) { results.push({ label, success: false, message: e instanceof Error ? e.message : "创建失败" }); }
      await sleep(300);
    }
    const successCount = results.filter(r => r.success).length;
    return { results, successCount, failCount: results.length - successCount };
  }
  async refreshStatus() {
    return afterAcknowledgement(async () => {
      await this.op.apply({ invalidate: [this.key] });
      const records = await this.records(), provider = this.op.provider;
      const state = provider === "dnshe" ? computeDnsState(records)
        : provider === "cloudflare" || provider === "huaweicloud" ? {
          status: "已解析", has_dns: 1, dns_provider: provider === "cloudflare" ? "Cloudflare" : "HuaweiCloud",
        } : undefined;
      await this.op.apply({ caches: [{ key: this.key, value: JSON.stringify(records) }], state });
    });
  }
}
