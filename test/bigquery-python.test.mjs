import assert from "node:assert/strict";
import test from "node:test";
import { executeBigQueryBigFramesPythonModel, executeBigQueryDataprocPythonModel } from "../dist/adapter/adbc/bigquery-python.js";

function model(overrides = {}) {
  const { config = {}, ...rest } = overrides;
  return {
    config: {
      gcs_bucket: "gs://model-bucket/",
      dataproc_region: "us-central1",
      compute_region: "us-central1",
      ...config,
    },
    code: "def model(dbt, session):\n    return session.createDataFrame([])",
    refs: { "raw.orders": "warehouse.analytics.orders" },
    sources: { "raw.events": "warehouse.analytics.events" },
    relation: { database: "warehouse", schema: "analytics", identifier: "orders" },
    isIncremental: false,
    ...rest,
  };
}

function profile(target = {}, database = "warehouse") {
  return {
    database,
    schema: "analytics",
    target: { project: "gcp-project", access_token: "test-token", ...target },
  };
}

async function withFetch(handler, run) {
  const previous = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    await run();
  } finally {
    globalThis.fetch = previous;
  }
}

function json(value, status = 200) {
  return new Response(JSON.stringify(value), { status });
}

test("validates BigFrames model requirements and execution settings", async () => {
  const cases = [
    [model({ config: { gcs_bucket: "" } }), profile(), "INVALID_PROFILE", /require gcs_bucket/],
    [model({ config: { gcs_bucket: "bucket/path" } }), profile(), "INVALID_PROFILE", /without an object path/],
    [model({ config: { compute_region: undefined } }), profile(), "INVALID_PROFILE", /require compute_region/],
    [model(), profile({ project: undefined, project_id: undefined, database: undefined }, null), "INVALID_PROFILE", /require a project/],
    [model({ config: { packages: "pandas" } }), profile(), "INVALID_PYTHON_CONFIG", /packages must be a list/],
    [model({ config: { packages: ["pandas", 1] } }), profile(), "INVALID_PYTHON_CONFIG", /packages must be a list/],
    [model({ config: { timeout: -1 } }), profile(), "INVALID_PYTHON_CONFIG", /timeout must be a non-negative integer/],
    [model({ config: { timeout: 1.5 } }), profile(), "INVALID_PYTHON_CONFIG", /timeout must be a non-negative integer/],
  ];
  for (const [index, [candidate, target, code, message]] of cases.entries()) {
    await withFetch(
      async () => {
        throw new Error(`Unexpected Google API request in BigFrames validation case ${index}`);
      },
      () =>
        assert.rejects(
          executeBigQueryBigFramesPythonModel({ model: candidate, profile: target }),
          (error) => error.code === code && message.test(error.message),
          `validation case ${index}`,
        ),
    );
  }
});

test("validates Dataproc submission mode and target requirements", async () => {
  const cases = [
    [model({ config: { submission_method: "workflow" } }), profile(), "UNSUPPORTED_PYTHON_SUBMISSION_METHOD", /not implemented/],
    [model({ config: { submission_method: "cluster" } }), profile(), "INVALID_PROFILE", /require dataproc_cluster_name/],
    [model({ config: { gcs_bucket: "bucket/path" } }), profile(), "INVALID_PROFILE", /without an object path/],
    [model({ config: { dataproc_region: undefined } }), profile(), "INVALID_PROFILE", /require dataproc_region/],
    [model(), profile({ project: undefined, project_id: undefined, database: undefined }, null), "INVALID_PROFILE", /require a project/],
    [model({ config: { timeout: -2 } }), profile(), "INVALID_PYTHON_CONFIG", /timeout must be a non-negative integer/],
    [model({ config: { timeout: 2.5 } }), profile(), "INVALID_PYTHON_CONFIG", /timeout must be a non-negative integer/],
    [model({ config: { dataproc_batch: [] } }), profile(), "INVALID_PYTHON_CONFIG", /dataproc_batch must be a mapping/],
  ];
  for (const [index, [candidate, target, code, message]] of cases.entries()) {
    await withFetch(
      async () => {
        throw new Error(`Unexpected Google API request in Dataproc validation case ${index}`);
      },
      () =>
        assert.rejects(
          executeBigQueryDataprocPythonModel({ model: candidate, profile: target }),
          (error) => error.code === code && message.test(error.message),
          `validation case ${index}`,
        ),
    );
  }
});

