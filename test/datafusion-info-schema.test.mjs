import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DataType, SessionContext } from "datafusion-typescript";

test("DataFusion writes typed project metadata and retains runtime history using only its Parquet engine", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-datafusion-info-"));
  const session = new SessionContext();
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      assert.notEqual(specifier, "@duckdb/node-api");
      return next(specifier, context);
    },
  });
  t.after(async () => {
    hooks.deregister();
    await session.close();
    await rm(root, { recursive: true, force: true });
  });
  const { loadProject } = await import("../dist/config/project.js");
  const { discoverProject } = await import("../dist/project/discover.js");
  const { writeInformationSchemaArtifact, queryInformationSchema } = await import("../dist/project/info-schema.js");
  await mkdir(path.join(root, "models"));
  await writeFile(path.join(root, "dbt_project.yml"), "name: analytics\nversion: '1.0'\nconfig-version: 2\n");
  await writeFile(path.join(root, "models/orders.sql"), "select 1 as id");
  await writeFile(path.join(root, "models/schema.yml"), "version: 2\nmodels:\n  - name: orders\n    config:\n      tags: [alpha, beta]\n");
  const project = await loadProject(root);
  const discovered = await discoverProject(project, { partialParse: false });
  const uniqueId = discovered.nodes[0].uniqueId;
  const startedAt = new Date("2026-01-01T00:00:00Z");
  const write = (invocationId, status, completed, bytesScanned) =>
    writeInformationSchemaArtifact({
      project,
      discovered,
      adapterType: "datafusion",
      runtime: {
        invocationId,
        startedAt,
        command: "run",
        args: { select: "orders" },
        results: [{ unique_id: uniqueId, status, execution_time: 0.25, timing: [{ completed_at: completed }], adapter_response: { batch_results: [1] } }],
        freshnessResults: [{ unique_id: "source.analytics.raw.orders", status, timing: [] }],
        adapterQueries: [{ uniqueId, queryIndex: 1, querySql: "select 1", startedAt, completedAt: startedAt, bytesScanned }],
      },
    });
  const directory = await write("second", "error", "2026-01-02T00:00:00.123456Z", 10);
  const file = (name) => path.join(directory, `${name}.parquet`);
  const read = (name) => session.readParquet(file(name));
  const [model] = await read("dbt.models").toRows();
  assert.equal(model.enabled, true);
  assert.deepEqual(model.tags, ["alpha", "beta"]);
  assert.deepEqual(JSON.parse(model.config).tags, model.tags);
  const empty = await read("dbt.seeds");
  assert.equal(await empty.count(), 0);
  assert.equal(empty.schema.field("tags").type.kind, "List");
  assert.equal(empty.schema.field("ingested_at").type.unit, "Microsecond");

  // Simulate an earlier artifact with an extra column and a decimal execution time.
  await session
    .fromRows([{ unique_id: "old", invocation_id: "old", execution_time: "0.50", note: "kept" }], {
      unique_id: DataType.Utf8,
      invocation_id: DataType.Utf8,
      execution_time: DataType.Decimal128(10, 2),
      note: DataType.Utf8,
    })
    .writeParquet(file("dbt_rt.run_results"));
  const timestamp = "2026-01-02T00:00:00.123457Z";
  await write("second", "success", timestamp, 5000000000);
  await write("first", "warn", "2026-01-02T00:00:00.123456Z", 42);
  const results = await read("dbt_rt.run_results").toRows();
  assert.equal(results.length, 3);
  assert.equal(results.find((row) => row.unique_id === "old").note, "kept");
  assert.equal(results.find((row) => row.unique_id === "old").execution_time, 0.5);
  const latest = await read("dbt_rt.run_results_latest").toRows({ dates: "string" });
  assert.equal(latest.length, 2);
  const order = latest.find((row) => row.unique_id === uniqueId);
  assert.equal(order.status, "success");
  assert.equal(order.created_at, timestamp.slice(0, -1));
  assert.deepEqual(JSON.parse(order.batch_results), [1]);
  assert.equal(await read("dbt_rt.invocations").count(), 2);
  assert.deepEqual((await read("dbt_rt.freshness").toRows()).map((row) => row.status).sort(), ["success", "warn"]);
  assert.deepEqual(
    (await read("dbt_rt.adapter_queries").toRows()).map((row) => row.bytes_scanned).sort((a, b) => a - b),
    [42, 5000000000],
  );
  const query = { project, discovered, adapterType: "datafusion", limit: 1 };
  const info = await queryInformationSchema({ ...query, view: "dbt.models" });
  assert.equal(info.rows[0][info.columns.indexOf("name")], "orders");
  const inline = await queryInformationSchema({
    ...query,
    renderQuery: (tables) => `select name, status from ${tables.get("dbt.models")} join ${tables.get("dbt_rt.run_results_latest")} using(unique_id)`,
  });
  assert.deepEqual(inline.rows, [["orders", "success"]]);
});
