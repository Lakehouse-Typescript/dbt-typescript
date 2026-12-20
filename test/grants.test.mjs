import assert from "node:assert/strict";
import test from "node:test";
import { applyResourceGrants } from "../dist/project/grants.js";

const relation = { database: "warehouse", schema: "analytics", identifier: "orders" };
const profile = { database: "warehouse", schema: "analytics", target: { location: "US" } };

function node(grants = { SELECT: ["new_user"] }) {
  return {
    name: "orders",
    resourceType: "model",
    originalFilePath: "models/orders.sql",
    config: { grants },
  };
}

function adapter(type, currentResult = { columns: [], rows: [] }, overrides = {}) {
  const calls = [];
  return {
    type,
    renderRelation: () => '"warehouse"."analytics"."orders"',
    quote: (value) => `"${value.replaceAll('"', '""')}"`,
    getRelationMetadata: async () => ({ type: "materialized_view" }),
    execute: async (sql, options) => {
      calls.push({ sql, options });
      return options?.fetch ? currentResult : { columns: [], rows: [] };
    },
    calls,
    ...overrides,
  };
}

function currentGrant(type) {
  if (type === "postgres" || type === "bigquery" || type === "trino" || type === "starburst") {
    return { columns: ["privilege_type", "grantee"], rows: [["SELECT", "old_user"]] };
  }
  if (type === "clickhouse" || type === "exasol") {
    return { columns: ["privilege", "grantee"], rows: [["SELECT", "old_user"]] };
  }
  if (type === "databricks") {
    return { columns: ["objectKey", "actionType", "principal"], rows: [["warehouse.analytics.orders", "SELECT", "old_user"]] };
  }
  if (type === "spark") {
    return {
      columns: ["objectType", "actionType", "principal"],
      rows: [
        ["VIEW", "SELECT", "ignored_view"],
        ["TABLE", "OWN", "ignored_owner"],
        ["TABLE", "SELECT", "old_user"],
      ],
    };
  }
  if (type === "redshift") {
    return {
      columns: ["privilege_type", "identity_name", "identity_type"],
      rows: [
        ["SELECT", "old_user", "user"],
        ["SELECT", "analysts", "group"],
        ["SELECT", "data_team", "role"],
        ["SELECT", null, "public"],
      ],
    };
  }
  return {
    columns: ["granted_to", "privilege", "grantee_name"],
    rows: [
      ["USER", "SELECT", "ignored_user"],
      ["ROLE", "OWNERSHIP", "ignored_owner"],
      ["ROLE", "SELECT", "old_user"],
    ],
  };
}

test("skips unset or empty grants and validates adapter support and relation existence", async () => {
  const unset = adapter("postgres");
  await applyResourceGrants({ adapter: unset, profile, node: { ...node(), config: {} }, relation });
  assert.deepEqual(unset.calls, []);

  const empty = adapter("postgres");
  await applyResourceGrants({ adapter: empty, profile, node: node({}), relation });
  assert.deepEqual(empty.calls, []);

  await assert.rejects(applyResourceGrants({ adapter: adapter("duckdb"), profile, node: node(), relation }), (error) => error.code === "UNSUPPORTED_GRANTS");
  await assert.rejects(
    applyResourceGrants({
      adapter: adapter("postgres", undefined, { getRelationMetadata: async () => undefined }),
      profile,
      node: node(),
      relation,
    }),
    (error) => error.code === "GRANTS_RELATION_NOT_FOUND" && error.filePath === "models/orders.sql",
  );
  await assert.rejects(
    applyResourceGrants({ adapter: adapter("postgres"), profile, node: node([]), relation }),
    (error) => error.code === "INVALID_GRANTS_CONFIG",
  );
});

