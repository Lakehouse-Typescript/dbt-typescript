import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AdbcAdapter } from "../dist/adapter/adbc/adbc-adapter.js";

const relation = { schema: "sales", identifier: "orders" };

class SeedAdapter extends AdbcAdapter {
  statements = [];
  events = [];
  async execute(sql) {
    this.statements.push(sql);
    if (this.fail?.test(sql)) throw new Error("query failed");
    return { columns: [], columnTypes: [], rows: [], rowCount: 0 };
  }
  async createSchema(schema) {
    this.events.push(["schema", schema]);
  }
  async dropRelation(target, config) {
    this.events.push(["drop", target.identifier, config]);
  }
  async getRelationMetadata() {
    return this.seedExists ? { type: "table" } : null;
  }
}

async function seedFile(content, run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-adbc-seed-"));
  const filePath = path.join(root, "orders.csv");
  try {
    await writeFile(filePath, content);
    await run(filePath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("loads typed seeds in batches and handles empty seeds", async () => {
  const rows = Array.from({ length: 201 }, (_, index) => index + 1 + ",true,hello");
  await seedFile("id,active,label\n" + rows.join("\n"), async (filePath) => {
    const adapter = new SeedAdapter("trino");
    await adapter.loadSeed({ relation, filePath, config: { column_types: { id: "BIGINT", active: "BOOLEAN", label: "VARCHAR" } } });
    assert.equal(adapter.statements.filter((sql) => sql.startsWith("INSERT")).length, 2);
    assert.match(adapter.statements[0], /CREATE TABLE .*BIGINT.*BOOLEAN.*VARCHAR/);
    assert.match(adapter.statements[1], /\(1, true, 'hello'\)/);
    assert.deepEqual(
      adapter.events.slice(0, 2).map((entry) => entry[0]),
      ["schema", "drop"],
    );
    const empty = new SeedAdapter("bigquery");
    await empty.loadSeed({ relation, filePath, empty: true, config: { column_types: { id: "INTEGER" } } });
    assert.equal(empty.statements.length, 1);
  });
});

test("truncates an existing seed before inserting rows", async () => {
  await seedFile("id,label\n1,hello\n", async (filePath) => {
    const adapter = new SeedAdapter("trino");
    adapter.seedExists = true;
    await adapter.loadSeed({ relation, filePath });
    assert.match(adapter.statements[0], /^TRUNCATE TABLE /);
    assert.match(adapter.statements[1], /^INSERT INTO /);
    assert.equal(
      adapter.events.some(([event]) => event === "drop"),
      false,
    );
  });
});

test("formats Exasol timestamps and escapes seed values", async () => {
  await seedFile("id,updated_at,label\n1,2025-01-02 03:04:05.12,O'Brien\n2,2025-01-03 03:04:05,\n", async (filePath) => {
    const adapter = new SeedAdapter("exasol");
    await adapter.loadSeed({ relation, filePath, config: { column_types: { id: "DECIMAL(18,0)", updated_at: "TIMESTAMP", label: "VARCHAR(50)" } } });
    const sql = adapter.statements.join("\n");
    assert.match(sql, /CAST\('2025-01-02T03:04:05\.120000' AS TIMESTAMP\)/);
    assert.match(sql, /O''Brien/);
    assert.match(sql, /NULL/);
  });
});

test("preserves Exasol seed timestamps when the session uses a custom format", async () => {
  await seedFile("changed_at,label\n02/01/2025 03:04:05.123,missing\n", async (filePath) => {
    const adapter = new SeedAdapter("exasol");
    adapter.profile = { target: { timestamp_format: "DD/MM/YYYY HH24:MI:SS.FF3" } };
    await adapter.loadSeed({
      relation,
      filePath,
      config: { column_types: { changed_at: "TIMESTAMP", label: "VARCHAR(20)" }, null_values: ["missing"] },
    });
    assert.match(adapter.statements.at(-1), /CAST\('02\/01\/2025 03:04:05\.123' AS TIMESTAMP\), NULL/);
  });
});

test("uploads Athena seeds and cleans up staged data after success or failure", async () => {
  await seedFile("id,changed_at\n1,2025-01-02 03:04:05\n", async (filePath) => {
    for (const fail of [false, true]) {
      const adapter = new SeedAdapter("athena");
      const uploads = [];
      adapter.modelMaterialization.athenaAws = () => ({
        uploadSeedCsv: async (location, name, body) => uploads.push(["upload", location, name, new TextDecoder().decode(body)]),
        deleteS3Prefix: async (location) => uploads.push(["delete", location]),
      });
      if (fail) adapter.fail = /^CREATE EXTERNAL TABLE/;
      const load = adapter.loadSeed({
        relation,
        filePath,
        config: { s3_data_dir: "s3://bucket/data", s3_data_naming: "schema_table", column_types: { id: "BIGINT", changed_at: "TIMESTAMP" } },
      });
      if (fail) await assert.rejects(load, /query failed/);
      else await load;
      assert.equal(uploads[0][0], "upload");
      assert.match(uploads[0][3], /2025-01-02/);
      assert.equal(uploads[1][0], "delete");
      assert.equal(uploads[0][1], uploads[1][1]);
      assert.ok(adapter.events.some((event) => event[0] === "drop" && event[2]?.native_drop));
      if (!fail) assert.match(adapter.statements.at(-1), /date_parse/);
    }
  });
});

test("validates Athena seed rows and supports SQL inserts", async () => {
  await seedFile('id,label\n1,"line one\nline two"\n', async (filePath) => {
    const adapter = new SeedAdapter("athena");
    const config = { s3_data_dir: "s3://bucket/data", s3_data_naming: "table" };
    await assert.rejects(adapter.loadSeed({ relation, filePath, config }), { code: "INVALID_SEED_CSV" });
    await adapter.loadSeed({ relation, filePath, config: { ...config, seed_by_insert: true } });
    assert.match(adapter.statements.join("\n"), /INSERT INTO/);
  });
});

test("uploads Athena seeds with custom CSV settings and inherited upload options", async () => {
  await seedFile("id|label\n1|'O~'Brien'\n2|NA\n", async (filePath) => {
    for (const empty of [false, true]) {
      const adapter = new SeedAdapter("athena");
      adapter.profile = { target: { seed_s3_upload_args: { ContentType: "text/csv" } } };
      const uploads = [];
      adapter.modelMaterialization.athenaAws = () => ({
        uploadSeedCsv: async (_location, _name, body, options) => uploads.push([new TextDecoder().decode(body), options]),
        deleteS3Prefix: async () => {},
      });
      await adapter.loadSeed({
        relation,
        filePath,
        empty,
        config: { s3_data_dir: "s3://bucket/data", s3_data_naming: "table", delimiter: "|", quote: "'", escape: "~", null_values: "NA" },
      });
      assert.deepEqual(uploads, [[empty ? "id|label\n" : "id|label\n1|'O~'Brien'\n2|\n", { ContentType: "text/csv" }]]);
      assert.match(adapter.statements[0], /'separatorChar' = '\|'/);
      assert.match(adapter.statements[0], /'quoteChar' = ''''/);
      assert.match(adapter.statements[0], /'escapeChar' = '~'/);
    }
  });
});

test("reports Athena cleanup failures while preserving the original load error", async () => {
  await seedFile("id,label\n1,hello\n", async (filePath) => {
    for (const failLoad of [false, true]) {
      const adapter = new SeedAdapter("athena");
      const cleanup = [];
      adapter.modelMaterialization.athenaAws = () => ({
        uploadSeedCsv: async () => {
          if (failLoad) throw new Error("upload failed");
        },
        deleteS3Prefix: async () => {
          cleanup.push("storage");
          throw new Error("storage cleanup failed");
        },
      });
      adapter.dropRelation = async (_relation, config) => {
        if (!config?.native_drop) return;
        cleanup.push("table");
        throw new Error("table cleanup failed");
      };
      const load = adapter.loadSeed({ relation, filePath, config: { s3_data_dir: "s3://bucket/data", s3_data_naming: "table" } });
      if (failLoad) await assert.rejects(load, /upload failed/);
      else {
        await assert.rejects(load, (error) => {
          assert.equal(error.code, "ATHENA_SEED_CLEANUP_FAILED");
          assert.match(error.message, /table cleanup failed.*storage cleanup failed/);
          return true;
        });
      }
      assert.deepEqual(cleanup, ["table", "storage"]);
    }
  });
});

test("splits Athena seed inserts by UTF-8 byte size and rejects oversized rows", async () => {
  const value = "😀".repeat(40000);
  const config = {
    seed_by_insert: true,
    s3_data_dir: "s3://bucket/data",
    s3_data_naming: "table",
    column_types: { label: "VARCHAR" },
  };
  await seedFile("label\n" + value + "\n" + value + "\n", async (filePath) => {
    const adapter = new SeedAdapter("athena");
    await adapter.loadSeed({ relation, filePath, config });
    const inserts = adapter.statements.filter((sql) => sql.startsWith("INSERT"));
    assert.equal(inserts.length, 2);
    for (const insert of inserts) {
      assert.ok(Buffer.byteLength(insert, "utf8") <= 240000);
      assert.ok(insert.includes(value));
    }
  });
  for (const preceding of ["", value + "\n"]) {
    await seedFile("label\n" + preceding + "😀".repeat(60000) + "\n", async (filePath) => {
      const adapter = new SeedAdapter("athena");
      await assert.rejects(adapter.loadSeed({ relation, filePath, config }), { code: "SEED_ROW_TOO_LARGE" });
    });
  }
});

test("casts Athena seed insert values according to their declared types", async () => {
  await seedFile("day,changed_at,quantity,active,label\n2025-01-02,2025-01-02 03:04:05,unknown,TRUE,O'Brien\n", async (filePath) => {
    const adapter = new SeedAdapter("athena");
    await adapter.loadSeed({
      relation,
      filePath,
      config: {
        seed_by_insert: true,
        s3_data_dir: "s3://bucket/data",
        s3_data_naming: "table",
        column_types: { day: "DATE", changed_at: "TIMESTAMP", quantity: "DECIMAL(10,2)", active: "BOOLEAN", label: "VARCHAR" },
      },
    });
    const insert = adapter.statements.find((sql) => sql.startsWith("INSERT"));
    assert.match(insert, /CAST\('2025-01-02' AS DATE\)/);
    assert.match(insert, /CAST\('2025-01-02 03:04:05' AS TIMESTAMP\)/);
    assert.match(insert, /CAST\('unknown' AS DECIMAL\(10,2\)\)/);
    assert.match(insert, /true, 'O''Brien'/);
  });
});