test("submits and cleans up a successful Dataproc serverless batch", async () => {
  const calls = [];
  let uploadedPython;
  await withFetch(
    async (url, init) => {
      const address = String(url);
      calls.push({ url: address, method: init.method, headers: init.headers });
      if (address.includes("/upload/storage/v1/")) {
        uploadedPython = String(init.body);
        return json({ name: "uploaded" });
      }
      if (address.includes("/batches?") && init.method === "POST") {
        const body = JSON.parse(init.body);
        assert.ok(new URL(address).searchParams.get("batchId").startsWith("nightly-job-"));
        assert.equal(body.pysparkBatch.mainPythonFileUri.startsWith("gs://model-bucket/"), true);
        assert.equal(body.labels, undefined);
        assert.ok(new URL(address).searchParams.get("requestId"));
        assert.ok(init.headers.authorization === "Bearer test-token");
        return json({ name: "operations/batch-create" });
      }
      if (address.includes("/batches/") && init.method === "GET") return json({ state: "SUCCEEDED" });
      if (init.method === "DELETE") return json({});
      throw new Error(`Unexpected request ${init.method} ${address}`);
    },
    async () => {
      await executeBigQueryDataprocPythonModel({
        model: model({ config: { dataproc_batch: { batch_id: "Nightly Job", spark_batch: { args: ["--fast"] } } } }),
        profile: profile({ impersonate_service_account: "runner@example.com" }),
      });
    },
  );
  assert.match(uploadedPython, /def ref\(\*args, \*\*kwargs\):/);
  assert.match(uploadedPython, /warehouse\.analytics\.orders/);
  assert.match(uploadedPython, /temporaryGcsBucket/);
  assert.ok(calls.some(({ method, url }) => method === "DELETE" && url.includes("dataproc.googleapis.com")));
  assert.ok(calls.some(({ method, url }) => method === "DELETE" && url.includes("storage.googleapis.com/storage/v1")));
});

test("submits a Dataproc cluster job and reports terminal failures", async () => {
  const calls = [];
  await withFetch(
    async (url, init) => {
      const address = String(url);
      calls.push({ url: address, method: init.method, body: init.body });
      if (address.includes("/upload/storage/v1/")) return json({});
      if (address.endsWith("/jobs:submit") && init.method === "POST") {
        const body = JSON.parse(init.body);
        assert.equal(body.job.placement.clusterName, "cluster-a");
        assert.ok(body.job.pysparkJob.mainPythonFileUri.startsWith("gs://model-bucket/"));
        return json({});
      }
      if (address.endsWith("/jobs/") || (address.includes("/jobs/") && init.method === "GET")) {
        return json({ status: { state: "DONE" } });
      }
      if (init.method === "DELETE") return json({});
      throw new Error(`Unexpected request ${init.method} ${address}`);
    },
    async () => {
      await executeBigQueryDataprocPythonModel({
        model: model({ config: { submission_method: "cluster", dataproc_cluster_name: "cluster-a" } }),
        profile: profile({ impersonate_service_account: "runner@example.com" }),
      });
    },
  );
  assert.ok(calls.some(({ url }) => url.includes("/regions/us-central1/jobs:submit")));

  await withFetch(
    async (url, init) => {
      const address = String(url);
      if (address.includes("/upload/storage/v1/")) return json({});
      if (address.includes("/batches?") && init.method === "POST") return json({ name: "operations/failed-batch" });
      if (address.includes("/batches/") && init.method === "GET") return json({ state: "FAILED", stateMessage: "quota exceeded" });
      if (init.method === "DELETE") return json({});
      throw new Error(`Unexpected request ${init.method} ${address}`);
    },
    async () => {
      await assert.rejects(
        executeBigQueryDataprocPythonModel({ model: model(), profile: profile() }),
        (error) => error.code === "BIGQUERY_PYTHON_MODEL_FAILED" && error.message.includes("quota exceeded"),
      );
    },
  );
});

