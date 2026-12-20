import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { explainDbtState } from "../dist/project/state-explain.js";

async function withDirectory(action) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-state-explain-"));
  const originalOverride = process.env.RUN_CACHE_LOG_DIR_OVERRIDE;
  const originalPrefix = process.env.RUN_CACHE_LOG_PREFIX;
  delete process.env.RUN_CACHE_LOG_DIR_OVERRIDE;
  delete process.env.RUN_CACHE_LOG_PREFIX;
  try {
    await action(root);
  } finally {
    if (originalOverride === undefined) delete process.env.RUN_CACHE_LOG_DIR_OVERRIDE;
    else process.env.RUN_CACHE_LOG_DIR_OVERRIDE = originalOverride;
    if (originalPrefix === undefined) delete process.env.RUN_CACHE_LOG_PREFIX;
    else process.env.RUN_CACHE_LOG_PREFIX = originalPrefix;
    await rm(root, { recursive: true, force: true });
  }
}

function directRecord(overrides = {}) {
  return {
    version: 1,
    node_unique_id: "model.analytics.orders",
    status: "miss",
    reason: "changed",
    details: ["body changed"],
    ...overrides,
  };
}

async function writeLog(filePath, records) {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, records.map((record) => JSON.stringify(record)).join("\n"));
}

test("selects the newest matching response log and renders direct records", async () => {
  await withDirectory(async (root) => {
    const logDirectory = path.join(root, "logs", "run_cache");
    await writeLog(path.join(logDirectory, "responses_20250101.jsonl"), [directRecord({ node_unique_id: "model.analytics.old", status: "hit" })]);
    await writeLog(path.join(logDirectory, "responses_20250102.jsonl"), [
      directRecord({ node_unique_id: "model.analytics.zebra", status: "hit", reason: "cached", execution_id: "run-1" }),
      directRecord({ node_unique_id: "model.analytics.alpha", status: "miss", execution_decision_id: "decision-2" }),
    ]);
    await writeLog(path.join(logDirectory, "ignored.jsonl"), [directRecord()]);
    const output = await explainDbtState({ projectDirectory: root });
    assert.match(output, /HIT model\.analytics\.zebra - cached/);
    assert.match(output, /MISS model\.analytics\.alpha - changed/);
    assert.doesNotMatch(output, /model\.analytics\.old/);

    process.env.RUN_CACHE_LOG_PREFIX = "ignored";
    assert.match(await explainDbtState({ projectDirectory: root }), /MISS model\.analytics\.orders - changed/);
  });
});

test("reads explicit paths and filters by names, FQNs, glob patterns, and exclusions", async () => {
  await withDirectory(async (root) => {
    const filePath = path.join(root, "logs", "run_cache", "custom.jsonl");
    await writeLog(filePath, [
      directRecord({ node_unique_id: "model.analytics.orders", status: "miss" }),
      directRecord({ node_unique_id: "model.analytics.order_items", status: "hit" }),
      directRecord({ node_unique_id: "seed.analytics.products", status: "skipped" }),
    ]);
    const file = path.relative(root, filePath);
    assert.match(await explainDbtState({ projectDirectory: root, logFile: file, select: "fqn:orders" }), /model\.analytics\.orders/);
    assert.doesNotMatch(await explainDbtState({ projectDirectory: root, logFile: file, select: "fqn:orders" }), /order_items/);
    assert.match(await explainDbtState({ projectDirectory: root, logFile: file, select: "model.analytics.order*" }), /order_items/);
    assert.doesNotMatch(
      await explainDbtState({ projectDirectory: root, logFile: file, select: "model.analytics.*", exclude: "fqn:orders" }),
      /model\.analytics\.orders/,
    );
    assert.match(await explainDbtState({ projectDirectory: root, logFile: file, select: "fqn:missing" }), /No nodes found matching/);
    await assert.rejects(explainDbtState({ projectDirectory: root, logFile: file, select: "tag:critical" }), (error) => error.code === "CLI_USAGE");
    await assert.rejects(explainDbtState({ projectDirectory: root, logFile: file, select: "[z-a]" }), (error) => error.code === "CLI_USAGE");
  });
});

