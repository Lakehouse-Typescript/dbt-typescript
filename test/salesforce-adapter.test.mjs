import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { SalesforceData360Adapter } from "../dist/adapter/salesforce/salesforce-adapter.js";

test("authenticates with JWT, refreshes an expired token, and returns Data 360 query metadata", async (context) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-salesforce-"));
  const privateKeyPath = path.join(root, "key.pem");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  await writeFile(privateKeyPath, privateKey.export({ type: "pkcs8", format: "pem" }));

  let tokenCount = 0;
  let queryCount = 0;
  const queryRequests = [];
  context.mock.method(globalThis, "fetch", async (input, init = {}) => {
    const url = input instanceof URL ? input : new URL(input);
    if (url.pathname === "/services/oauth2/token") {
      tokenCount += 1;
      const body = new URLSearchParams(init.body);
      assert.equal(body.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
      assert.ok(body.get("assertion"));
      return new Response(JSON.stringify({ access_token: `token-${tokenCount}`, instance_url: "https://example.my.salesforce.test" }), { status: 200 });
    }
    if (url.pathname.endsWith("/ssot/query-sql")) {
      queryCount += 1;
      queryRequests.push({ authorization: init.headers.authorization, body: JSON.parse(init.body) });
      if (queryCount === 1) return new Response(JSON.stringify({ message: "expired token" }), { status: 401 });
      return new Response(
        JSON.stringify({
          metadata: {
            fields: [
              { name: "order_id", type: "Integer" },
              { name: "status", type: "Text" },
            ],
          },
          rows: [[42, "ready"]],
          rowCount: 1,
        }),
        { status: 200 },
      );
    }
    throw new Error(`Unexpected Salesforce request: ${url.pathname}`);
  });

  const adapter = new SalesforceData360Adapter();
  try {
    await adapter.connect({
      profileName: "test",
      targetName: "dev",
      adapterType: "salesforce",
      schema: "commerce",
      threads: 1,
      credentials: {},
      target: {
        type: "salesforce",
        method: "jwt_bearer",
        client_id: "client-id",
        username: "analyst@example.test",
        login_url: "https://login.salesforce.test",
        private_key_path: privateKeyPath,
        api_version: "64.0",
      },
    });

    const result = await adapter.execute("select order_id, status from orders", { fetch: true });
    assert.deepEqual(result, {
      columns: ["order_id", "status"],
      columnTypes: ["Integer", "Text"],
      rows: [[42, "ready"]],
      rowCount: 1,
    });
    assert.equal(tokenCount, 2);
    assert.equal(queryCount, 2);
    assert.deepEqual(
      queryRequests.map((request) => request.authorization),
      ["Bearer token-1", "Bearer token-2"],
    );
    assert.deepEqual(queryRequests[1].body, { sql: "select order_id, status from orders", adaptiveTimeout: 15, rowLimit: 2000 });
    assert.equal(adapter.quote('Odd"Name'), '"Odd""Name"');
    assert.equal(adapter.renderRelation({ identifier: "orders" }), '"orders__dll"');
  } finally {
    await adapter.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects unsupported Salesforce authentication methods", async () => {
  const adapter = new SalesforceData360Adapter();
  await assert.rejects(
    adapter.connect({
      profileName: "test",
      targetName: "dev",
      adapterType: "salesforce",
      schema: "commerce",
      threads: 1,
      credentials: {},
      target: {
        type: "salesforce",
        method: "password",
        client_id: "client-id",
        username: "analyst@example.test",
        login_url: "https://login.salesforce.test",
        private_key_path: "/unused/key.pem",
      },
    }),
    { code: "UNSUPPORTED_AUTH_METHOD" },
  );
});

async function salesforceFixture(t, run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-salesforce-workflow-"));
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = path.join(root, "key.pem");
  await writeFile(key, privateKey.export({ type: "pkcs8", format: "pem" }));
  const profile = {
    profileName: "test",
    targetName: "dev",
    adapterType: "salesforce",
    schema: "commerce",
    threads: 1,
    credentials: {},
    profilesPath: path.join(root, "profiles.yml"),
    target: { type: "salesforce", client_id: "client", username: "user", login_url: "https://login.salesforce.test", private_key_path: "key.pem" },
  };
  const adapter = new SalesforceData360Adapter();
  const requests = [];
  let handler = () => new Response("{}");
  t.mock.method(globalThis, "fetch", async (input, init = {}) => {
    const url = new URL(input);
    if (url.pathname === "/services/oauth2/token") return Response.json({ access_token: "token", instance_url: "https://instance.salesforce.test" });
    requests.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : undefined });
    return handler(url, init);
  });
  try {
    await adapter.connect(profile);
    await run({
      adapter,
      profile,
      requests,
      respond: (fn) => {
        handler = fn;
      },
    });
  } finally {
    await adapter.close();
    await rm(root, { recursive: true, force: true });
  }
}

