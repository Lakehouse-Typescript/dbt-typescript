import assert from "node:assert/strict";
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { DBT_VERSION } from "../dist/core/version.js";
import { StateTokenProvider } from "../dist/project/state-auth.js";
import { StateServiceClient } from "../dist/project/state-service-client.js";

const protoRoot = fileURLToPath(new URL("../dist/project/state-proto", import.meta.url));

function serviceDefinition(fileName, serviceName) {
  const definition = protoLoader.loadSync(path.join(protoRoot, "query_cache_protobuf/query_cache/services", fileName), {
    includeDirs: [protoRoot],
    keepCase: true,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true,
  });
  return grpc.loadPackageDefinition(definition).com.fivetran.query_cache[serviceName].service;
}

async function withServer(handlers, run) {
  const server = new grpc.Server();
  const requests = [];
  const record = (name, call, callback, response) => {
    requests.push({ name, request: call.request, metadata: call.metadata });
    const denial = handlers.failures?.[name];
    if (denial) {
      callback({ code: denial.code ?? grpc.status.PERMISSION_DENIED, details: denial.details ?? "permission denied" });
      return;
    }
    callback(null, response);
  };
  server.addService(serviceDefinition("client_validation_service.proto", "ClientValidation"), {
    validateClientVersion: (call, callback) => record("validateClientVersion", call, callback, { is_supported: true, warnings: ["upgrade soon"] }),
  });
  server.addService(serviceDefinition("execution_service.proto", "Execution"), {
    confirmExecution: (call, callback) => record("confirmExecution", call, callback, { success: true, execution_id: "exec-1" }),
    recordExecutions: (call, callback) => record("recordExecutions", call, callback, { records_stored: call.request.records.length }),
    resolveDeferredRelations: (call, callback) =>
      record("resolveDeferredRelations", call, callback, { fqn_by_unique_id: { "model.orders": "analytics.orders" } }),
    updateExecutionMetadata: (call, callback) => record("updateExecutionMetadata", call, callback, {}),
  });
  server.addService(serviceDefinition("selector_service.proto", "SelectorService"), {
    getStateSelection: (call, callback) => record("getStateSelection", call, callback, { node_unique_ids: ["model.orders", "model.customers"] }),
  });
  server.addService(serviceDefinition("sql_service.proto", "SQL"), {
    submitEnrichedSql: (call, callback) => record("submitEnrichedSQL", call, callback, { ready_to_execute: { request_id: "request-1" } }),
    submitValues: (call, callback) => record("submitValues", call, callback, { skip_execution: { execution_id: "cached-1" } }),
    submitEnrichedSQLSpeculative: (call, callback) => record("submitEnrichedSQLSpeculative", call, callback, { undecided: {} }),
  });
  server.addService(serviceDefinition("clone_service.proto", "Clone"), {
    registerClone: (call, callback) => record("registerClone", call, callback, { ready_to_clone_v1: { request_id: "clone-1" } }),
  });

  const address = await new Promise((resolve, reject) => {
    server.bindAsync("127.0.0.1:0", grpc.ServerCredentials.createInsecure(), (error, port) => {
      if (error) reject(error);
      else resolve(`127.0.0.1:${port}`);
    });
  });
  try {
    await run({ address, requests });
  } finally {
    await new Promise((resolve) => server.tryShutdown(resolve));
  }
}

function options(address, overrides = {}) {
  return {
    address,
    secure: false,
    timeoutMs: 5_000,
    clientId: "state-client",
    tokenUrl: "https://state.test/token",
    authUrl: "https://state.test",
    deferTo: "prod",
    compareUnrenderedCode: false,
    invocationId: "invocation-1",
    ...overrides,
  };
}

test("validates State service configuration and requires a token for secure RPCs", async () => {
  assert.throws(
    () => new StateServiceClient(options("  ")),
    (error) => error.code === "INVALID_STATE_CONFIG",
  );
  assert.throws(
    () => new StateServiceClient(options("localhost:1", { timeoutMs: 0 })),
    (error) => error.code === "INVALID_STATE_CONFIG",
  );

  const secure = new StateServiceClient(options("localhost:1", { secure: true }));
  await assert.rejects(secure.validateClientVersion(), (error) => error.code === "STATE_AUTH_INTERACTIVE_REQUIRED");
  secure.close();
});

