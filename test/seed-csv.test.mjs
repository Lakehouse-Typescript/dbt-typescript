import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  normalizeSeedCsv,
  parseSeedCsvRows,
  seedCsvNeedsNormalization,
  serializeSeedCsvTable,
  trimTrailingEmptySeedColumns,
} from "../dist/adapter/seed-csv.js";

test("parses quoted delimiters, escaped quotes, multiline values, and a byte-order mark", () => {
  assert.deepEqual(parseSeedCsvRows("", ",", '"', '"'), []);
  const rows = parseSeedCsvRows('\uFEFFid,name\r\n1,"User01, Lovelace"\r\n2,"User01 ""A"" Lovelace"\r\n3,"Line one\nLine two"', ",", '"', '"');
  assert.deepEqual(rows, [
    ["id", "name"],
    ["1", "User01, Lovelace"],
    ["2", 'User01 "A" Lovelace'],
    ["3", "Line one\nLine two"],
  ]);
});

test("trims trailing empty header columns and matching empty row values", () => {
  const rows = [
    ["id", "name", ""],
    ["1", "User01", ""],
    ["2", "User17", "", ""],
  ];
  assert.equal(trimTrailingEmptySeedColumns(rows, true), true);
  assert.deepEqual(rows, [
    ["id", "name"],
    ["1", "User01"],
    ["2", "User17"],
  ]);
});

test("normalizes trailing empty columns while preserving CRLF line endings", () => {
  assert.equal(normalizeSeedCsv("id,name,\r\n1,User01,\r\n", ",", '"', '"'), "id,name\r\n1,User01\r\n");
  assert.equal(normalizeSeedCsv("id,name\n1,User01\n", ",", '"', '"'), undefined);
});

test("rejects an unclosed quoted field and empty delimiter settings", () => {
  assert.throws(() => parseSeedCsvRows('id,name\n1,"User01', ",", '"', '"'), { code: "INVALID_SEED_CSV" });
  assert.throws(() => parseSeedCsvRows("id,name", "", '"', '"'), { code: "INVALID_SEED_CSV" });
});

test("parses custom escapes, multi-character tokens, empty records, and trailing delimiters", () => {
  assert.deepEqual(parseSeedCsvRows("\n\r\n", ",", '"', '"'), []);
  assert.deepEqual(parseSeedCsvRows("a,b,\n1,2,\n", ",", '"', '"'), [
    ["a", "b", ""],
    ["1", "2", ""],
  ]);
  assert.deepEqual(parseSeedCsvRows("id;name\n1;'User01\\'Lovelace'", ";", "'", "\\"), [
    ["id", "name"],
    ["1", "User01'Lovelace"],
  ]);
  assert.deepEqual(parseSeedCsvRows("left||right\n##a||b##||##c\\##d##", "||", "##", "\\"), [
    ["left", "right"],
    ["a||b", "c##d"],
  ]);
  assert.deepEqual(parseSeedCsvRows('a,b\n"x"tail,y', ",", '"', '"'), [
    ["a", "b"],
    ["xtail", "y"],
  ]);
});

test("serializes escaped, padded, multiline, and custom-delimited seed values", () => {
  assert.equal(
    serializeSeedCsvTable(
      [
        ["id", "value"],
        ["1", "plain"],
        ["2", "a,b"],
        ["3", 'a"b'],
        ["4", " two "],
        ["5", "line 1\nline 2"],
      ],
      ",",
      '"',
      '"',
    ),
    'id,value\n1,plain\n2,"a,b"\n3,"a""b"\n4," two "\n5,"line 1\nline 2"\n',
  );
  assert.equal(
    serializeSeedCsvTable(
      [
        ["a", "b"],
        ["x||y", "z"],
      ],
      "||",
      "'",
      "\\",
    ),
    "a||b\n'x||y'||z\n",
  );
  assert.throws(() => serializeSeedCsvTable([], "", '"', '"'), { code: "INVALID_SEED_CSV" });
  assert.equal(normalizeSeedCsv("a,b,\r1,2,\r", ",", '"', '"'), "a,b\r1,2\r");
  assert.equal(normalizeSeedCsv("a,b,\n1,2", ",", '"', '"'), "a,b\n1,2");
  assert.equal(normalizeSeedCsv("a,b,\n1,2\n", "", '"', '"'), undefined);
  assert.equal(normalizeSeedCsv("a,b,\n1,2\n", ",", "", '"'), undefined);
  assert.throws(() => normalizeSeedCsv('a,b\n1,"unclosed', ",", '"', '"'), { code: "INVALID_SEED_CSV" });
});

test("detects trailing seed columns in streamed files across chunk boundaries", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "dbt-seed-csv-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filePath = join(directory, "seed.csv");
  await writeFile(filePath, "");
  assert.equal(await seedCsvNeedsNormalization(filePath, ",", '"', '"'), false);
  await writeFile(filePath, "id,name,\r\n1,User01,\r\n");
  assert.equal(await seedCsvNeedsNormalization(filePath, ",", '"', '"'), true);
  await writeFile(filePath, "id,name\n1,User01\n");
  assert.equal(await seedCsvNeedsNormalization(filePath, ",", '"', '"'), false);
  await writeFile(filePath, 'id,name\n1,"User01, Lovelace"\n2,"Line 1\nLine 2"\n');
  assert.equal(await seedCsvNeedsNormalization(filePath, ",", '"', '"'), false);
  assert.equal(await seedCsvNeedsNormalization(filePath, "", '"', '"'), false);

  const header = "first||second\n";
  const largeRow = `${"x".repeat(65_535 - header.length)}||end\n`;
  await writeFile(filePath, header + largeRow);
  assert.equal(await seedCsvNeedsNormalization(filePath, "||", '"', '"'), false);
  await writeFile(filePath, "a,b,\n1,x\n");
  assert.equal(await seedCsvNeedsNormalization(filePath, ",", '"', '"'), true);
});

test("trims only trailing empty columns when a header is present", () => {
  assert.equal(trimTrailingEmptySeedColumns([], true), false);
  assert.equal(trimTrailingEmptySeedColumns([["a", "b"]], false), false);
  const unchanged = [
    ["a", "b"],
    ["1", "2", "x"],
  ];
  assert.equal(trimTrailingEmptySeedColumns(unchanged, true), false);
  assert.deepEqual(unchanged, [
    ["a", "b"],
    ["1", "2", "x"],
  ]);
  const emptyHeader = [
    ["", ""],
    ["", ""],
  ];
  assert.equal(trimTrailingEmptySeedColumns(emptyHeader, true), true);
  assert.deepEqual(emptyHeader, [[], []]);
});
