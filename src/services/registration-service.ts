import type { ObservedAccount } from "../db";
import { createDomainProviderAdapter } from "../providers/adapters";
import { toASCII } from "../punycode";

export interface RegistrationResult {
  full_domain: string;
  subdomain_id: number;
}

export class RegistrationService {
  constructor(private readonly account: ObservedAccount) {}

  async register(subdomain: string, rootdomain: string): Promise<RegistrationResult> {
    const { client, provider } = this.account;
    if (provider !== "dnshe") throw new Error("仅 DNSHE 账号支持在线注册子域名");

    const adapter = createDomainProviderAdapter(provider, client);
    await this.account.observation.assertCurrent();
    const registration = await adapter.registerSubdomain(toASCII(String(subdomain).trim()), toASCII(String(rootdomain).trim()));
    if (!registration.success || !registration.data) throw new Error(registration.message || "注册子域名失败");
    return registration.data;
  }
}