test("submits enriched SQL through the State service", async () => {
  await withServer({}, async ({ address, requests }) => {
    const client = new StateServiceClient(options(address));
    try {
      const response = await client.submitEnrichedSQL({
        dialect: "duckdb",
        default_catalog: "main",
        execution_type: "MODEL",
        sql: "select 1",
        tables: [],
        freshness_tolerance_seconds: "0",
      });
      assert.equal(response.ready_to_execute.request_id, "request-1");
      assert.equal(requests[0].request.sql, "select 1");
    } finally {
      client.close();
    }
  });
});

test("calls State RPCs and maps responses to client-friendly types", async () => {
  await withServer({}, async ({ address, requests }) => {
    const client = new StateServiceClient(options(address));
    try {
      assert.deepEqual(await client.validateClientVersion(), { supported: true, warnings: ["upgrade soon"] });
      assert.deepEqual(
        await client.getStateSelection({
          target: "prod",
          selectorCriteria: "MODIFIED",
          projectId: "project-1",
          nodes: [{ uniqueId: "model.orders", hash: "hash-1" }],
        }),
        new Set(["model.orders", "model.customers"]),
      );
      assert.deepEqual(
        await client.resolveDeferredRelations({
          profileName: "warehouse",
          targetName: "prod",
          projectName: "demo",
          projectId: "project-1",
          nodeUniqueIds: ["model.orders"],
        }),
        new Map([["model.orders", "analytics.orders"]]),
      );
      assert.deepEqual(
        await client.resolveDeferredRelations({ profileName: "warehouse", targetName: "prod", projectName: "demo", nodeUniqueIds: [] }),
        new Map(),
      );

      const values = await client.submitValues({ target_table: "seed", dialect: "duckdb", default_catalog: "main", values_hash: "values" });
      assert.equal(values.skip_execution.execution_id, "cached-1");
      assert.deepEqual(await client.confirmExecution({ request_id: "request-1", failed_to_clone: false }), { success: true, execution_id: "exec-1" });
      assert.deepEqual(await client.recordExecutions({ records: [{ values: { target_table: "seed" } }, { values: { target_table: "other" } }] }), {
        records_stored: 2,
      });
      assert.equal((await client.registerClone({ source: "source", target: "target" })).ready_to_clone_v1.request_id, "clone-1");

      assert.ok(requests.every(({ metadata }) => metadata.get("x-request-id").length === 1));
      assert.ok(requests.every(({ metadata }) => metadata.get("x-session-id").length === 1));
      assert.ok(requests.every(({ metadata }) => metadata.get("x-dbt-invocation-id")[0] === "invocation-1"));
      assert.equal(requests.find(({ name }) => name === "validateClientVersion").request.dbt_run_cache_version, DBT_VERSION);
      assert.deepEqual(requests.find(({ name }) => name === "resolveDeferredRelations").request.node_unique_ids, ["model.orders"]);
      assert.equal(requests.length, 7);
    } finally {
      client.close();
    }
  });
});

test("batches large state selections and deduplicates selected node IDs", async () => {
  await withServer({}, async ({ address, requests }) => {
    const client = new StateServiceClient(options(address));
    try {
      const nodes = Array.from({ length: 10_001 }, (_, index) => ({ uniqueId: `model.${index}`, hash: `hash-${index}` }));
      const result = await client.getStateSelection({ target: "prod", selectorCriteria: "NEW", projectId: "project-1", nodes });
      assert.deepEqual(result, new Set(["model.orders", "model.customers"]));
      const batches = requests.filter(({ name }) => name === "getStateSelection").map(({ request }) => request.nodes.length);
      assert.deepEqual(batches, [10_000, 1]);
      assert.equal(requests.length, 2);
    } finally {
      client.close();
    }
  });
});