test("submits BigFrames notebooks after creating a runtime template", async () => {
  const calls = [];
  let notebook;
  await withFetch(
    async (url, init) => {
      const address = String(url);
      calls.push({ url: address, method: init.method, body: init.body });
      if (address.includes("/notebookRuntimeTemplates?") && init.method === "GET") return json({ notebookRuntimeTemplates: [] });
      if (address.endsWith("/notebookRuntimeTemplates") && init.method === "POST") {
        const body = JSON.parse(init.body);
        assert.equal(body.notebookRuntimeTemplate.notebookRuntimeType, "ONE_CLICK");
        assert.equal(body.notebookRuntimeTemplate.networkSpec.enableInternetAccess, false);
        return json({ name: "operations/template-create" });
      }
      if (address.endsWith("/operations/template-create")) {
        return json({ done: true, response: { name: "projects/gcp-project/locations/us-central1/notebookRuntimeTemplates/template-1" } });
      }
      if (address.includes("/upload/storage/v1/") && init.method === "POST") {
        notebook = JSON.parse(init.body);
        return json({});
      }
      if (address.includes("/notebookExecutionJobs?") && init.method === "POST") {
        const body = JSON.parse(init.body);
        assert.equal(body.notebookRuntimeTemplateResourceName, "projects/gcp-project/locations/us-central1/notebookRuntimeTemplates/template-1");
        assert.equal(body.labels["aiplatform.googleapis.com/notebook_runtime_out_of_org_warning"], "ack");
        return json({ name: "operations/job-create" });
      }
      if (address.endsWith("/operations/job-create")) return json({ done: true, response: {} });
      if (address.includes("/notebookExecutionJobs/") && init.method === "GET") return json({ jobState: "JOB_STATE_SUCCEEDED" });
      throw new Error(`Unexpected request ${init.method} ${address}`);
    },
    async () => {
      await executeBigQueryBigFramesPythonModel({
        model: model({ config: { packages: ["pandas==2.0"], location: "US" }, isIncremental: true }),
        profile: profile({ impersonate_service_account: "runner@example.com" }),
      });
    },
  );
  assert.equal(notebook.nbformat, 4);
  assert.match(notebook.cells[0].source, /subprocess\.check_call/);
  assert.match(notebook.cells[0].source, /bpd\.options\.bigquery\.location = "US"/);
  assert.match(notebook.cells[0].source, /is_incremental = True/);
  assert.ok(calls.some(({ url, method }) => method === "GET" && url.endsWith("/operations/template-create")));
  assert.ok(calls.some(({ url, method }) => method === "GET" && url.endsWith("/operations/job-create")));
});

test("accepts configured notebook template IDs and rejects failed AI Platform operations", async () => {
  await withFetch(
    async (url, init) => {
      const address = String(url);
      if (address.includes("/upload/storage/v1/") && init.method === "POST") return json({});
      if (address.includes("/notebookExecutionJobs?") && init.method === "POST") return json({ name: "operations/job-create" });
      if (address.endsWith("/operations/job-create")) return json({ done: true, error: { message: "template permission denied" } });
      throw new Error(`Unexpected request ${init.method} ${address}`);
    },
    async () => {
      await assert.rejects(
        executeBigQueryBigFramesPythonModel({
          model: model({ config: { notebook_template_id: "projects/p/locations/r/notebookRuntimeTemplates/custom" } }),
          profile: profile({ impersonate_service_account: "runner@example.com" }),
        }),
        (error) => error.code === "BIGQUERY_PYTHON_SUBMISSION_FAILED" && error.message.includes("template permission denied"),
      );
    },
  );
});

