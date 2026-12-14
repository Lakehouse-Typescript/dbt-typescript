import { DbtError } from "../../core/errors.js";

export type DatabricksMlflowRegistryUri = "databricks-uc" | "databricks";
const MLFLOW_MAX_TAG_KEY_BYTES = 250;
const MLFLOW_MAX_RUN_TAG_VALUE_CHARACTERS = 5000;
const MLFLOW_TRACING_AUTOLOG_MODULE = {
  ag2: "ag2",
  agno: "agno",
  anthropic: "anthropic",
  autogen: "autogen",
  bedrock: "bedrock",
  claude_agent_sdk: "anthropic",
  crewai: "crewai",
  dspy: "dspy",
  gemini: "gemini",
  groq: "groq",
  haystack: "haystack",
  langchain: "langchain",
  langgraph: "langchain",
  llama_index: "llama_index",
  litellm: "litellm",
  mistral: "mistral",
  openai: "openai",
  openai_agents: "openai",
  pydantic_ai: "pydantic_ai",
  smolagents: "smolagents",
  strands: "strands",
  typesafe: "typesafe",
} as const;

export type DatabricksMlflowTracingIntegration = keyof typeof MLFLOW_TRACING_AUTOLOG_MODULE;

export interface DatabricksMlflowUnityCatalogTraceLocation {
  catalogName: string;
  schemaName: string;
  tablePrefix?: string;
  sqlWarehouseId?: string;
}

export interface DatabricksMlflowTracingConfig {
  integrations: DatabricksMlflowTracingIntegration[];
  unityCatalog?: DatabricksMlflowUnityCatalogTraceLocation;
}

export interface DatabricksMlflowConfig {
  experimentName: string;
  runName?: string;
  registryUri: DatabricksMlflowRegistryUri;
  autolog: boolean;
  tags: Record<string, string>;
  tracing?: DatabricksMlflowTracingConfig;
}

export interface DatabricksMlflowModelMetadata {
  database: string | null | undefined;
  schema: string;
  identifier: string;
  relation: string;
  sourcePath: string;
  isIncremental: boolean;
  uniqueId?: string;
  packageName?: string;
  invocationId?: string;
}

export interface DatabricksMlflowCodeSections {
  beforeModelSource: string[];
  afterModelSource: string[];
  activeRun: string[];
}

export function databricksMlflowTags(config: DatabricksMlflowConfig, metadata: DatabricksMlflowModelMetadata): Record<string, string> {
  return {
    ...config.tags,
    "dbt.database": metadata.database ?? "",
    "dbt.schema": metadata.schema,
    "dbt.identifier": metadata.identifier,
    "dbt.relation": metadata.relation,
    "dbt.source_path": metadata.sourcePath,
    "dbt.is_incremental": String(metadata.isIncremental),
    ...(metadata.uniqueId ? { "dbt.unique_id": metadata.uniqueId } : {}),
    ...(metadata.packageName ? { "dbt.package_name": metadata.packageName } : {}),
    ...(metadata.invocationId ? { "dbt.invocation_id": metadata.invocationId } : {}),
  };
}

function databricksMlflowSetupCode(config: DatabricksMlflowConfig): {
  setup: string[];
  integrations: string[];
  beforeModelSource: string[];
  afterModelSource: string[];
} {
  const traceLocation = config.tracing?.unityCatalog;
  const tracingIntegrations = [...new Set((config.tracing?.integrations ?? []).map((integration) => MLFLOW_TRACING_AUTOLOG_MODULE[integration]))];
  const experimentSetup = traceLocation
    ? [
        "mlflow.set_experiment(",
        `    experiment_name=${JSON.stringify(config.experimentName)},`,
        "    trace_location=UnityCatalog(",
        `        catalog_name=${JSON.stringify(traceLocation.catalogName)},`,
        `        schema_name=${JSON.stringify(traceLocation.schemaName)},`,
        ...(traceLocation.tablePrefix ? [`        table_prefix=${JSON.stringify(traceLocation.tablePrefix)},`] : []),
        "    ),",
        ")",
      ]
    : [`mlflow.set_experiment(${JSON.stringify(config.experimentName)})`];
  const setup = [
    "import mlflow",
    ...(traceLocation?.sqlWarehouseId ? ["import os"] : []),
    ...(traceLocation ? ["from mlflow.entities.trace_location import UnityCatalog"] : []),
    `mlflow.set_registry_uri(${JSON.stringify(config.registryUri)})`,
    ...(traceLocation?.sqlWarehouseId ? [`os.environ["MLFLOW_TRACING_SQL_WAREHOUSE_ID"] = ${JSON.stringify(traceLocation.sqlWarehouseId)}`] : []),
    ...experimentSetup,
    ...(config.autolog ? ["mlflow.autolog(exclusive=False)"] : []),
  ];
  const integrations = tracingIntegrations.map((integration) => `mlflow.${integration}.autolog()`);
  const autoGenIntegrationIndex = tracingIntegrations.indexOf("autogen");
  return {
    setup,
    integrations,
    beforeModelSource: [...setup, ...integrations.filter((_, index) => index !== autoGenIntegrationIndex)],
    afterModelSource: integrations.filter((_, index) => index === autoGenIntegrationIndex),
  };
}

