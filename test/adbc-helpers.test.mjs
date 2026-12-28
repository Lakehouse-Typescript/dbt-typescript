import assert from "node:assert/strict";
import test from "node:test";
import { tableFromArrays } from "arrow-typescript";
import {
  adbcConnectOptions,
  arrowTableResult,
  arrowFieldSqlType,
  arrowSqlType,
  bigQueryApiFieldSqlType,
  bigQueryArrowSqlType,
  bigQueryFieldValue,
  bigQueryIntervalSignature,
  bigQueryRows,
  bigQueryScalarSqlType,
  bigQueryTypeIdentifier,
  canonicalDatabricksRefreshSchedule,
  canonicalYamlValue,
  cleanSql,
  clickhouseDoubleQuotedString,
  databricksAccessToken,
  databricksApiRequest,
  databricksConfigMap,
  databricksLakeflowRelationConfig,
  databricksRefreshSchedule,
  databricksRefreshScheduleSql,
  databricksStringArrayValue,
  databricksStringList,
  databricksStreamingQueryFromCreateSql,
  databricksWorkspaceUrl,
  hasBalancedSnowflakeOuterParens,
  inferSeedType,
  isIgnorableBigQuerySchemaCreationPermissionError,
  isNumericType,
  metadataType,
  metricViewYamlFingerprint,
  normalizeBigQuerySeedType,
  normalizeDatabricksSql,
  normalizeSnowflakeBaseLocation,
  normalizeSnowflakeClusterBy,
  normalizeSnowflakeExpression,
  normalizeSnowflakeImmutableWhere,
  normalizeSnowflakeTargetLag,
  normalizeSnowflakeWarehouse,
  optionalSnowflakeConfigValue,
  parseDatabricksRefreshSchedule,
  parseSeedCsv,
  scheduleIntervalSeconds,
  snowflakeIdentifierReference,
  snowflakeInteractiveTargetLag,
  snowflakeTargetLag,
  snowflakeWarehouseIdentifier,
  sortedStringMap,
  splitSnowflakeExpressions,
  stringLiteral,
  stringMap,
  withSqlHeader,
  yamlQuoteBacktickSources,
} from "../dist/adapter/adbc/adbc-adapter-helpers.js";

const errorCode = (code) => (error) => error?.code === code;

test("normalizes BigQuery schema metadata, permission errors, and intervals", () => {
  assert.deepEqual(stringMap(undefined, "labels"), {});
  assert.deepEqual(stringMap(null, "labels"), {});
  assert.deepEqual(stringMap({ z: "last", a: "first" }, "labels"), { z: "last", a: "first" });
  assert.throws(() => stringMap([], "labels"), errorCode("INVALID_MODEL_CONFIG"));
  assert.throws(() => stringMap({ key: 1 }, "labels"), errorCode("INVALID_MODEL_CONFIG"));
  assert.deepEqual(sortedStringMap({ z: "last", a: "first", dropped: false }), { a: "first", z: "last" });

  const denied = new Error("Access denied by bigquery.datasets.create policy");
  denied.statusCode = 403;
  assert.equal(isIgnorableBigQuerySchemaCreationPermissionError(denied), true);
  assert.equal(isIgnorableBigQuerySchemaCreationPermissionError({ code: "PERMISSION_DENIED", message: "VPC Service Controls blocked request" }), true);
  assert.equal(isIgnorableBigQuerySchemaCreationPermissionError({ status: 403, message: "unrelated request failed" }), false);
  assert.equal(isIgnorableBigQuerySchemaCreationPermissionError({ status: 400, message: "bigquery.datasets.create denied" }), false);
  const cyclic = { code: 403, message: "policyviolation" };
  cyclic.cause = cyclic;
  assert.equal(isIgnorableBigQuerySchemaCreationPermissionError(cyclic), true);
  assert.equal(isIgnorableBigQuerySchemaCreationPermissionError(undefined), false);

  assert.equal(bigQueryIntervalSignature(undefined), undefined);
  assert.equal(bigQueryIntervalSignature("  "), undefined);
  assert.equal(bigQueryIntervalSignature("1-2 3 04:05:06.5"), "14/3/14706.5");
  assert.equal(bigQueryIntervalSignature("INTERVAL 2 YEAR"), "24/0/0");
  assert.equal(bigQueryIntervalSignature("INTERVAL 3 MONTH"), "3/0/0");
  assert.equal(bigQueryIntervalSignature("INTERVAL 2 DAY"), "0/2/0");
  assert.equal(bigQueryIntervalSignature("INTERVAL 4 HOUR"), "0/0/14400");
  assert.equal(bigQueryIntervalSignature("INTERVAL 5 MINUTE"), "0/0/300");
  assert.equal(bigQueryIntervalSignature("INTERVAL '2-3' YEAR TO MONTH"), "27/0/0");
  assert.equal(bigQueryIntervalSignature('INTERVAL "1 02:03:04.5" DAY TO SECOND'), "0/1/7384.5");
  assert.equal(bigQueryIntervalSignature("INTERVAL '02:03:04' HOUR TO SECOND"), "0/0/7384");
  assert.equal(bigQueryIntervalSignature("INTERVAL '3:04.5' MINUTE TO SECOND"), "0/0/184.5");
  assert.equal(bigQueryIntervalSignature("INTERVAL .5 SECOND"), "0/0/0.5");
  assert.throws(() => bigQueryIntervalSignature(`INTERVAL ${"9".repeat(400)} SECOND`), errorCode("INVALID_MODEL_CONFIG"));
  assert.throws(() => bigQueryIntervalSignature(`INTERVAL ${"9".repeat(308)} YEAR`), errorCode("INVALID_MODEL_CONFIG"));
  assert.throws(() => bigQueryIntervalSignature("one hour"), errorCode("INVALID_MODEL_CONFIG"));
  assert.throws(() => bigQueryIntervalSignature("INTERVAL '1' YEAR TO DAY"), errorCode("INVALID_MODEL_CONFIG"));
  assert.throws(() => bigQueryIntervalSignature("INTERVAL '1-2-3' YEAR TO MONTH"), errorCode("INVALID_MODEL_CONFIG"));

  assert.equal(bigQueryTypeIdentifier("a`b\\c"), "`a\\`b\\\\c`");
  assert.equal(bigQueryScalarSqlType(" integer "), "INT64");
  assert.equal(bigQueryScalarSqlType("float"), "FLOAT64");
  assert.equal(bigQueryScalarSqlType("boolean"), "BOOL");
  assert.equal(bigQueryScalarSqlType("  "), "STRING");
  assert.equal(bigQueryScalarSqlType("GEOGRAPHY"), "GEOGRAPHY");
  assert.equal(
    bigQueryApiFieldSqlType({
      type: "RECORD",
      mode: "REPEATED",
      fields: [
        { name: "label", type: "STRING" },
        { name: "amount", type: "FLOAT" },
        { name: "items", type: "INT64", mode: "REPEATED" },
        { name: "range", type: "RANGE", rangeElementType: { type: "DATE" } },
        { type: "STRUCT", fields: [] },
      ],
    }),
    "ARRAY<STRUCT<`label` STRING, `amount` FLOAT64, `items` ARRAY<INT64>, `range` RANGE<DATE>, STRUCT<>>>",
  );
  assert.equal(bigQueryApiFieldSqlType({ type: "RANGE", rangeElementType: "TIMESTAMP" }), "RANGE<TIMESTAMP>");
  assert.equal(bigQueryApiFieldSqlType({ type: "RANGE" }), "RANGE");
  assert.equal(bigQueryApiFieldSqlType({ type: "STRUCT" }), "STRUCT<>");
  assert.deepEqual(bigQueryRows(undefined, [{ f: [] }, null]), { columns: [], rows: [[], []] });
});