test("creates a Data 360 transform using discovered field types", async (t) =>
  salesforceFixture(t, async ({ adapter, requests, respond }) => {
    const fields = [
      { name: "id__c", type: "VARCHAR(20)" },
      { name: "amount__c", type: "DECIMAL(10,2)" },
      { name: "active__c", type: "BOOLEAN" },
      { name: "created__c", type: "TIMESTAMP" },
      { name: "day__c", type: "DATE" },
    ];
    respond((url) => {
      if (url.pathname.includes("/data-lake-objects/")) return Response.json({ message: "not found" }, { status: 404 });
      if (url.pathname.endsWith("/query-sql")) return Response.json({ metadata: { fields }, rows: [] });
      if (url.pathname.endsWith("/dbt_orders")) return Response.json({ lastRunStatus: "success" });
      return Response.json({});
    });
    const relation = { identifier: "orders" };
    await adapter.createModel({ relation, materialized: "table", sql: "select * from raw;", modelConfig: { primary_key: "ID__c", category: "Profile" } });
    const transform = requests.find((request) => request.url.pathname.endsWith("/data-transforms") && request.method === "POST").body;
    assert.equal(transform.definition.expression, "select * from raw");
    assert.deepEqual(
      transform.definition.outputDataObjects[0].fields.map((field) => field.type),
      ["Text", "Number", "Boolean", "DateTime", "Date"],
    );
    assert.equal(transform.definition.outputDataObjects[0].fields[0].isPrimaryKey, true);
    assert.ok(requests.some((request) => request.url.pathname.endsWith("/actions/run")));
    await assert.rejects(adapter.createModel({ relation, materialized: "view", sql: "select 1" }), { code: "UNSUPPORTED_MATERIALIZATION" });
    await assert.rejects(adapter.createModel({ relation, materialized: "table", sql: "select 1" }), { code: "INVALID_MODEL_CONFIG" });
    await assert.rejects(adapter.createModel({ relation, materialized: "table", sql: "select 1", modelConfig: { primary_key: "id__c" } }), {
      code: "INVALID_MODEL_CONFIG",
    });
    await assert.rejects(adapter.createSnapshot({}), { code: "UNSUPPORTED_SNAPSHOT" });
    await assert.rejects(adapter.loadSeed({}), { code: "UNSUPPORTED_SEED" });
    await assert.rejects(adapter.dropSchema("x"), { code: "UNSUPPORTED_SCHEMA_OPERATION" });
    await assert.rejects(adapter.dropRelation(relation), { code: "UNSUPPORTED_RELATION_DROP" });
    await assert.rejects(adapter.renameRelation(relation, { identifier: "other" }), { code: "UNSUPPORTED_RELATION_RENAME" });
  }));

test("uses contract columns when creating a Data 360 transform", async (t) =>
  salesforceFixture(t, async ({ adapter, requests, respond }) => {
    respond((url) => {
      if (url.pathname.includes("/data-lake-objects/")) return Response.json({}, { status: 404 });
      if (url.pathname.endsWith("/dbt_orders")) return Response.json({ lastRunStatus: "success" });
      if (url.pathname.endsWith("/query-sql")) throw new Error("Unexpected column inspection");
      return Response.json({});
    });
    await adapter.createModel({
      relation: { identifier: "orders" },
      materialized: "table",
      sql: "select id__c, amount__c from raw",
      modelConfig: { primary_key: "id__c", category: "Profile" },
      contract: {
        aliasTypes: true,
        columns: [
          { name: "id__c", dataType: "VARCHAR" },
          { name: "amount__c", dataType: "DECIMAL(10,2)" },
        ],
      },
      contractEnforced: true,
    });
    const transform = requests.find((request) => request.url.pathname.endsWith("/data-transforms") && request.method === "POST").body;
    assert.deepEqual(
      transform.definition.outputDataObjects[0].fields.map(({ name, type, isPrimaryKey }) => [name, type, isPrimaryKey]),
      [
        ["id__c", "Text", true],
        ["amount__c", "Number", false],
      ],
    );
  }));

