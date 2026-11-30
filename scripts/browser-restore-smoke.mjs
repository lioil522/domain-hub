// Optional local acceptance against the selfhost build. Uses only synthetic
// data, fresh loopback servers and an ephemeral Chromium profile.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE
  ? pathToFileURL(path.resolve(process.env.PLAYWRIGHT_MODULE)).href : "playwright-core");
const root = path.resolve(import.meta.dirname, "..");
const dir = await mkdtemp(path.join(process.env.SMOKE_TEMP || tmpdir(), "domain-hub-browser-restore-"));
const key = randomUUID(), setup = randomUUID(), password = randomUUID(), username = "local-test";
const block = path.join(dir, "offline.mjs");
await writeFile(block, `globalThis.fetch = async () => { throw new Error("Fixture has no upstream network"); };`);
let child, browser, sqlite;
async function stop() {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child,"exit"); child.kill(); await exited;
}
async function start(dataDir) {
  // No inherited database, upstream credentials, proxy trust or cron config.
  const env = { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, HOME: dir, TEMP: dir, TMP: dir,
    HOST:"127.0.0.1", PORT:"0", DISABLE_CRON:"1", DATA_DIR:dataDir, STATIC_DIR:path.join(root,"frontend/dist"),
    AES_KEY:key, SETUP_TOKEN:setup };
  child = spawn(process.execPath,["--import",pathToFileURL(block).href,path.join(root,"dist-node/server.mjs")],
    {env,cwd:dir,stdio:["ignore","pipe","pipe"]});
  return new Promise((resolve,reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error("Loopback fixture startup timed out")),20000);
    child.once("error",e => { clearTimeout(timer); reject(e); });
    child.once("exit",code => { clearTimeout(timer); reject(new Error(`Fixture exited: ${code}`)); });
    child.stdout.on("data",b => {
      output = (output+b).slice(-2048); const url = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      if (url) { clearTimeout(timer); resolve(url); }
    });
    child.stderr.resume();
  });
}
try {
  const data = path.join(dir,"original"), copy = path.join(dir,"restored");
  await mkdir(data); await mkdir(copy);
  const base = await start(data);
  const auth = await fetch(`${base}/api/auth/setup`,{method:"POST",headers:{"Content-Type":"application/json",Authorization:`Bearer ${setup}`},
    body:JSON.stringify({username,password})});
  assert.equal(auth.status,200);
  const { session_token } = await auth.json();
  assert.ok(session_token);
  sqlite = new DatabaseSync(path.join(data,"domain-hub.db"));
  sqlite.exec("PRAGMA busy_timeout=5000");
  const count = () => sqlite.prepare("SELECT COUNT(*) n FROM custom_domains").get().n;
  const file = { name:"fixture.json",mimeType:"application/json",buffer:Buffer.from(JSON.stringify({version:1,data:{
    accounts:[{id:1,alias:"offline",provider:"custom",api_key:"custom:fixture",api_secret:"plain:Zml4dHVyZQ=="}],
    custom_domains:Array.from({length:601},(_,i)=>({id:i+1,group_id:1,account_id:null,full_domain:`name${i}.example`,expires_at:"2035-01-01"})),
  }})) };
  browser = await chromium.launch({executablePath:process.env.CHROME_PATH,headless:true,args:["--disable-background-networking"]});
  const context = await browser.newContext({viewport:{width:1440,height:1000},serviceWorkers:"block"});
  const page = await context.newPage(); let interrupted = false;
  await context.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== base) return route.abort();
    if (!interrupted && /\/restore\/[^/]+\/chunks\/1$/.test(url.pathname)) {
      interrupted = true; return route.fulfill({status:503,contentType:"application/json",body:'{"success":false,"message":"fixture interruption"}'});
    }
    return route.continue();
  });
  await page.goto(base);
  await page.getByPlaceholder("管理员用户名").fill(username);
  await page.getByPlaceholder("登录密码").fill(password);
  await page.getByRole("button",{name:"登录",exact:true}).click();
  async function preview() {
    const open = page.getByRole("button",{name:"导入数据",exact:true});
    if (!await open.isVisible()) await page.getByText("设置",{exact:true}).first().click();
    await open.click();
    await page.locator('input[type="file"]').setInputFiles(file);
    await page.getByRole("button",{name:"验证并预览"}).click();
  }
  await preview(); await page.getByRole("alert").filter({hasText:"fixture interruption"}).waitFor();
  assert.equal(count(),0);
  const first = sqlite.prepare("SELECT id,next_chunk FROM restore_sessions").get();
  assert.equal(first.next_chunk,1);
  await page.reload(); await preview();
  await page.getByRole("button",{name:"确认合并导入"}).waitFor();
  assert.deepEqual(sqlite.prepare("SELECT id,status FROM restore_sessions").all().map(r=>[r.id,r.status]),[[first.id,"ready"]]);
  assert.equal(count(),0);
  await page.getByRole("button",{name:"确认合并导入"}).click();
  await page.getByRole("dialog",{name:"导入数据"}).waitFor({state:"hidden"});
  assert.equal(count(),601);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM restore_chunks").get().n,0);
  assert.doesNotMatch(sqlite.prepare("SELECT api_secret FROM accounts WHERE id=1").get().api_secret,/^plain:/);
  await browser.close(); browser = null;
  sqlite.prepare("VACUUM INTO ?").run(path.join(copy,"domain-hub.db"));
  sqlite.close(); sqlite = null; await stop();
  const restored = await start(copy);
  assert.equal((await fetch(`${restored}/healthz`)).status,200);
  const pageApi = await fetch(`${restored}/api/domains/page?provider=custom`,{headers:{Authorization:`Bearer ${session_token}`}});
  assert.equal(pageApi.status,200);
  sqlite = new DatabaseSync(path.join(copy,"domain-hub.db"),{readOnly:true});
  assert.equal(count(),601); assert.equal(sqlite.prepare("PRAGMA integrity_check").get().integrity_check,"ok");
  assert.equal(sqlite.prepare("SELECT status FROM restore_sessions WHERE id=?").get(first.id).status,"committed");
  console.log("[browser-restore] interrupted after chunk 0; same session resumed; 0 rows before confirmation, 601 after commit; separate SQLite backup booted with original fixture key and session");
} finally {
  sqlite?.close(); await browser?.close(); await stop();
  await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});
}
