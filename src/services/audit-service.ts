import { AuditRepository, type AuditRecord } from "../repositories/audit-repository";

export class AuditService {
  constructor(private readonly repository: AuditRepository) {}
  write(record: AuditRecord) { return this.repository.write(record); }
  async writeAcknowledged(record: AuditRecord) {
    try { await this.write(record); }
    catch { console.error("上游操作已确认，审计记录未写入", record.action, record.resourceId); }
  }
  list(limit = 100) { return this.repository.list(limit); }
}
