import { DatabaseManager } from "../../src/db";
import { BindingChanged } from "../../src/db/dao/account-observation";

// Same isolated fixture DB, independent account; no provider network calls.
export async function exerciseObservedSync(db: D1Database) {
  const manager = new DatabaseManager(db);
  await manager.executeRaw("INSERT INTO accounts(id,alias,provider,api_key,api_secret) VALUES(4,'local','dnshe','warm-key','plain:bG9jYWw=')");
  const domain = { id: 800002, full_domain: "warm.example", rootdomain: "example", subdomain: "warm", status: "active" };
  const key = `api_cache:dns:${domain.id}`, large = JSON.stringify(["x".repeat(100_000)]);
  const { observation } = await manager.openAccountObservation(4);
  await observation.warm(key, large);
  if (await manager.getCache(key)) throw new Error("Uncommitted DNS observation is visible");
  await observation.commit([domain]);
  if (await manager.getCache(key) !== large || !(await manager.getDomainById(domain.id))) throw new Error("Missing committed DNS observation or domain");
  await observation.warm(key, large + "\n");
  await manager.executeRaw("UPDATE accounts SET api_key='new-warm-key' WHERE id=4");
  try { await observation.commit([]); throw new Error("Obsolete empty snapshot committed"); }
  catch (e) { if (!(e instanceof BindingChanged)) throw e; }
  if (await manager.getCache(key) !== large || !(await manager.getDomainById(domain.id)) ||
    await manager.firstRaw("SELECT 1 FROM cache WHERE key GLOB 'sync_warm:*' LIMIT 1")) throw new Error("Mixed bindings or leaked staged cache");
  const interactive = (await manager.openDomainObservation(domain.id))!;
  await interactive.apply({ caches: [{ key, value: "[]" }], state: { has_dns: 1, dns_provider: "system" } });
  if (await interactive.cache(key) !== "[]") throw new Error("Interactive D1 batch did not publish");
  await manager.executeRaw("UPDATE domains_cache SET remote_id='different-target' WHERE id=?", [domain.id]);
  try { await interactive.apply({ invalidate: [key], remove: true }); throw new Error("Stale interactive deletion committed"); }
  catch (e) { if (!(e instanceof BindingChanged)) throw e; }
  if (!await manager.getDomainById(domain.id) || await manager.getCache(key) !== "[]") throw new Error("Stale D1 domain/cache fence");
  return { complete: true };
}