test("polls query status, retrieves rows, and reports API failures", async (t) =>
  salesforceFixture(t, async ({ adapter, respond, requests }) => {
    t.mock.method(globalThis, "setTimeout", (callback) => {
      queueMicrotask(callback);
      return 0;
    });
    respond((url) => {
      if (url.pathname.endsWith("/query-sql")) return Response.json({ status: { queryId: "q1", completionStatus: "running" } });
      if (url.pathname.endsWith("/q1/rows")) return Response.json({ records: [{ record: { id: 7 } }] });
      if (url.pathname.endsWith("/q1"))
        return Response.json({ status: { completionStatus: "finished", rowCount: 1 }, metadata: [{ name: "id", type: "Integer" }] });
      return Response.json({ message: "bad request" }, { status: 400 });
    });
    const result = await adapter.execute("select id", { fetch: true });
    assert.deepEqual(result.rows, [[7]]);
    assert.equal(result.queryId, "q1");
    assert.equal(requests.at(-1).url.searchParams.get("offset"), "0");
    respond(() => Response.json({ status: { queryId: "bad", completionStatus: "failed" } }));
    await assert.rejects(adapter.execute("select bad"), { code: "SALESFORCE_QUERY_FAILED" });
    respond(() => Response.json({ message: "denied" }, { status: 403 }));
    await assert.rejects(adapter.execute("select denied"), { code: "SALESFORCE_API_ERROR" });
    await assert.rejects(adapter.execute(" ; "), { code: "EMPTY_QUERY" });
  }));