test("parses seed CSV and infers warehouse-specific seed types", () => {
  assert.deepEqual(parseSeedCsv("id,name\n1,User01\n2,User17", {}), {
    columns: ["id", "name"],
    rows: [
      ["1", "User01"],
      ["2", "User17"],
    ],
  });
  assert.deepEqual(parseSeedCsv("1|User01\n2|User17", { delimiter: "|", header: false }), {
    columns: ["column1", "column2"],
    rows: [
      ["1", "User01"],
      ["2", "User17"],
    ],
  });
  assert.deepEqual(parseSeedCsv('"a";"b"\n"x";"y"', { delimiter: ";" }), { columns: ["a", "b"], rows: [["x", "y"]] });
  assert.deepEqual(parseSeedCsv("id|note\n1|'O\\'Reilly'", { delimiter: "|", quote: "'", escape: "\\" }), {
    columns: ["id", "note"],
    rows: [["1", "O'Reilly"]],
  });
  assert.throws(() => parseSeedCsv("a,b", { delimiter: "::" }), errorCode("INVALID_SEED_CSV"));
  assert.throws(() => parseSeedCsv("", {}), errorCode("INVALID_SEED_CSV"));
  assert.throws(() => parseSeedCsv(",b\n1,2", {}), errorCode("INVALID_SEED_CSV"));
  assert.throws(() => parseSeedCsv("a,a\n1,2", {}), errorCode("INVALID_SEED_CSV"));
  assert.throws(() => parseSeedCsv("a,b\n1", {}), errorCode("INVALID_SEED_CSV"));

  const cases = [
    ["exasol", [], "VARCHAR(2000000)"],
    ["exasol", ["true", "FALSE"], "BOOLEAN"],
    ["exasol", ["+4", "-32"], "DECIMAL(2, 0)"],
    ["exasol", ["1234567890123456789012345678901234567"], "VARCHAR(2000000)"],
    ["exasol", ["1.25", "2e3"], "DOUBLE"],
    ["exasol", ["2024-01-02"], "DATE"],
    ["exasol", ["2024-01-02T03:04:05.6"], "TIMESTAMP"],
    ["exasol", ["other"], "VARCHAR(2000000)"],
    ["athena", [], "STRING"],
    ["athena", ["true"], "BOOLEAN"],
    ["athena", ["-10"], "BIGINT"],
    ["athena", ["1.2"], "DOUBLE"],
    ["athena", ["2024-01-02"], "DATE"],
    ["athena", ["2024-01-02 03:04"], "TIMESTAMP"],
    ["athena", ["x"], "STRING"],
    ["clickhouse", [], "Nullable(String)"],
    ["clickhouse", ["true"], "Nullable(Bool)"],
    ["clickhouse", ["3"], "Nullable(Int64)"],
    ["clickhouse", ["3.2"], "Nullable(Decimal(38, 9))"],
    ["clickhouse", ["2024-01-02"], "Nullable(Date)"],
    ["clickhouse", ["2024-01-02T03:04"], "Nullable(DateTime64(6))"],
    ["clickhouse", ["x"], "Nullable(String)"],
    ["trino", [], "VARCHAR"],
    ["starburst", ["true"], "BOOLEAN"],
    ["trino", ["2"], "BIGINT"],
    ["trino", ["3.4"], "DECIMAL(38, 9)"],
    ["trino", ["2024-01-02"], "DATE"],
    ["trino", ["2024-01-02 03:04"], "TIMESTAMP"],
    ["trino", ["x"], "VARCHAR"],
    ["bigquery", [], "STRING"],
    ["bigquery", ["true"], "BOOL"],
    ["bigquery", ["1"], "INT64"],
    ["bigquery", ["1.2"], "NUMERIC"],
    ["bigquery", ["2024-01-02"], "DATE"],
    ["bigquery", ["2024-01-02T03:04"], "TIMESTAMP"],
    ["bigquery", ["x"], "STRING"],
    ["snowflake", [], "VARCHAR"],
    ["snowflake", ["true"], "BOOLEAN"],
    ["snowflake", ["1"], "NUMBER(38, 0)"],
    ["snowflake", ["1.2"], "NUMBER(38, 9)"],
    ["redshift", ["x"], "VARCHAR(65535)"],
    ["spark", ["x"], "STRING"],
  ];
  for (const [warehouse, values, expected] of cases) assert.equal(inferSeedType(values, warehouse), expected, `${warehouse}: ${values}`);
  assert.equal(normalizeBigQuerySeedType(" integer "), "INT64");
  assert.equal(normalizeBigQuerySeedType("FLOAT"), "FLOAT64");
  assert.equal(normalizeBigQuerySeedType("text"), "STRING");
  assert.equal(normalizeBigQuerySeedType("numeric(12,2)"), "numeric(12,2)");
});