test("reports incomplete notebook operations and timeouts", async (t) => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  for (const [scenario, code, message] of [
    ["template-operation", "BIGQUERY_PYTHON_SUBMISSION_FAILED", /runtime-template creation operation/],
    ["template-name", "BIGQUERY_PYTHON_SUBMISSION_FAILED", /without returning its resource name/],
    ["operation-timeout", "BIGQUERY_PYTHON_TIMEOUT", /did not finish/],
    ["job-operation", "BIGQUERY_PYTHON_SUBMISSION_FAILED", /notebook-execution operation/],
    ["job-timeout", "BIGQUERY_PYTHON_TIMEOUT", /exceeded its 1 second timeout/],
    ["upload", "BIGQUERY_PYTHON_SUBMISSION_FAILED", /Could not upload/],
  ]) {
    now = 0;
    await withFetch(
      async (url, init) => {
        const address = String(url);
        if (address.includes("/notebookRuntimeTemplates?") && init.method === "GET") return json({ notebookRuntimeTemplates: [] });
        if (address.endsWith("/notebookRuntimeTemplates") && init.method === "POST") {
          return json(scenario === "template-operation" ? {} : { name: "operations/template" });
        }
        if (address.endsWith("/operations/template")) {
          if (scenario === "operation-timeout") {
            now = 16 * 60_000;
            return json({ done: false });
          }
          return json({ done: true, response: {} });
        }
        if (address.includes("/upload/storage/v1/")) return scenario === "upload" ? new Response("denied", { status: 403 }) : json({});
        if (address.includes("/notebookExecutionJobs?") && init.method === "POST") {
          return json(scenario === "job-operation" ? {} : { name: "operations/job" });
        }
        if (address.endsWith("/operations/job")) return json({ done: true });
        if (address.includes("/notebookExecutionJobs/")) {
          now = 2000;
          return json({ jobState: "JOB_STATE_RUNNING" });
        }
        throw new Error(`Unexpected request ${init.method} ${address}`);
      },
      () =>
        assert.rejects(
          executeBigQueryBigFramesPythonModel({
            model: model({ config: { timeout: 1, ...(scenario.startsWith("job-") || scenario === "upload" ? { notebook_template_id: "custom" } : {}) } }),
            profile: profile({ impersonate_service_account: "runner@example.com" }),
          }),
          (error) => error.code === code && message.test(error.message),
          scenario,
        ),
    );
  }
});

test("cancels a timed out Dataproc batch and removes uploaded code after cancellation", async (t) => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const calls = [];
  let cancelled = false;
  await withFetch(
    async (url, init) => {
      const address = String(url);
      calls.push([init.method, address]);
      if (address.includes("/upload/storage/v1/")) return json({});
      if (address.includes("/batches?") && init.method === "POST") return json({ name: "operations/create-batch" });
      if (address.endsWith(":cancel")) {
        cancelled = true;
        return json({});
      }
      if (address.includes("/batches/") && init.method === "GET") {
        now = 2000;
        return json({ state: cancelled ? "CANCELLED" : "RUNNING" });
      }
      if (init.method === "DELETE") return json({});
      throw new Error(`Unexpected request ${init.method} ${address}`);
    },
    () =>
      assert.rejects(executeBigQueryDataprocPythonModel({ model: model({ config: { timeout: 1 } }), profile: profile() }), { code: "BIGQUERY_PYTHON_TIMEOUT" }),
  );
  assert.ok(calls.some(([method, url]) => method === "POST" && url.endsWith("operations/create-batch:cancel")));
  assert.ok(calls.some(([method, url]) => method === "DELETE" && url.includes("/batches/")));
  assert.ok(calls.some(([method, url]) => method === "DELETE" && url.includes("storage.googleapis.com")));
});

test("polls BigFrames operations and notebook jobs until completion", async (t) => {
  const delays = [];
  t.mock.method(globalThis, "setTimeout", (callback, delay) => {
    delays.push(delay);
    queueMicrotask(callback);
    return 0;
  });
  let operations = 0;
  let jobs = 0;
  await withFetch(
    async (url, init) => {
      const address = String(url);
      if (address.includes("/upload/storage/v1/")) return json({});
      if (address.includes("/notebookExecutionJobs?") && init.method === "POST") return json({ name: "operations/job" });
      if (address.endsWith("/operations/job")) return json(++operations === 1 ? { done: false } : { done: true, response: {} });
      if (address.includes("/notebookExecutionJobs/") && init.method === "GET") {
        return json({ jobState: ++jobs === 1 ? "JOB_STATE_RUNNING" : "JOB_STATE_SUCCEEDED" });
      }
      throw new Error(`Unexpected request ${init.method} ${address}`);
    },
    () =>
      executeBigQueryBigFramesPythonModel({
        model: model({ config: { notebook_template_id: "template" } }),
        profile: profile({ impersonate_service_account: "runner@example.com" }),
      }),
  );
  assert.deepEqual(delays, [3000, 15_000]);
  assert.equal(operations, 2);
  assert.equal(jobs, 2);
});