function databricksMlflowRunHeader(config: DatabricksMlflowConfig, tags: Readonly<Record<string, string>>, defaultRunName: string, filePath?: string): string {
  const runName = config.runName ?? defaultRunName;
  if ([...runName].length > MLFLOW_MAX_RUN_TAG_VALUE_CHARACTERS) {
    throw new DbtError(`Databricks MLflow run_name must be at most ${MLFLOW_MAX_RUN_TAG_VALUE_CHARACTERS} characters`, {
      code: "INVALID_PYTHON_CONFIG",
      ...(filePath ? { filePath } : {}),
    });
  }
  return `with mlflow.start_run(run_name=${JSON.stringify(runName)}, tags=json.loads(${JSON.stringify(JSON.stringify(tags))})):`;
}

export function databricksMlflowCodeSections(
  config: DatabricksMlflowConfig,
  tags: Readonly<Record<string, string>>,
  modelExecution: readonly string[],
  defaultRunName: string,
  filePath?: string,
): DatabricksMlflowCodeSections {
  const setup = databricksMlflowSetupCode(config);
  return {
    beforeModelSource: setup.beforeModelSource,
    afterModelSource: setup.afterModelSource,
    activeRun: [databricksMlflowRunHeader(config, tags, defaultRunName, filePath), ...modelExecution.map((line) => `    ${line}`)],
  };
}

export function databricksMlflowRunCode(
  config: DatabricksMlflowConfig,
  tags: Readonly<Record<string, string>>,
  modelExecution: readonly string[],
  defaultRunName: string,
  filePath?: string,
): string[] {
  const sections = databricksMlflowCodeSections(config, tags, modelExecution, defaultRunName, filePath);
  return [...sections.beforeModelSource, ...sections.afterModelSource, ...sections.activeRun];
}

function mapping(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function nonEmptyString(value: unknown, label: string, filePath: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new DbtError(`Databricks MLflow ${label} must be a non-empty string`, { code: "INVALID_PYTHON_CONFIG", filePath });
  }
  return value.trim();
}