test("renders structured run logs and verbose node details", async () => {
  await withDirectory(async (root) => {
    const filePath = path.join(root, "logs", "run_cache", "structured.jsonl");
    const records = [
      {
        entry_type: "run_start",
        start_timestamp_utc: "2025-01-01T00:00:00Z",
        run_config: {
          profile_name: "analytics",
          target_name: "prod",
          defer_to_target: "main",
          freshness_tolerance_seconds: 30,
          tolerate_nondeterminism: true,
          clone_incremental_in_dev: "auto",
          metadata_cache_ttl_seconds: 5,
          org_id: "org-1",
          snowflake_get_view_ddl_override: "custom_get_view_ddl",
          select: ["tag:daily"],
          exclude: ["tag:slow"],
        },
      },
      {
        entry_type: "node",
        node_unique_id: "model.analytics.orders",
        node_name: "orders",
        execution_decision_id: "decision-1",
        node_info: {
          fqn: "warehouse.main.orders",
          node_resource_type: "model",
          is_table: true,
          is_full_refresh: true,
          dev_clone: { source_table_fqn: "prod.orders", target_table_fqn: "dev.orders" },
          deferrals: { "prod.raw.orders": "dev.raw.orders" },
        },
      },
      { entry_type: "execution_confirmed", node_unique_id: "model.analytics.orders", execution_id: "execution-1" },
      { entry_type: "node", node_unique_id: "snapshot.analytics.snap", node_name: "snap", node_info: { node_resource_type: "snapshot" } },
      { entry_type: "node", node_unique_id: "seed.analytics.seed", node_name: "seed", node_info: { node_resource_type: "seed" } },
      { entry_type: "node", node_unique_id: "model.analytics.ephemeral", node_name: "ephemeral", node_info: { is_ephemeral: true } },
      { entry_type: "node", node_unique_id: "model.analytics.incremental", node_name: "incremental", node_info: { is_incremental_or_snapshot: true } },
      { entry_type: "node", node_unique_id: "model.analytics.view", node_name: "view", node_info: { is_view: true } },
      { entry_type: "node", node_unique_id: "model.analytics.other", node_name: "other", node_info: { is_table: false } },
    ];
    await writeLog(filePath, records);
    const output = await explainDbtState({ projectDirectory: root, logFile: filePath, verbose: true });
    assert.match(output, /started at: 2025-01-01T00:00:00Z/);
    assert.match(output, /profile: analytics/);
    assert.match(output, /organization: org-1/);
    assert.match(output, /select: tag:daily/);
    assert.match(output, /exclude: tag:slow/);
    assert.match(output, /UNKNOWN model\.analytics\.orders - dbt State explain details unavailable/);
    assert.match(output, /materialization: snapshot/);
    assert.match(output, /materialization: seed/);
    assert.match(output, /materialization: ephemeral/);
    assert.match(output, /materialization: incremental/);
    assert.match(output, /materialization: view/);
    assert.match(output, /materialization: other/);
    assert.match(output, /dev clone: prod\.orders -> dev\.orders/);
    assert.match(output, /deferred relation: prod\.raw\.orders -> dev\.raw\.orders/);
    assert.doesNotMatch(await explainDbtState({ projectDirectory: root, logFile: filePath }), /materialization:/);
  });
});

test("reports empty, missing, malformed, and unreadable explain logs", async () => {
  await withDirectory(async (root) => {
    assert.equal(await explainDbtState({ projectDirectory: root }), "No log files found.");
    const empty = path.join(root, "empty.jsonl");
    await writeFile(empty, "\n  \n");
    assert.equal(await explainDbtState({ projectDirectory: root, logFile: empty }), "No dbt State explain records found.");
    await assert.rejects(explainDbtState({ projectDirectory: root, logFile: "missing.jsonl" }), (error) => error.code === "STATE_EXPLAIN_LOG_NOT_FOUND");
    await assert.rejects(explainDbtState({ projectDirectory: root, logFile: root }), (error) => error.code === "STATE_EXPLAIN_LOG_READ_FAILED");

    const filePath = path.join(root, "invalid.jsonl");
    await writeFile(filePath, "{bad json}\n");
    await assert.rejects(
      explainDbtState({ projectDirectory: root, logFile: filePath }),
      (error) => error.code === "STATE_EXPLAIN_LOG_INVALID" && error.filePath === filePath,
    );
    await writeLog(filePath, [null]);
    await assert.rejects(explainDbtState({ projectDirectory: root, logFile: filePath }), /record must be a JSON object/);
    await writeLog(filePath, [directRecord({ version: 2 })]);
    await assert.rejects(explainDbtState({ projectDirectory: root, logFile: filePath }), /expected version 1/);
    await writeLog(filePath, [directRecord({ details: [1] })]);
    await assert.rejects(explainDbtState({ projectDirectory: root, logFile: filePath }), /details must be an array of strings/);
    await writeLog(filePath, [directRecord({ execution_id: 1 })]);
    assert.match(await explainDbtState({ projectDirectory: root, logFile: filePath }), /MISS model\.analytics\.orders/);
  });
});