test("polls pending Dataproc batches and cluster jobs until they finish", async (t) => {
  const delays = [];
  const timeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
    if (delay !== 2000) return timeout(callback, delay, ...args);
    delays.push(delay);
    queueMicrotask(callback);
    return 0;
  });
  for (const cluster of [false, true]) {
    let polls = 0;
    const calls = [];
    await withFetch(
      async (url, init) => {
        const address = String(url);
        calls.push([init.method, address]);
        if (address.includes("/upload/storage/v1/")) return json({});
        if (init.method === "POST") return json({ name: "operations/batch" });
        if (init.method === "GET" && address.includes(cluster ? "/jobs/" : "/batches/")) {
          const state = ++polls === 1 ? "RUNNING" : cluster ? "DONE" : "SUCCEEDED";
          return json(cluster ? { status: { state } } : { state });
        }
        if (init.method === "DELETE") return json({});
        throw new Error(`Unexpected request ${init.method} ${address}`);
      },
      () =>
        executeBigQueryDataprocPythonModel({
          model: model({ config: cluster ? { submission_method: "cluster", dataproc_cluster_name: "cluster" } : {} }),
          profile: profile(),
        }),
    );
    assert.equal(polls, 2);
    assert.ok(calls.some(([method, url]) => method === "DELETE" && url.includes("storage.googleapis.com")));
    assert.equal(
      calls.some(([method, url]) => method === "DELETE" && url.includes("/batches/")),
      !cluster,
    );
  }
  assert.deepEqual(delays, [2000, 2000]);
});

test("preserves Dataproc results when cleanup requests fail", async () => {
  const calls = [];
  await withFetch(
    async (url, init) => {
      const address = String(url);
      calls.push([init.method, address]);
      if (init.method === "DELETE") return json({ error: { message: "cleanup denied" } }, 403);
      if (address.includes("/upload/storage/v1/")) return json({});
      if (address.includes("/batches?") && init.method === "POST") return json({ name: "operations/batch" });
      if (address.includes("/batches/") && init.method === "GET") return json({ state: "SUCCEEDED" });
      throw new Error(`Unexpected request ${init.method} ${address}`);
    },
    () => executeBigQueryDataprocPythonModel({ model: model(), profile: profile() }),
  );
  assert.ok(calls.some(([method, url]) => method === "DELETE" && url.includes("/batches/")));
  assert.ok(calls.some(([method, url]) => method === "DELETE" && url.includes("storage.googleapis.com")));
});

test("reuses notebook runtimes and reports failed notebook jobs", async () => {
  const calls = [];
  await withFetch(
    async (url, init) => {
      const address = String(url);
      calls.push([init.method, address]);
      if (address.includes("/notebookRuntimeTemplates?") && init.method === "GET") {
        return json({ notebookRuntimeTemplates: [{ name: "projects/p/locations/r/notebookRuntimeTemplates/existing" }] });
      }
      if (address.includes("/upload/storage/v1/")) return json({});
      if (address.includes("/notebookExecutionJobs?") && init.method === "POST") {
        assert.match(JSON.parse(init.body).notebookRuntimeTemplateResourceName, /notebookRuntimeTemplates\/existing$/);
        return json({ name: "operations/job" });
      }
      if (address.endsWith("/operations/job")) return json({ done: true, response: {} });
      if (address.includes("/notebookExecutionJobs/") && init.method === "GET")
        return json({ jobState: "JOB_STATE_FAILED", status: { details: "quota exceeded" } });
      throw new Error(`Unexpected request ${init.method} ${address}`);
    },
    () =>
      assert.rejects(
        executeBigQueryBigFramesPythonModel({ model: model(), profile: profile({ impersonate_service_account: "runner@example.com" }) }),
        (error) => error.code === "BIGQUERY_PYTHON_MODEL_FAILED" && error.message.includes("quota exceeded"),
      ),
  );
  assert.equal(calls.filter(([method, url]) => method === "POST" && url.endsWith("/notebookRuntimeTemplates")).length, 0);
});