test("maps Arrow, BigQuery, and SQL values across warehouse types", () => {
  const typeCases = [
    ["bool", "exasol", "BOOLEAN"],
    ["int64", "exasol", "DECIMAL(36, 0)"],
    ["int8", "exasol", "DECIMAL(18, 0)"],
    ["double", "exasol", "DOUBLE"],
    ["date32", "exasol", "DATE"],
    ["timestamp[s]", "exasol", "TIMESTAMP"],
    ["utf8", "exasol", "VARCHAR(2000000)"],
    ["bool", "athena", "BOOLEAN"],
    ["int8", "athena", "TINYINT"],
    ["int16", "athena", "SMALLINT"],
    ["int32", "athena", "INT"],
    ["int64", "athena", "BIGINT"],
    ["float", "athena", "REAL"],
    ["double", "athena", "DOUBLE"],
    ["date32", "athena", "DATE"],
    ["timestamp[s]", "athena", "TIMESTAMP"],
    ["binary", "athena", "BINARY"],
    ["list", "athena", "STRING"],
    ["bool", "trino", "BOOLEAN"],
    ["int8", "trino", "BIGINT"],
    ["int16", "trino", "INTEGER"],
    ["double", "trino", "DOUBLE"],
    ["date32", "starburst", "DATE"],
    ["timestamp", "trino", "TIMESTAMP"],
    ["time", "trino", "TIME"],
    ["binary", "trino", "VARBINARY"],
    ["struct", "trino", "VARCHAR"],
    ["bool", "bigquery", "BOOL"],
    ["int64", "bigquery", "INT64"],
    ["int32", "bigquery", "INT64"],
    ["double", "bigquery", "FLOAT64"],
    ["timestamp", "snowflake", "TIMESTAMP_NTZ"],
    ["utf8", "snowflake", "VARCHAR"],
    ["int64", "snowflake", "NUMBER(38, 0)"],
    ["int8", "clickhouse", "Int64"],
    ["int32", "clickhouse", "Int32"],
    ["bool", "clickhouse", "Bool"],
    ["timestamp", "clickhouse", "DateTime64(6)"],
    ["binary", "redshift", "VARCHAR(65535)"],
    ["mystery", "redshift", "VARCHAR(65535)"],
    ["mystery", "clickhouse", "String"],
    ["mystery", "snowflake", "VARCHAR"],
  ];
  for (const [arrowType, warehouse, expected] of typeCases) assert.equal(arrowSqlType(arrowType, warehouse), expected, `${arrowType} -> ${warehouse}`);
  assert.equal(arrowSqlType("decimal(12, 3)", "snowflake"), "NUMBER(12, 3)");
  assert.equal(arrowSqlType("decimal(12, 3)", "bigquery"), "NUMERIC");
  assert.equal(arrowSqlType("decimal(12, 3)", "clickhouse"), "Decimal(12, 3)");
  assert.equal(arrowSqlType("decimal(12, 3)", "athena"), "DECIMAL(12, 3)");
  assert.equal(arrowSqlType("bignumeric", "bigquery"), "BIGNUMERIC");
  assert.equal(arrowSqlType("numeric", "bigquery"), "NUMERIC");
  assert.equal(arrowSqlType("fixed_size_binary[16]", "exasol"), "HASHTYPE(16 BYTE)");
  assert.equal(arrowSqlType("int8", "lakecompute"), "BIGINT");

  const table = tableFromArrays({ count: [1, 2], label: ["a", "b"] });
  const structField = table.schema.fields[0].type;
  assert.equal(arrowFieldSqlType(structField, "bigquery"), "FLOAT64");
  assert.equal(bigQueryArrowSqlType(tableFromArrays({ nested: [{ value: 1 }] }).schema.fields[0].type), "STRUCT<`value` FLOAT64>");
  assert.equal(bigQueryArrowSqlType(tableFromArrays({ values: [[1], [2]] }).schema.fields[0].type), "ARRAY<FLOAT64>");

  assert.equal(stringLiteral("it's"), "'it''s'");
  assert.equal(cleanSql(" select 1; \n"), "select 1");
  assert.equal(withSqlHeader(undefined, "select 1"), "select 1");
  assert.equal(withSqlHeader("-- header", "select 1"), "-- header\nselect 1");
  assert.equal(withSqlHeader("set x=1;", "select 1"), "set x=1;|SEPARATEMEPLEASE|\nselect 1");
});

