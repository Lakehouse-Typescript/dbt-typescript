import assert from "node:assert/strict";
import test from "node:test";
import { createSeedWithStateCache } from "../dist/cli/model-execution.js";

function fixture(response = { response: "ready_to_execute", ready_to_execute: { request_id: "request" } }) {
  const calls = [];
  const node = {
    name: "orders",
    uniqueId: "seed.example.orders",
    resourceType: "seed",
    fqn: ["example", "orders"],
    config: { column_types: { id: "INTEGER" } },
  };
  const profile = { adapterType: "duckdb", profileName: "example", targetName: "dev", schema: "main", database: "memory", target: {}, allowClones: true };
  const adapter = {
    renderRelation: () => "main.orders",
    getRelationMetadata: async () => ({ type: "table" }),
    getRelationLastModifiedAt: async () => "2025-01-01T00:00:00Z",
    execute: async (sql) => {
      calls.push(["sql", sql]);
    },
  };
  const client = {
    submitValues: async (request) => {
      calls.push(["submit", request]);
      return response;
    },
    recordExecutions: async (request) => {
      calls.push(["record", request]);
    },
    confirmExecution: async (request) => {
      calls.push(["confirm", request]);
    },
  };
  const options = {
    args: {},
    node,
    profile,
    adapter,
    relation: { schema: "main", identifier: "orders" },
    project: { config: { name: "example" } },
    nodeHash: { node_unique_id: node.uniqueId, node_hash: "hash" },
    stateService: { client, config: { deferTo: "prod", platformProjectId: "project", cloneTimeTravelLimitSeconds: 60 } },
    fullRefresh: false,
    retrying: false,
    empty: false,
    hasResourceHooks: false,
    create: async () => {
      calls.push(["create"]);
    },
  };
  return { options, calls, client, adapter };
}

test("reuses, clones, and confirms seed cache entries", async () => {
  for (const [response, result, expected] of [
    [{ response: "skip_execution", skip_execution: { execution_id: "cached" } }, "reused", ["submit"]],
    [{ response: "ready_to_clone", ready_to_clone: { request_id: "clone", clone_sqls: ["create table copy"] } }, "cloned", ["submit", "sql", "confirm"]],
    [{ response: "ready_to_execute", ready_to_execute: { request_id: "run" } }, "loaded", ["submit", "create", "confirm"]],
    [{ response: "undecided" }, "loaded", ["submit", "create", "record"]],
  ]) {
    const { options, calls } = fixture(response);
    assert.equal((await createSeedWithStateCache(options)).result, result);
    assert.deepEqual(
      calls.map(([kind]) => kind),
      expected,
    );
    assert.equal(calls[0][1].last_modified_epoch, "1735689600");
    assert.equal(calls[0][1].values_hash, "hash");
    assert.equal(calls[0][1].clone_time_travel_limit, "60");
    if (expected.includes("confirm")) assert.equal(calls.at(-1)[1].failed_to_clone, false);
  }
});

test("falls back to loading when cache submission or cloning fails", async (t) => {
  t.mock.method(console, "warn", () => {});
  const failure = () => {
    throw new Error("service unavailable");
  };
  for (const scenario of ["submit", "empty-clone", "clone", "confirm"]) {
    const { options, calls, client, adapter } = fixture({ response: "ready_to_clone", ready_to_clone: { request_id: "clone", clone_sqls: ["clone"] } });
    if (scenario === "submit") client.submitValues = failure;
    if (scenario === "empty-clone") client.submitValues = async () => ({ response: "ready_to_clone", ready_to_clone: { request_id: "clone", clone_sqls: [] } });
    if (scenario === "clone" || scenario === "confirm") adapter.execute = failure;
    if (scenario === "confirm") client.confirmExecution = failure;
    assert.equal((await createSeedWithStateCache(options)).result, "loaded");
    assert.ok(calls.some(([kind]) => kind === "create"));
    assert.ok(calls.some(([kind]) => kind === "record"));
    if (scenario === "empty-clone" || scenario === "clone") assert.equal(calls.find(([kind]) => kind === "confirm")[1].failed_to_clone, true);
  }
});

test("respects cache modes, hooks, refreshes, and empty seeds", async (t) => {
  t.mock.method(console, "warn", () => {});
  for (const [overrides, expected] of [
    [{ stateService: undefined }, ["create"]],
    [{ nodeHash: undefined }, ["create"]],
    [{ args: { stateMode: "noop" } }, ["create"]],
    [{ args: { stateMode: "write-only" } }, ["create", "record"]],
    [{ fullRefresh: true }, ["create", "record"]],
    [{ hasResourceHooks: true }, ["create", "record"]],
    [{ retrying: true }, ["create", "record"]],
    [{ empty: true }, ["create"]],
  ]) {
    const { options, calls } = fixture();
    await createSeedWithStateCache({ ...options, ...overrides });
    assert.deepEqual(
      calls.map(([kind]) => kind),
      expected,
    );
  }
  const { options, calls, adapter, client } = fixture();
  adapter.getRelationLastModifiedAt = async () => {
    throw new Error("metadata unavailable");
  };
  client.recordExecutions = async () => {
    calls.push(["record"]);
    throw new Error("record failed");
  };
  assert.equal((await createSeedWithStateCache(options)).result, "loaded");
  assert.deepEqual(
    calls.map(([kind]) => kind),
    ["create", "record"],
  );
});

test("records a loaded seed when optional relation metadata and confirmation fail", async (t) => {
  const warnings = [];
  t.mock.method(console, "warn", (message) => warnings.push(String(message)));
  const { options, calls, adapter, client } = fixture({ response: "ready_to_execute", ready_to_execute: { request_id: "run" } });
  adapter.getRelationMetadata = async () => {
    throw new Error("metadata unavailable");
  };
  adapter.getRelationLastModifiedAt = async () => undefined;
  client.confirmExecution = async (request) => {
    calls.push(["confirm", request]);
    throw new Error("confirmation unavailable");
  };

  assert.equal((await createSeedWithStateCache(options)).result, "loaded");
  assert.deepEqual(
    calls.map(([kind]) => kind),
    ["submit", "create", "confirm"],
  );
  assert.equal(calls.at(-1)[1].last_modified_epoch, undefined);
  assert.equal(calls.at(-1)[1].table_type, undefined);
  assert.ok(warnings.some((message) => message.includes("execution confirmation failed")));
});