test("removes uploaded code when Dataproc submission fails", async () => {
  const calls = [];
  await withFetch(
    async (url, init) => {
      const address = String(url);
      calls.push([init.method, address]);
      if (address.includes("/upload/storage/v1/")) return json({});
      if (address.includes("/batches?") && init.method === "POST") return json({ error: { message: "denied" } }, 403);
      if (init.method === "DELETE") return json({});
      throw new Error(`Unexpected request ${init.method} ${address}`);
    },
    () => assert.rejects(executeBigQueryDataprocPythonModel({ model: model(), profile: profile() })),
  );
  assert.ok(calls.some(([method, url]) => method === "DELETE" && url.includes("storage.googleapis.com")));
});

test("waits for a cluster job to stop before removing its source", async (t) => {
  let now = 0;
  let polls = 0;
  let cancelled = false;
  const calls = [];
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "setTimeout", (callback) => {
    queueMicrotask(callback);
    return 0;
  });
  await withFetch(
    async (url, init) => {
      const address = String(url);
      calls.push([init.method, address]);
      if (address.includes("/upload/storage/v1/")) return json({});
      if (address.endsWith("/jobs:submit")) return json({});
      if (address.endsWith(":cancel")) {
        cancelled = true;
        return json({});
      }
      if (address.includes("/jobs/") && init.method === "GET") {
        polls++;
        now = 2000;
        return json({ status: { state: cancelled && polls >= 4 ? "CANCELLED" : "RUNNING" } });
      }
      if (init.method === "DELETE") return json({});
      throw new Error(`Unexpected request ${init.method} ${address}`);
    },
    () =>
      assert.rejects(
        executeBigQueryDataprocPythonModel({
          model: model({ config: { submission_method: "cluster", dataproc_cluster_name: "cluster", timeout: 1 } }),
          profile: profile(),
        }),
        { code: "BIGQUERY_PYTHON_TIMEOUT" },
      ),
  );
  assert.equal(polls, 4);
  assert.ok(calls.some(([method, url]) => method === "POST" && url.endsWith(":cancel")));
  assert.ok(calls.some(([method, url]) => method === "DELETE" && url.includes("storage.googleapis.com")));
  assert.equal(
    calls.some(([method, url]) => method === "DELETE" && url.includes("/jobs/")),
    false,
  );
});

test("preserves uploaded code when a batch cannot be confirmed stopped", async (t) => {
  let now = 0;
  const calls = [];
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "setTimeout", (callback) => {
    queueMicrotask(callback);
    return 0;
  });
  await withFetch(
    async (url, init) => {
      const address = String(url);
      calls.push([init.method, address]);
      if (address.includes("/upload/storage/v1/")) return json({});
      if (address.includes("/batches?") && init.method === "POST") return json({ name: "operations/create-batch" });
      if (address.includes("/batches/") && init.method === "GET") {
        now += 61_000;
        return json({ error: { message: "unavailable" } }, 503);
      }
      if (address.endsWith(":cancel")) return json({ error: { message: "unavailable" } }, 503);
      throw new Error(`Unexpected request ${init.method} ${address}`);
    },
    () => assert.rejects(executeBigQueryDataprocPythonModel({ model: model(), profile: profile() }), { code: "BIGQUERY_PYTHON_SUBMISSION_FAILED" }),
  );
  assert.ok(calls.some(([method, url]) => method === "POST" && url.endsWith(":cancel")));
  assert.equal(
    calls.some(([method]) => method === "DELETE"),
    false,
  );
});

