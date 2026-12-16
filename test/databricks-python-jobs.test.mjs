import assert from "node:assert/strict";
import test from "node:test";
import { executeDatabricksPythonJob, prepareDatabricksPythonCode, shouldUseDatabricksJobsApi } from "../dist/adapter/adbc/databricks-python-jobs.js";

function setup(config = {}, responses = {}, options = {}) {
  const calls = [];
  const model = {
    relation: options.relation ?? { database: "catalog", schema: "sales", identifier: "orders" },
    config,
    code: "def model(dbt, spark): pass",
  };
  const request = async (method, endpoint, body) => {
    const url = new URL(endpoint, "https://workspace.example");
    calls.push({ method, path: url.pathname, query: url.searchParams, body });
    const response = responses[url.pathname];
    if (response !== undefined) return typeof response === "function" ? response() : response;
    if (url.pathname.endsWith("/jobs/create")) return { job_id: "21" };
    if (url.pathname.endsWith("/runs/submit")) return { run_id: 31 };
    if (url.pathname.endsWith("/jobs/run-now")) return { run_id: 31 };
    if (url.pathname.endsWith("/runs/get")) return { job_id: 21, state: { life_cycle_state: "TERMINATED", result_state: "SUCCESS" } };
    if (url.pathname.endsWith("/workspace/get-status")) return { objectId: "11" };
    if (url.pathname.endsWith("/scim/v2/Me")) return { user_name: "analyst@example.com" };
    return {};
  };
  const run = (submissionMethod) =>
    executeDatabricksPythonJob({ model, profile: { target: options.target ?? { cluster_id: "cluster" } }, submissionMethod, code: model.code, request });
  return { calls, run };
}

test("prepares notebook-scoped packages and selects the submission API", () => {
  assert.equal(shouldUseDatabricksJobsApi("all_purpose_cluster", false, false), false);
  assert.equal(shouldUseDatabricksJobsApi("all_purpose_cluster", true, false), true);
  assert.equal(shouldUseDatabricksJobsApi("all_purpose_cluster", false, true), true);
  assert.equal(shouldUseDatabricksJobsApi("workflow_job", false, false), true);
  assert.equal(prepareDatabricksPythonCode("code", { packages: ["pandas"] }, "orders"), "code");
  const code = prepareDatabricksPythonCode(
    "code",
    { packages: ["package's"], notebookScopedLibraries: true, indexUrl: "https://example.test/simple" },
    "orders",
  );
  assert.match(code, /%pip install --index-url 'https:\/\/example.test\/simple'/);
  assert.ok(code.includes("'package'\\''s'"));
  assert.match(code, /restartPython\(\)[\s\S]*code$/);
});

test("publishes workflow settings, permissions and environment dependencies", async () => {
  const { calls, run } = setup({
    userFolderForPython: true,
    packages: ["pandas"],
    indexUrl: "https://packages.example/simple",
    additionalLibs: [{ whl: "/Volumes/lib.whl" }],
    environmentKey: "default",
    environmentDependencies: ["numpy"],
    accessControlList: [{ user_name: "reader", permission_level: "CAN_VIEW" }],
    pythonJobConfig: {
      name: "orders job",
      existingJobId: "21",
      existingClusterId: "cluster-1",
      grants: { run: [{ group_name: "operators" }] },
      additionalTaskSettings: { timeout_seconds: 20 },
      postHookTasks: [{ task_key: "after" }],
      max_concurrent_runs: 2,
    },
  });
  await run("workflow_job");
  const find = (suffix) => calls.find((call) => call.path.endsWith(suffix));
  const notebook = find("/workspace/import");
  assert.equal(notebook.body.path, "/Users/analyst@example.com/dbt_python_models/catalog/sales/orders");
  assert.equal(Buffer.from(notebook.body.content, "base64").toString(), "def model(dbt, spark): pass");
  assert.deepEqual(find("/permissions/notebooks/11").body.access_control_list, [{ group_name: "operators", permission_level: "CAN_RUN" }]);
  const settings = find("/jobs/reset").body.new_settings;
  assert.equal(settings.name, "orders job");
  assert.equal(settings.max_concurrent_runs, 2);
  assert.deepEqual(settings.environments, [{ environment_key: "default", spec: { environment_version: "4", dependencies: ["numpy"] } }]);
  assert.deepEqual(settings.tasks[0].libraries, [{ pypi: { package: "pandas", repo: "https://packages.example/simple" } }, { whl: "/Volumes/lib.whl" }]);
  assert.equal(settings.tasks[0].existing_cluster_id, "cluster-1");
  assert.equal(settings.tasks[0].timeout_seconds, 20);
  assert.deepEqual(settings.tasks[1], { task_key: "after" });
  assert.deepEqual(find("/permissions/jobs/21").body.access_control_list, [
    { user_name: "reader", permission_level: "CAN_VIEW" },
    { group_name: "operators", permission_level: "CAN_MANAGE_RUN" },
  ]);
  assert.ok(find("/jobs/run-now"));
});

