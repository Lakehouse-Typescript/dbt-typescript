import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AdbcAdapter } from "../dist/adapter/adbc/adbc-adapter.js";
import { registerAdapter } from "../dist/adapter/registry.js";
import { runSnowflakeAnalyticsCommand } from "../dist/snowflake/cli.js";

const range = ["--start-time", "2026-01-01", "--end-time", "2026-01-03"];

test("compiles Snowflake analytics queries and validates options", async (t) => {
  const logs = [];
  t.mock.method(console, "log", (value) => logs.push(value));
  assert.equal(await runSnowflakeAnalyticsCommand(["--help"]), 0);
  assert.equal(await runSnowflakeAnalyticsCommand(["--version"]), 0);
  assert.equal(await runSnowflakeAnalyticsCommand(["warehouse-usage", ...range, "--compile", "--grain", "hour", "--warehouse", "WH"]), 0);
  assert.match(logs.at(-1), /DATE_TRUNC\('hour', start_time\)/);
  assert.equal(await runSnowflakeAnalyticsCommand(["query-performance", ...range, "--compile", "--user", "me", "--query-tag", "nightly"]), 0);
  assert.match(logs.at(-1), /query_tag = 'nightly'/);
  for (const args of [
    ["unknown"],
    ["warehouse-usage", "--user", "me"],
    ["warehouse-usage", "--grain", "week"],
    ["warehouse-usage", "--limit", "0"],
    ["warehouse-usage", "--output", "xml"],
    ["warehouse-usage", "--csv"],
    ["warehouse-usage", "--compile", "--output", "json"],
    ["warehouse-usage", "--unknown"],
    ["warehouse-usage", "--warehouse"],
  ])
    await assert.rejects(runSnowflakeAnalyticsCommand(args), (error) => error.code === "CLI_USAGE", args.join(" "));
});

test("formats analytics results and closes the connection after errors", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-snowflake-cli-"));
  const logs = [];
  const events = [];
  for (const method of ["log", "table"]) t.mock.method(console, method, (value) => logs.push(value));
  let fail = false;
  class Warehouse extends AdbcAdapter {
    constructor() {
      super("snowflake");
    }
    async connect() {
      events.push("connect");
    }
    async close() {
      events.push("close");
    }
    async execute() {
      events.push("execute");
      if (fail) throw new Error("query failed");
      return { columns: ["warehouse", "credits", "date", "note"], rows: [["WH", 12n, new Date("2026-01-01Z"), 'a,"b"']], rowCount: 1 };
    }
  }
  registerAdapter("snowflake", () => new Warehouse(), { replace: true });
  try {
    await mkdir(path.join(root, "profiles"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: analytics\nversion: '1.0'\nconfig-version: 2\nprofile: analytics\n");
    await writeFile(
      path.join(root, "profiles/profiles.yml"),
      "analytics:\n  target: dev\n  outputs:\n    dev:\n      type: snowflake\n      account: example\n      user: example\n      password: example\n      database: analytics\n      schema: public\n      warehouse: WH\n",
    );
    const opts = ["--project-dir", root, "--profiles-dir", path.join(root, "profiles"), ...range];
    await runSnowflakeAnalyticsCommand(["warehouse-usage", "--output", "json", ...opts]);
    assert.match(logs.at(-1), /"credits": "12"/);
    const file = path.join(root, "result.csv");
    await runSnowflakeAnalyticsCommand(["query-performance", "--csv", file, ...opts]);
    const csv = await readFile(file, "utf8");
    assert.match(csv, /warehouse,credits,date,note/);
    assert.match(csv, /"a,""b"""/);
    await runSnowflakeAnalyticsCommand(["warehouse-usage", "--output", "csv", ...opts]);
    assert.ok(logs.some((line) => typeof line === "string" && line.includes("warehouse,credits")));
    await runSnowflakeAnalyticsCommand(["warehouse-usage", ...opts]);
    assert.ok(Array.isArray(logs.at(-1)));
    fail = true;
    await assert.rejects(runSnowflakeAnalyticsCommand(["warehouse-usage", ...opts]), /query failed/);
    assert.deepEqual(events.slice(-3), ["connect", "execute", "close"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("validates CSV options and requires a Snowflake connection", async () => {
  for (const args of [
    ["warehouse-usage", "--csv", "results.csv", "--output", "json"],
    ["warehouse-usage", "--compile", "--csv", "results.csv"],
  ]) {
    await assert.rejects(runSnowflakeAnalyticsCommand(args), { code: "CLI_USAGE" });
  }
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-snowflake-profile-"));
  try {
    await mkdir(path.join(root, "profiles"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: analytics\nversion: '1.0'\nconfig-version: 2\nprofile: analytics\n");
    const profile = path.join(root, "profiles/profiles.yml");
    const options = ["--project-dir", root, "--profiles-dir", path.dirname(profile), "--profile", "analytics", "--target", "dev"];
    await writeFile(profile, "analytics: {target: dev, outputs: {dev: {type: duckdb, path: ':memory:'}}}\n");
    await assert.rejects(runSnowflakeAnalyticsCommand(["warehouse-usage", ...options]), { code: "SNOWFLAKE_ANALYTICS_ADAPTER_REQUIRED" });
    await writeFile(
      profile,
      "analytics: {target: dev, outputs: {dev: {type: snowflake, account: example, user: example, password: example, database: analytics, schema: public, adapter_package: missing-snowflake-adapter}}}\n",
    );
    await assert.rejects(runSnowflakeAnalyticsCommand(["warehouse-usage", ...options]), { code: "ADAPTER_NOT_FOUND" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("prints empty analytics results and exports null values", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-snowflake-empty-"));
  const logs = [];
  t.mock.method(console, "log", (line) => logs.push(line));
  let rows = [];
  class Warehouse extends AdbcAdapter {
    constructor() {
      super("snowflake");
    }
    async connect() {}
    async close() {}
    async execute() {
      return { columns: ["warehouse", "credits"], rows, rowCount: rows.length };
    }
  }
  registerAdapter("snowflake", () => new Warehouse(), { replace: true });
  try {
    await writeFile(path.join(root, "dbt_project.yml"), "name: analytics\nversion: '1.0'\nconfig-version: 2\nprofile: analytics\n");
    await writeFile(
      path.join(root, "profiles.yml"),
      "analytics: {target: dev, outputs: {dev: {type: snowflake, account: example, user: example, password: example, database: analytics, schema: public}}}\n",
    );
    const options = ["--project-dir", root, "--profiles-dir", root];
    await runSnowflakeAnalyticsCommand(["warehouse-usage", ...options]);
    assert.equal(logs.at(-1), "(no rows)");
    rows = [["WH", null]];
    await runSnowflakeAnalyticsCommand(["query-performance", "--output", "csv", ...options]);
    assert.equal(logs.at(-1), "warehouse,credits\nWH,");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
