import type { DBDomain, UpstreamClient } from "../db";
import { CloudflareClient } from "../cloudflare";
import { DigitalPlatClient } from "../digitalplat";
import { DnspodClient } from "../dnspod";
import { AlidnsClient } from "../alidns";
import { HuaweiCloudClient } from "../huaweicloud";
import { VercelClient } from "../vercel";
import { toASCII } from "../punycode";

export function resolveDnsRemoteId(client: UpstreamClient, domainInfo: DBDomain): string | number {
    if (client instanceof CloudflareClient) {
      return String(domainInfo.remote_id || "");
    }
    if (client instanceof HuaweiCloudClient) {
      return String(domainInfo.remote_id || "");
    }
    if (
      client instanceof DigitalPlatClient ||
      client instanceof DnspodClient ||
      client instanceof AlidnsClient ||
      client instanceof VercelClient
    ) {
      return String(domainInfo.remote_id || domainInfo.full_domain);
    }
    return domainInfo.id;
  }



export function normalizeDnsRecordName(rawName: string, fullDomain: string): string {
    const trimmed = String(rawName || "").trim().replace(/\.+$/, "");
    if (!trimmed || trimmed === "@") {
      return "@";
    }

    const name = toASCII(trimmed).toLowerCase();
    const base = toASCII(String(fullDomain || "").trim()).toLowerCase().replace(/\.+$/, "");
    if (!base) {
      return name;
    }
    if (name === base) {
      return "@";
    }
    if (name.endsWith(`.${base}`)) {
      return name.slice(0, -(base.length + 1)) || "@";
    }
    return name;
  }

  /**
   * DNS 写操作错误翻译
   *
   * NOTE: DNSHE 上游 API 在 disable_ns_management 开关禁用时，会直接拒绝 NS 类型
   * 记录的写入并返回 403，此处翻译为更友好的中文提示。创建 / 修改 / 批量创建共用。
   */
export function translateDnsWriteError(raw: string, type?: unknown): { message: string; errorCode: string } {
    const isNsType = String(type || "").toUpperCase() === "NS";
    const is403 = raw.includes("403") || raw.includes("Forbidden");
    if (isNsType && is403) {
      return {
        message: "DNSHE 上游平台已禁用 NS 管理功能 (disable_ns_management)，无法通过 API 修改 NS 记录。请前往 DNSHE 官网后台手动设置。",
        errorCode: "ns_management_disabled",
      };
    }
    return { message: raw, errorCode: "internal_error" };
  }

