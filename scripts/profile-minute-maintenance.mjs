// Local workerd + ephemeral D1 only. Exercise the deployed scheduled handler;
// no remote resource ID, provider credentials or actual notification target.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const root = fileURLToPath(new URL("../", import.meta.url));
const config = await readFile(new URL("../wrangler.toml", import.meta.url), "utf8");
const compatibilityDate = config.match(/^compatibility_date\s*=\s*"([^"]+)"/m)[1];
const { outputFiles } = await build({ absWorkingDir: root, entryPoints: ["scripts/performance/maintenance-harness.ts"],
  bundle: true, write: false, format: "esm", target: "es2022" });
const mf = new Miniflare(convertV4MiniflareOptions({ name: "minute-cost-fixture", modules: true, compatibilityDate,
  script: outputFiles[0].text, d1Databases: ["DB"], outboundService() { throw new Error("Unexpected provider request in minute benchmark"); } }));
try {
  const res = await mf.dispatchFetch("http://local.test/");
  assert.equal(res.status, 200, await res.clone().text());
  for (const [scenario, statements] of Object.entries(await res.json())) {
    const sum = (field) => statements.reduce((n, row) => n + row[field], 0);
    console.log(JSON.stringify({ scenario, statements: statements.length, rowsRead: sum("read"), rowsWritten: sum("written"),
      ...(process.argv.includes("--trace") ? { trace: statements } : {}) }));
    if (process.argv.includes("--check")) {
      if (["disabled","completed","history"].includes(scenario)) {
        assert.ok(statements.length <= (scenario === "disabled" ? 3 : 4) && sum("read") < 64, `Idle budget exceeded: ${scenario}`);
        assert.equal(sum("written"),0,scenario);
      }
      if (scenario === "oldHistory") assert.ok(sum("written") < 10, "Compacted history rewritten");
    }
  }
} finally { await mf.dispose(); }