function validMlflowTagKey(key: string): boolean {
  if (Buffer.byteLength(key, "utf8") > MLFLOW_MAX_TAG_KEY_BYTES || !/^[\p{L}\p{N}_./ :\-]+$/u.test(key)) return false;
  if (key.startsWith("/") || key.startsWith("..")) return false;
  return key !== "." && key.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function parseDatabricksMlflowTracingConfig(value: unknown, filePath: string): DatabricksMlflowTracingConfig | undefined {
  if (value === undefined || value === null || value === false) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new DbtError("Databricks MLflow tracing must be a mapping or false", { code: "INVALID_PYTHON_CONFIG", filePath });
  }

  const config = mapping(value);
  const unsupportedKey = Object.keys(config).find((key) => !["integrations", "unity_catalog", "unityCatalog"].includes(key));
  if (unsupportedKey) {
    throw new DbtError(`Databricks MLflow tracing does not support ${JSON.stringify(unsupportedKey)}`, { code: "INVALID_PYTHON_CONFIG", filePath });
  }

  const integrationsValue = config.integrations ?? [];
  if (!Array.isArray(integrationsValue) || integrationsValue.some((integration) => typeof integration !== "string")) {
    throw new DbtError("Databricks MLflow tracing integrations must be a list of supported names", { code: "INVALID_PYTHON_CONFIG", filePath });
  }
  const supportedIntegrations = new Set(Object.keys(MLFLOW_TRACING_AUTOLOG_MODULE));
  const integrations: DatabricksMlflowTracingIntegration[] = [];
  for (const integration of integrationsValue) {
    if (!supportedIntegrations.has(integration as string)) {
      throw new DbtError(
        `Databricks MLflow tracing integration ${JSON.stringify(integration)} is not supported; choose one of ${[...supportedIntegrations].join(", ")}`,
        { code: "INVALID_PYTHON_CONFIG", filePath },
      );
    }
    if (integrations.includes(integration as DatabricksMlflowTracingIntegration)) {
      throw new DbtError(`Databricks MLflow tracing integration ${JSON.stringify(integration)} is configured more than once`, {
        code: "INVALID_PYTHON_CONFIG",
        filePath,
      });
    }
    integrations.push(integration as DatabricksMlflowTracingIntegration);
  }

  const rawUnityCatalog = config.unity_catalog ?? config.unityCatalog;
  let unityCatalog: DatabricksMlflowUnityCatalogTraceLocation | undefined;
  if (rawUnityCatalog !== undefined && rawUnityCatalog !== null && rawUnityCatalog !== false) {
    if (typeof rawUnityCatalog !== "object" || Array.isArray(rawUnityCatalog)) {
      throw new DbtError("Databricks MLflow tracing unity_catalog must be a mapping", { code: "INVALID_PYTHON_CONFIG", filePath });
    }
    const locationConfig = mapping(rawUnityCatalog);
    const unsupportedLocationKey = Object.keys(locationConfig).find(
      (key) => !["catalog_name", "catalogName", "schema_name", "schemaName", "table_prefix", "tablePrefix", "sql_warehouse_id", "sqlWarehouseId"].includes(key),
    );
    if (unsupportedLocationKey) {
      throw new DbtError(`Databricks MLflow tracing unity_catalog does not support ${JSON.stringify(unsupportedLocationKey)}`, {
        code: "INVALID_PYTHON_CONFIG",
        filePath,
      });
    }
    const catalogName = nonEmptyString(locationConfig.catalog_name ?? locationConfig.catalogName, "tracing unity_catalog catalog_name", filePath);
    const schemaName = nonEmptyString(locationConfig.schema_name ?? locationConfig.schemaName, "tracing unity_catalog schema_name", filePath);
    if (!catalogName || !schemaName) {
      throw new DbtError("Databricks MLflow tracing unity_catalog requires catalog_name and schema_name", { code: "INVALID_PYTHON_CONFIG", filePath });
    }
    const tablePrefix = nonEmptyString(locationConfig.table_prefix ?? locationConfig.tablePrefix, "tracing unity_catalog table_prefix", filePath);
    const sqlWarehouseId = nonEmptyString(locationConfig.sql_warehouse_id ?? locationConfig.sqlWarehouseId, "tracing unity_catalog sql_warehouse_id", filePath);
    unityCatalog = { catalogName, schemaName, ...(tablePrefix ? { tablePrefix } : {}), ...(sqlWarehouseId ? { sqlWarehouseId } : {}) };
  }

  if (integrations.length === 0 && !unityCatalog) {
    throw new DbtError("Databricks MLflow tracing requires integrations or unity_catalog settings", { code: "INVALID_PYTHON_CONFIG", filePath });
  }
  return { integrations, ...(unityCatalog ? { unityCatalog } : {}) };
}

