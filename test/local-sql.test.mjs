import assert from "node:assert/strict";
import test from "node:test";
import { translateLocalSqlToDuckDb } from "../dist/testing/local-sql.js";

const tick = String.fromCharCode(96);

test("translates BigQuery identifiers, strings, and raw strings", () => {
  const identifiers = [
    "select",
    tick + "project.dataset.table" + tick + ",",
    tick + "part" + tick + tick + "ition" + tick + ",",
    tick + "a" + "\\" + tick + "b" + tick,
  ].join(" ");
  assert.equal(translateLocalSqlToDuckDb(identifiers, "bigquery"), 'select "project"."dataset"."table", "part' + tick + 'ition", "a' + tick + 'b"');
  const escaped = 'select "\\x41", "\\u0042", "\\U00000043", "\\q", r"\\n", "a\\"b"';
  assert.equal(translateLocalSqlToDuckDb(escaped, "bigquery"), "select 'A', 'B', 'C', '\\q', '\\n', 'a\"b'");
  assert.equal(translateLocalSqlToDuckDb("select '''multi\nline''', \"\"\"quoted\"\"\"", "bigquery"), "select 'multi\nline', 'quoted'");
  assert.equal(translateLocalSqlToDuckDb("select 'stay\\'quoted', \"stay\\\"quoted\"", "snowflake"), "select 'stay\\'quoted', \"stay\\\"quoted\"");
});

test("preserves comments and quoted text while translating nested calls", () => {
  const sql = "select safe_cast(coalesce(a, concat('x,y', b)) as int64), '-- safe_divide(x,y)' -- iff(x,y,z)\nfrom t /* nvl(a,b) */";
  const translated = translateLocalSqlToDuckDb(sql, "bigquery");
  assert.match(translated, /TRY_CAST\(coalesce\(a, concat\('x,y', b\)\) as int64\)/);
  assert.match(translated, /'-- safe_divide\(x,y\)' -- iff\(x,y,z\)/);
  assert.match(translated, /\/\* nvl\(a,b\) \*\//);
  assert.equal(translateLocalSqlToDuckDb("select f(a, [b, c], {d: 1, e: (2, 3)})", "snowflake"), "select f(a, [b, c], {d: 1, e: (2, 3)})");
  assert.equal(translateLocalSqlToDuckDb("select safe_cast(a", "bigquery"), "select safe_cast(a");
});

test("ignores commas and parentheses inside comments when splitting function arguments", () => {
  assert.equal(translateLocalSqlToDuckDb("select safe_divide(a /* , ) */ + 1, b)", "bigquery"), "select ((a /* , ) */ + 1) / NULLIF((b), 0))");
  assert.equal(translateLocalSqlToDuckDb("select iff(a -- , )\n and b, c, d)", "snowflake"), "select (CASE WHEN a -- , )\n and b THEN c ELSE d END)");
  assert.equal(translateLocalSqlToDuckDb("select safe_divide(a /* unfinished, )", "bigquery"), "select safe_divide(a /* unfinished, )");
});

test("translates BigQuery safe math, interval arithmetic, date parts, and formatting", () => {
  assert.equal(
    translateLocalSqlToDuckDb("select SAFE_CAST(value AS INT64), SAFE_DIVIDE(a, b)", "bigquery"),
    "select TRY_CAST(value AS INT64), ((a) / NULLIF((b), 0))",
  );
  assert.equal(
    translateLocalSqlToDuckDb("select date_add(d, INTERVAL 2 DAY), datetime_sub(ts, INTERVAL amount HOUR), timestamp_add(ts, INTERVAL 1.5 SECOND)", "bigquery"),
    "select CAST(date_add(d, INTERVAL (2) DAY) AS DATE), date_add(ts, INTERVAL (-(amount)) HOUR), date_add(ts, INTERVAL (1.5) SECOND)",
  );
  assert.equal(
    translateLocalSqlToDuckDb("select date_diff(end_date, start_date, WEEK), datetime_diff(end_ts, start_ts, MICROSECOND)", "bigquery"),
    "select date_diff('week', start_date, end_date), date_diff('microsecond', start_ts, end_ts)",
  );
  assert.equal(
    translateLocalSqlToDuckDb("select date_trunc(d, WEEK), timestamp_trunc(ts, 'MONTH'), format_date('%F', d)", "bigquery"),
    "select date_trunc('week', d), date_trunc('month', ts), strftime(d, '%F')",
  );
  assert.equal(translateLocalSqlToDuckDb("select date_add(d, INTERVAL 1 FORTNIGHT)", "bigquery"), "select date_add(d, INTERVAL 1 FORTNIGHT)");
});

test("translates Snowflake conditionals, date functions, casts, and arrays", () => {
  assert.equal(
    translateLocalSqlToDuckDb("select iff(a, b, c), nvl(a, b), zeroifnull(x), array_construct(a, b), array_size(values)", "snowflake"),
    "select (CASE WHEN a THEN b ELSE c END), COALESCE(a, b), COALESCE(x, 0), list_value(a, b), array_length(values)",
  );
  assert.equal(
    translateLocalSqlToDuckDb("select dateadd('yy', 2, d), timestampadd('mi', amount, ts), datediff('qq', start, finish)", "snowflake"),
    "select date_add(d, INTERVAL (2) YEAR), date_add(ts, INTERVAL (amount) MINUTE), date_diff('quarter', start, finish)",
  );
  assert.equal(
    translateLocalSqlToDuckDb("select date_trunc('wk', ts), to_date(value), to_timestamp(value), to_varchar(value)", "snowflake"),
    "select date_trunc('week', ts), CAST(value AS DATE), CAST(value AS TIMESTAMP), CAST(value AS VARCHAR)",
  );
  assert.equal(
    translateLocalSqlToDuckDb("select dateadd('unknown', 1, d), iff(a,b), array_size(a,b)", "snowflake"),
    "select dateadd('unknown', 1, d), iff(a, b), array_size(a, b)",
  );
  assert.equal(translateLocalSqlToDuckDb("select array_construct()", "snowflake"), "select list_value()");
});

test("keeps dialect-specific syntax and wraps malformed input failures", () => {
  assert.equal(
    translateLocalSqlToDuckDb("select safe_cast(x), date_add(d, INTERVAL 1 DAY), iff(a,b,c)", "snowflake"),
    "select safe_cast(x), date_add(d, INTERVAL 1 DAY), (CASE WHEN a THEN b ELSE c END)",
  );
  assert.equal(
    translateLocalSqlToDuckDb("select safe_cast(x), dateadd('day', 1, d), iff(a,b,c)", "bigquery"),
    "select TRY_CAST(x), dateadd('day', 1, d), iff(a, b, c)",
  );
  assert.equal(
    translateLocalSqlToDuckDb("select DATEADD('day', 1, d), DATEDIFF('d', a, b), DATE_TRUNC('day', ts)", "snowflake"),
    "select date_add(d, INTERVAL (1) DAY), date_diff('day', a, b), date_trunc('day', ts)",
  );
  assert.equal(translateLocalSqlToDuckDb("select " + tick + "unfinished", "snowflake"), "select " + tick + "unfinished");
  assert.throws(
    () => translateLocalSqlToDuckDb(null, "bigquery"),
    (error) => error.code === "LOCAL_SQL_TRANSLATION_FAILED",
  );
});
