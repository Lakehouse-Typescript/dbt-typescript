import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DbtError } from "../dist/core/errors.js";
import { buildDatabricksPythonModelCode } from "../dist/adapter/adbc/databricks-python-code.js";
import { databricksMlflowRunCode, databricksMlflowTags, parseDatabricksMlflowConfig } from "../dist/adapter/adbc/databricks-mlflow.js";
import { executeDatabricksPythonJob, prepareDatabricksPythonCode, shouldUseDatabricksJobsApi } from "../dist/adapter/adbc/databricks-python-jobs.js";
import { loadProject } from "../dist/config/project.js";
import { discoverProject } from "../dist/project/discover.js";

const filePath = "models/analytics/churn_model.py";
const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

test("prints the dbt runtime version with the documented CLI options", () => {
  const plain = spawnSync(process.execPath, [cliPath, "--version"], { cwd: os.tmpdir(), encoding: "utf8" });
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /^dbt \S+\n$/);

  const json = spawnSync(process.execPath, [cliPath, "--version", "--format", "json"], { cwd: os.tmpdir(), encoding: "utf8" });
  assert.equal(json.status, 0, json.stderr);
  assert.match(JSON.parse(json.stdout).version, /^\S+$/);
});

test("parses Databricks MLflow settings and defaults to the Unity Catalog registry", () => {
  assert.deepEqual(
    parseDatabricksMlflowConfig(
      {
        experiment_name: "/Shared/analytics/churn",
        run_name: "validation",
        autolog: true,
        tags: { team: "analytics", sample_count: 12, "owner:team": "ml", "équipe/analytics": true },
      },
      filePath,
    ),
    {
      experimentName: "/Shared/analytics/churn",
      runName: "validation",
      registryUri: "databricks-uc",
      autolog: true,
      tags: { team: "analytics", sample_count: "12", "owner:team": "ml", "équipe/analytics": "true" },
    },
  );
});

test("accepts camel-case settings and the Databricks workspace registry", () => {
  assert.deepEqual(
    parseDatabricksMlflowConfig(
      {
        experimentName: "/Shared/analytics/churn",
        registryUri: "databricks",
        runName: "legacy-compatible",
      },
      filePath,
    ),
    {
      experimentName: "/Shared/analytics/churn",
      runName: "legacy-compatible",
      registryUri: "databricks",
      autolog: false,
      tags: {},
    },
  );
});

test("parses opt-in GenAI tracing and Unity Catalog trace storage", () => {
  const config = parseDatabricksMlflowConfig(
    {
      experiment_name: "/Shared/analytics/churn",
      tracing: {
        integrations: ["openai", "langchain", "langgraph", "dspy", "anthropic"],
        unity_catalog: {
          catalog_name: "main",
          schema_name: "mlflow_traces",
          table_prefix: "churn",
          sql_warehouse_id: "abc123def456",
        },
      },
    },
    filePath,
  );

  assert.deepEqual(config?.tracing, {
    integrations: ["openai", "langchain", "langgraph", "dspy", "anthropic"],
    unityCatalog: { catalogName: "main", schemaName: "mlflow_traces", tablePrefix: "churn", sqlWarehouseId: "abc123def456" },
  });
});

test("accepts MLflow GenAI tracing integrations and deduplicates shared autolog modules", () => {
  const integrations = [
    "ag2",
    "agno",
    "anthropic",
    "autogen",
    "bedrock",
    "claude_agent_sdk",
    "crewai",
    "dspy",
    "gemini",
    "groq",
    "haystack",
    "langchain",
    "langgraph",
    "llama_index",
    "litellm",
    "mistral",
    "openai",
    "openai_agents",
    "pydantic_ai",
    "smolagents",
    "strands",
    "typesafe",
  ];
  const config = parseDatabricksMlflowConfig(
    {
      experiment_name: "/Shared/analytics/churn",
      tracing: { integrations },
    },
    filePath,
  );
  assert.ok(config);
  assert.deepEqual(config?.tracing?.integrations, integrations);

  const code = databricksMlflowRunCode(config, {}, ["df = model(dbt, session)"], "analytics.churn_model");
  assert.deepEqual(
    code.filter((line) => /^mlflow\..+\.autolog\(\)$/.test(line)),
    [
      "mlflow.ag2.autolog()",
      "mlflow.agno.autolog()",
      "mlflow.anthropic.autolog()",
      "mlflow.bedrock.autolog()",
      "mlflow.crewai.autolog()",
      "mlflow.dspy.autolog()",
      "mlflow.gemini.autolog()",
      "mlflow.groq.autolog()",
      "mlflow.haystack.autolog()",
      "mlflow.langchain.autolog()",
      "mlflow.llama_index.autolog()",
      "mlflow.litellm.autolog()",
      "mlflow.mistral.autolog()",
      "mlflow.openai.autolog()",
      "mlflow.pydantic_ai.autolog()",
      "mlflow.smolagents.autolog()",
      "mlflow.strands.autolog()",
      "mlflow.typesafe.autolog()",
      "mlflow.autogen.autolog()",
    ],
  );
});