export function parseDatabricksMlflowConfig(value: unknown, filePath: string): DatabricksMlflowConfig | undefined {
  if (value === undefined || value === null || value === false) return undefined;
  if (value !== true && (typeof value !== "object" || Array.isArray(value))) {
    throw new DbtError("Databricks mlflow config must be a mapping or boolean", { code: "INVALID_PYTHON_CONFIG", filePath });
  }

  const config = mapping(value);
  const supportedKeys = new Set([
    "enabled",
    "experiment_name",
    "experimentName",
    "run_name",
    "runName",
    "registry_uri",
    "registryUri",
    "autolog",
    "tags",
    "tracing",
  ]);
  const unsupportedKey = Object.keys(config).find((key) => !supportedKeys.has(key));
  if (unsupportedKey) {
    throw new DbtError(`Databricks MLflow config does not support ${JSON.stringify(unsupportedKey)}`, { code: "INVALID_PYTHON_CONFIG", filePath });
  }
  const enabled = config.enabled;
  if (enabled !== undefined && typeof enabled !== "boolean") {
    throw new DbtError("Databricks MLflow enabled must be a boolean", { code: "INVALID_PYTHON_CONFIG", filePath });
  }
  if (enabled === false) return undefined;

  const experimentName = nonEmptyString(config.experiment_name ?? config.experimentName, "experiment_name", filePath);
  if (!experimentName) {
    throw new DbtError("Databricks MLflow config requires experiment_name", { code: "INVALID_PYTHON_CONFIG", filePath });
  }
  if ([...experimentName].length > 500) {
    throw new DbtError("Databricks MLflow experiment_name must be at most 500 characters", { code: "INVALID_PYTHON_CONFIG", filePath });
  }
  if (!experimentName.startsWith("/")) {
    throw new DbtError("Databricks MLflow experiment_name must be an absolute workspace path starting with /", { code: "INVALID_PYTHON_CONFIG", filePath });
  }
  const runName = nonEmptyString(config.run_name ?? config.runName, "run_name", filePath);
  if (runName && [...runName].length > MLFLOW_MAX_RUN_TAG_VALUE_CHARACTERS) {
    throw new DbtError(`Databricks MLflow run_name must be at most ${MLFLOW_MAX_RUN_TAG_VALUE_CHARACTERS} characters`, {
      code: "INVALID_PYTHON_CONFIG",
      filePath,
    });
  }
  const registryUri = nonEmptyString(config.registry_uri ?? config.registryUri, "registry_uri", filePath) ?? "databricks-uc";
  if (registryUri !== "databricks-uc" && registryUri !== "databricks") {
    throw new DbtError("Databricks MLflow registry_uri must be databricks-uc or databricks", { code: "INVALID_PYTHON_CONFIG", filePath });
  }
  const autolog = config.autolog ?? false;
  if (typeof autolog !== "boolean") {
    throw new DbtError("Databricks MLflow autolog must be a boolean", { code: "INVALID_PYTHON_CONFIG", filePath });
  }
  const tracing = parseDatabricksMlflowTracingConfig(config.tracing, filePath);

  const rawTags = config.tags ?? {};
  if (typeof rawTags !== "object" || rawTags === null || Array.isArray(rawTags)) {
    throw new DbtError("Databricks MLflow tags must be a mapping", { code: "INVALID_PYTHON_CONFIG", filePath });
  }
  const tags: Record<string, string> = {};
  for (const [key, tagValue] of Object.entries(rawTags)) {
    if (key === "mlflow.runName") {
      throw new DbtError("Databricks MLflow tag mlflow.runName is reserved; configure run_name instead", { code: "INVALID_PYTHON_CONFIG", filePath });
    }
    if (Buffer.byteLength(key, "utf8") > MLFLOW_MAX_TAG_KEY_BYTES) {
      throw new DbtError(`Databricks MLflow tag keys must be at most ${MLFLOW_MAX_TAG_KEY_BYTES} UTF-8 bytes`, { code: "INVALID_PYTHON_CONFIG", filePath });
    }
    if (!validMlflowTagKey(key) || key.startsWith("dbt.")) {
      throw new DbtError("Databricks MLflow tag keys must follow MLflow naming rules and cannot start with dbt.", { code: "INVALID_PYTHON_CONFIG", filePath });
    }
    if (typeof tagValue !== "string" && typeof tagValue !== "number" && typeof tagValue !== "boolean") {
      throw new DbtError("Databricks MLflow tag values must be strings, numbers, or booleans", { code: "INVALID_PYTHON_CONFIG", filePath });
    }
    const normalizedValue = String(tagValue);
    if ([...normalizedValue].length > MLFLOW_MAX_RUN_TAG_VALUE_CHARACTERS) {
      throw new DbtError(`Databricks MLflow tag values must be at most ${MLFLOW_MAX_RUN_TAG_VALUE_CHARACTERS} characters`, {
        code: "INVALID_PYTHON_CONFIG",
        filePath,
      });
    }
    tags[key] = normalizedValue;
  }

  return { experimentName, ...(runName ? { runName } : {}), registryUri, autolog, tags, ...(tracing ? { tracing } : {}) };
}
