import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DuckDBInstance } from "@duckdb/node-api";
import { DuckDbAdapter } from "../dist/adapter/duckdb/duckdb-adapter.js";
import { parseArguments } from "../dist/cli/arguments.js";
import { executeSelectedModels } from "../dist/cli/model-execution.js";
import { loadProject } from "../dist/config/project.js";
import { discoverProject } from "../dist/project/discover.js";

class TimestampAdapter extends DuckDbAdapter {
  async getRelationLastModifiedAt() {
    return "2025-01-01T00:00:00Z";
  }
}

async function fixture(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-state-model-"));
  try {
    await mkdir(path.join(root, "models"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: example\nversion: '1.0'\nconfig-version: 2\n");
    await writeFile(path.join(root, "models", "orders.sql"), "{{ config(materialized='table') }} select 1 as id");
    const project = await loadProject(root);
    const database = path.join(root, "warehouse.duckdb");
    const profile = {
      profileName: "example",
      targetName: "dev",
      adapterType: "duckdb",
      database: "warehouse",
      path: database,
      schema: "main",
      threads: 1,
      target: { type: "duckdb", path: database },
      credentials: {},
      allowClones: true,
      defaultAdapterType: "duckdb",
      adapters: {
        duckdb: {
          defaultConnection: 0,
          connections: [{ schema: "main", database: "warehouse", path: database, threads: 1, target: { type: "duckdb", path: database } }],
        },
      },
    };
    const invoke = async (client, args = [], selection = "orders", adapter = new TimestampAdapter(), stateConfig = {}) => {
      const discovered = await discoverProject(project, { partialParse: false });
      return executeSelectedModels({
        args: parseArguments(["run", "--select", selection, ...args]),
        project,
        profile,
        discovered,
        adapter,
        stateService: { client, config: { deferTo: "prod", compareUnrenderedCode: true, ...stateConfig } },
      });
    };
    const read = async () => {
      const adapter = new DuckDbAdapter();
      try {
        await adapter.connect(profile);
        return (await adapter.execute("select id from orders", { fetch: true })).rows;
      } finally {
        await adapter.close();
      }
    };
    await run({ root, invoke, read });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("uses State decisions to execute, reuse, and clone models", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, read }) => {
    const calls = [];
    let response = { response: "ready_to_execute", ready_to_execute: { request_id: "run" } };
    const client = {
      submitEnrichedSQL: async (request) => {
        calls.push(["submit", request]);
        return response;
      },
      confirmExecution: async (request) => {
        calls.push(["confirm", request]);
      },
      recordExecutions: async (request) => {
        calls.push(["record", request]);
      },
    };
    await invoke(client);
    assert.deepEqual(await read(), [[1]]);
    assert.equal(calls[0][1].execution_type, "FULL");
    assert.equal(calls[1][1].request_id, "run");
    response = { response: "skip_execution", skip_execution: { execution_id: "cached" } };
    await invoke(client);
    assert.deepEqual(
      calls.slice(2).map(([kind]) => kind),
      ["submit"],
    );
    response = { response: "ready_to_clone", ready_to_clone: { request_id: "clone", clone_sqls: ["create or replace table main.orders as select 42 as id"] } };
    await invoke(client);
    assert.deepEqual(await read(), [[42]]);
    assert.equal(calls.at(-1)[1].request_id, "clone");
  });
});

test("sends incremental strategy and configured project limits to State", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  await fixture(async ({ root, invoke, read }) => {
    await writeFile(path.join(root, "models", "orders.sql"), "{{ config(materialized='incremental', incremental_strategy='append') }} select 1 as id");
    const requests = [];
    const client = {
      submitEnrichedSQL: async (request) => {
        requests.push(request);
        return { response: "ready_to_execute", ready_to_execute: { request_id: "run" } };
      },
      confirmExecution: async () => {},
      recordExecutions: async () => {},
    };
    await invoke(client, [], "orders", new TimestampAdapter(), { platformProjectId: "project", cloneTimeTravelLimitSeconds: 60 });
    assert.deepEqual(await read(), [[1]]);
    assert.equal(requests[0].execution_type, "APPEND");
    assert.equal(requests[0].dbt_node_state.project_id, "project");
    assert.equal(requests[0].clone_time_travel_limit, "60");
    await invoke(client);
    assert.deepEqual(await read(), [[1], [1]]);
    assert.equal(requests[1].execution_type, "APPEND");
    assert.equal(requests[1].dbt_node_state.project_id, undefined);
    assert.equal(requests[1].clone_time_travel_limit, undefined);
  });
});