test("supports disabling inherited MLflow tracking", () => {
  assert.equal(parseDatabricksMlflowConfig(false, filePath), undefined);
  assert.equal(parseDatabricksMlflowConfig({ enabled: false }, filePath), undefined);
});

test("records stable dbt model identity as MLflow tags", () => {
  const config = parseDatabricksMlflowConfig({ experiment_name: "/Shared/analytics/churn", tags: { team: "analytics" } }, filePath);
  assert.ok(config);

  const tags = databricksMlflowTags(config, {
    database: "main",
    schema: "analytics",
    identifier: "churn_model",
    relation: "main.analytics.churn_model",
    sourcePath: "models/analytics/churn_model.py",
    isIncremental: false,
    uniqueId: "model.analytics.churn_model",
    packageName: "analytics",
    invocationId: "invocation-123",
  });

  assert.deepEqual(tags, {
    team: "analytics",
    "dbt.database": "main",
    "dbt.schema": "analytics",
    "dbt.identifier": "churn_model",
    "dbt.relation": "main.analytics.churn_model",
    "dbt.source_path": "models/analytics/churn_model.py",
    "dbt.is_incremental": "false",
    "dbt.unique_id": "model.analytics.churn_model",
    "dbt.package_name": "analytics",
    "dbt.invocation_id": "invocation-123",
  });
  assert.equal(
    Object.values(tags).some((tag) => tag.includes("/home/")),
    false,
  );
});