test("reports Salesforce profile and authentication failures", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-salesforce-auth-"));
  const keyPath = path.join(root, "key.pem");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  await writeFile(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }));
  const profile = {
    profileName: "test",
    targetName: "dev",
    adapterType: "salesforce",
    schema: "commerce",
    threads: 1,
    credentials: {},
    profilesPath: path.join(root, "profiles.yml"),
    target: { client_id: "client", username: "user", login_url: "https://login.salesforce.test/", private_key_path: "key.pem" },
  };
  const adapter = new SalesforceData360Adapter();
  let response = () => {
    throw new Error("network unavailable");
  };
  t.mock.method(globalThis, "fetch", async (...args) => response(...args));
  try {
    await assert.rejects(adapter.connect({ ...profile, target: { ...profile.target, client_id: " " } }), { code: "INVALID_PROFILE" });
    await assert.rejects(adapter.connect({ ...profile, target: { ...profile.target, api_version: "bad" } }), { code: "INVALID_PROFILE" });
    await assert.rejects(adapter.connect({ ...profile, target: { ...profile.target, private_key_path: "missing.pem" } }), {
      code: "SALESFORCE_PRIVATE_KEY_UNAVAILABLE",
    });
    await writeFile(path.join(root, "empty.pem"), "");
    await assert.rejects(adapter.connect({ ...profile, target: { ...profile.target, private_key_path: "empty.pem" } }), {
      code: "ADAPTER_NOT_CONNECTED",
    });
    await assert.rejects(adapter.connect(profile), { code: "SALESFORCE_AUTH_FAILED" });
    response = () => new Response("invalid credentials", { status: 401 });
    await assert.rejects(adapter.connect(profile), /invalid credentials/);
    response = () => Response.json([{ message: "first" }, { error_description: "second" }], { status: 403 });
    await assert.rejects(adapter.connect(profile), /first; second/);
    response = () => Response.json({ access_token: "token" });
    await assert.rejects(adapter.connect(profile), { code: "SALESFORCE_AUTH_FAILED" });
    await adapter.close();
    await assert.rejects(adapter.execute("select 1"), { code: "ADAPTER_NOT_CONNECTED" });
  } finally {
    await adapter.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("reports transform validation and execution failures", async (t) =>
  salesforceFixture(t, async ({ adapter, respond }) => {
    const model = {
      relation: { identifier: "orders" },
      materialized: "table",
      sql: "select id__c from raw",
      modelConfig: { primary_key: "id__c", category: "Profile" },
    };
    let fields = [];
    let exists = false;
    respond((url) => {
      if (url.pathname.includes("/data-lake-objects/")) return Response.json({}, { status: exists ? 200 : 404 });
      if (url.pathname.endsWith("/query-sql")) return Response.json({ metadata: fields });
      if (url.pathname.endsWith("/dbt_orders")) return Response.json({ lastRunStatus: "failed", lastRunErrorMessage: "bad expression" });
      return Response.json({});
    });
    exists = true;
    await assert.rejects(adapter.createModel(model), { code: "SALESFORCE_MODEL_ALREADY_EXISTS" });
    exists = false;
    await assert.rejects(adapter.createModel(model), { code: "MODEL_COLUMNS_UNAVAILABLE" });
    fields = [{ name: "id", type: "TEXT" }];
    await assert.rejects(adapter.createModel(model), { code: "INVALID_MODEL_COLUMN_NAME" });
    fields = [{ name: "other__c", type: "TEXT" }];
    await assert.rejects(adapter.createModel(model), { code: "INVALID_MODEL_CONFIG" });
    fields = [{ name: "id__c", type: "GEOGRAPHY" }];
    await assert.rejects(adapter.createModel(model), { code: "UNSUPPORTED_COLUMN_TYPE" });
    fields = [{ name: "id__c", type: "TEXT" }];
    await assert.rejects(adapter.createModel(model), /bad expression/);
    await assert.rejects(adapter.createModel({ ...model, sql: ";" }), { code: "EMPTY_MODEL" });
    const invalidTransformName = `${"a".repeat(26)}_${"b".repeat(20)}`;
    await assert.rejects(adapter.createModel({ ...model, relation: { identifier: invalidTransformName } }), {
      code: "INVALID_MODEL_NAME",
      message: /could not derive a valid data transform name/,
    });
    await assert.rejects(adapter.getColumnsInQuery(";"), { code: "EMPTY_QUERY" });
    await assert.rejects(adapter.getRelationMetadata({ identifier: "bad-name" }), { code: "INVALID_MODEL_NAME" });
    assert.throws(() => adapter.renderRelation({ identifier: " " }), { code: "INVALID_RELATION" });
  }));

test("inspects Data 360 columns and relation metadata with query comments", async (t) =>
  salesforceFixture(t, async ({ adapter, requests, respond }) => {
    const tracked = [];
    adapter.setQueryCommentRuntime({
      decorate: (sql) => "/* dbt */ " + sql,
      trackAdapterQuery: async (sql, run) => {
        tracked.push(sql);
        return run();
      },
    });
    respond((url) => {
      if (url.pathname.includes("/data-lake-objects/")) {
        return url.pathname.endsWith("/orders__dll") ? Response.json({ name: "orders__dll" }) : Response.json({}, { status: 404 });
      }
      return Response.json({
        metadata: [
          { fieldName: "id", dataType: "Integer" },
          { label: "status", typeName: "Text" },
        ],
        rows: [],
      });
    });
    assert.equal(await adapter.relationExists({ identifier: "orders" }), true);
    assert.equal(await adapter.relationExists({ identifier: "missing" }), false);
    assert.deepEqual(await adapter.getColumnsInRelation({ identifier: "orders" }), [
      { name: "id", type: "Integer" },
      { name: "status", type: "Text" },
    ]);
    assert.deepEqual(await adapter.getColumnsInQuery("select id from orders;", "set option;"), [
      { name: "id", type: "Integer" },
      { name: "status", type: "Text" },
    ]);
    assert.match(requests.at(-1).body.sql, /^set option;\nSELECT \* FROM \(select id from orders\)/);
    await adapter.execute("select 1", { fetch: true });
    assert.deepEqual(tracked, ["select 1"]);
    assert.equal(requests.at(-1).body.sql, "/* dbt */ select 1");
    await adapter.createSchema("commerce");
    await assert.rejects(adapter.expandTargetColumnTypes({}, {}), { code: "UNSUPPORTED_SCHEMA_CHANGE" });
    await assert.rejects(adapter.getColumnsInQuery(";"), { code: "EMPTY_QUERY" });
    assert.throws(() => adapter.renderRelation({ identifier: " " }), { code: "INVALID_RELATION" });
    await assert.rejects(adapter.getRelationMetadata({ identifier: "bad-name" }), { code: "INVALID_MODEL_NAME" });
  }));

test("retrieves paged query results and stops when the API returns an empty page", async (t) =>
  salesforceFixture(t, async ({ adapter, requests, respond }) => {
    respond((url) => {
      if (url.pathname.endsWith("/query-sql")) return Response.json({ queryID: "q", status: { completionStatus: "finished", rowCount: 2001 } });
      if (url.pathname.endsWith("/q/rows")) {
        const offset = Number(url.searchParams.get("offset"));
        return Response.json(
          offset === 0 ? { metadata: [{ name: "id", type: "Integer" }], rows: Array.from({ length: 2000 }, (_, id) => [id]) } : { rows: [] },
        );
      }
      throw new Error("Unexpected query endpoint");
    });
    const result = await adapter.execute("select id", { fetch: true });
    assert.equal(result.rows.length, 2000);
    assert.deepEqual(result.columns, ["id"]);
    assert.equal(result.rowCount, 2001);
    assert.deepEqual(
      requests.filter((request) => request.url.pathname.endsWith("/rows")).map((request) => request.url.searchParams.get("offset")),
      ["0", "2000"],
    );
  }));

test("reports query timeouts and propagates relation lookup failures", async (t) =>
  salesforceFixture(t, async ({ adapter, respond }) => {
    let now = 0;
    t.mock.method(Date, "now", () => (now += 600001));
    respond(() => Response.json({ status: { queryId: "q", completionStatus: "running" } }));
    await assert.rejects(adapter.execute("select 1", { fetch: true }), { code: "SALESFORCE_QUERY_TIMEOUT" });
    respond(() => Response.json({ message: "denied" }, { status: 403 }));
    await assert.rejects(adapter.getRelationMetadata({ identifier: "orders" }), { code: "SALESFORCE_API_ERROR" });
  }));

test("times out a pending Data 360 transform and preserves API errors", async (t) =>
  salesforceFixture(t, async ({ adapter, requests, respond }) => {
    const model = {
      relation: { identifier: "orders" },
      materialized: "table",
      sql: "select id__c from raw",
      modelConfig: { primary_key: "id__c", category: "Profile" },
      contract: { aliasTypes: true, columns: [{ name: "id__c", dataType: "text" }] },
    };
    let now = 0;
    t.mock.method(Date, "now", () => (now += 300001));
    const timeout = globalThis.setTimeout;
    t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => timeout(callback, delay === 2000 ? 0 : delay, ...args));
    respond((url) => {
      if (url.pathname.includes("/data-lake-objects/")) return Response.json({}, { status: 404 });
      if (url.pathname.endsWith("/dbt_orders")) return Response.json({ lastRunStatus: "Running" });
      return Response.json({});
    });
    await assert.rejects(adapter.createModel(model), { code: "SALESFORCE_TRANSFORM_TIMEOUT" });
    assert.ok(requests.some((request) => request.url.pathname.endsWith("/dbt_orders")));
    respond(() => {
      throw new Error("connection lost");
    });
    await assert.rejects(adapter.execute("select 1"), (error) => error.code === "SALESFORCE_API_ERROR" && error.cause.message === "connection lost");
    respond(() => new Response("access denied", { status: 403 }));
    await assert.rejects(adapter.execute("select 1"), (error) => error.code === "SALESFORCE_API_ERROR" && /access denied/.test(error.message));
    await assert.rejects(adapter.createModel({ ...model, relation: { identifier: "bad__name" } }), { code: "INVALID_MODEL_NAME" });
  }));