test("executes models when State is unavailable or clone SQL fails", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, read }) => {
    const calls = [];
    const client = {
      submitEnrichedSQL: async () => {
        throw new Error("offline");
      },
      confirmExecution: async (request) => calls.push(["confirm", request]),
      recordExecutions: async (request) => calls.push(["record", request]),
    };
    await invoke(client);
    assert.deepEqual(await read(), [[1]]);
    assert.equal(calls[0][0], "record");
    client.submitEnrichedSQL = async () => ({ response: "ready_to_clone", ready_to_clone: { request_id: "clone", clone_sqls: ["invalid sql"] } });
    await invoke(client);
    assert.deepEqual(
      calls.slice(1).map(([kind]) => kind),
      ["confirm", "record"],
    );
    assert.equal(calls[1][1].failed_to_clone, true);
    assert.deepEqual(await read(), [[1]]);
    await invoke(client, ["--full-refresh"]);
    assert.equal(calls.at(-1)[0], "record");
  });
});

test("keeps successful model results when State confirmation or recording fails", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, read }) => {
    const calls = [];
    let response = { response: "ready_to_execute", ready_to_execute: { request_id: "run" } };
    const client = {
      submitEnrichedSQL: async () => response,
      confirmExecution: async (request) => {
        calls.push(["confirm", request]);
        throw new Error("confirmation unavailable");
      },
      recordExecutions: async (request) => {
        calls.push(["record", request]);
        throw new Error("recording unavailable");
      },
    };
    await invoke(client);
    assert.deepEqual(await read(), [[1]]);
    assert.equal(calls[0][1].failed_to_clone, false);

    response = { response: "ready_to_clone", ready_to_clone: { request_id: "clone", clone_sqls: [] } };
    await invoke(client);
    assert.deepEqual(await read(), [[1]]);
    assert.deepEqual(
      calls.slice(1).map(([kind]) => kind),
      ["confirm", "record"],
    );
    assert.equal(calls[1][1].failed_to_clone, true);

    response = { response: "ready_to_execute" };
    await invoke(client);
    assert.deepEqual(await read(), [[1]]);
    assert.equal(calls.at(-1)[0], "record");

    response = { response: "ready_to_clone", ready_to_clone: { request_id: "broken-clone", clone_sqls: ["invalid sql"] } };
    const previousCallCount = calls.length;
    await invoke(client);
    assert.deepEqual(await read(), [[1]]);
    assert.deepEqual(
      calls.slice(previousCallCount).map(([kind]) => kind),
      ["confirm", "record"],
    );
    assert.equal(calls[previousCallCount][1].failed_to_clone, true);
  });
});

test("honors State cache modes and refresh options", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  await fixture(async ({ invoke, read }) => {
    const calls = [];
    const client = {
      submitEnrichedSQL: async () => {
        calls.push("submit");
        return { response: "ready_to_execute", ready_to_execute: { request_id: "run" } };
      },
      confirmExecution: async () => calls.push("confirm"),
      recordExecutions: async () => calls.push("record"),
    };
    for (const [args, expected] of [
      [["--state-mode", "noop"], []],
      [["--state-mode", "write-only"], ["record"]],
      [["--state-mode", "read-write", "--full-refresh"], ["record"]],
      [["--empty"], []],
      [
        ["--state-mode", "read-write"],
        ["submit", "confirm"],
      ],
    ]) {
      calls.length = 0;
      await invoke(client, args);
      assert.deepEqual(calls, expected, args.join(" "));
      assert.deepEqual(await read(), [[1]]);
    }
  });
});