test("maps BigQuery arrays and intervals through Arrow views and run-end encoding", () => {
  const encoded = (type) => ({
    kind: "runEndEncoded",
    fields: [
      { name: "run_ends", type: "int32" },
      { name: "values", type },
    ],
  });
  const item = {
    kind: "struct",
    fields: [
      { name: "span", type: { kind: "interval", unit: "dayTime" } },
      { name: "quantity", type: encoded("int64") },
    ],
  };
  for (const kind of ["listView", "largeListView"]) {
    const list = { kind, child: { name: "item", type: item } };
    assert.equal(arrowFieldSqlType(encoded(list), "bigquery"), "ARRAY<STRUCT<`span` INTERVAL, `quantity` INT64>>");
    assert.throws(() => bigQueryArrowSqlType({ kind }), errorCode("BIGQUERY_SCHEMA_TYPE"));
  }
  const driver = { toString: () => "RunEndEncoded<Int32, Bool>", children: [{ type: "int32" }, { type: "bool" }] };
  assert.equal(bigQueryArrowSqlType({ toString: () => "ListView<Bool>", children: [{ type: driver }] }), "ARRAY<BOOL>");
  assert.throws(() => bigQueryArrowSqlType({ kind: "runEndEncoded", fields: [{ type: "int32" }] }), errorCode("BIGQUERY_SCHEMA_TYPE"));
});

test("maps date and floating-point columns using warehouse types", () => {
  for (const [warehouse, floatType, timestampType, textType] of [
    ["bigquery", "FLOAT64", "TIMESTAMP", "STRING"],
    ["snowflake", "FLOAT", "TIMESTAMP_NTZ", "VARCHAR"],
    ["clickhouse", "Float64", "DateTime64(6)", "String"],
    ["redshift", "DOUBLE", "TIMESTAMP", "VARCHAR(65535)"],
  ]) {
    assert.equal(arrowSqlType("float32", warehouse), floatType, warehouse);
    assert.equal(arrowSqlType("date32", warehouse), "DATE", warehouse);
    assert.equal(arrowSqlType("timestamp[us]", warehouse), timestampType, warehouse);
    assert.equal(arrowSqlType("utf8", warehouse), textType, warehouse);
  }
  assert.equal(bigQueryApiFieldSqlType({}), "STRING");
  assert.equal(bigQueryFieldValue({}, "unknown"), "unknown");
});