test("creates one-off jobs with notebook permissions and legacy run states", async () => {
  const { calls, run } = setup(
    { clusterId: "cluster-2", access_control_list: [{ group_name: "readers", permission_level: "CAN_VIEW" }] },
    { "/api/2.2/jobs/runs/get": { job_id: "21", status: { state: "TERMINATED", termination_details: { code: "SUCCESS_WITH_FAILURES" } } } },
  );
  await run("all_purpose_cluster");
  const submit = calls.find((call) => call.path.endsWith("/runs/submit"));
  assert.equal(submit.body.tasks[0].existing_cluster_id, "cluster-2");
  assert.equal(submit.body.access_control_list[0].permission_level, "CAN_VIEW");
  assert.ok(calls.some((call) => call.method === "PATCH" && call.path.endsWith("/jobs/21")));
});

test("validates job settings and reports workspace and run failures", async () => {
  for (const [config, method, responses, code] of [
    [{ python_job_config: [] }, "workflow_job", {}, "INVALID_PYTHON_CONFIG"],
    [{ access_control_list: "bad" }, "serverless_cluster", {}, "INVALID_PYTHON_CONFIG"],
    [{ access_control_list: [{ permission_level: "CAN_RUN" }] }, "serverless_cluster", {}, "INVALID_PYTHON_CONFIG"],
    [{ python_job_config: { grants: [] } }, "workflow_job", {}, "INVALID_PYTHON_CONFIG"],
    [{ environment_key: "missing", python_job_config: { environments: [] } }, "serverless_cluster", {}, "INVALID_PYTHON_CONFIG"],
    [{ job_cluster_config: {} }, "job_cluster", {}, "INVALID_PYTHON_CONFIG"],
    [{ python_job_config: { existing_job_id: "bad" } }, "workflow_job", {}, "INVALID_PYTHON_CONFIG"],
    [{ python_job_config: { post_hook_tasks: [null] } }, "workflow_job", {}, "INVALID_PYTHON_CONFIG"],
    [{ timeout: -1 }, "serverless_cluster", {}, "INVALID_PYTHON_CONFIG"],
    [{ user_folder_for_python: true }, "serverless_cluster", { "/api/2.0/preview/scim/v2/Me": {} }, "DATABRICKS_PYTHON_SUBMISSION_FAILED"],
    [
      { notebook_access_control_list: [{ permission_level: "CAN_READ" }] },
      "serverless_cluster",
      { "/api/2.0/workspace/get-status": {} },
      "DATABRICKS_PYTHON_SUBMISSION_FAILED",
    ],
    [{}, "serverless_cluster", { "/api/2.2/jobs/runs/submit": {} }, "INVALID_PYTHON_CONFIG"],
    [
      {},
      "serverless_cluster",
      { "/api/2.2/jobs/runs/get": { state: { life_cycle_state: "TERMINATED", result_state: "FAILED", state_message: "bad code" } } },
      "DATABRICKS_PYTHON_MODEL_FAILED",
    ],
  ]) {
    await assert.rejects(setup(config, responses).run(method), { code }, JSON.stringify(config));
  }
});

test("reuses a workflow job across paginated, case-insensitive search results", async () => {
  let page = 0;
  const { calls, run } = setup(
    { python_job_config: { name: "Orders", environments: [{ environment_key: "shared", spec: { environment_version: "4" } }] }, environment_key: "shared" },
    {
      "/api/2.2/jobs/list": () =>
        ++page === 1
          ? { jobs: [{ job_id: 10, settings: { name: "other" } }], next_page_token: "next" }
          : { jobs: [{ job_id: "21", settings: { name: "orders" } }] },
    },
  );
  await run("workflow_job");
  const pages = calls.filter((call) => call.path.endsWith("/jobs/list"));
  assert.equal(pages.length, 2);
  assert.equal(pages[1].query.get("page_token"), "next");
  const reset = calls.find((call) => call.path.endsWith("/jobs/reset"));
  assert.equal(reset.body.job_id, 21);
  assert.deepEqual(reset.body.new_settings.environments, [{ environment_key: "shared", spec: { environment_version: "4" } }]);
  assert.equal(reset.body.new_settings.tasks[0].environment_key, "shared");
  assert.equal(
    calls.some((call) => call.path.endsWith("/jobs/create")),
    false,
  );
});

test("creates workflows and rejects ambiguous matches and invalid run identifiers", async () => {
  const created = setup({ job_cluster_config: { num_workers: 1 }, python_job_config: { name: "Orders" } });
  await created.run("workflow_job");
  const settings = created.calls.find((call) => call.path.endsWith("/jobs/create")).body;
  assert.deepEqual(settings.tasks[0].new_cluster, { num_workers: 1 });
  const ambiguous = setup(
    { python_job_config: { name: "Orders" } },
    {
      "/api/2.2/jobs/list": {
        jobs: [
          { job_id: 1, settings: { name: "orders" } },
          { job_id: 2, settings: { name: "ORDERS" } },
        ],
      },
    },
  );
  await assert.rejects(ambiguous.run("workflow_job"), { code: "DATABRICKS_PYTHON_JOB_AMBIGUOUS" });
  for (const [endpoint, response] of [
    ["/api/2.2/jobs/create", { job_id: 0 }],
    ["/api/2.2/jobs/run-now", { run_id: "not-an-id" }],
  ]) {
    await assert.rejects(setup({}, { [endpoint]: response }).run("workflow_job"), { code: "INVALID_PYTHON_CONFIG" });
  }
});