test("queries existing grants for each supported warehouse and reconciles grants", async () => {
  const cases = [
    ["postgres", "information_schema.role_table_grants", "REVOKE SELECT ON TABLE", "GRANT SELECT ON TABLE"],
    ["bigquery", "INFORMATION_SCHEMA.OBJECT_PRIVILEGES", 'REVOKE "SELECT" ON TABLE', 'GRANT "SELECT" ON TABLE'],
    ["clickhouse", "system.grants", "REVOKE SELECT ON", "GRANT SELECT ON"],
    ["exasol", "sys.exa_all_obj_privs", "REVOKE SELECT ON", "GRANT SELECT ON"],
    ["databricks", "SHOW GRANTS ON TABLE", "REVOKE SELECT ON TABLE", "GRANT SELECT ON TABLE"],
    ["spark", "SHOW GRANTS ON", "REVOKE SELECT ON", "GRANT SELECT ON"],
    ["trino", "information_schema.table_privileges", "REVOKE SELECT ON TABLE", "GRANT SELECT ON TABLE"],
    ["starburst", "information_schema.table_privileges", "REVOKE SELECT ON TABLE", "GRANT SELECT ON TABLE"],
    ["redshift", "SHOW GRANTS ON TABLE", "REVOKE SELECT ON", "GRANT SELECT ON"],
    ["snowflake", "SHOW GRANTS ON MATERIALIZED VIEW", "REVOKE SELECT ON MATERIALIZED VIEW", "GRANT SELECT ON MATERIALIZED VIEW"],
  ];
  for (const [type, queryFragment, revokeFragment, grantFragment] of cases) {
    const warehouse = adapter(type, currentGrant(type));
    await applyResourceGrants({
      adapter: warehouse,
      profile,
      node: node({ SELECT: ["new_user"] }),
      relation,
    });
    assert.ok(warehouse.calls[0].options.fetch, `${type} should inspect current grants`);
    assert.match(warehouse.calls[0].sql, new RegExp(queryFragment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), type);
    assert.ok(
      warehouse.calls.some(({ sql }) => sql.startsWith(revokeFragment)),
      `${type} should revoke obsolete grants: ${warehouse.calls.map(({ sql }) => sql).join("; ")}`,
    );
    assert.ok(
      warehouse.calls.some(({ sql }) => sql.startsWith(grantFragment)),
      `${type} should grant the new principal: ${warehouse.calls.map(({ sql }) => sql).join("; ")}`,
    );
  }
});

test("formats BigQuery, Redshift, and grouped warehouse grantees correctly", async () => {
  const bigquery = adapter("bigquery", { columns: ["privilege_type", "grantee"], rows: [] });
  await applyResourceGrants({
    adapter: bigquery,
    profile,
    node: node({ SELECT: ["analyst's group", "writer"] }),
    relation,
  });
  assert.match(bigquery.calls[1].sql, /TO "analyst's group", "writer"$/);

  const redshift = adapter("redshift", { columns: ["privilege_type", "identity_name", "identity_type"], rows: [] });
  await applyResourceGrants({
    adapter: redshift,
    profile,
    node: node({ SELECT: ["PUBLIC", "group:analytics", "role:reader", "ordinary_user"] }),
    relation,
  });
  assert.match(redshift.calls[1].sql, /TO PUBLIC, GROUP "analytics", ROLE "reader", "ordinary_user"$/);

  const spark = adapter("spark", { columns: ["objectType", "actionType", "principal"], rows: [] });
  await applyResourceGrants({ adapter: spark, profile, node: node({ SELECT: ["user03", "user06"] }), relation });
  assert.match(spark.calls[1].sql, /TO "user03"$/);
  assert.match(spark.calls[2].sql, /TO "user06"$/);
});

