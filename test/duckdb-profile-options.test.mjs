import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DuckDbAdapter } from "../dist/adapter/duckdb/duckdb-adapter.js";

function profile(options = {}) {
  return {
    profileName: "test",
    targetName: "dev",
    adapterType: "duckdb",
    database: "memory",
    path: ":memory:",
    schema: "main",
    threads: 1,
    credentials: {},
    target: { type: "duckdb", path: ":memory:", schema: "main", ...options },
  };
}

test("applies local attachments, settings and transaction options", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-duckdb-profile-"));
  const adapter = new DuckDbAdapter();
  const database = path.join(root, "attached.duckdb");
  try {
    await adapter.connect(
      profile({
        attach: [
          { path: database, alias: "warehouse" },
          { path: ":memory:", alias: "scratch" },
        ],
        settings: { threads: 2, preserve_insertion_order: false },
        retries: { connect_attempts: 1, query_attempts: 0, retryable_exceptions: [" IOException "] },
        disable_transactions: true,
      }),
    );
    await adapter.beginTransaction();
    await adapter.execute("create table warehouse.main.orders as select 42 as id");
    await adapter.commitTransaction();
    assert.deepEqual((await adapter.execute("select id from warehouse.main.orders", { fetch: true })).rows, [[42]]);
    assert.equal(await adapter.relationExists({ database: "warehouse", schema: "main", identifier: "orders" }), true);
    assert.equal(await adapter.relationExists({ database: "scratch", schema: "main", identifier: "orders" }), false);
    assert.deepEqual((await adapter.execute("select current_setting('threads'), current_setting('preserve_insertion_order')", { fetch: true })).rows, [
      [2n, false],
    ]);
  } finally {
    await adapter.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("quotes list settings and rejects unsupported setting values", async (t) => {
  const { DuckDBInstance } = await import("@duckdb/node-api");
  const statements = [];
  const connection = {
    async run(sql) {
      statements.push(sql);
    },
    disconnectSync() {},
  };
  t.mock.method(DuckDBInstance, "create", async () => ({ connect: async () => connection, closeSync() {} }));
  const adapter = new DuckDbAdapter();
  try {
    await adapter.connect(profile({ settings: { allowed_directories: ["/data/one", "/data/it's here"] } }));
    assert.ok(statements.includes(`SET "allowed_directories" = ['/data/one', '/data/it''s here']`));
  } finally {
    await adapter.close();
  }
  await assert.rejects(new DuckDbAdapter().connect(profile({ settings: { allowed_directories: ["/data", null] } })), { code: "INVALID_PROFILE" });
});

test("builds attachment SQL for named catalogs and validates conflicting options", async () => {
  const adapter = new DuckDbAdapter();
  let attachments;
  adapter.configureProfile = async (_connection, _repositories, _extensions, _settings, _secrets, configured) => {
    attachments = configured;
  };
  try {
    await adapter.connect(
      profile({
        attach: [
          { path: "md:analytics?motherduck_token=example", alias: "analytics", read_only: true },
          { path: "ducklake:metadata.db", alias: "lake", type: "ducklake", secret: "lake_secret", capabilities: { supports_rename: false } },
          { path: "s3://bucket/catalog", alias: "ice", options: { type: "iceberg", read_only: true, extra: 2 } },
        ],
      }),
    );
    assert.match(attachments[0].sql, /ATTACH IF NOT EXISTS 'md:analytics' AS "analytics" \(READ_ONLY\)/);
    assert.equal(attachments[0].isMotherDuck, true);
    assert.equal(attachments[0].motherDuckDatabaseName, "analytics");
    assert.match(attachments[1].sql, /TYPE 'ducklake', SECRET 'lake_secret'/);
    assert.equal(attachments[1].isDuckLake, true);
    assert.equal(attachments[1].capabilities.supportsRename, false);
    assert.equal(attachments[2].isIceberg, true);
    assert.match(attachments[2].sql, /TYPE 'iceberg', READ_ONLY TRUE, EXTRA 2/);
  } finally {
    await adapter.close();
  }

  for (const attachment of [
    { path: "x", is_ducklake: "yes" },
    { path: "x", secret: "s", options: { SECRET: "other" } },
    { path: "x", read_only: true, options: { READ_ONLY: true } },
    { path: "x", options: { type: 42 } },
    { path: "x", options: { extra: [{}] } },
  ]) {
    const invalid = new DuckDbAdapter();
    try {
      await assert.rejects(invalid.connect(profile({ attach: [attachment] })), { code: "INVALID_PROFILE" });
    } finally {
      await invalid.close();
    }
  }
});

test("derives attached catalog names from Windows paths, URLs and aliases", async () => {
  const adapter = new DuckDbAdapter();
  let attachments;
  adapter.configureProfile = async (_connection, _repositories, _extensions, _settings, _secrets, configured) => {
    attachments = configured;
  };
  try {
    await adapter.connect(
      profile({
        attach: [
          { path: "C:\\warehouse\\orders.duckdb" },
          { path: "s3://warehouse/daily/sales.duckdb?signature=example" },
          { path: "ducklake:metadata.db" },
          { path: "s3://warehouse/" },
          { path: "C:\\warehouse\\archive.duckdb", alias: "history" },
        ],
      }),
    );
    assert.deepEqual(
      attachments.map((attachment) => attachment.databaseName),
      ["orders", "sales", "metadata", "memory", "history"],
    );
    assert.equal(attachments[2].isDuckLake, true);
    assert.match(attachments[4].sql, / AS "history"$/);
  } finally {
    await adapter.close();
  }
});

test("validates S3 filesystem options before loading extensions", async () => {
  const cases = [
    [{ fs: "s3", unsupported: true }, "INVALID_PROFILE"],
    [{ fs: "gcs" }, "UNSUPPORTED_FILESYSTEM"],
    [{ fs: "s3", client_kwargs: { unsupported: true } }, "INVALID_PROFILE"],
    [{ fs: "s3", config_kwargs: { unsupported: true } }, "INVALID_PROFILE"],
    [{ fs: "s3", config_kwargs: { s3: { unsupported: true } } }, "INVALID_PROFILE"],
    [{ fs: "s3", config_kwargs: { signature_version: "v2" } }, "INVALID_PROFILE"],
    [{ fs: "s3", anon: "true" }, "INVALID_PROFILE"],
    [{ fs: "s3", key: "example" }, "INVALID_PROFILE"],
    [{ fs: "s3", anon: true, key: "example", secret: "example" }, "INVALID_PROFILE"],
    [{ fs: "s3", endpoint_url: "not a URL" }, "INVALID_PROFILE"],
    [{ fs: "s3", endpoint_url: "https://example.test/path" }, "INVALID_PROFILE"],
    [{ fs: "s3", endpoint_url: "https://a.test", client_kwargs: { endpoint_url: "https://b.test" } }, "INVALID_PROFILE"],
    [{ fs: "s3", url_style: "invalid" }, "INVALID_PROFILE"],
    [{ fs: "s3", scope: [""] }, "INVALID_PROFILE"],
    [{ fs: "s3", scope: [1] }, "INVALID_PROFILE"],
    [{ fs: "s3", anon: true, region: "us-east-1" }, "UNSUPPORTED_FILESYSTEM"],
    [{ fs: "s3", use_ssl: "true" }, "INVALID_PROFILE"],
    [{ fs: "s3", verify: "true" }, "INVALID_PROFILE"],
    [{ fs: "s3", provider: "other" }, "INVALID_PROFILE"],
    [{ fs: "s3", provider: "config" }, "INVALID_PROFILE"],
    [{ fs: "s3", provider: "credential_chain", key: "example", secret: "example" }, "INVALID_PROFILE"],
    [{ fs: "s3", requester_pays: "true" }, "INVALID_PROFILE"],
  ];
  for (const [filesystem, code] of cases) {
    const adapter = new DuckDbAdapter();
    await assert.rejects(adapter.connect(profile({ filesystems: [filesystem] })), { code }, JSON.stringify(filesystem));
    await adapter.close();
  }
  for (const filesystems of [
    [{ fs: "s3" }, { fs: "s3" }],
    [
      { fs: "s3", scope: "s3://bucket/" },
      { fs: "s3", scope: "s3://bucket/" },
    ],
    [
      { fs: "s3", name: "same", scope: "s3://a/" },
      { fs: "s3", name: "SAME", scope: "s3://b/" },
    ],
  ]) {
    const adapter = new DuckDbAdapter();
    await assert.rejects(adapter.connect(profile({ filesystems })), { code: "INVALID_PROFILE" });
    await adapter.close();
  }
});

test("builds DuckDB secret SQL for credentials, scopes and filesystem settings", async () => {
  const adapter = new DuckDbAdapter();
  let configured;
  adapter.configureProfile = async (_connection, repositories, extensions, settings, secrets, attachments) => {
    configured = { repositories, extensions, settings, secrets, attachments };
  };
  try {
    await adapter.connect(
      profile({
        secrets: [
          {
            type: "s3",
            name: "manual",
            persistent: true,
            scope: ["s3://one/", "s3://two/"],
            secret_kwargs: { provider: "config", key_id: "example", secret: "example", extra: [1, true, "a'b"], labels: { owner: "team" } },
          },
        ],
        use_credential_provider: "aws",
        filesystems: [
          {
            fs: "s3",
            name: "custom",
            key: "example",
            secret: "example",
            token: "example",
            scope: "s3://custom/",
            client_kwargs: { endpoint_url: "http://localhost:9000", region_name: "us-east-1", verify: false },
            config_kwargs: { signature_version: "s3v4", s3: { addressing_style: "path" } },
            requester_pays: true,
          },
        ],
      }),
    );
    assert.ok(configured.extensions.some((entry) => entry.name === "httpfs"));
    assert.match(configured.secrets[0], /CREATE OR REPLACE PERSISTENT SECRET "manual"/);
    assert.match(configured.secrets[0], /EXTRA ARRAY \[1, true, 'a''b'\]/);
    assert.match(configured.secrets[0], /LABELS MAP \{'owner': 'team'\}/);
    assert.match(configured.secrets[0], /SCOPE 's3:\/\/one\/'/);
    assert.match(configured.secrets[1], /PROVIDER credential_chain/);
    for (const expected of [
      "ENDPOINT 'localhost:9000'",
      "USE_SSL FALSE",
      "VERIFY_SSL FALSE",
      "URL_STYLE 'path'",
      "REQUESTER_PAYS TRUE",
      "SCOPE 's3://custom/'",
    ]) {
      assert.ok(configured.secrets[2].includes(expected), expected);
    }
  } finally {
    await adapter.close();
  }
});

test("accepts anonymous S3 filesystems without custom overrides", async () => {
  const adapter = new DuckDbAdapter();
  let configured;
  adapter.configureProfile = async (_connection, repositories, extensions, settings, secrets, attachments) => {
    configured = { repositories, extensions, settings, secrets, attachments };
  };
  try {
    await adapter.connect(profile({ filesystems: [{ fs: "s3", anon: true }] }));
    assert.ok(configured.extensions.some((entry) => entry.name === "httpfs"));
    assert.deepEqual(configured.secrets, []);
  } finally {
    await adapter.close();
  }
});

test("loads httpfs once when S3 filesystems and extensions are both configured", async () => {
  for (const extensions of [["json"], ["json", "httpfs"]]) {
    const adapter = new DuckDbAdapter();
    let configured;
    adapter.configureProfile = async (_connection, _repositories, entries) => {
      configured = entries.map((entry) => entry.name.toLowerCase());
    };
    try {
      await adapter.connect(profile({ extensions, filesystems: [{ fs: "s3", anon: true }] }));
      assert.deepEqual(configured, ["json", "httpfs"]);
    } finally {
      await adapter.close();
    }
  }
});

test("resolves S3 endpoint defaults and explicit credential options", async () => {
  const adapter = new DuckDbAdapter();
  let secrets;
  adapter.configureProfile = async (_connection, _repositories, _extensions, _settings, configured) => {
    secrets = configured;
  };
  try {
    await adapter.connect(
      profile({
        filesystems: [
          { fs: "s3", endpoint_url: "https://storage.example.test", scope: "s3://first/" },
          {
            fs: "s3",
            access_key_id: "key",
            secret_access_key: "secret",
            session_token: "token",
            endpoint_url: "https://other.example.test",
            use_ssl: false,
            url_style: "virtual",
            region_name: "us-west-2",
            scope: ["s3://second/", "s3://third/"],
          },
        ],
      }),
    );
    assert.match(secrets[0], /PROVIDER credential_chain/);
    assert.match(secrets[0], /ENDPOINT 'storage\.example\.test'/);
    assert.match(secrets[0], /USE_SSL TRUE/);
    assert.match(secrets[0], /URL_STYLE 'path'/);
    assert.match(secrets[1], /KEY_ID 'key'/);
    assert.match(secrets[1], /SECRET 'secret'/);
    assert.match(secrets[1], /SESSION_TOKEN 'token'/);
    assert.match(secrets[1], /USE_SSL FALSE/);
    assert.match(secrets[1], /URL_STYLE 'vhost'/);
    assert.match(secrets[1], /REGION 'us-west-2'/);
    assert.match(secrets[1], /SCOPE 's3:\/\/second\/'/);
    assert.match(secrets[1], /SCOPE 's3:\/\/third\/'/);
    await adapter.connect(profile());
    assert.equal(secrets.length, 2);
  } finally {
    await adapter.close();
  }
});

test("lists every unsupported S3 option in profile errors", async () => {
  for (const [filesystem, message] of [
    [{ fs: "s3", first: true, second: true }, /filesystem options "first", "second"/],
    [{ fs: "s3", client_kwargs: { first: true, second: true } }, /client_kwargs contains unsupported S3 options "first", "second"/],
    [{ fs: "s3", config_kwargs: { first: true, second: true } }, /config_kwargs contains unsupported S3 options "first", "second"/],
    [{ fs: "s3", config_kwargs: { s3: { first: true, second: true } } }, /config_kwargs\.s3 contains unsupported options "first", "second"/],
  ]) {
    const adapter = new DuckDbAdapter();
    try {
      await assert.rejects(adapter.connect(profile({ filesystems: [filesystem] })), { code: "INVALID_PROFILE", message });
    } finally {
      await adapter.close();
    }
  }
});

test("validates native DuckDB secret definitions", async () => {
  for (const options of [
    { secrets: {} },
    { use_credential_provider: "other" },
    { secrets: [{ type: "bad type" }] },
    { secrets: [{ type: "s3", persistent: "true" }] },
    { secrets: [{ type: "s3", scope: [42] }] },
    { secrets: [{ type: "s3", provider: "bad value" }] },
    { secrets: [{ type: "s3", "bad-key": "value" }] },
    { secrets: [{ type: "s3", options: [null] }] },
  ]) {
    const adapter = new DuckDbAdapter();
    try {
      await assert.rejects(adapter.connect(profile(options)), { code: "INVALID_PROFILE" }, JSON.stringify(options));
    } finally {
      await adapter.close();
    }
  }
});

test("validates S3 credential providers and scoped filesystem combinations", async () => {
  for (const filesystems of [
    [{ fs: "s3", provider: "config" }],
    [{ fs: "s3", token: "example", provider: "credential_chain" }],
    [{ fs: "s3", key: "example", secret: "example", provider: "credential_chain" }],
    [{ fs: "s3", scope: ["s3://bucket/", "S3://BUCKET/"] }],
    [
      { fs: "s3", name: "same", scope: "s3://a/" },
      { fs: "s3", name: "SAME", scope: "s3://b/" },
    ],
    [{ fs: "s3", endpoint_url: "https://user@example.test" }],
    [{ fs: "s3", config_kwargs: { s3: { addressing_style: "other" } } }],
  ]) {
    const adapter = new DuckDbAdapter();
    try {
      await assert.rejects(adapter.connect(profile({ filesystems })), { code: "INVALID_PROFILE" }, JSON.stringify(filesystems));
    } finally {
      await adapter.close();
    }
  }
});

test("validates catalog attachment requirements before connecting", async () => {
  const catalog = (type, tableFormat, duckdb) => ({ name: "lake", type, tableFormat, config: { duckdb }, originalFilePath: "catalogs.yml" });
  const cases = [
    [catalog("ducklake", "default", {}), "INVALID_CATALOG_CONFIG"],
    [catalog("ducklake", "iceberg", { metadata_path: "local.db" }), "INVALID_CATALOG_CONFIG"],
    [catalog("ducklake", "default", { metadata_path: "local.db", data_inlining_row_limit: -1 }), "INVALID_CATALOG_CONFIG"],
    [catalog("ducklake", "default", { metadata_path: "local.db", read_only: "true" }), "INVALID_CATALOG_CONFIG"],
    [catalog("ducklake", "default", { metadata_path: "local.db", typo: true }), "INVALID_CATALOG_CONFIG"],
    [catalog("horizon", "default", {}), "INVALID_CATALOG_CONFIG"],
    [catalog("horizon", "iceberg", { endpoint: "https://example.test" }), "INVALID_CATALOG_CONFIG"],
    [catalog("iceberg_rest", "iceberg", {}), "INVALID_CATALOG_CONFIG"],
    [catalog("iceberg_rest", "iceberg", { endpoint: "https://example.test", endpoint_type: "GLUE" }), "INVALID_CATALOG_CONFIG"],
    [catalog("iceberg_rest", "iceberg", { endpoint_type: "unknown" }), "INVALID_CATALOG_CONFIG"],
    [catalog("glue", "iceberg", { endpoint_type: "S3_TABLES" }), "INVALID_CATALOG_CONFIG"],
    [catalog("s3_tables", "iceberg", {}), "INVALID_CATALOG_CONFIG"],
    [catalog("iceberg_rest", "iceberg", { endpoint_type: "GLUE", authorization_type: "SIGV4" }), "INVALID_CATALOG_CONFIG"],
    [catalog("iceberg_rest", "iceberg", { endpoint: "https://example.test", authorization_type: "bad" }), "INVALID_CATALOG_CONFIG"],
    [catalog("iceberg_rest", "iceberg", { endpoint: "https://example.test", access_delegation_mode: "bad" }), "INVALID_CATALOG_CONFIG"],
    [catalog("biglake_metastore", "iceberg", {}), "UNSUPPORTED_CATALOG_TYPE"],
  ];
  for (const [entry, code] of cases) {
    const adapter = new DuckDbAdapter();
    await assert.rejects(adapter.connect(profile(), [entry]), { code }, JSON.stringify(entry));
    await adapter.close();
  }
  const adapter = new DuckDbAdapter();
  await assert.rejects(adapter.connect(profile(), [catalog("ducklake", "default", { metadata_path: "local.db", attach_as: "memory" })]), {
    code: "INVALID_CATALOG_CONFIG",
  });
  await adapter.close();
});

test("registers project catalog capabilities and loads each required extension once", async (t) => {
  const { DuckDBInstance } = await import("@duckdb/node-api");
  const statements = [];
  let extensions;
  const connection = { run: async (sql) => statements.push(sql), disconnectSync() {} };
  t.mock.method(DuckDBInstance, "create", async () => ({ connect: async () => connection, closeSync() {} }));
  const adapter = new DuckDbAdapter();
  adapter.configureProfile = async (_connection, _repositories, configured) => {
    extensions = configured.map((extension) => extension.name);
  };
  const catalog = (name, type, tableFormat, duckdb) => ({ name, type, tableFormat, config: { duckdb }, originalFilePath: "catalogs.yml" });
  try {
    await adapter.connect(profile({ extensions: ["httpfs"] }), [
      catalog("lake", "ducklake", "default", { metadata_path: "local.db", data_path: "s3://bucket/data" }),
      catalog("ice", "iceberg_rest", "iceberg", { endpoint: "https://example.test", authorization_type: "none" }),
      catalog("ignored", "local_filesystem", "default", {}),
    ]);
    assert.deepEqual(extensions.sort(), ["aws", "ducklake", "httpfs", "iceberg"]);
    assert.equal(statements.length, 2);
    assert.match(statements[0], /ATTACH IF NOT EXISTS 'ducklake:local.db' AS "lake"/);
    assert.match(statements[1], /TYPE iceberg, URI 'https:\/\/example.test', AUTHORIZATION_TYPE 'NONE'/);
    await assert.rejects(adapter.createModel({ relation: { database: "ice", identifier: "orders" }, materialized: "view", sql: "select 1" }), {
      code: "UNSUPPORTED_MATERIALIZATION",
    });
  } finally {
    await adapter.close();
  }
});

test("reports invalid project catalog values and duplicate aliases", async () => {
  const catalog = (name, duckdb) => ({ name, type: "ducklake", tableFormat: "default", config: { duckdb }, originalFilePath: "catalogs.yml" });
  for (const catalogs of [
    [catalog("lake", { metadata_path: 42 })],
    [catalog("lake", { metadata_path: "   " })],
    [catalog("lake", { metadata_path: "lake.db", encrypted: "yes" })],
    [catalog("lake", { metadata_path: "lake.db" }), catalog("LAKE", { metadata_path: "other.db" })],
  ]) {
    const adapter = new DuckDbAdapter();
    await assert.rejects(adapter.connect(profile(), catalogs), { code: "INVALID_CATALOG_CONFIG", filePath: "catalogs.yml" });
    await adapter.close();
  }
});

test("retries transient connection and query errors and closes failed connections", async (t) => {
  const { DuckDBInstance } = await import("@duckdb/node-api");
  const statements = [];
  let creates = 0;
  let attempts = 0;
  let disconnected = 0;
  let closed = 0;
  const connection = {
    async run(sql) {
      statements.push(sql);
      if (++attempts === 1) throw new Error("IO Error: temporary failure");
      return { columnNames: () => [], rowCount: 1 };
    },
    disconnectSync() {
      disconnected += 1;
    },
  };
  t.mock.method(DuckDBInstance, "create", async () => {
    if (++creates === 1) throw "IO Error: temporary failure";
    return {
      connect: async () => connection,
      closeSync: () => {
        closed += 1;
      },
    };
  });
  const adapter = new DuckDbAdapter();
  try {
    await adapter.connect(profile({ retries: { connect_attempts: 2, query_attempts: 1 } }));
    assert.equal((await adapter.execute("create table example(id integer)")).rowCount, 1);
    assert.equal(creates, 2);
    assert.deepEqual(statements, ["create table example(id integer)", "create table example(id integer)"]);
  } finally {
    await adapter.close();
  }
  assert.equal(disconnected, 1);
  assert.equal(closed, 1);
});

test("releases the connection when profile configuration fails", async (t) => {
  const { DuckDBInstance } = await import("@duckdb/node-api");
  let disconnected = 0;
  let closed = 0;
  const connection = {
    run: async () => {
      throw new Error("setting failed");
    },
    disconnectSync: () => {
      disconnected += 1;
    },
  };
  t.mock.method(DuckDBInstance, "create", async () => ({
    connect: async () => connection,
    closeSync: () => {
      closed += 1;
    },
  }));
  const adapter = new DuckDbAdapter();
  await assert.rejects(adapter.connect(profile({ settings: { threads: 2 } })), /setting failed/);
  assert.equal(disconnected, 1);
  assert.equal(closed, 1);
  await assert.rejects(adapter.execute("select 1"));
  await adapter.close();
  assert.equal(disconnected, 1);
  assert.equal(closed, 1);
});

test("checks existing extension repository trust before configuring a connection", async (t) => {
  const { DuckDBInstance } = await import("@duckdb/node-api");
  const statements = [];
  const connection = {
    run: async (sql) => {
      statements.push(sql);
    },
    runAndReadAll: async () => ({
      columnNames: () => ["repository_name", "prefix", "type", "public_keys"],
      getRowsJS: async () => [
        ["custom", "https://repo.example/", "USER_PROVIDED", ["KEY"]],
        ["core", "", "CORE", []],
      ],
    }),
    disconnectSync() {},
  };
  t.mock.method(DuckDBInstance, "create", async () => ({ connect: async () => connection, closeSync() {} }));
  const adapter = new DuckDbAdapter();
  await adapter.connect(
    profile({
      extension_repositories: [
        { name: "custom", prefix: "https://repo.example", public_key: "-----BEGIN PUBLIC KEY-----\nKEY\n-----END PUBLIC KEY-----" },
        "core",
        { name: "new_repo", prefix: "https://new.example", public_key: "NEW" },
      ],
    }),
  );
  assert.ok(statements.some((sql) => /CREATE EXTENSION REPOSITORY "new_repo" WITH PREFIX 'https:\/\/new.example' USING PUBLIC KEY 'NEW'/.test(sql)));
  assert.equal(statements.filter((sql) => sql.startsWith("CREATE EXTENSION REPOSITORY")).length, 1);
  await adapter.close();
  await assert.rejects(new DuckDbAdapter().connect(profile({ extension_repositories: [{ name: "custom", prefix: "https://other.example" }] })), {
    code: "INVALID_PROFILE",
  });
});