test("submits job clusters and reports skipped runs with their termination details", async () => {
  const { calls, run } = setup(
    { job_cluster_config: { spark_version: "15", num_workers: 2 }, notebook_scoped_libraries: true, packages: ["pandas"] },
    { "/api/2.2/jobs/runs/get": { status: { state: "SKIPPED", termination_details: { code: "SKIPPED", message: "cluster unavailable" } } } },
  );
  await assert.rejects(run("job_cluster"), (error) => error.code === "DATABRICKS_PYTHON_MODEL_FAILED" && /cluster unavailable/.test(error.message));
  const submit = calls.find((call) => call.path.endsWith("/runs/submit"));
  assert.deepEqual(submit.body.tasks[0].new_cluster, { spark_version: "15", num_workers: 2 });
  assert.equal(submit.body.tasks[0].libraries, undefined);
  const notebook = calls.find((call) => call.path.endsWith("/workspace/import"));
  assert.match(Buffer.from(notebook.body.content, "base64").toString(), /%pip install -q 'pandas'/);
});

test("validates package lists and permission entries before submission", async () => {
  assert.throws(() => prepareDatabricksPythonCode("code", { packages: [42] }, "orders"), { code: "INVALID_PYTHON_CONFIG" });
  for (const config of [
    { notebook_access_control_list: [{ permission_level: "CAN_WRITE" }] },
    { python_job_config: { grants: { view: "reader" } } },
    { environment_key: "shared", environment_dependencies: [42] },
    { additional_libs: [null] },
  ]) {
    await assert.rejects(setup(config).run("serverless_cluster"), { code: "INVALID_PYTHON_CONFIG" });
  }
});

test("resolves all-purpose clusters from HTTP paths and supplies default notebook locations", async () => {
  const options = { relation: { identifier: "orders" }, target: { http_path: "/sql/protocolv1/o/123/cluster-456" } };
  const { calls, run } = setup({ packages: ["pandas"] }, {}, options);
  await run("all_purpose_cluster");
  const notebook = calls.find((call) => call.path.endsWith("/workspace/import"));
  assert.match(notebook.body.path, /^\/Shared\/dbt_python_models\/default\/orders_/);
  const task = calls.find((call) => call.path.endsWith("/runs/submit")).body.tasks[0];
  assert.equal(task.existing_cluster_id, "cluster-456");
  assert.deepEqual(task.libraries, [{ pypi: { package: "pandas" } }]);
  await assert.rejects(setup({}, {}, { target: {} }).run("all_purpose_cluster"), { code: "INVALID_PROFILE" });
});

test("cancels timed-out runs even when cancellation fails", async (t) => {
  let time = 0;
  t.mock.method(Date, "now", () => {
    time += 1000;
    return time;
  });
  const { calls, run } = setup({ timeout: 1 }, { "/api/2.2/jobs/runs/cancel": () => Promise.reject(new Error("cancel failed")) });
  await assert.rejects(run("serverless_cluster"), { code: "DATABRICKS_PYTHON_TIMEOUT" });
  assert.deepEqual(calls.find((call) => call.path.endsWith("/runs/cancel")).body, { run_id: 31 });
});

test("polls pending jobs until completion or timeout", async (t) => {
  const delays = [];
  t.mock.method(globalThis, "setTimeout", (callback, delay) => {
    delays.push(delay);
    queueMicrotask(callback);
    return 0;
  });
  let polls = 0;
  const completed = setup(
    {},
    {
      "/api/2.2/jobs/runs/get": () =>
        ++polls === 1 ? { status: { state: "RUNNING" } } : { status: { state: "TERMINATED", termination_details: { code: "SUCCESS" } } },
    },
  );
  await completed.run("serverless_cluster");
  assert.equal(polls, 2);
  assert.deepEqual(delays, [1000]);
  assert.equal(
    completed.calls.some((call) => call.path.endsWith("/runs/cancel")),
    false,
  );

  let time = 0;
  t.mock.method(Date, "now", () => (time += 500));
  const timedOut = setup({ timeout: 2 }, { "/api/2.2/jobs/runs/get": { state: { life_cycle_state: "RUNNING" } } });
  await assert.rejects(timedOut.run("serverless_cluster"), { code: "DATABRICKS_PYTHON_TIMEOUT" });
  assert.ok(timedOut.calls.some((call) => call.path.endsWith("/runs/get")));
  assert.deepEqual(timedOut.calls.find((call) => call.path.endsWith("/runs/cancel")).body, { run_id: 31 });
});