test("validates warehouse-specific relation lookup requirements", async () => {
  await assert.rejects(
    applyResourceGrants({
      adapter: adapter("bigquery"),
      profile: { schema: "analytics", target: {} },
      node: node(),
      relation: { schema: "analytics", identifier: "orders" },
    }),
    (error) => error.code === "INVALID_GRANTS_RELATION",
  );
  await assert.rejects(
    applyResourceGrants({
      adapter: adapter("bigquery"),
      profile: { ...profile, target: {} },
      node: node(),
      relation,
    }),
    (error) => error.code === "BIGQUERY_GRANTS_LOCATION_REQUIRED",
  );
  await assert.rejects(
    applyResourceGrants({
      adapter: adapter("trino"),
      profile: { schema: "analytics", target: {} },
      node: node(),
      relation: { schema: "analytics", identifier: "orders" },
    }),
    (error) => error.code === "INVALID_GRANTS_RELATION",
  );
});

test("uses view grants and profile catalog fallbacks across warehouse adapters", async () => {
  const bigquery = adapter(
    "bigquery",
    { columns: ["PRIVILEGE_TYPE", "GRANTEE"], rows: [] },
    {
      getRelationMetadata: async () => ({ type: "view" }),
    },
  );
  await applyResourceGrants({
    adapter: bigquery,
    profile: { database: "billing", schema: "analytics", target: { location: "REGION-EU" } },
    node: node({ SELECT: ["reader"] }),
    relation: { identifier: "orders" },
  });
  assert.match(bigquery.calls[0].sql, /"billing"\."region-eu"\.INFORMATION_SCHEMA/);
  assert.match(bigquery.calls[1].sql, /GRANT "SELECT" ON VIEW/);

  const trino = adapter("trino", { columns: ["privilege_type", "grantee"], rows: [] });
  await applyResourceGrants({
    adapter: trino,
    profile: { database: "catalog", schema: "analytics", target: {} },
    node: node({ SELECT: ["reader", "writer"] }),
    relation: { schema: "analytics", identifier: "orders" },
  });
  assert.match(trino.calls[0].sql, /"catalog"\.information_schema/);
  assert.equal(trino.calls.filter(({ sql }) => sql.startsWith("GRANT")).length, 2);

  const exasol = adapter(
    "exasol",
    { columns: ["privilege", "grantee"], rows: [] },
    {
      getRelationMetadata: async () => ({ type: "view" }),
    },
  );
  await applyResourceGrants({ adapter: exasol, profile, node: node({ SELECT: ["PUBLIC"] }), relation });
  assert.match(exasol.calls[1].sql, /GRANT SELECT ON VIEW .* TO PUBLIC$/);

  const databricks = adapter(
    "databricks",
    {
      columns: ["objectKey", "actionType", "principal"],
      rows: [
        [null, "SELECT", "missing_object"],
        ["warehouse.analytics.other", "SELECT", "other_object"],
      ],
    },
    { getRelationMetadata: async () => ({ type: "view" }) },
  );
  await applyResourceGrants({ adapter: databricks, profile, node: node({ SELECT: ["reader"] }), relation });
  assert.match(databricks.calls[0].sql, /SHOW GRANTS ON VIEW/);
  assert.match(databricks.calls[1].sql, /GRANT SELECT ON VIEW/);
});

test("ignores unrelated and duplicate Databricks grants when reconciling a relation", async () => {
  const warehouse = adapter("databricks", {
    columns: ["objectKey", "actionType", "principal"],
    rows: [
      [null, "SELECT", "unrelated"],
      ["warehouse.analytics.other", "SELECT", "unrelated"],
      ["`WAREHOUSE`.`ANALYTICS`.`ORDERS`", "SELECT", "reader"],
      ["analytics.orders", "SELECT", "old_reader"],
      ["orders", "SELECT", "old_reader"],
      ["orders", null, "ignored"],
    ],
  });
  await applyResourceGrants({ adapter: warehouse, profile, node: node({ SELECT: ["reader", "new_reader"] }), relation });
  assert.equal(warehouse.calls.length, 3);
  assert.match(warehouse.calls[1].sql, /^REVOKE SELECT ON TABLE .* FROM "old_reader"$/);
  assert.match(warehouse.calls[2].sql, /^GRANT SELECT ON TABLE .* TO "new_reader"$/);
});