test("validates Snowflake identifiers and canonicalizes expressions", () => {
  const quote = (name) => `"${name.replaceAll('"', '""')}"`;
  assert.equal(snowflakeIdentifierReference("db.schema.table", quote, "relation", 3), "db.schema.table");
  assert.equal(snowflakeIdentifierReference('db."A.B"."odd""name"', quote, "relation", 3), 'db."A.B"."odd""name"');
  for (const value of ["", " padded", "a..b", "1bad", '""', '"unfinished', "a.", "a.b.c.d"]) {
    assert.throws(() => snowflakeIdentifierReference(value, quote, "relation", 3), errorCode("INVALID_PYTHON_CONFIG"), value);
  }
  assert.throws(() => snowflakeIdentifierReference('"quoted"suffix', quote, "relation", 3), errorCode("INVALID_PYTHON_CONFIG"));
  assert.equal(clickhouseDoubleQuotedString('a\\b"c\n\r\t'), '"a\\\\b\\"c\\n\\r\\t"');
  assert.equal(snowflakeTargetLag("DOWNSTREAM"), "DOWNSTREAM");
  assert.equal(snowflakeTargetLag("2 MINUTES"), "2 minutes");
  assert.equal(snowflakeTargetLag(undefined), undefined);
  assert.throws(() => snowflakeTargetLag(""), errorCode("INVALID_MODEL_CONFIG"));
  assert.throws(() => snowflakeTargetLag("30 seconds"), errorCode("INVALID_MODEL_CONFIG"));
  assert.throws(() => snowflakeTargetLag("0 days"), errorCode("INVALID_MODEL_CONFIG"));
  assert.throws(() => snowflakeTargetLag("9007199254740992 seconds"), errorCode("INVALID_MODEL_CONFIG"));
  assert.equal(snowflakeInteractiveTargetLag("  "), undefined);
  assert.equal(snowflakeInteractiveTargetLag("1 minute"), "1 minute");
  assert.throws(() => snowflakeInteractiveTargetLag("0 minutes"), errorCode("INVALID_MODEL_CONFIG"));
  assert.throws(() => snowflakeInteractiveTargetLag("none-ish"), errorCode("INVALID_MODEL_CONFIG"));
  assert.equal(normalizeSnowflakeTargetLag("2 minutes"), "120");
  assert.equal(normalizeSnowflakeTargetLag("3 DAYS"), "259200");
  assert.equal(normalizeSnowflakeTargetLag("DOWNSTREAM"), "downstream");
  assert.equal(normalizeSnowflakeTargetLag("unsupported"), "unsupported");
  assert.equal(normalizeSnowflakeTargetLag("none"), undefined);
  assert.equal(normalizeSnowflakeWarehouse(' "Main""WH" '), 'main"wh');
  assert.equal(normalizeSnowflakeWarehouse("none"), undefined);
  assert.equal(snowflakeWarehouseIdentifier('"Main WH"', "warehouse"), '"Main WH"');
  assert.equal(snowflakeWarehouseIdentifier("main_wh", "warehouse"), "main_wh");
  assert.throws(() => snowflakeWarehouseIdentifier("bad-name", "warehouse"), errorCode("INVALID_MODEL_CONFIG"));
  assert.equal(optionalSnowflakeConfigValue("  value  "), "value");
  assert.equal(optionalSnowflakeConfigValue(false), "false");
  assert.equal(optionalSnowflakeConfigValue("none"), undefined);

  assert.deepEqual(splitSnowflakeExpressions("a, fn(b, c), 'x,y', \"z,z\", d"), ["a", "fn(b, c)", "'x,y'", '"z,z"', "d"]);
  assert.deepEqual(splitSnowflakeExpressions("a,,"), ["a"]);
  assert.equal(normalizeSnowflakeExpression(" A   + B "), "a+b");
  assert.equal(normalizeSnowflakeExpression("A   B"), "a b");
  assert.equal(normalizeSnowflakeExpression("'Keep Case'"), "'Keep Case'");
  assert.equal(normalizeSnowflakeClusterBy(undefined), undefined);
  assert.equal(normalizeSnowflakeClusterBy("none"), undefined);
  assert.equal(normalizeSnowflakeClusterBy("LINEAR ((A, fn(B, C)), 'X,Y')"), "(a,fn(b,c)), 'X,Y'");
  assert.equal(normalizeSnowflakeClusterBy("A, B"), "a, b");
  assert.equal(hasBalancedSnowflakeOuterParens("(a, (b))"), true);
  assert.equal(hasBalancedSnowflakeOuterParens("((a)"), false);
  assert.equal(normalizeSnowflakeClusterBy("((A)"), "((a)");
  assert.equal(normalizeSnowflakeImmutableWhere("IMMUTABLE WHERE ( A > 1 AND B = 'X' )"), "a>1 and b= 'X'");
  assert.equal(normalizeSnowflakeImmutableWhere("none"), undefined);
  assert.equal(normalizeSnowflakeBaseLocation("  @vol/path  "), "@vol/path");
  assert.equal(normalizeSnowflakeBaseLocation("none"), undefined);
  assert.equal(isNumericType(" double precision "), true);
  assert.equal(isNumericType("int128"), true);
  assert.equal(isNumericType("varchar"), false);
});

test("recognizes metadata types and fingerprints metric view YAML", () => {
  assert.equal(metadataType("Dictionary"), "dictionary");
  assert.equal(metadataType("METRIC_VIEW"), "metric_view");
  assert.equal(metadataType("streaming table"), "streaming_table");
  assert.equal(metadataType("MaterializedView"), "materialized_view");
  assert.equal(metadataType("base table"), "table");
  assert.equal(metadataType("view"), "view");
  assert.equal(metadataType("unknown", true), "dynamic_table");
  assert.equal(metadataType("unknown", true, true), "interactive_table");
  assert.equal(metadataType(42), undefined);
  assert.equal(metadataType("unknown"), undefined);
  assert.equal(
    yamlQuoteBacktickSources("version: 1\nsources:\n  - name: x\n    source: `db`.`table`\n"),
    'version: 1\nsources:\n  - name: x\n    source: "`db`.`table`"\n',
  );
  assert.deepEqual(
    canonicalYamlValue(
      new Map([
        ["z", [2, 1]],
        ["a", { y: true, x: false }],
      ]),
    ),
    { a: { x: false, y: true }, z: [2, 1] },
  );
  assert.deepEqual(canonicalYamlValue([2, { z: 1, a: 0 }]), [2, { a: 0, z: 1 }]);
  assert.equal(metricViewYamlFingerprint("a: 1\nb: [2, 3]\n"), metricViewYamlFingerprint("b: [2, 3]\na: 1"));
  assert.equal(metricViewYamlFingerprint("a: [\n"), "text:a: [");
});