test("maps authentication and general RPC failures into State errors", async () => {
  await withServer(
    {
      failures: {
        validateClientVersion: { code: grpc.status.PERMISSION_DENIED, details: "forbidden" },
        getStateSelection: { code: grpc.status.UNAUTHENTICATED, details: "bad token" },
        resolveDeferredRelations: { code: grpc.status.INTERNAL, details: "unavailable" },
        submitEnrichedSQL: { code: grpc.status.UNAUTHENTICATED, details: "expired" },
        submitValues: { code: grpc.status.INTERNAL, details: "failed" },
        confirmExecution: { code: grpc.status.PERMISSION_DENIED, details: "forbidden" },
        recordExecutions: { code: grpc.status.INTERNAL, details: "failed" },
        registerClone: { code: grpc.status.INTERNAL, details: "failed" },
      },
    },
    async ({ address }) => {
      const client = new StateServiceClient(options(address));
      try {
        await assert.rejects(client.validateClientVersion(), (error) => error.code === "STATE_SERVICE_AUTH_REJECTED" && error.message.includes("forbidden"));
        await assert.rejects(
          client.getStateSelection({ target: "prod", selectorCriteria: "MODIFIED", projectId: "id", nodes: [{ uniqueId: "m", hash: "h" }] }),
          (error) => error.code === "STATE_SERVICE_AUTH_REJECTED" && error.message.includes("bad token"),
        );
        await assert.rejects(
          client.resolveDeferredRelations({ profileName: "p", targetName: "t", projectName: "p", nodeUniqueIds: ["m"] }),
          (error) => error.code === "STATE_SERVICE_RPC_FAILED" && error.message.includes("unavailable"),
        );
        await assert.rejects(
          client.submitValues({ target_table: "t", dialect: "d", default_catalog: "c", values_hash: "h" }),
          (error) => error.code === "STATE_SERVICE_RPC_FAILED",
        );
        await assert.rejects(client.confirmExecution({ request_id: "r", failed_to_clone: false }), (error) => error.code === "STATE_SERVICE_AUTH_REJECTED");
        await assert.rejects(client.recordExecutions({ records: [] }), (error) => error.code === "STATE_SERVICE_RPC_FAILED");
        await assert.rejects(client.registerClone({}), (error) => error.code === "STATE_SERVICE_RPC_FAILED");
      } finally {
        client.close();
      }
    },
  );
});

test("classifies selector, defer, and validation errors independently", async () => {
  await withServer(
    {
      failures: {
        validateClientVersion: { code: grpc.status.UNAVAILABLE, details: "offline" },
        getStateSelection: { code: grpc.status.INTERNAL, details: "selector failed" },
        resolveDeferredRelations: { code: grpc.status.PERMISSION_DENIED, details: "defer denied" },
      },
    },
    async ({ address }) => {
      const client = new StateServiceClient(options(address));
      try {
        await assert.rejects(client.validateClientVersion(), { code: "STATE_SERVICE_RPC_FAILED", message: /offline/ });
        await assert.rejects(
          client.getStateSelection({ target: "prod", selectorCriteria: "MODIFIED", projectId: "id", nodes: [{ uniqueId: "m", hash: "h" }] }),
          { code: "STATE_SERVICE_RPC_FAILED", message: /selector failed/ },
        );
        await assert.rejects(client.resolveDeferredRelations({ profileName: "p", targetName: "t", projectName: "p", nodeUniqueIds: ["m"] }), {
          code: "STATE_SERVICE_AUTH_REJECTED",
          message: /defer denied/,
        });
      } finally {
        client.close();
      }
    },
  );
});

test("includes cloud run identifiers in State request metadata", async () => {
  const previous = process.env.DBT_CLOUD_RUN_ID;
  process.env.DBT_CLOUD_RUN_ID = "run-42";
  try {
    await withServer({}, async ({ address, requests }) => {
      const client = new StateServiceClient(options(address));
      try {
        await client.validateClientVersion();
        assert.deepEqual(requests[0].metadata.get("x-dbt-cloud-run-id"), ["run-42"]);
      } finally {
        client.close();
      }
    });
  } finally {
    if (previous === undefined) delete process.env.DBT_CLOUD_RUN_ID;
    else process.env.DBT_CLOUD_RUN_ID = previous;
  }
});

test("includes authenticated State credentials in request metadata", async (t) => {
  t.mock.method(grpc.credentials, "createSsl", () => grpc.credentials.createInsecure());
  const authorization = t.mock.method(StateTokenProvider.prototype, "authorization", async () => ({
    idToken: "test-token",
    organizationId: "test-organization",
  }));
  await withServer({}, async ({ address, requests }) => {
    const client = new StateServiceClient(options(address, { secure: true }));
    try {
      await client.validateClientVersion();
      assert.equal(authorization.mock.callCount(), 1);
      assert.deepEqual(requests[0].metadata.get("authorization"), ["Bearer test-token"]);
      assert.deepEqual(requests[0].metadata.get("x-organization-id"), ["test-organization"]);
    } finally {
      client.close();
    }
  });
});