test("rejects invalid settings with a model-scoped configuration error", () => {
  const invalidConfigs = [
    ["enabled", "config must be a mapping or boolean"],
    [[], "config must be a mapping or boolean"],
    [{ enabled: "yes" }, "enabled must be a boolean"],
    [{ experiment_name: "/Shared/churn", tags: [] }, "tags must be a mapping"],
    [{ experiment_name: "/Shared/churn", tags: "team" }, "tags must be a mapping"],
    [{ experiment_name: "/Shared/churn", tracing: true }, "tracing must be a mapping or false"],
    [{ experiment_name: "/Shared/churn", tracing: { unexpected: true } }, "tracing does not support"],
    [{ experiment_name: "/Shared/churn", tracing: { integrations: [42] } }, "integrations must be a list"],
    [{ experiment_name: "/Shared/churn", tracing: { unity_catalog: [] } }, "unity_catalog must be a mapping"],
    [
      { experiment_name: "/Shared/churn", tracing: { unity_catalog: { catalog_name: "main", schema_name: "traces", unknown: true } } },
      "unity_catalog does not support",
    ],
    [{}, "requires experiment_name"],
    [{ experiment_name: " " }, "must be a non-empty string"],
    [{ experiment_name: "Shared/churn" }, "absolute workspace path starting with /"],
    [{ experiment_name: `/${"x".repeat(500)}` }, "experiment_name must be at most 500 characters"],
    [{ experiment_name: "/Shared/churn", registry_uri: "https://user:secret@example.com" }, "registry_uri must be"],
    [{ experiment_name: "/Shared/churn", autolog: "yes" }, "autolog must be a boolean"],
    [{ experiment_name: "/Shared/churn", run_name: "r".repeat(5001) }, "run_name must be at most 5000 characters"],
    [{ experiment_name: "/Shared/churn", unknown: true }, "does not support"],
    [{ experiment_name: "/Shared/churn", tags: { "mlflow.runName": "custom" } }, "mlflow.runName is reserved"],
    [{ experiment_name: "/Shared/churn", tags: { "dbt.identifier": "override" } }, "cannot start with dbt."],
    [{ experiment_name: "/Shared/churn", tags: { "team!": "analytics" } }, "follow MLflow naming rules"],
    [{ experiment_name: "/Shared/churn", tags: { ["x".repeat(251)]: "analytics" } }, "at most 250 UTF-8 bytes"],
    [{ experiment_name: "/Shared/churn", tags: { ["é".repeat(126)]: "analytics" } }, "at most 250 UTF-8 bytes"],
    [{ experiment_name: "/Shared/churn", tags: { "/analytics": "value" } }, "follow MLflow naming rules"],
    [{ experiment_name: "/Shared/churn", tags: { "team//analytics": "value" } }, "follow MLflow naming rules"],
    [{ experiment_name: "/Shared/churn", tags: { "../analytics": "value" } }, "follow MLflow naming rules"],
    [{ experiment_name: "/Shared/churn", tags: { "team/": "value" } }, "follow MLflow naming rules"],
    [{ experiment_name: "/Shared/churn", tags: { "team/./analytics": "value" } }, "follow MLflow naming rules"],
    [{ experiment_name: "/Shared/churn", tags: { "team/../analytics": "value" } }, "follow MLflow naming rules"],
    [{ experiment_name: "/Shared/churn", tags: { team: ["analytics"] } }, "tag values must be strings, numbers, or booleans"],
    [{ experiment_name: "/Shared/churn", tags: { team: "x".repeat(5001) } }, "at most 5000 characters"],
    [{ experiment_name: "/Shared/churn", tags: { team: "é".repeat(5001) } }, "at most 5000 characters"],
    [{ experiment_name: "/Shared/churn", tracing: {} }, "requires integrations or unity_catalog settings"],
    [{ experiment_name: "/Shared/churn", tracing: { integrations: "openai" } }, "integrations must be a list"],
    [{ experiment_name: "/Shared/churn", tracing: { integrations: ["unknown"] } }, "is not supported"],
    [{ experiment_name: "/Shared/churn", tracing: { integrations: ["openai", "openai"] } }, "configured more than once"],
    [{ experiment_name: "/Shared/churn", tracing: { unity_catalog: { schema_name: "mlflow_traces" } } }, "requires catalog_name and schema_name"],
    [{ experiment_name: "/Shared/churn", tracing: { unity_catalog: { catalog_name: "main", schema_name: " " } } }, "must be a non-empty string"],
    [
      { experiment_name: "/Shared/churn", tracing: { unity_catalog: { catalog_name: "main", schema_name: "traces", sql_warehouse_id: " " } } },
      "sql_warehouse_id must be a non-empty string",
    ],
  ];

  for (const [config, message] of invalidConfigs) {
    assert.throws(
      () => parseDatabricksMlflowConfig(config, filePath),
      (error) => {
        assert.ok(error instanceof DbtError);
        assert.equal(error.code, "INVALID_PYTHON_CONFIG");
        assert.equal(error.filePath, filePath);
        assert.match(error.message, new RegExp(message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
        return true;
      },
    );
  }
});

test("accepts MLflow run names and tag values at the character limit", () => {
  const config = parseDatabricksMlflowConfig(
    {
      experiment_name: "/Shared/analytics/churn",
      run_name: "é".repeat(5000),
      tags: { team: "é".repeat(5000) },
    },
    filePath,
  );
  assert.ok(config);
  assert.equal([...(config.runName ?? "")].length, 5000);
  assert.equal([...config.tags.team].length, 5000);

  const code = databricksMlflowRunCode(config, {}, [], "analytics.churn_model");
  assert.ok(code.some((line) => line.startsWith("with mlflow.start_run(")));

  const defaultNameConfig = parseDatabricksMlflowConfig({ experiment_name: "/Shared/analytics/churn" }, filePath);
  assert.ok(defaultNameConfig);
  const defaultNameCode = databricksMlflowRunCode(defaultNameConfig, {}, [], "r".repeat(5000));
  assert.ok(defaultNameCode.some((line) => line.startsWith("with mlflow.start_run(")));
});

test("builds an active MLflow run around model execution", () => {
  const config = parseDatabricksMlflowConfig(
    {
      experiment_name: "/Shared/analytics/churn",
      autolog: true,
      tags: { team: "analytics" },
    },
    filePath,
  );
  assert.ok(config);

  const tags = {
    team: "analytics",
    "dbt.unique_id": "model.analytics.churn_model",
  };
  assert.deepEqual(
    databricksMlflowRunCode(config, tags, ["df = model(dbt, session)", "df.write.saveAsTable('analytics.churn_model')"], "analytics.churn_model"),
    [
      "import mlflow",
      'mlflow.set_registry_uri("databricks-uc")',
      'mlflow.set_experiment("/Shared/analytics/churn")',
      "mlflow.autolog(exclusive=False)",
      `with mlflow.start_run(run_name="analytics.churn_model", tags=json.loads(${JSON.stringify(JSON.stringify(tags))})):`,
      "    df = model(dbt, session)",
      "    df.write.saveAsTable('analytics.churn_model')",
    ],
  );
});

test("uses an explicit run name and omits autolog setup when disabled", () => {
  const config = parseDatabricksMlflowConfig(
    {
      experiment_name: "/Shared/analytics/churn",
      run_name: "training-2026-12-13",
    },
    filePath,
  );
  assert.ok(config);

  const code = databricksMlflowRunCode(config, {}, ["df = model(dbt, session)"], "analytics.churn_model");
  assert.ok(code.includes('with mlflow.start_run(run_name="training-2026-12-13", tags=json.loads("{}")):'));
  assert.equal(code.includes("mlflow.autolog("), false);
  assert.equal(code.at(-1), "    df = model(dbt, session)");
});

test("validates the relation-derived MLflow run name before source generation", () => {
  const config = parseDatabricksMlflowConfig({ experiment_name: "/Shared/analytics/churn" }, filePath);
  assert.ok(config);
  assert.throws(
    () => databricksMlflowRunCode(config, {}, [], "r".repeat(5001), filePath),
    (error) => {
      assert.ok(error instanceof DbtError);
      assert.equal(error.code, "INVALID_PYTHON_CONFIG");
      assert.equal(error.filePath, filePath);
      assert.match(error.message, /run_name must be at most 5000 characters/);
      return true;
    },
  );
});

test("generates selected GenAI tracing setup and Unity Catalog trace location", () => {
  const config = parseDatabricksMlflowConfig(
    {
      experiment_name: "/Shared/analytics/churn",
      tracing: {
        integrations: ["openai", "langchain", "langgraph", "dspy"],
        unity_catalog: { catalog_name: "main", schema_name: "mlflow_traces", table_prefix: "churn" },
      },
    },
    filePath,
  );
  assert.ok(config);

  const code = databricksMlflowRunCode(config, {}, ["df = model(dbt, session)"], "analytics.churn_model");
  assert.deepEqual(code.slice(0, 13), [
    "import mlflow",
    "from mlflow.entities.trace_location import UnityCatalog",
    'mlflow.set_registry_uri("databricks-uc")',
    "mlflow.set_experiment(",
    '    experiment_name="/Shared/analytics/churn",',
    "    trace_location=UnityCatalog(",
    '        catalog_name="main",',
    '        schema_name="mlflow_traces",',
    '        table_prefix="churn",',
    "    ),",
    ")",
    "mlflow.openai.autolog()",
    "mlflow.langchain.autolog()",
  ]);
  assert.equal(code[13], "mlflow.dspy.autolog()");
  assert.ok(code.some((line) => line.startsWith("with mlflow.start_run(")));
});

test("configures tracing before model imports and after AutoGen imports", () => {
  const model = {
    relation: { database: "main", schema: "analytics", identifier: "churn_model" },
    modelPath: "/local/workspace/models/analytics/churn_model.py",
    code: "from openai import OpenAI\nclient = OpenAI()\ndef model(dbt, session):\n    return session.table('features')",
    config: {},
    refs: {},
    sources: {},
    isIncremental: false,
  };
  const openAiConfig = parseDatabricksMlflowConfig(
    {
      experiment_name: "/Shared/analytics/churn",
      tracing: { integrations: ["openai"] },
    },
    filePath,
  );
  assert.ok(openAiConfig);
  const openAiCode = buildDatabricksPythonModelCode(model, "main.analytics.churn_model", "main.analytics.churn_model_out", openAiConfig);
  assert.ok(openAiCode.indexOf('mlflow.set_experiment("/Shared/analytics/churn")') < openAiCode.indexOf("from openai import OpenAI"));
  assert.ok(openAiCode.indexOf("mlflow.openai.autolog()") < openAiCode.indexOf("from openai import OpenAI"));
  assert.ok(openAiCode.indexOf("client = OpenAI()") < openAiCode.indexOf("with mlflow.start_run("));

  const autoGenConfig = parseDatabricksMlflowConfig(
    {
      experiment_name: "/Shared/analytics/churn",
      tracing: { integrations: ["autogen"] },
    },
    filePath,
  );
  assert.ok(autoGenConfig);
  const autoGenModel = {
    ...model,
    code: "from autogen_agentchat.agents import AssistantAgent\ndef model(dbt, session):\n    agent = AssistantAgent(name='assistant')\n    return session.table('features')",
  };
  const autoGenCode = buildDatabricksPythonModelCode(autoGenModel, "main.analytics.churn_model", "main.analytics.churn_model_out", autoGenConfig);
  assert.ok(autoGenCode.indexOf("from autogen_agentchat.agents import AssistantAgent") < autoGenCode.indexOf("mlflow.autogen.autolog()"));
  assert.ok(autoGenCode.indexOf("mlflow.autogen.autolog()") < autoGenCode.indexOf("with mlflow.start_run("));
});

test("supports Unity Catalog trace storage for custom manual traces", () => {
  const config = parseDatabricksMlflowConfig(
    {
      experiment_name: "/Shared/analytics/churn",
      tracing: { unityCatalog: { catalogName: "main", schemaName: "mlflow_traces", sqlWarehouseId: "abc123def456" } },
    },
    filePath,
  );
  assert.ok(config);

  const code = databricksMlflowRunCode(config, {}, ["df = model(dbt, session)"], "analytics.churn_model");
  assert.ok(code.includes("import os"));
  assert.ok(code.includes("from mlflow.entities.trace_location import UnityCatalog"));
  assert.ok(code.includes('os.environ["MLFLOW_TRACING_SQL_WAREHOUSE_ID"] = "abc123def456"'));
  assert.ok(code.includes('        schema_name="mlflow_traces",'));
  assert.equal(
    code.some((line) => line.includes("table_prefix=")),
    false,
  );
  assert.equal(
    code.some((line) => line.includes(".autolog()")),
    false,
  );
});

test("installs MLflow 3 for notebook-scoped Databricks execution", () => {
  const code = prepareDatabricksPythonCode(
    "import mlflow",
    {
      packages: ["mlflow[databricks]>=3.14.0", "openai"],
      notebook_scoped_libraries: true,
    },
    filePath,
  );

  assert.match(code, /^%pip install -q 'mlflow\[databricks\]>=3\.14\.0' 'openai'/);
  assert.match(code, /dbutils\.library\.restartPython\(\)/);
  assert.ok(code.endsWith("import mlflow"));
});

test("uses notebook job submission for all-purpose cluster package installs", () => {
  assert.equal(shouldUseDatabricksJobsApi("all_purpose_cluster", false, false), false);
  assert.equal(shouldUseDatabricksJobsApi("all_purpose_cluster", true, false), true);
  assert.equal(shouldUseDatabricksJobsApi("all_purpose_cluster", false, true), true);
  assert.equal(shouldUseDatabricksJobsApi("job_cluster", false, false), true);
});

test("generates the complete Databricks model source inside an MLflow run", () => {
  const mlflowConfig = parseDatabricksMlflowConfig(
    {
      experiment_name: "/Shared/analytics/churn",
      tracing: { integrations: ["openai"] },
      tags: { team: "analytics", note: 'quoted "value"\nwith Unicode ☕' },
    },
    filePath,
  );
  assert.ok(mlflowConfig);

  const model = {
    relation: { database: "main", schema: "analytics", identifier: "churn_model" },
    modelPath: "/local/workspace/models/analytics/churn_model.py",
    modelSourcePath: "models/analytics/churn_model.py",
    modelUniqueId: "model.analytics.churn_model",
    modelPackageName: "analytics",
    modelInvocationId: "invocation-123",
    code: "def model(dbt, session):\n    return session.table('features')",
    config: { materialized: "table" },
    refs: {},
    sources: {},
    isIncremental: false,
  };
  const code = buildDatabricksPythonModelCode(model, "main.analytics.churn_model", "main.analytics.churn_model_out", mlflowConfig);
  const runStart = code.indexOf("with mlflow.start_run(");
  const modelCall = code.indexOf("    df = model(dbt, session)");
  const tableWrite = code.indexOf("    df.write.mode('overwrite').saveAsTable(\"main.analytics.churn_model_out\")");

  assert.ok(runStart >= 0);
  assert.ok(modelCall > runStart);
  assert.ok(tableWrite > modelCall);
  assert.match(code, /mlflow\.set_registry_uri\("databricks-uc"\)/);
  assert.match(code, /mlflow\.set_experiment\("\/Shared\/analytics\/churn"\)/);
  assert.match(code, /mlflow\.openai\.autolog\(\)/);
  const runLine = code.split("\n").find((line) => line.includes("with mlflow.start_run("));
  const encodedTags = runLine?.match(/tags=json\.loads\((".*")\)\):/)?.[1];
  assert.ok(encodedTags);
  const tags = JSON.parse(JSON.parse(encodedTags));
  assert.equal(tags["dbt.source_path"], "models/analytics/churn_model.py");
  assert.equal(tags["dbt.unique_id"], "model.analytics.churn_model");
  assert.equal(tags["dbt.package_name"], "analytics");
  assert.equal(tags["dbt.invocation_id"], "invocation-123");
  assert.equal(tags.note, 'quoted "value"\nwith Unicode ☕');
  assert.equal(code.includes("/local/workspace/"), false);
});

test("generates normal Databricks model source when MLflow is disabled", () => {
  const model = {
    relation: { database: "main", schema: "analytics", identifier: "churn_model" },
    code: "def model(dbt, session):\n    return session.table('features')",
    config: {},
    refs: {},
    sources: {},
    isIncremental: false,
  };
  const code = buildDatabricksPythonModelCode(model, "main.analytics.churn_model", "main.analytics.churn_model", undefined);

  assert.equal(code.includes("import mlflow"), false);
  assert.equal(code.includes("mlflow.start_run"), false);
  assert.match(code, /df\.write\.mode\('overwrite'\)\.saveAsTable\("main\.analytics\.churn_model"\)/);
});

test("uses empty Python model maps and relation defaults when metadata is absent", () => {
  const model = {
    relation: { identifier: "orders" },
    modelPath: "workspace/models/orders.py",
    code: "def model(dbt, session):\n    return session.table('orders')",
    isIncremental: false,
  };
  const mlflowConfig = parseDatabricksMlflowConfig({ experiment_name: "/Shared/analytics/orders" }, filePath);
  assert.ok(mlflowConfig);
  const code = buildDatabricksPythonModelCode(model, "orders", "orders_output", mlflowConfig);
  assert.match(code, /config_dict = json\.loads\("\{\}"\)/);
  assert.match(code, /refs = json\.loads\("\{\}"\)/);
  assert.match(code, /sources = json\.loads\("\{\}"\)/);
  assert.match(code, /database = None/);
  assert.match(code, /schema = "default"/);
  assert.match(code, /identifier = "orders"/);
  assert.match(code, /saveAsTable\("orders_output"\)/);
  assert.ok(code.includes("orders.py"));
});

test("passes inherited project MLflow config through discovery into model source", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-mlflow-discovery-"));
  try {
    await mkdir(path.join(root, "models"), { recursive: true });
    await writeFile(
      path.join(root, "dbt_project.yml"),
      [
        "name: mlflow_demo",
        "version: '1.0.0'",
        "config-version: 2",
        "models:",
        "  mlflow_demo:",
        "    churn_model:",
        "      +materialized: table",
        "      +mlflow:",
        "        experiment_name: /Shared/analytics/churn",
        "        autolog: true",
        "        tracing:",
        "          integrations:",
        "            - openai",
      ].join("\n"),
    );
    await writeFile(path.join(root, "models", "churn_model.py"), "def model(dbt, session):\n    return session.table('features')\n");

    const project = await loadProject(root);
    const discovered = await discoverProject(project, { partialParse: false });
    const model = discovered.nodes.find((node) => node.name === "churn_model");
    assert.ok(model);

    const mlflowConfig = parseDatabricksMlflowConfig(model.config.mlflow, model.originalFilePath);
    assert.ok(mlflowConfig);
    const code = buildDatabricksPythonModelCode(
      {
        relation: { database: "main", schema: "analytics", identifier: model.alias ?? model.name },
        modelSourcePath: model.originalFilePath,
        modelUniqueId: model.uniqueId,
        modelPackageName: model.packageName,
        code: model.rawCode,
        config: model.config,
        refs: {},
        sources: {},
        isIncremental: false,
      },
      "main.analytics.churn_model",
      "main.analytics.churn_model",
      mlflowConfig,
    );

    assert.match(code, /mlflow\.set_experiment\("\/Shared\/analytics\/churn"\)/);
    assert.match(code, /mlflow\.autolog\(exclusive=False\)/);
    assert.match(code, /mlflow\.openai\.autolog\(\)/);
    const runLine = code.split("\n").find((line) => line.includes("with mlflow.start_run("));
    const encodedTags = runLine?.match(/tags=json\.loads\((".*")\)\):/)?.[1];
    assert.ok(encodedTags);
    const tags = JSON.parse(JSON.parse(encodedTags));
    assert.equal(tags["dbt.unique_id"], "model.mlflow_demo.churn_model");
    assert.equal(tags["dbt.source_path"], "models/churn_model.py");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const submissionMethod of ["all_purpose_cluster", "job_cluster", "serverless_cluster", "workflow_job"]) {
  test(`uploads and runs MLflow code with ${submissionMethod}`, async () => {
    const requests = [];
    let uploadedCode = "";
    const request = async (method, endpoint, body) => {
      requests.push({ method, endpoint, body });
      if (endpoint === "/api/2.0/workspace/import") {
        uploadedCode = Buffer.from(body.content, "base64").toString("utf8");
        return {};
      }
      if (endpoint.startsWith("/api/2.2/jobs/list?")) return { jobs: [] };
      if (endpoint === "/api/2.2/jobs/create") return { job_id: 22 };
      if (endpoint === "/api/2.2/jobs/run-now") return { run_id: 33 };
      if (endpoint === "/api/2.2/jobs/runs/submit") return { run_id: 33 };
      if (endpoint.startsWith("/api/2.2/jobs/runs/get?")) {
        return { status: { state: "TERMINATED", termination_details: { code: "SUCCESS" } } };
      }
      return {};
    };
    const config = {
      packages: ["mlflow>=3.0"],
      notebook_scoped_libraries: true,
      mlflow: {
        experiment_name: "/Shared/analytics/churn",
        autolog: true,
      },
      ...(submissionMethod === "all_purpose_cluster" ? { cluster_id: "cluster-1" } : {}),
      ...(submissionMethod === "job_cluster" ? { job_cluster_config: { spark_version: "16.4.x-scala2.12", node_type_id: "m6i.large", num_workers: 1 } } : {}),
      ...(submissionMethod === "serverless_cluster"
        ? {
            environment_key: "serverless",
            python_job_config: {
              environments: [{ environment_key: "serverless", spec: { environment_version: "4", dependencies: ["mlflow>=3.0"] } }],
            },
          }
        : {}),
      ...(submissionMethod === "workflow_job" ? { python_job_config: { name: "dbt-mlflow-churn" } } : {}),
    };
    const model = {
      relation: { database: "main", schema: "analytics", identifier: "churn_model" },
      modelPath: "/local/workspace/models/analytics/churn_model.py",
      modelSourcePath: "models/analytics/churn_model.py",
      modelUniqueId: "model.analytics.churn_model",
      modelPackageName: "analytics",
      code: "def model(dbt, session):\n    return session.table('features')",
      config,
      refs: {},
      sources: {},
      isIncremental: false,
    };
    const mlflowConfig = parseDatabricksMlflowConfig(config.mlflow, model.modelPath);
    assert.ok(mlflowConfig);
    const code = buildDatabricksPythonModelCode(model, "main.analytics.churn_model", "main.analytics.churn_model", mlflowConfig);

    await executeDatabricksPythonJob({
      model,
      profile: { target: {} },
      submissionMethod,
      code,
      request,
    });

    assert.match(uploadedCode, /^%pip install -q 'mlflow>=3\.0'/);
    assert.match(uploadedCode, /mlflow\.set_experiment\("\/Shared\/analytics\/churn"\)/);
    assert.match(uploadedCode, /with mlflow\.start_run\(/);
    assert.match(uploadedCode, /mlflow\.autolog\(exclusive=False\)/);
    assert.match(uploadedCode, /dbt\.source_path/);
    assert.equal(uploadedCode.includes("/local/workspace/"), false);
    assert.ok(requests.some((entry) => entry.endpoint === "/api/2.0/workspace/import"));
    assert.ok(requests.some((entry) => entry.endpoint === (submissionMethod === "workflow_job" ? "/api/2.2/jobs/create" : "/api/2.2/jobs/runs/submit")));
  });
}
