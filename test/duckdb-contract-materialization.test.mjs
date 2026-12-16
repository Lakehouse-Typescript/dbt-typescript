import assert from "node:assert/strict";
import test from "node:test";
import { DuckDbAdapter } from "../dist/adapter/duckdb/duckdb-adapter.js";

const profile = (capabilities = {}) => ({
  profileName: "test",
  targetName: "dev",
  adapterType: "duckdb",
  database: "memory",
  path: ":memory:",
  schema: "main",
  threads: 1,
  credentials: {},
  target: { type: "duckdb", capabilities },
});

const relation = { schema: "main", identifier: "contract_orders" };
const contract = {
  aliasTypes: true,
  columns: [
    { name: "id", dataType: "INTEGER", constraints: [{ type: "not_null" }] },
    { name: "status", dataType: "VARCHAR" },
  ],
  constraints: [{ type: "primary_key", columns: ["id"] }],
};

for (const capabilities of [{}, { supports_rename: false }, { supports_transactions: false }]) {
  test(`replaces contracted tables with capabilities ${JSON.stringify(capabilities)}`, async () => {
    const adapter = new DuckDbAdapter();
    try {
      await adapter.connect(profile(capabilities));
      const create = (sql, extra = {}) => adapter.createModel({ relation, materialized: "table", sql, contract, ...extra });
      await create("select 1 as id, 'new' as status");
      await create("select 2 as id, 'paid' as status", { sqlHeader: "-- contract" });
      assert.deepEqual((await adapter.execute("select * from contract_orders", { fetch: true })).rows, [[2, "paid"]]);
      await assert.rejects(create("select NULL::INTEGER as id, 'bad' as status"));
      if (capabilities.supports_rename !== false) {
        assert.deepEqual((await adapter.execute("select * from contract_orders", { fetch: true })).rows, [[2, "paid"]]);
      }
      await create("select 3 as id, 'open' as status", { materialized: "incremental", fullRefresh: true });
      assert.deepEqual((await adapter.execute("select * from contract_orders", { fetch: true })).rows, [[3, "open"]]);
    } finally {
      await adapter.close();
    }
  });
}

test("widens decimal columns and leaves unrelated columns alone", async () => {
  const adapter = new DuckDbAdapter();
  try {
    await adapter.connect(profile());
    await adapter.execute("create table narrow as select 1::decimal(5,2) as amount, 2::integer as id");
    await adapter.execute("create table wide as select 1::decimal(9,4) as amount, 2::integer as id, 3 as extra");
    await adapter.expandTargetColumnTypes({ identifier: "wide" }, { identifier: "narrow" });
    assert.deepEqual(await adapter.getColumnsInRelation({ identifier: "narrow" }), [
      { name: "amount", type: "DECIMAL(9,4)" },
      { name: "id", type: "INTEGER" },
    ]);
    await adapter.expandTargetColumnTypes({ identifier: "narrow" }, { identifier: "wide" });
    assert.equal(await adapter.cancelActiveQuery(), true);
  } finally {
    await adapter.close();
  }
  assert.equal(await adapter.cancelActiveQuery(), false);
});

test("creates table functions and validates their parameters", async () => {
  const adapter = new DuckDbAdapter();
  try {
    await adapter.connect(profile());
    const create = (parameters) =>
      adapter.createModel({
        relation: { identifier: "orders_for" },
        materialized: "table_function",
        sql: "select n as id",
        modelConfig: { parameters },
      });
    await create([" n "]);
    assert.deepEqual((await adapter.execute("select * from orders_for(7)", { fetch: true })).rows, [[7]]);
    await create("n");
    await assert.rejects(create([""]), { code: "INVALID_MODEL_CONFIG" });
    await assert.rejects(create(42), { code: "INVALID_MODEL_CONFIG" });
  } finally {
    await adapter.close();
  }
});

test("restores contracted tables after promotion fails and retains backups when restoration fails", async () => {
  for (const restoreFails of [false, true]) {
    const adapter = new DuckDbAdapter();
    try {
      await adapter.connect(profile({ supports_transactions: false }));
      const create = (id) => adapter.createModel({ relation, materialized: "table", sql: "select " + id + " as id, 'open' as status", contract });
      await create(1);
      const connection = adapter.requireConnection();
      const wrapped = new Proxy(connection, {
        get(target, property) {
          if (property === "run") {
            return async (sql, ...args) => {
              if (/^ALTER TABLE .*__dbt_contract_[0-9a-f]+" RENAME TO/.test(sql)) throw new Error("promotion failed");
              return target.run(sql, ...args);
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      adapter.requireConnection = () => wrapped;
      const rename = adapter.renameRelation.bind(adapter);
      let backup;
      adapter.renameRelation = async (from, to) => {
        if (to.identifier.startsWith("__dbt_contract_backup_")) backup = to;
        if (restoreFails && from.identifier.startsWith("__dbt_contract_backup_")) throw new Error("restore failed");
        return rename(from, to);
      };
      await assert.rejects(create(2), /promotion failed/);
      assert.ok(backup);
      const retained = restoreFails ? backup : relation;
      assert.equal(await adapter.relationExists(retained), true);
      assert.deepEqual((await adapter.execute(`select id from ${adapter.renderRelation(retained)}`, { fetch: true })).rows, [[1]]);
      assert.equal(await adapter.relationExists(restoreFails ? relation : backup), false);
    } finally {
      await adapter.close();
    }
  }
});