test("normalizes query metadata and rows from paged Data 360 responses", async (t) =>
  salesforceFixture(t, async ({ adapter, requests, respond }) => {
    t.mock.method(globalThis, "setTimeout", (callback) => {
      queueMicrotask(callback);
      return 0;
    });
    respond((url) => {
      if (url.pathname.endsWith("/query-sql")) {
        return Response.json({
          status: { queryId: "query/1", status: "running" },
          metadata: {
            fields: [
              { fieldName: "id", dataType: "Integer" },
              { label: "status", typeName: "Text" },
            ],
          },
          data: [{ record: { id: 1, status: "open" } }],
          rowCount: "unknown",
        });
      }
      if (url.pathname.endsWith("/query%2F1")) {
        assert.equal(url.searchParams.get("waitTimeMs"), "10000");
        return Response.json({
          status: { completionStatus: "completed", rowCount: 3 },
          metadata: [
            { name: "id", type: "Integer" },
            { name: "status", type: "Text" },
          ],
        });
      }
      if (url.pathname.endsWith("/query%2F1/rows")) {
        assert.equal(url.searchParams.get("offset"), "1");
        return Response.json({ returnedRows: [{ id: 2, status: "closed" }, { record: { id: 3, status: "new" } }] });
      }
      throw new Error(`Unexpected query path ${url.pathname}`);
    });
    assert.deepEqual(await adapter.execute("select id, status", { fetch: true }), {
      columns: ["id", "status"],
      columnTypes: ["Integer", "Text"],
      rows: [
        [1, "open"],
        [2, "closed"],
        [3, "new"],
      ],
      rowCount: 3,
      queryId: "query/1",
    });
    assert.equal(requests.length, 3);
  }));

