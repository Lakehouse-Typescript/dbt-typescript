import assert from "node:assert/strict";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { renderDuckDbExternalViewQuery, resolveDuckDbExternalMaterialization } from "../dist/adapter/duckdb/external-materialization.js";

test("resolves default, local, remote, compressed, and partitioned materializations", () => {
  const parquet = resolveDuckDbExternalMaterialization({ modelName: "orders", externalRoot: "/tmp/dbt-external" });
  assert.equal(parquet.location, "/tmp/dbt-external/orders.parquet");
  assert.equal(parquet.localPath, parquet.location);
  assert.equal(parquet.format, "parquet");
  assert.equal(parquet.copyOptionsSql, "FORMAT 'parquet'");
  assert.deepEqual(parquet.readOptions, { union_by_name: false });
  assert.equal(parquet.needsSentinel, false);
  assert.equal(parquet.csvHeader, true);
  assert.equal(
    renderDuckDbExternalViewQuery(parquet, [{ name: "id", dataType: "INTEGER" }], false),
    "SELECT * FROM read_parquet('/tmp/dbt-external/orders.parquet', union_by_name = false)",
  );

  const csv = resolveDuckDbExternalMaterialization({
    modelName: "orders",
    modelConfig: {
      location: "s3://warehouse/orders.csv.gz",
      options: {
        partition_by: [" region ", '"year"'],
        per_thread_output: "yes",
        compression: "gzip",
        quote: "'",
        null: "NULL",
        custom: { nested: [true, null, 3] },
      },
      csv_read_options: { auto_detect: false, delim: "|" },
    },
  });
  assert.equal(csv.localPath, undefined);
  assert.equal(csv.format, "csv");
  assert.deepEqual(csv.partitionColumns, ["region", "year"]);
  assert.match(csv.copyOptionsSql, /PARTITION_BY \("region", "year"\)/);
  assert.match(csv.copyOptionsSql, /CUSTOM \{'nested': \[true, NULL, 3\]\}/);
  assert.match(csv.readLocation, /orders\.csv\.gz\/\*\/\*\/\*\.csv\.gz$/);
  assert.deepEqual(csv.readOptions, { auto_detect: false, delim: "|", quote: "'", header: true, nullstr: "NULL", compression: "gzip" });
  assert.equal(csv.needsSentinel, true);

  const json = resolveDuckDbExternalMaterialization({
    modelName: "events",
    modelConfig: { location: pathToFileURL("/tmp/events.json.zst").href, options: { header: false } },
  });
  assert.equal(json.format, "json");
  assert.equal(json.localPath, "/tmp/events.json.zst");
  assert.equal(json.copyOptions.compression, "zstd");
  assert.deepEqual(json.readOptions, { auto_detect: true, compression: "zstd" });

  const formatted = resolveDuckDbExternalMaterialization({
    modelName: "exports",
    externalRoot: "s3://warehouse/exports/",
    modelConfig: { format: "JSON", options: { file_size_bytes: 100, file_extension: ".ndjson" } },
  });
  assert.equal(formatted.location, "s3://warehouse/exports/exports.json");
  assert.equal(formatted.readLocation, "s3://warehouse/exports/exports.json/*.ndjson");
  assert.equal(formatted.localPath, undefined);
});

test("renders CSV column names, empty filters, and each supported external reader", () => {
  const csv = resolveDuckDbExternalMaterialization({
    modelName: "orders",
    modelConfig: { format: "csv", location: "/tmp/orders.csv", options: { header: false, partition_by: "region" } },
  });
  const columns = [{ name: "order_id" }, { name: "region" }, { name: 'quoted"name' }];
  const query = renderDuckDbExternalViewQuery(csv, columns, true);
  assert.match(query, /^SELECT \* FROM read_csv\(/);
  assert.match(query, /names = \['order_id', 'quoted"name'\]/);
  assert.match(query, /WHERE "order_id" IS NOT NULL AND "region" IS NOT NULL AND "quoted""name" IS NOT NULL$/);
  assert.equal(renderDuckDbExternalViewQuery(csv, [], true).endsWith(")"), true);

  const json = resolveDuckDbExternalMaterialization({ modelName: "events", modelConfig: { format: "json", location: "/tmp/events.json" } });
  assert.match(renderDuckDbExternalViewQuery(json, [], false), /^SELECT \* FROM read_json\(/);
  assert.match(renderDuckDbExternalViewQuery(json, [{ name: "id" }], true), /WHERE "id" IS NOT NULL$/);
});

test("carries CSV write settings to the reader while honoring read overrides", () => {
  for (const delimiterKey of ["delimiter", "delim", "sep"]) {
    const modelConfig = {
      format: "csv",
      location: "/tmp/orders.csv",
      options: { [delimiterKey]: "|", header: " 'OFF' ", quote: '"', dateformat: "%Y-%m-%d", null: "NULL" },
    };
    const inherited = resolveDuckDbExternalMaterialization({ modelName: "orders", modelConfig });
    assert.equal(inherited.csvHeader, false);
    assert.deepEqual(inherited.readOptions, {
      auto_detect: true,
      delim: "|",
      quote: '"',
      header: " 'OFF' ",
      dateformat: "%Y-%m-%d",
      nullstr: "NULL",
    });
    const overridden = resolveDuckDbExternalMaterialization({
      modelName: "orders",
      modelConfig: { ...modelConfig, csv_read_options: { sep: ";", header: true, nullstr: "" } },
    });
    assert.equal(overridden.readOptions.sep, ";");
    assert.equal(overridden.readOptions.delim, undefined);
    assert.equal(overridden.readOptions.header, true);
    assert.equal(overridden.readOptions.nullstr, "");
  }
  for (const [header, expected] of [
    [true, true],
    [false, false],
    [1, true],
    [0, false],
    ['"YES"', true],
    [null, false],
  ]) {
    const result = resolveDuckDbExternalMaterialization({ modelName: "orders", modelConfig: { format: "csv", options: { header } } });
    assert.equal(result.csvHeader, expected);
  }
});

test("rejects malformed DuckDB external settings and unsupported option values", () => {
  const invalidConfigs = [
    { options: [] },
    { delimiter: 1 },
    { location: " " },
    { format: "xml" },
    { format: "csv", options: { format: "json" } },
    { options: { Delimiter: ",", delimiter: "|" } },
    { options: { "bad-key": true } },
    { options: { partition_by: [] } },
    { options: { partition_by: "" } },
    { options: { partition_by: 5 } },
    { options: { count: Infinity } },
    { options: { callback: () => 1 } },
  ];
  for (const modelConfig of invalidConfigs) {
    assert.throws(
      () => resolveDuckDbExternalMaterialization({ modelName: "orders", modelConfig }),
      (error) => error.code === "INVALID_MODEL_CONFIG",
      JSON.stringify(modelConfig),
    );
  }
  assert.throws(
    () => resolveDuckDbExternalMaterialization({ modelName: "orders", modelConfig: { delimiter: ",", options: { delimiter: ";" } } }),
    /conflicts with options\.delimiter/,
  );
  assert.throws(
    () => resolveDuckDbExternalMaterialization({ modelName: "orders", modelConfig: { options: { partition_by: [null] } } }),
    /partition_by must be a column name/,
  );
});