test("includes view definitions and upstream timestamps in State requests", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  await fixture(async ({ root, invoke, read }) => {
    await mkdir(path.join(root, "seeds"));
    await writeFile(path.join(root, "seeds", "order_seed.csv"), "id\n1\n");
    await writeFile(
      path.join(root, "models", "sources.yml"),
      "version: 2\nsources:\n  - name: raw\n    database: warehouse\n    schema: main\n    tables: [{name: raw_orders}]\n",
    );
    const database = await DuckDBInstance.create(path.join(root, "warehouse.duckdb"));
    const connection = await database.connect();
    try {
      await connection.run("create table main.order_seed as select 1 as id; create table main.raw_orders as select 1 as id");
    } finally {
      connection.disconnectSync();
      database.closeSync();
    }
    await writeFile(path.join(root, "models", "base.sql"), "{{ config(materialized='table') }} select 1 as id");
    await writeFile(
      path.join(root, "models", "order_view.sql"),
      "{{ config(materialized='view') }} select b.id from {{ ref('base') }} b join {{ ref('order_seed') }} s on b.id = s.id join {{ source('raw', 'raw_orders') }} r on b.id = r.id",
    );
    await writeFile(path.join(root, "models", "other_view.sql"), "{{ config(materialized='view') }} select * from {{ ref('base') }}");
    await writeFile(
      path.join(root, "models", "orders.sql"),
      "{{ config(materialized='table') }} select a.id from {{ ref('order_view') }} a join {{ ref('other_view') }} b on a.id = b.id",
    );
    const requests = [];
    const client = {
      submitEnrichedSQL: async (request) => {
        requests.push(request);
        return { response: "ready_to_execute", ready_to_execute: { request_id: "run" } };
      },
      confirmExecution: async () => {},
      recordExecutions: async () => {},
    };
    await invoke(client, [], "+orders");
    await invoke(client);
    assert.deepEqual(await read(), [[1]]);
    const request = requests.findLast((entry) => entry.labels.dbt_node_name === "orders");
    assert.ok(request);
    assert.ok(request.tables.some((table) => table.name.includes("order_view") && table.kind === "MODEL"));
    assert.ok(request.tables.some((table) => table.name.includes("base") && table.last_modified_epoch));
    assert.ok(request.tables.some((table) => table.name.includes("order_seed") && table.kind === "SEED"));
    assert.ok(request.tables.some((table) => table.name.includes("raw_orders") && table.kind === "SOURCE"));
    assert.ok(request.query_dependencies.some((dependency) => dependency.name.includes("order_view") && dependency.query.includes("base")));
    assert.ok(request.query_dependencies.some((dependency) => dependency.name.includes("other_view") && dependency.query.includes("base")));
    assert.equal(request.tables.filter((table) => table.name.includes("base")).length, 1);
  });
});

test("falls back to execution when upstream metadata cannot be used", async (t) => {
  for (const method of ["log", "warn", "error"]) t.mock.method(console, method, () => {});
  await fixture(async ({ root, invoke, read }) => {
    const database = await DuckDBInstance.create(path.join(root, "warehouse.duckdb"));
    const connection = await database.connect();
    try {
      await connection.run("create table main.external_orders as select 1 as id");
    } finally {
      connection.disconnectSync();
      database.closeSync();
    }
    await writeFile(path.join(root, "models", "orders.sql"), "{{ config(materialized='table') }} select * from main.external_orders");
    const requests = [];
    const client = {
      submitEnrichedSQL: async (request) => {
        requests.push(request);
        return { response: "skip_execution", skip_execution: { execution_id: "cached" } };
      },
      recordExecutions: async () => {},
    };
    await invoke(client);
    assert.ok(requests[0].tables.some((table) => table.kind === "UNKNOWN" && table.name.includes("external_orders")));
    for (const mode of ["missing", "invalid_time", "unavailable", "timestamp_error", "timestamp_unsupported", "view"]) {
      const adapter = new TimestampAdapter();
      const metadata = adapter.getRelationMetadata.bind(adapter);
      adapter.getRelationMetadata = async (relation) => {
        if (relation.identifier !== "external_orders") return metadata(relation);
        if (mode === "missing") return null;
        if (mode === "unavailable") throw new Error("metadata unavailable");
        if (mode === "view") return { type: "view" };
        return metadata(relation);
      };
      if (mode === "invalid_time") adapter.getRelationLastModifiedAt = async () => "not a date";
      if (mode === "timestamp_error")
        adapter.getRelationLastModifiedAt = async () => {
          throw new Error("timestamp unavailable");
        };
      if (mode === "timestamp_unsupported") adapter.getRelationLastModifiedAt = undefined;
      await invoke(client, [], "orders", adapter);
      assert.deepEqual(await read(), [[1]], mode);
      assert.equal(requests.length, 1, mode);
    }
  });
});