test("normalizes Databricks Lakeflow config, schedules, and SQL metadata", () => {
  assert.deepEqual(databricksConfigMap(null, "tblproperties"), {});
  assert.deepEqual(databricksConfigMap({ string: "value", number: 3, flag: false }, "tblproperties"), { string: "value", number: "3", flag: "false" });
  assert.deepEqual(databricksConfigMap({ key: null }, "tags", true), { key: "" });
  assert.throws(() => databricksConfigMap([], "tags"), errorCode("INVALID_MODEL_CONFIG"));
  assert.throws(() => databricksConfigMap({ " ": "x" }, "tags"), errorCode("INVALID_MODEL_CONFIG"));
  assert.throws(() => databricksConfigMap({ key: null }, "tblproperties"), errorCode("INVALID_MODEL_CONFIG"));
  assert.deepEqual(databricksStringList(" region ", "partition_by"), ["region"]);
  assert.deepEqual(databricksStringList(["a", " b "], "partition_by"), ["a", "b"]);
  assert.deepEqual(databricksStringList(undefined, "partition_by"), []);
  assert.throws(() => databricksStringList([""], "partition_by"), errorCode("INVALID_MODEL_CONFIG"));
  assert.throws(() => databricksStringList(42, "partition_by"), errorCode("INVALID_MODEL_CONFIG"));

  assert.equal(scheduleIntervalSeconds("2 weeks", "interval"), 1209600);
  assert.equal(scheduleIntervalSeconds("1 SECOND", "interval"), 1);
  assert.throws(() => scheduleIntervalSeconds("0 days", "interval"), errorCode("INVALID_MODEL_CONFIG"));
  assert.throws(() => scheduleIntervalSeconds("1 month", "interval"), errorCode("INVALID_MODEL_CONFIG"));
  assert.throws(() => scheduleIntervalSeconds("9007199254740991 weeks", "interval"), errorCode("INVALID_MODEL_CONFIG"));

  assert.deepEqual(databricksRefreshSchedule(null), { mode: "manual" });
  assert.deepEqual(databricksRefreshSchedule({ on_update: false }), { mode: "manual" });
  const cron = databricksRefreshSchedule({ cron: "  0 0 * * *  ", time_zone_value: " America/Los_Angeles " });
  assert.deepEqual(cron, { mode: "cron", cron: "0 0 * * *", timeZoneValue: "America/Los_Angeles" });
  assert.deepEqual(databricksRefreshSchedule({ every: "2 day" }), { mode: "every", every: "2 DAYS" });
  assert.deepEqual(databricksRefreshSchedule({ every: "3 WEEKS" }), { mode: "every", every: "3 WEEKS" });
  assert.deepEqual(databricksRefreshSchedule({ onUpdate: true }), { mode: "on_update" });
  assert.deepEqual(databricksRefreshSchedule({ on_update: true, at_most_every: " 2   minutes " }), { mode: "on_update", atMostEvery: "2 MINUTES" });
  assert.equal(databricksRefreshScheduleSql(cron), "SCHEDULE CRON '0 0 * * *' AT TIME ZONE 'America/Los_Angeles'");
  assert.equal(databricksRefreshScheduleSql({ mode: "cron" }), "SCHEDULE CRON ''");
  assert.equal(databricksRefreshScheduleSql({ mode: "every", every: "1 DAY" }), "SCHEDULE EVERY 1 DAY");
  assert.equal(databricksRefreshScheduleSql({ mode: "on_update", atMostEvery: "3 HOURS" }), "TRIGGER ON UPDATE AT MOST EVERY INTERVAL 3 HOURS");
  assert.equal(databricksRefreshScheduleSql({ mode: "manual" }), "");
  assert.equal(canonicalDatabricksRefreshSchedule({ mode: "cron", cron: "0 0 * * *", timeZoneValue: "Etc/UTC" }), '["cron","0 0 * * *","UTC"]');
  assert.equal(canonicalDatabricksRefreshSchedule({ mode: "cron", cron: "0 0 * * *" }), '["cron","0 0 * * *","UTC"]');
  assert.equal(canonicalDatabricksRefreshSchedule({ mode: "every", every: "1 DAY" }), '["every","1 DAYS"]');
  assert.equal(canonicalDatabricksRefreshSchedule({ mode: "on_update", atMostEvery: "1 minute" }), '["on_update",60]');
  assert.equal(canonicalDatabricksRefreshSchedule({ mode: "on_update" }), '["on_update",null]');
  assert.equal(canonicalDatabricksRefreshSchedule({ mode: "manual" }), "manual");
  assert.deepEqual(parseDatabricksRefreshSchedule(" manual "), { mode: "manual" });
  assert.deepEqual(parseDatabricksRefreshSchedule("CRON '0 0 * * *'"), { mode: "cron", cron: "0 0 * * *" });
  assert.deepEqual(parseDatabricksRefreshSchedule("EVERY 3 week"), { mode: "every", every: "3 WEEKS" });
  assert.deepEqual(parseDatabricksRefreshSchedule("TRIGGER ON UPDATE AT MOST EVERY INTERVAL 2 minutes"), { mode: "on_update", atMostEvery: "2 MINUTES" });
  assert.equal(parseDatabricksRefreshSchedule("NOT A SCHEDULE"), undefined);
  assert.equal(parseDatabricksRefreshSchedule(4), undefined);
  assert.throws(() => databricksRefreshSchedule("cron"), errorCode("INVALID_MODEL_CONFIG"));
  assert.throws(() => databricksRefreshSchedule({ cron: " " }), errorCode("INVALID_MODEL_CONFIG"));
  assert.throws(() => databricksRefreshSchedule({ cron: "* * * * *", time_zone_value: 4 }), errorCode("INVALID_MODEL_CONFIG"));
  assert.throws(() => databricksRefreshSchedule({ cron: "* * * * *", at_most_every: "1 minute" }), errorCode("INVALID_MODEL_CONFIG"));
  assert.throws(() => databricksRefreshSchedule({ every: "1 day", timeZoneValue: "UTC" }), errorCode("INVALID_MODEL_CONFIG"));
  assert.throws(() => databricksRefreshSchedule({ every: "1 minute" }), errorCode("INVALID_MODEL_CONFIG"));
  assert.throws(() => databricksRefreshSchedule({ every: 1 }), errorCode("INVALID_MODEL_CONFIG"));
  assert.throws(() => databricksRefreshSchedule({ on_update: "yes" }), errorCode("INVALID_MODEL_CONFIG"));
  assert.throws(() => databricksRefreshSchedule({ cron: "*", every: "1 day" }), errorCode("INVALID_MODEL_CONFIG"));
  assert.throws(() => databricksRefreshSchedule({ on_update: true, at_most_every: "1 second" }), errorCode("INVALID_MODEL_CONFIG"));
  assert.throws(() => databricksRefreshSchedule({ on_update: true, at_most_every: 1 }), errorCode("INVALID_MODEL_CONFIG"));

  assert.deepEqual(
    databricksLakeflowRelationConfig({
      partition_by: ["country"],
      tblproperties: { owner: "analytics" },
      databricks_tags: { team: "growth", empty: null },
      schedule: { every: "1 week" },
      on_configuration_change: "continue",
    }),
    {
      partitionBy: ["country"],
      liquidClusteredBy: [],
      autoLiquidCluster: false,
      tblproperties: { owner: "analytics" },
      tags: { team: "growth", empty: "" },
      schedule: { mode: "every", every: "1 WEEKS" },
      onConfigurationChange: "continue",
    },
  );
  assert.deepEqual(databricksLakeflowRelationConfig({ liquidClusteredBy: "id", autoLiquidCluster: true, onConfigurationChange: "fail" }), {
    partitionBy: [],
    liquidClusteredBy: ["id"],
    autoLiquidCluster: true,
    tblproperties: {},
    tags: {},
    schedule: { mode: "manual" },
    onConfigurationChange: "fail",
  });
  assert.throws(() => databricksLakeflowRelationConfig({ partition_by: ["a"], liquid_clustered_by: ["b"] }), errorCode("INVALID_MODEL_CONFIG"));
  assert.throws(() => databricksLakeflowRelationConfig({ partition_by: ["a"], auto_liquid_cluster: true }), errorCode("INVALID_MODEL_CONFIG"));
  assert.throws(() => databricksLakeflowRelationConfig({ auto_liquid_cluster: "true" }), errorCode("INVALID_MODEL_CONFIG"));
  assert.throws(() => databricksLakeflowRelationConfig({ on_configuration_change: "ignore" }), errorCode("INVALID_MODEL_CONFIG"));

  assert.equal(normalizeDatabricksSql(" SELECT  `Cat`.`Table` "), "select `Cat`.`Table`");
  assert.equal(normalizeDatabricksSql(" WHERE NAME = 'Keep   Case' "), "where name= 'Keep   Case'");
  assert.equal(normalizeDatabricksSql('select "A  B"'), 'select "A  B"');
  assert.equal(databricksStreamingQueryFromCreateSql("CREATE STREAMING TABLE t AS SELECT 1;"), "SELECT 1");
  assert.equal(databricksStreamingQueryFromCreateSql("CREATE TABLE t AS ( SELECT 1 )"), "SELECT 1");
  assert.equal(databricksStreamingQueryFromCreateSql("CREATE TABLE t AS VALUES (1)"), "VALUES (1)");
  assert.equal(databricksStreamingQueryFromCreateSql("CREATE TABLE t USING delta"), undefined);
  assert.deepEqual(databricksStringArrayValue(undefined), []);
  assert.deepEqual(databricksStringArrayValue('["`a`", 2, " b "]'), ["a", "b"]);
  assert.deepEqual(databricksStringArrayValue("['a', `b`, c]"), ["a", "b", "c"]);
  assert.deepEqual(databricksStringArrayValue("not an array"), ["not an array"]);
});

