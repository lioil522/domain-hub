import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { testDatabase, TEST_AES_KEY } from "../helpers/database";
import worker from "../../src/index";
import { DigitalPlatClient } from "../../src/digitalplat";
import { CloudflareClient } from "../../src/cloudflare";
import { HuaweiCloudClient } from "../../src/huaweicloud";
import { BindingChanged } from "../../src/db/dao/account-observation";

const old = "2028-01-01", next = "2029-01-01", host = "fixture.example";
const row = { id: 42, full_domain: host, subdomain: "fixture", rootdomain: "example", status: "已委派",
  has_dns: 0, dns_provider: "external", expires_at: old, dns_state_known: true };
async function fixture(t: TestContext, provider = "dnshe") {
  const data = await testDatabase(t), { manager } = data;
  const add = (id: number, kind = "dnshe") => manager.executeRaw(
    "INSERT INTO accounts(id,alias,provider,api_key,api_secret) VALUES(?,?,?,?,?)", [id, `account-${id}`, kind, `key-${id}`, "plain:bG9jYWw="]);
  await add(1, provider); await manager.upsertDomain(1, row);
  const token = await manager.createSession();
  const call = (path: string, method = "GET", body?: unknown) => worker.fetch(new Request(`http://localhost/api/${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  }), { DB: data.d1, AES_KEY: TEST_AES_KEY }, { waitUntil() {}, props: {} } as unknown as ExecutionContext);
  const rebind = () => manager.executeRaw("UPDATE accounts SET api_key='replacement' WHERE id=1");
  return { ...data, add, call, rebind };
}
const dnsKey = "api_cache:dns:42", item = { type: "TXT", name: "@", content: "fixture", record_id: "123" };

for (const edit of ["rebind", "move", "rename"] as const) {
  test(`forced DNS read crossing ${edit} returns only a current observation`, async t => {
    const f = await fixture(t); await f.add(2);
    await f.manager.setCache(dnsKey, '["current"]');
    t.mock.method(globalThis, "fetch", async () => {
      if (edit === "rebind") await f.rebind();
      if (edit === "move") await f.manager.executeRaw("UPDATE domains_cache SET account_id=2 WHERE id=42");
      if (edit === "rename") await f.manager.updateAccount(1,"new alias");
      return Response.json({ success: true, records: [] });
    });
    const res = await f.call("domains/42/dns?refresh=1");
    assert.equal(res.status, edit === "rename" ? 200 : 409);
    assert.equal(await f.manager.getCache(dnsKey), edit === "rename" ? "[]" : '["current"]');
  });
}
for (const kind of ["batch", "batch-update", "batch-delete"] as const) {
  test(`DNS ${kind} keeps acknowledged item and never sends the next item on rebind`, async t => {
    const f = await fixture(t);
    let writes = 0, reads = 0;
    t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
      if (init.method === "POST") {
        writes++; assert.equal(new Headers(init.headers).get("X-API-Key"), "key-1");
        await f.rebind(); await f.manager.setCache(dnsKey, '["replacement"]');
      } else reads++;
      return Response.json({ success: true, records: [] });
    });
    const res = await f.call(`domains/42/dns/${kind}`, "POST", { records: [item, { ...item, record_id: "124" }] });
    const result = await res.json() as { success_count: number; fail_count: number; local_updated: boolean };
    assert.deepEqual([res.status, result.success_count, result.fail_count, result.local_updated], [200,1,1,false]);
    assert.deepEqual([writes,reads],[1,0]); assert.equal(await f.manager.getCache(dnsKey), '["replacement"]');
  });
}
test("DNS mutation followed by an unknown list never stores an empty observation or replays the mutation", async t => {
  const f = await fixture(t);
  let writes = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    if (init.method === "POST") { writes++; return Response.json({ success: true }); }
    return Response.json({ success: false });
  });
  await f.manager.setCache(dnsKey,"[]");
  const reply = await f.call("domains/42/dns/123", "PUT", item);
  assert.equal(reply.status,200); assert.equal((await reply.json() as {local_updated:boolean}).local_updated,false);
  assert.equal(writes,1); assert.equal(await f.manager.getCache(dnsKey),null);
  assert.equal((await f.manager.getDomainById(42))?.status,"已委派");
});
test("provider-native DigitalPlat RRset batch pins the binding through internal group requests", async t => {
  const f = await fixture(t,"digitalplat"); const calls: string[] = [];
  t.mock.method(globalThis,"fetch",async (_url: string,init: RequestInit) => {
    calls.push(init.method!);
    if (init.method === "POST") await f.rebind();
    return Response.json({success:true,data:[]});
  });
  const res = await f.call("domains/42/dns/batch","POST",{records:[item,{...item,name:"other"}]});
  const result = await res.json() as {success_count:number;fail_count:number};
  assert.deepEqual([result.success_count,result.fail_count],[1,1]); assert.deepEqual(calls,["GET","POST"]);
});
test("an ambiguous Huawei write is not replayed against another endpoint", async t => {
  const send = t.mock.method(globalThis,"fetch",async () => { throw new Error("connection lost"); });
  await assert.rejects(() => new HuaweiCloudClient("test-access","test-secret").createZone(host), /结果未确认/);
  assert.equal(send.mock.callCount(),1);
});
test("a stale Huawei value index must not delete the entire RecordSet", async t => {
  const records = ["192.0.2.10", "192.0.2.20"], mutations: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    if (init.method === "GET") return Response.json({ id: "rr", name: "fixture.example.", type: "A", ttl: 600, records });
    mutations.push(String(init.method));
    return new Response(null, { status: 204 });
  });
  const client = new HuaweiCloudClient("fixture-key", "fixture-secret", "dns.myhuaweicloud.com");
  await assert.rejects(() => client.deleteDnsRecord("zone", "rr#2"), /刷新/);
  assert.deepEqual(mutations, []);
});
test("Huawei batch deletes selected values after index shifts and leaves the remaining values and metadata", async t => {
  const f = await fixture(t, "huaweicloud");
  await f.manager.executeRaw("UPDATE domains_cache SET remote_id='zone' WHERE id=42");
  let rr = { id: "rr", name: "fixture.example.", type: "A", line: "default_view", ttl: 900,
    records: ["192.0.2.10", "192.0.2.20", "192.0.2.30"] };
  const methods: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    const endpoint = new URL(input).pathname;
    if (init.method === "GET") return Response.json(endpoint.endsWith("/rr") ? rr : { recordsets: [rr] });
    methods.push(String(init.method));
    assert.equal(init.method, "PUT");
    const {records, ttl, ...other} = JSON.parse(String(init.body));
    assert.equal(ttl, rr.ttl);
    assert.deepEqual(other, {});
    rr = { ...rr, records };
    return Response.json(rr);
  });
  await f.manager.setCache(dnsKey, JSON.stringify([{id: "rr#0", type: "A", content: rr.records[0]}]));
  const r = await f.call("domains/42/dns");
  const { records } = await r.json() as { records: { id: string; content: string }[] };
  assert.equal(records.length, 3, "legacy cache must be refreshed");
  const result = await f.call("domains/42/dns/batch-delete", "POST", { records: [records[0], records[2]] });
  const counts = await result.json() as { success_count: number; fail_count: number };
  assert.deepEqual([counts.success_count, counts.fail_count], [2, 0]);
  assert.deepEqual(rr.records, ["192.0.2.20"]);
  assert.deepEqual(methods, ["PUT", "PUT"]);
  assert.equal(rr.line, "default_view");
  const stale = await f.call(`domains/42/dns/${encodeURIComponent(records[2].id)}`, "DELETE");
  assert.equal(stale.status, 400);
  assert.deepEqual(rr.records, ["192.0.2.20"]);
  assert.deepEqual(methods, ["PUT", "PUT"]);
});
test("a Huawei value whose recordset cannot be read must cause no upstream writes", async t => {
  const client = new HuaweiCloudClient("fixture-key", "fixture-secret", "dns.myhuaweicloud.com");
  let readable = true;
  const writes: string[] = [];
  t.mock.method(globalThis, "fetch", async (_input: string, init: RequestInit) => {
    if (init.method !== "GET") { writes.push(String(init.method)); return new Response(null, { status: 204 }); }
    return readable ? Response.json({recordsets: [{id: "rr", name: "fixture.example.", type: "A", ttl: 600, records: ["192.0.2.10"]}]})
      : Response.json({error_code: "fixture"}, {status: 503});
  });
  const record = (await client.listDnsRecords("zone")).records![0];
  readable = false;
  await assert.rejects(() => client.deleteDnsRecord("zone", record.id), /刷新/);
  assert.deepEqual(writes, []);
});
test("cache hit needs neither a decrypted client nor an upstream request", async t => {
  const f = await fixture(t);
  await f.manager.executeRaw("UPDATE accounts SET api_secret='fixture-unreadable' WHERE id=1");
  await f.manager.setCache(dnsKey,"[]");
  const fetch = t.mock.method(globalThis,"fetch",async () => { throw new Error("unexpected upstream"); });
  assert.equal((await f.call("domains/42/dns")).status,200); assert.equal(fetch.mock.callCount(),0);
});
test("full quota read returns its own upstream result but cannot overwrite a newer partial refresh", async t => {
  const f = await fixture(t);
  t.mock.method(globalThis,"fetch",async () => {
    await f.manager.setCache("api_cache:quota",'[{"account_id":1,"total":18}]');
    return Response.json({success:true,quota:{total:12}});
  });
  const result = await f.call("quota?refresh=1");
  assert.equal((await result.json() as {quotas:{total:number}[]}).quotas[0].total,12);
  assert.equal(JSON.parse((await f.manager.getCache("api_cache:quota"))!)[0].total,18);
});
test("a confirmed DNS write remains successful through an audit outage and publishes current records and status", async t => {
  const f = await fixture(t); let posts = 0;
  f.sqlite.exec("CREATE TRIGGER fail_audit BEFORE INSERT ON audit_logs BEGIN SELECT RAISE(ABORT,'local fixture'); END");
  t.mock.method(globalThis,"fetch",async (_url: string, init: RequestInit) => {
    if (init.method === "POST") { posts++; return Response.json({success:true}); }
    return Response.json({success:true,records:[{type:"A",content:"192.0.2.1"}]});
  });
  const result = await f.call("domains/42/dns","POST",item);
  assert.equal(result.status,200); assert.equal((await result.json() as {local_updated:boolean}).local_updated,true);
  assert.equal(posts,1); assert.equal((await f.manager.getDomainById(42))?.status,"已解析");
  assert.equal(JSON.parse((await f.manager.getCache(dnsKey))!)[0].content,"192.0.2.1");
});
for (const method of ["GET","PUT"] as const) {
  test(`DigitalPlat NS ${method} cannot overwrite either cache on a changed remote identity`, async t => {
    const f = await fixture(t,"digitalplat");
    const change = async () => { await f.manager.executeRaw("UPDATE domains_cache SET remote_id='other.example' WHERE id=42"); };
    t.mock.method(DigitalPlatClient.prototype,"getDomainNameservers", async () => { await change(); return ["ns.example"]; });
    t.mock.method(DigitalPlatClient.prototype,"updateNameservers", async () => { await change(); return { success: true }; });
    for (const k of ["dp_ns:","dp_ns_sync:"]) await f.manager.setCache(k+host,'["current"]');
    const r = await f.call("domains/42/nameservers?refresh=1",method, method === "PUT" ? {nameservers:["ns.example"]} : undefined);
    assert.equal(r.status, method === "GET" ? 409 : 200);
    if (method === "PUT") assert.equal((await r.json() as {local_updated:boolean}).local_updated,false);
    for (const k of ["dp_ns:","dp_ns_sync:"]) assert.equal(await f.manager.getCache(k+host),'["current"]');
  });
}
test("failed final NS state update rolls back both cache entries without replaying a confirmed upstream write", async t => {
  const f = await fixture(t,"digitalplat");
  f.sqlite.exec("CREATE TRIGGER fail_state BEFORE UPDATE OF has_dns ON domains_cache BEGIN SELECT RAISE(ABORT,'injected state failure'); END");
  const write = t.mock.method(DigitalPlatClient.prototype,"updateNameservers",async () => ({success:true}));
  const res = await f.call("domains/42/nameservers","PUT",{nameservers:["ns.example"]});
  assert.equal((await res.json() as {local_updated:boolean}).local_updated,false);
  assert.equal(write.mock.callCount(),1);
  for (const k of ["dp_ns:","dp_ns_sync:"]) assert.equal(await f.manager.getCache(k+host),null);
});
for (const point of ["preflight","response"] as const) {
  test(`DNSHE delete preserves replacement inventory and cache when ownership changes at ${point}`, async t => {
    const f = await fixture(t);
    await f.manager.setCache(dnsKey,"[]");
    let posts = 0;
    t.mock.method(globalThis,"fetch", async (_url: string, init: RequestInit) => {
      if (init.method === "POST") posts++;
      if ((init.method === "POST") === (point === "response")) await f.rebind();
      return Response.json({success:true,records:[]});
    });
    const res = await f.call("domains/42/delete","POST",{confirm_domain:host});
    assert.equal(posts,point === "response" ? 1 : 0);
    assert.equal(res.ok,point === "response");
    assert.ok(await f.manager.getDomainById(42)); assert.equal(await f.manager.getCache(dnsKey),"[]");
  });
}
test("an old domain create acknowledgement has no jump target on a replacement binding", async t => {
  const f = await fixture(t,"cloudflare");
  const send = t.mock.method(CloudflareClient.prototype,"createZone",async () => {
    await f.rebind(); return {id:"zone",name:"added.example",status:"active"};
  });
  const r = await f.call("domains","POST",{account_id:1,domain:"added.example"});
  const data = await r.json() as {success:boolean;local_updated:boolean;domain_id?:number};
  assert.deepEqual([data.success,data.local_updated,data.domain_id],[true,false,undefined]); assert.equal(send.mock.callCount(),1);
  assert.equal(f.sqlite.prepare("SELECT count(*) n FROM domains_cache").get()?.n,1);
});
test("date override cannot be applied to a moved or removed zone; alias-only change is allowed", async t => {
  const f = await fixture(t,"cloudflare"), op = (await f.manager.openDomainObservation(42))!;
  await f.manager.updateAccount(1,"renamed");
  await op.dateOverride({registered_at:old,expires_at:"",source:"fixture"});
  await f.rebind();
  await assert.rejects(() => op.dateOverride(null),BindingChanged);
  assert.equal((await f.manager.getDateOverrides()).length,1);
});
for (const fault of ["lost reply","rebind","local failure"] as const) {
  test(`manual renewal ${fault}: retain the claim and reconcile by matching GET`, async t => {
    const f = await fixture(t); const sent: string[] = [];
    t.mock.method(globalThis,"fetch",async (url: string) => {
      const action = new URL(url).searchParams.get("action")!; sent.push(action);
      if (action === "get") return Response.json({success:true,subdomain:{...row,expires_at:next}});
      assert.equal(action,"renew");
      if (fault === "lost reply") throw new Error("fixture lost acknowledgement");
      if (fault === "rebind") await f.rebind();
      return Response.json({success:true,new_expires_at:next});
    });
    if (fault === "local failure") f.sqlite.exec("CREATE TRIGGER fail_journal BEFORE UPDATE ON sync_renew_journal BEGIN SELECT RAISE(ABORT,'injected'); END");
    const renew = () => f.call("domains/42/renew","POST",{expected_expiry:old});
    const first = await renew(); assert.equal(first.status, fault === "lost reply" ? 409 : 200);
    assert.equal(f.sqlite.prepare("SELECT status FROM sync_renew_journal").get()?.status,"attempting");
    assert.equal((await f.manager.getDomainById(42))?.expires_at,old);
    if (fault === "local failure") f.sqlite.exec("DROP TRIGGER fail_journal");
    assert.equal((await renew()).status,200);
    assert.equal((await f.manager.getDomainById(42))?.expires_at,next);
    assert.equal(f.sqlite.prepare("SELECT status FROM sync_renew_journal").get()?.status,"confirmed");
    assert.equal((await renew()).status,200); assert.deepEqual(sent,["renew","get","get"]);
  });
}
for (const change of ["rebind","add","remove","alias"] as const) {
  test(`whole quota refresh uses current membership and aliases across ${change}`, async t => {
    const f = await fixture(t); await f.add(2);
    await f.manager.setCache("api_cache:quota",'[{"sentinel":1}]');
    const read = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
      if (new Headers(init.headers).get("X-API-Key") === "key-1") {
        if (change === "rebind") await f.rebind();
        if (change === "add") await f.add(3);
        if (change === "remove") await f.manager.executeRaw("DELETE FROM accounts WHERE id=1");
        if (change === "alias") await f.manager.updateAccount(1,"renamed");
      }
      return Response.json({success:true,quota:{total:10}});
    });
    const r = await f.call("quota?refresh=1");
    assert.equal(r.status,200); assert.equal(read.mock.callCount(),2);
    const { quotas } = await r.json() as {quotas: {account_id:number; alias:string; total?:number; error?:string}[]};
    assert.deepEqual(quotas.map(q => q.account_id),change === "remove" ? [2] : change === "add" ? [1,2,3] : [1,2]);
    const cached = JSON.parse((await f.manager.getCache("api_cache:quota"))!);
    if (change === "alias") { assert.equal(quotas[0].alias,"renamed"); assert.deepEqual(cached,quotas); }
    else {
      assert.deepEqual(cached,[{sentinel:1}]);
      if (change !== "remove") assert.ok(quotas.find(q => q.account_id === (change === "add" ? 3 : 1))?.error);
    }
  });
}