test("validates structured log entries and run configuration requirements", async () => {
  await withDirectory(async (root) => {
    const filePath = path.join(root, "structured.jsonl");
    for (const records of [
      [{ entry_type: "run_start", run_config: {} }],
      [{ entry_type: "node", node_unique_id: "model.a.x", node_info: {} }],
      [{ entry_type: "node", node_name: "x", node_info: {} }],
      [{ entry_type: "node", node_unique_id: "model.a.x", node_name: "x", node_info: [] }],
      [{ entry_type: "node", node_unique_id: "model.a.x", node_name: "x", node_info: {} }],
      [{ entry_type: "execution_confirmed", node_unique_id: "model.a.x" }],
      [{ entry_type: "unknown" }],
    ]) {
      await writeLog(filePath, records);
      await assert.rejects(explainDbtState({ projectDirectory: root, logFile: filePath }), (error) => error.code === "STATE_EXPLAIN_LOG_INVALID");
    }
    await writeLog(filePath, [{ entry_type: "node", node_unique_id: "model.a.x", node_name: "x", node_info: {} }]);
    await assert.rejects(explainDbtState({ projectDirectory: root, logFile: filePath }), /does not contain a run start entry/);
  });
});

test("uses log path overrides and reports unreadable log directories", async () => {
  await withDirectory(async (root) => {
    const customDirectory = path.join(root, "custom");
    await mkdir(customDirectory);
    await writeLog(path.join(customDirectory, "responses_run.jsonl"), [directRecord()]);
    process.env.RUN_CACHE_LOG_DIR_OVERRIDE = customDirectory;
    assert.match(await explainDbtState({ projectDirectory: root }), /MISS model\.analytics\.orders/);
    process.env.RUN_CACHE_LOG_DIR_OVERRIDE = path.join(root, "not-a-directory");
    await writeFile(process.env.RUN_CACHE_LOG_DIR_OVERRIDE, "file");
    await assert.rejects(explainDbtState({ projectDirectory: root }), (error) => error.code === "STATE_EXPLAIN_LOG_READ_FAILED");
  });
});

test("resolves fallback log files and handles literal and character-class selectors", async () => {
  await withDirectory(async (root) => {
    const logDirectory = path.join(root, "custom-logs", "run_cache");
    await writeLog(path.join(logDirectory, "run.jsonl"), [
      directRecord({ node_unique_id: "model.analytics.orders", status: "hit", details: undefined }),
      directRecord({ node_unique_id: "model.analytics.order_items", status: "unknown", details: undefined }),
    ]);
    const options = { projectDirectory: root, logPath: "custom-logs", logFile: "run.jsonl" };
    assert.match(await explainDbtState({ ...options, select: "fqn:order??" }), /No nodes found/);
    assert.match(await explainDbtState({ ...options, select: "fqn:order[s]" }), /HIT model\.analytics\.orders/);
    assert.match(await explainDbtState({ ...options, select: "order[" }), /No nodes found/);
    assert.match(await explainDbtState({ ...options, select: "order?tems" }), /No nodes found/);
    assert.match(await explainDbtState({ ...options, select: "order_items", verbose: true }), /UNKNOWN model\.analytics\.order_items/);
  });
});

test("renders default run settings and ignores malformed optional fields", async () => {
  await withDirectory(async (root) => {
    const logFile = path.join(root, "structured.jsonl");
    await writeLog(logFile, [
      { entry_type: "run_start", start_timestamp_utc: "2025-01-01", run_config: { select: [null], exclude: "all" } },
      { entry_type: "node", node_unique_id: "model.a.x", node_name: "x", execution_decision_id: null, node_info: { deferrals: { missing: null } } },
    ]);
    const output = await explainDbtState({ projectDirectory: root, logFile, verbose: true });
    assert.match(output, /freshness tolerance: 0 seconds/);
    assert.match(output, /metadata cache TTL: 0 seconds/);
    assert.match(output, /materialization: table/);
    assert.doesNotMatch(output, /deferred relation:/);
  });
});
