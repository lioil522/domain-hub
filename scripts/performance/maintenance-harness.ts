import worker from "../../src/index";
import { DatabaseManager } from "../../src/db";

type Sample = { sql: string; read: number; written: number };
// D1.first() hides meta. Use all() for the measured statements (all first()
// calls in these tick scenarios return at most one row). Capture per-statement
// metadata for batch too, without counting prepare()/bind() as SQL executions.
function trace(db: D1Database, samples: Sample[]): D1Database {
  const lookup = new WeakMap<D1PreparedStatement, { sql: string; stmt: D1PreparedStatement }>();
  const record = (sql: string, r: D1Result) => samples.push({ sql: sql.trim().replace(/\s+/g, " ").slice(0, 110),
    read: r.meta.rows_read, written: r.meta.rows_written });
  function wrap(sql: string, stmt: D1PreparedStatement): D1PreparedStatement {
    const wrapped = new Proxy(stmt, { get(target, key) {
      if (key === "bind") return (...args: unknown[]) => wrap(sql, target.bind(...args));
      if (key === "first" || key === "run" || key === "all") return async (col?: string) => {
        const result = key === "run" ? await target.run() : await target.all();
        record(sql, result);
        return key === "first" ? (col ? result.results[0]?.[col] : result.results[0]) ?? null : result;
      };
      throw new Error(`Unmetered statement method: ${String(key)}`);
    } });
    lookup.set(wrapped, { sql, stmt });
    return wrapped;
  }
  return new Proxy(db, { get(target, key) {
    if (key === "prepare") return (sql: string) => wrap(sql, target.prepare(sql));
    if (key === "batch") return async (statements: D1PreparedStatement[]) => {
      const entries = statements.map(s => lookup.get(s)!);
      const result = await target.batch(entries.map(e => e.stmt));
      result.forEach((r,i) => record(entries[i].sql, r));
      return result;
    };
    return Reflect.get(target,key,target);
  } });
}

async function measure(DB: D1Database) {
  const aesKey = "local-minute-fixture", manager = new DatabaseManager(DB,aesKey);
  if (!await manager.ensureTables()) throw new Error("Fixture schema failed");
  async function tick() {
    const promises: Promise<unknown>[] = [], samples: Sample[] = [];
    await worker.scheduled({ cron: "* * * * *" } as ScheduledEvent, { DB: trace(DB,samples), AES_KEY:aesKey },
      { waitUntil(p: Promise<unknown>) { promises.push(p); }, props: {} } as unknown as ExecutionContext);
    await Promise.all(promises);
    return samples;
  }
  await tick(); // establish cleanup markers
  const disabled = await tick();
  await manager.setAppSetting("webhook_url","https://fixture.invalid/local");
  await tick(); // finish today's empty scan
  const completed = await tick();
  const seq = "WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<1000)";
  await DB.batch([
    DB.prepare(`${seq} INSERT INTO settings(key,value) SELECT 'sess_fixture_'||i,'fixture' FROM seq`),
    DB.prepare(`${seq} INSERT INTO actions(id,type,status) SELECT 'history-'||i,'sync','completed' FROM seq`),
    DB.prepare(`${seq} INSERT INTO sync_work(id,action_id,account_id,alias,fingerprint,status,created_at,updated_at,deadline_at)
      SELECT 'job-'||i,'history-'||i,i,'fixture','x','completed',0,?,0 FROM seq`).bind(Date.now()),
    DB.prepare(`${seq} INSERT INTO notification_outbox(id,event_key,channel,target_id,payload_cipher,status,not_before,deadline_at,created_at,updated_at)
      SELECT 'notice-'||i,'e','webhook','fixture','unused','sent',0,0,0,? FROM seq`).bind(Date.now()),
  ]);
  const history = await tick();
  await DB.prepare("UPDATE cache SET expires_at=0 WHERE key IN ('sync_queue_cleanup','notification_cleanup')").run();
  const cleanup = await tick();
  await DB.batch([
    DB.prepare("UPDATE sync_work SET updated_at=0"),
    DB.prepare("UPDATE cache SET expires_at=0 WHERE key='sync_queue_cleanup'"),
    DB.prepare(`UPDATE sync_work SET cursor='{"phase":"done","rows":[]}' WHERE id='job-1'`),
    DB.prepare("INSERT INTO sync_candidates(job_id,domain_id) VALUES('job-1',1)"),
    DB.prepare("INSERT INTO sync_rows(job_id,domain_id,payload) VALUES('job-1',1,'{}')"),
  ]);
  const oldHistory = await tick();
  const leftover = await DB.prepare(`SELECT EXISTS(SELECT 1 FROM sync_candidates) OR EXISTS(SELECT 1 FROM sync_rows)
    OR EXISTS(SELECT 1 FROM sync_work WHERE id='job-1' AND json_type(cursor,'$.rows') IS NOT NULL) AS pending`).first<{pending:number}>();
  if (leftover?.pending !== 0) throw new Error("Retention did not clean eligible fixture rows");
  return Response.json({ disabled, completed, history, cleanup, oldHistory });
}

export default { async fetch(_request: Request, { DB }: { DB: D1Database }) {
  // Do not let an actual UTC day boundary restart an idle scan mid-benchmark.
  const actualNow = Date.now;
  Date.now = () => Date.UTC(2026, 10, 30, 12);
  try { return await measure(DB); } finally { Date.now = actualNow; }
} };
