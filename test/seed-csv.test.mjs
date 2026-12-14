import assert from "node:assert/strict";
import test from "node:test";
import { normalizeSeedCsv, parseSeedCsvRows, trimTrailingEmptySeedColumns } from "../dist/adapter/seed-csv.js";

test("parses quoted delimiters, escaped quotes, multiline values, and a byte-order mark", () => {
  const rows = parseSeedCsvRows('\uFEFFid,name\r\n1,"Ada, Lovelace"\r\n2,"Ada ""A"" Lovelace"\r\n3,"Line one\nLine two"', ",", '"', '"');
  assert.deepEqual(rows, [
    ["id", "name"],
    ["1", "Ada, Lovelace"],
    ["2", 'Ada "A" Lovelace'],
    ["3", "Line one\nLine two"],
  ]);
});

test("trims trailing empty header columns and matching empty row values", () => {
  const rows = [
    ["id", "name", ""],
    ["1", "Ada", ""],
    ["2", "Lin", "", ""],
  ];
  assert.equal(trimTrailingEmptySeedColumns(rows, true), true);
  assert.deepEqual(rows, [
    ["id", "name"],
    ["1", "Ada"],
    ["2", "Lin"],
  ]);
});

test("normalizes trailing empty columns while preserving CRLF line endings", () => {
  assert.equal(normalizeSeedCsv("id,name,\r\n1,Ada,\r\n", ",", '"', '"'), "id,name\r\n1,Ada\r\n");
  assert.equal(normalizeSeedCsv("id,name\n1,Ada\n", ",", '"', '"'), undefined);
});

test("rejects an unclosed quoted field and empty delimiter settings", () => {
  assert.throws(() => parseSeedCsvRows('id,name\n1,"Ada', ",", '"', '"'), { code: "INVALID_SEED_CSV" });
  assert.throws(() => parseSeedCsvRows("id,name", "", '"', '"'), { code: "INVALID_SEED_CSV" });
});