test("polls notebook operations and reports operation errors", async (t) => {
  let polls = 0;
  t.mock.method(globalThis, "setTimeout", (callback) => {
    queueMicrotask(callback);
    return 0;
  });
  await withFetch(
    async (url, init) => {
      const address = String(url);
      if (address.includes("/notebookRuntimeTemplates?")) return json({ notebookRuntimeTemplates: [] });
      if (address.endsWith("/notebookRuntimeTemplates") && init.method === "POST") return json({ name: "operations/template" });
      if (address.endsWith("/operations/template")) {
        polls++;
        return json(polls === 1 ? { done: false } : { done: true, error: { message: "quota exceeded" } });
      }
      throw new Error(`Unexpected request ${init.method} ${address}`);
    },
    () =>
      assert.rejects(executeBigQueryBigFramesPythonModel({ model: model(), profile: profile({ impersonate_service_account: "runner@example.com" }) }), {
        code: "BIGQUERY_PYTHON_SUBMISSION_FAILED",
        message: /quota exceeded/,
      }),
  );
  assert.equal(polls, 2);
});

test("renders Python models with profile schemas and separate output relations", async () => {
  for (const bigFrames of [false, true]) {
    const calls = [];
    let uploaded;
    const candidate = model({
      relation: { identifier: "orders" },
      outputRelation: { database: "published-project", schema: "published", identifier: "final_orders" },
      config: { notebook_template_id: "projects/p/locations/r/notebookRuntimeTemplates/custom" },
      isIncremental: true,
    });
    await withFetch(
      async (url, init) => {
        const address = String(url);
        calls.push(address);
        assert.equal(init.headers["x-goog-user-project"], "billing-project");
        if (address.includes("/upload/storage/v1/")) {
          uploaded = String(init.body);
          return json({});
        }
        if (address.includes("/notebookExecutionJobs?") && init.method === "POST") return json({ name: "operations/notebook" });
        if (address.endsWith("/operations/notebook")) return json({ done: true });
        if (address.includes("/notebookExecutionJobs/")) return json({ jobState: "JOB_STATE_SUCCEEDED" });
        if (address.includes("/batches?") && init.method === "POST") return json({ name: "operations/batch" });
        if (address.includes("/batches/") && init.method === "GET") return json({ state: "SUCCEEDED" });
        if (init.method === "DELETE") return json({});
        throw new Error(`Unexpected request ${init.method} ${address}`);
      },
      () =>
        (bigFrames ? executeBigQueryBigFramesPythonModel : executeBigQueryDataprocPythonModel)({
          model: candidate,
          profile: profile({ quota_project: "billing-project", impersonate_service_account: "runner@example.com" }, null),
        }),
    );
    const code = bigFrames ? JSON.parse(uploaded).cells[0].source : uploaded;
    assert.match(code, /database = None/);
    assert.match(code, /schema = "analytics"/);
    assert.match(code, /is_incremental = True/);
    assert.match(code, /published-project\.published\.final_orders/);
    assert.ok(calls.some((url) => url.includes("/upload/storage/v1/")));
  }
});

test("preserves Google API errors with plain text and structured response bodies", async () => {
  for (const [responseBody, expected] of [
    ["permission denied", /permission denied/],
    [JSON.stringify({ error: { message: "quota exceeded" } }), /quota exceeded/],
    [JSON.stringify({ error: { message: 403 } }), /403/],
  ]) {
    let cleaned = false;
    await withFetch(
      async (url, init) => {
        const address = String(url);
        if (address.includes("/upload/storage/v1/")) return json({});
        if (address.includes("/batches?") && init.method === "POST") return new Response(responseBody, { status: 403 });
        if (address.includes("storage.googleapis.com") && init.method === "DELETE") {
          cleaned = true;
          return json({});
        }
        throw new Error(`Unexpected request ${init.method} ${address}`);
      },
      () =>
        assert.rejects(
          executeBigQueryDataprocPythonModel({ model: model(), profile: profile() }),
          (error) => error.code === "BIGQUERY_PYTHON_SUBMISSION_FAILED" && expected.test(error.message),
        ),
    );
    assert.equal(cleaned, true);
  }
});