test("converts Arrow and BigQuery query rows into dbt results", () => {
  assert.deepEqual(arrowTableResult(tableFromArrays({ id: [] }), "duckdb").rows, []);
  const table = tableFromArrays({ id: [1, 2], label: ["a", "b"] });
  assert.deepEqual(arrowTableResult(table, "duckdb"), {
    columns: ["id", "label"],
    columnTypes: ["DOUBLE", "STRING"],
    rows: [
      [1, "a"],
      [2, "b"],
    ],
    rowCount: 2,
  });
  assert.deepEqual(bigQueryFieldValue({ type: "INT64" }, "9007199254740992"), "9007199254740992");
  assert.equal(bigQueryFieldValue({ type: "INTEGER" }, "17"), 17);
  assert.equal(bigQueryFieldValue({ type: "FLOAT" }, "1.5"), 1.5);
  assert.equal(bigQueryFieldValue({ type: "BOOL" }, "TRUE"), true);
  assert.deepEqual(bigQueryFieldValue({ type: "JSON" }, '{"a":1}'), { a: 1 });
  assert.equal(bigQueryFieldValue({ type: "JSON" }, "not json"), "not json");
  assert.equal(bigQueryFieldValue({ type: "STRING" }, null), null);
  assert.equal(bigQueryFieldValue({ type: "STRING" }, 3), 3);
  assert.deepEqual(
    bigQueryFieldValue(
      { type: "STRUCT", fields: [{ name: "id", type: "INT64" }, { type: "STRING" }] },
      {
        f: [{ v: "3" }, { v: "unnamed" }],
      },
    ),
    { id: 3, 1: "unnamed" },
  );
  assert.deepEqual(bigQueryFieldValue({ type: "INT64", mode: "REPEATED" }, [{ v: "1" }, { v: "2" }]), [1, 2]);
  assert.deepEqual(bigQueryFieldValue({ type: "INT64", mode: "REPEATED" }, "invalid"), []);
  assert.deepEqual(bigQueryRows([{ name: "id", type: "INT64" }, { type: "STRING" }], [{ f: [{ v: "3" }, { v: "x" }] }, {}]), {
    columns: ["id", "1"],
    rows: [
      [3, "x"],
      [null, null],
    ],
  });
});