test("handles alternate completion, metadata, and row-count formats", async (t) =>
  salesforceFixture(t, async ({ adapter, respond }) => {
    respond(() => Response.json({ metadata: [{ name: "id" }, { type: "Text" }], records: [{ id: 7 }], rowCount: "unknown" }));
    assert.deepEqual(await adapter.execute("select id", { fetch: true }), {
      columns: ["id"],
      columnTypes: ["UNKNOWN"],
      rows: [[7]],
      rowCount: 1,
    });
    respond((url) => {
      if (url.pathname.endsWith("/query-sql")) return Response.json({ queryID: "q", progress: 1, returnedRows: 2 });
      if (url.pathname.endsWith("/q/rows")) {
        return Response.json({ metadata: { fields: [{ label: "id", typeName: "Integer" }] }, rows: [{ id: 4 }, [5]] });
      }
      throw new Error(`Unexpected query path ${url.pathname}`);
    });
    assert.deepEqual(await adapter.execute("select id", { fetch: true }), {
      columns: ["id"],
      columnTypes: ["Integer"],
      rows: [[4], [5]],
      rowCount: 2,
      queryId: "q",
    });
    respond(() => Response.json({ completionStatus: "finished", rows: [{ first: 1, second: 2 }] }));
    assert.deepEqual(await adapter.execute("select 1", { fetch: true }), { columns: [], columnTypes: [], rows: [[1, 2]], rowCount: 1 });
    assert.deepEqual(await adapter.execute("delete from orders"), { columns: [], rows: [], rowCount: 0 });
  }));

test("uses stable transform names for long Data 360 identifiers", async (t) =>
  salesforceFixture(t, async ({ adapter, requests, respond }) => {
    const identifier = `orders_${"a".repeat(45)}`;
    const expectedName = `dbt_${identifier.slice(0, 27)}_${createHash("sha256").update(identifier).digest("hex").slice(0, 8)}`;
    respond((url) => {
      if (url.pathname.includes("/data-lake-objects/")) return Response.json({}, { status: 404 });
      if (url.pathname.endsWith("/query-sql")) return Response.json({ metadata: [{ name: "id__c", type: "TEXT" }] });
      if (url.pathname.endsWith(`/${expectedName}`)) return Response.json({ dataTransformStatus: "succeeded" });
      return Response.json({});
    });
    await adapter.createModel({
      relation: { identifier },
      materialized: "table",
      sql: "select id__c from raw;",
      modelConfig: { primary_key: "id__c", category: "profile" },
    });
    const inspection = requests.find(({ url }) => url.pathname.endsWith("/query-sql"));
    assert.match(inspection.body.sql, /^SELECT \* FROM \(select id__c from raw\)/);
    const transform = requests.find(({ url, method }) => url.pathname.endsWith("/data-transforms") && method === "POST").body;
    assert.equal(transform.name, expectedName);
    assert.equal(transform.definition.outputDataObjects[0].name, `${identifier}__dll`);
  }));

test("resolves key paths and reports empty Salesforce API errors", async (t) =>
  salesforceFixture(t, async ({ adapter, profile, requests, respond }) => {
    const root = path.dirname(profile.profilesPath);
    t.mock.method(os, "homedir", () => root);
    for (const [keyPath, profilesPath, version] of [
      ["~/key.pem", profile.profilesPath, "v65.0"],
      ["~\\key.pem", profile.profilesPath, 65.1],
      [path.join(root, "key.pem"), undefined, "64.0"],
      [path.relative(process.cwd(), path.join(root, "key.pem")), undefined, undefined],
    ]) {
      await adapter.connect({ ...profile, profilesPath, target: { ...profile.target, private_key_path: keyPath, api_version: version } });
      respond(() => new Response(null, { status: 503, statusText: "Service unavailable" }));
      await assert.rejects(adapter.execute("select 1"), (error) => error.code === "SALESFORCE_API_ERROR" && /Service unavailable/.test(error.message));
      assert.match(
        requests.at(-1).url.pathname,
        new RegExp(
          `/v${String(version ?? "64.0")
            .replace(/^v/, "")
            .replace(".", "\\.")}/`,
        ),
      );
    }
    assert.equal(adapter.renderRelation({ identifier: "orders__dll" }), '"orders__dll"');
    assert.equal(adapter.renderRelation({ identifier: "__dbt_temp" }), '"__dbt_temp"');
  }));