test("resolves Databricks workspace credentials and submits API requests", async () => {
  const profile = (target) => ({ adapterType: "databricks", target });
  assert.equal(databricksWorkspaceUrl(profile({ host: "workspace.example.com/path" })), "https://workspace.example.com");
  assert.equal(databricksWorkspaceUrl(profile({ host: "databricks://workspace.example.com:8443/path" })), "https://workspace.example.com:8443");
  assert.equal(databricksWorkspaceUrl(profile({ adbc_options: { uri: "https://uri.example.com/base" } })), "https://uri.example.com");
  assert.throws(() => databricksWorkspaceUrl(profile({})), errorCode("INVALID_PROFILE"));
  assert.throws(() => databricksWorkspaceUrl(profile({ host: "https://" })), errorCode("INVALID_PROFILE"));

  assert.equal(await databricksAccessToken(profile({ token: "direct" }), "https://workspace.example.com"), "direct");
  assert.equal(
    await databricksAccessToken(profile({ uri: "databricks://token:uri-secret@workspace.example.com" }), "https://workspace.example.com"),
    "uri-secret",
  );
  assert.equal(
    await databricksAccessToken(profile({ adbc_options: { "databricks.access_token": "option-token" } }), "https://workspace.example.com"),
    "option-token",
  );
  await assert.rejects(databricksAccessToken(profile({ uri: "not a valid URI" }), "https://workspace.example.com"), errorCode("INVALID_PROFILE"));

  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url, init) => {
      assert.equal(String(url), "https://workspace.example.com/oidc/v1/token");
      assert.equal(init.method, "POST");
      assert.equal(init.headers.authorization, `Basic ${Buffer.from("client:secret").toString("base64")}`);
      assert.match(String(init.body), /grant_type=client_credentials/);
      return new Response('{"access_token":"oauth-token"}', { status: 200 });
    };
    assert.equal(await databricksAccessToken(profile({ client_id: "client", client_secret: "secret" }), "https://workspace.example.com"), "oauth-token");

    globalThis.fetch = async () => new Response("not json", { status: 401 });
    await assert.rejects(
      databricksAccessToken(profile({ client_id: "client", client_secret: "secret" }), "https://workspace.example.com"),
      errorCode("DATABRICKS_AUTH_FAILED"),
    );
    globalThis.fetch = async () => new Response("{}", { status: 200 });
    await assert.rejects(
      databricksAccessToken(profile({ client_id: "client", client_secret: "secret" }), "https://workspace.example.com"),
      errorCode("DATABRICKS_AUTH_FAILED"),
    );

    globalThis.fetch = async (url, init) => {
      assert.equal(String(url), "https://workspace.example.com/api/2.0/jobs/run-now?x=1");
      assert.equal(init.method, "POST");
      assert.equal(init.headers.authorization, "Bearer token");
      assert.equal(init.headers["content-type"], "application/json");
      assert.deepEqual(JSON.parse(init.body), { job_id: 7 });
      return new Response('{"run_id":9}', { status: 200 });
    };
    assert.deepEqual(await databricksApiRequest("https://workspace.example.com", "token", "POST", "/api/2.0/jobs/run-now?x=1", { job_id: 7 }), { run_id: 9 });
    globalThis.fetch = async (_url, init) => {
      assert.deepEqual(init.headers, { authorization: "Bearer token" });
      return new Response("unstructured response", { status: 200 });
    };
    assert.deepEqual(await databricksApiRequest("https://workspace.example.com", "token", "GET", "/api/2.0/jobs"), {});
    globalThis.fetch = async () => new Response("bad request", { status: 500 });
    await assert.rejects(
      databricksApiRequest("https://workspace.example.com", "token", "GET", "/api/2.0/jobs?limit=1"),
      errorCode("DATABRICKS_PYTHON_SUBMISSION_FAILED"),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.deepEqual(await adbcConnectOptions(profile({ adbc_driver: "test-driver", adbc_options: { uri: "test://example" } }), "databricks"), {
    driver: "test-driver",
    databaseOptions: { uri: "test://example" },
  });
  assert.deepEqual(await adbcConnectOptions({ adapterType: "trino", target: { host: "trino.example" } }, "trino"), {
    driver: "trino",
    databaseOptions: { uri: "trino://trino.example:8443" },
  });
});
