import { randomUUID } from "node:crypto";
import { DbtError } from "../../core/errors.js";
import type { DbtProfile, PythonModelOptions, RelationParts } from "../../core/types.js";
import { googleCloudAccessToken, googleCloudNotebookIdentity } from "./google-auth.js";

type Mapping = Record<string, unknown>;

function mapping(value: unknown): Mapping {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Mapping) : {};
}

function stringValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

function camelCaseKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(camelCaseKeys);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase()), camelCaseKeys(entry)]),
  );
}

function relationIdentifier(relation: RelationParts, profile: DbtProfile): string {
  return [relation.database ?? profile.database, relation.schema ?? profile.schema, relation.identifier]
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .join(".");
}

function pythonCode(options: PythonModelOptions, profile: DbtProfile, bucket: string): string {
  const pythonString = (value: string): string => JSON.stringify(value);
  const config = JSON.stringify(options.config) ?? "{}";
  const refs = JSON.stringify(options.refs) ?? "{}";
  const sources = JSON.stringify(options.sources) ?? "{}";
  const database = options.relation.database ?? profile.database;
  const thisRelation = relationIdentifier(options.relation, profile);
  const outputRelation = relationIdentifier(options.outputRelation ?? options.relation, profile);
  return [
    "import importlib.util",
    "import json",
    "from pyspark.sql import SparkSession",
    "session = SparkSession.builder.getOrCreate()",
    `session.conf.set('temporaryGcsBucket', ${pythonString(bucket)})`,
    "session.conf.set('viewsEnabled', 'true')",
    `session.conf.set('materializationDataset', ${pythonString(options.relation.schema ?? profile.schema)})`,
    `config_dict = json.loads(${pythonString(config)})`,
    `refs = json.loads(${pythonString(refs)})`,
    `sources = json.loads(${pythonString(sources)})`,
    "def ref(*args, **kwargs):",
    "    key = '.'.join(str(arg) for arg in args)",
    "    version = kwargs.get('v') or kwargs.get('version')",
    "    if version is not None:",
    "        key += '.v' + str(version)",
    "    return session.read.format('bigquery').load(refs[key])",
    "def source(*args):",
    "    return session.read.format('bigquery').load(sources['.'.join(str(arg) for arg in args)])",
    "class config:",
    "    def __init__(self, *args, **kwargs):",
    "        pass",
    "    @staticmethod",
    "    def get(key, default=None):",
    "        return config_dict.get(key, default)",
    "    @staticmethod",
    "    def meta_get(key, default=None):",
    "        return config_dict.get('meta', {}).get(key, default)",
    "class this:",
    `    database = ${database ? pythonString(database) : "None"}`,
    `    schema = ${pythonString(options.relation.schema ?? profile.schema)}`,
    `    identifier = ${pythonString(options.relation.identifier)}`,
    `    def __repr__(self): return ${pythonString(thisRelation)}`,
    "class dbtObj:",
    "    def __init__(self):",
    "        self.ref = lambda *args, **kwargs: ref(*args, **kwargs)",
    "        self.source = lambda *args: source(*args)",
    "        self.config = config",
    "        self.this = this()",
    `        self.is_incremental = ${options.isIncremental ? "True" : "False"}`,
    options.code,
    "dbt = dbtObj()",
    "df = model(dbt, session)",
    "if hasattr(df, 'to_spark'):",
    "    df = df.to_spark()",
    "elif importlib.util.find_spec('pandas'):",
    "    import pandas",
    "    if isinstance(df, pandas.DataFrame):",
    "        df = session.createDataFrame(df)",
    "if df is None or not hasattr(df, 'write'):",
    "    raise TypeError('Python model must return a Spark or pandas DataFrame')",
    `df.write.format('bigquery').option('table', ${pythonString(outputRelation)}).mode('overwrite').save()`,
  ].join("\n");
}

async function googleApiRequest(profile: DbtProfile, url: string, method: "GET" | "POST" | "DELETE", body?: Record<string, unknown>): Promise<Mapping> {
  const token = await googleCloudAccessToken(profile);
  const quotaProject = stringValue(profile.target.quota_project);
  const response = await fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(quotaProject ? { "x-goog-user-project": quotaProject } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const responseText = await response.text();
  let result: Mapping = {};
  try {
    result = mapping(JSON.parse(responseText));
  } catch {
    result = {};
  }
  if (!response.ok) {
    const error = mapping(result.error);
    const message = stringValue(error.message) ?? responseText.slice(0, 1000);
    throw new DbtError(`Google API request failed with HTTP ${response.status}: ${message}`, { code: "BIGQUERY_PYTHON_SUBMISSION_FAILED" });
  }
  return result;
}

async function uploadObject(profile: DbtProfile, bucket: string, objectName: string, contents: string, contentType: string): Promise<void> {
  const token = await googleCloudAccessToken(profile);
  const quotaProject = stringValue(profile.target.quota_project);
  const query = new URLSearchParams({ uploadType: "media", name: objectName });
  const url = `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?${query.toString()}`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": contentType,
      ...(quotaProject ? { "x-goog-user-project": quotaProject } : {}),
    },
    body: contents,
  });
  if (!response.ok) {
    const message = (await response.text()).slice(0, 1000);
    throw new DbtError(`Could not upload a BigQuery Python model to gs://${bucket}/${objectName}: HTTP ${response.status}: ${message}`, {
      code: "BIGQUERY_PYTHON_SUBMISSION_FAILED",
    });
  }
}

async function uploadPythonCode(profile: DbtProfile, bucket: string, objectName: string, code: string): Promise<void> {
  await uploadObject(profile, bucket, objectName, code, "text/x-python; charset=utf-8");
}

function batchId(value: unknown): string {
  const configured = stringValue(value) ?? "dbt";
  const prefix =
    configured
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 18) || "dbt";
  return `${prefix}-${randomUUID().replaceAll("-", "").slice(0, 20)}`;
}

function bigFramesPythonCode(options: PythonModelOptions, profile: DbtProfile, project: string, location: string | undefined, packages: string[]): string {
  const pythonString = (value: string): string => JSON.stringify(value);
  const config = JSON.stringify(options.config) ?? "{}";
  const refs = JSON.stringify(options.refs) ?? "{}";
  const sources = JSON.stringify(options.sources) ?? "{}";
  const database = options.relation.database ?? profile.database;
  const thisRelation = relationIdentifier(options.relation, profile);
  const outputRelation = relationIdentifier(options.outputRelation ?? options.relation, profile);
  return [
    ...(packages.length > 0
      ? [
          "import subprocess",
          "import sys",
          `packages = ${JSON.stringify(packages)}`,
          "if packages:",
          "    subprocess.check_call([sys.executable, '-m', 'pip', 'install', *packages])",
        ]
      : []),
    "import importlib.util",
    "import json",
    "import os",
    `os.environ['GOOGLE_CLOUD_PROJECT'] = ${pythonString(project)}`,
    "import bigframes.pandas as bpd",
    ...(location ? [`bpd.options.bigquery.location = ${pythonString(location)}`, `bpd.options.bigquery.project = ${pythonString(project)}`] : []),
    "session = bpd.get_global_session()",
    `config_dict = json.loads(${pythonString(config)})`,
    `refs = json.loads(${pythonString(refs)})`,
    `sources = json.loads(${pythonString(sources)})`,
    "def ref(*args, **kwargs):",
    "    key = '.'.join(str(arg) for arg in args)",
    "    version = kwargs.get('v') or kwargs.get('version')",
    "    if version is not None:",
    "        key += '.v' + str(version)",
    "    return session.read_gbq(refs[key])",
    "def source(*args):",
    "    return session.read_gbq(sources['.'.join(str(arg) for arg in args)])",
    "class config:",
    "    def __init__(self, *args, **kwargs):",
    "        pass",
    "    @staticmethod",
    "    def get(key, default=None):",
    "        return config_dict.get(key, default)",
    "    @staticmethod",
    "    def meta_get(key, default=None):",
    "        return config_dict.get('meta', {}).get(key, default)",
    "class this:",
    `    database = ${database ? pythonString(database) : "None"}`,
    `    schema = ${pythonString(options.relation.schema ?? profile.schema)}`,
    `    identifier = ${pythonString(options.relation.identifier)}`,
    `    def __repr__(self): return ${pythonString(thisRelation)}`,
    "class dbtObj:",
    "    def __init__(self):",
    "        self.ref = lambda *args, **kwargs: ref(*args, **kwargs)",
    "        self.source = lambda *args: source(*args)",
    "        self.config = config",
    "        self.this = this()",
    `        self.is_incremental = ${options.isIncremental ? "True" : "False"}`,
    options.code,
    "dbt = dbtObj()",
    "df = model(dbt, session)",
    "if df is None:",
    "    raise TypeError('Python model must return a BigQuery DataFrame or pandas DataFrame')",
    "if importlib.util.find_spec('pandas'):",
    "    import pandas",
    "    if isinstance(df, pandas.DataFrame):",
    "        df = bpd.read_pandas(df)",
    "if not isinstance(df, bpd.DataFrame):",
    "    raise TypeError('Python model must return a BigQuery DataFrame or pandas DataFrame')",
    `df.to_gbq(${pythonString(outputRelation)}, if_exists='replace')`,
  ].join("\n");
}

function bigFramesNotebook(code: string): string {
  return JSON.stringify({
    cells: [{ cell_type: "code", execution_count: null, metadata: {}, outputs: [], source: code }],
    metadata: {
      kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
      language_info: { name: "python" },
    },
    nbformat: 4,
    nbformat_minor: 5,
  });
}

function notebookRuntimeTemplateId(value: unknown): string | undefined {
  const configured = stringValue(value);
  if (!configured) return undefined;
  const match = configured.match(/notebookRuntimeTemplates\/([^/]+)\/?$/);
  return match?.[1] ?? configured;
}

function notebookResourceId(resourceName: unknown, resource: string): string | undefined {
  const name = stringValue(resourceName);
  return name?.match(new RegExp(`${resource}\\/([^/]+)$`))?.[1];
}

async function waitForAiplatformOperation(profile: DbtProfile, endpoint: string, operationName: string, timeoutMs: number): Promise<Mapping> {
  const deadline = Date.now() + timeoutMs;
  const operationUrl = `${endpoint}/${operationName.replace(/^\/+/, "")}`;
  while (true) {
    const operation = await googleApiRequest(profile, operationUrl, "GET");
    if (operation.done === true) {
      const operationError = mapping(operation.error);
      if (Object.keys(operationError).length > 0) {
        throw new DbtError(`Google AI Platform operation failed: ${stringValue(operationError.message) ?? JSON.stringify(operationError)}`, {
          code: "BIGQUERY_PYTHON_SUBMISSION_FAILED",
        });
      }
      return mapping(operation.response);
    }
    if (Date.now() >= deadline)
      throw new DbtError(`Google AI Platform operation ${operationName} did not finish before its timeout`, { code: "BIGQUERY_PYTHON_TIMEOUT" });
    await new Promise<void>((resolve) => setTimeout(resolve, 3000));
  }
}

async function getOrCreateNotebookRuntimeTemplate(
  profile: DbtProfile,
  endpoint: string,
  parent: string,
  project: string,
  region: string,
  configuredId: unknown,
): Promise<string> {
  const configured = notebookRuntimeTemplateId(configuredId);
  if (configured) return configured;

  const listQuery = new URLSearchParams({ filter: "notebookRuntimeType = ONE_CLICK", pageSize: "100" });
  const templates = await googleApiRequest(profile, `${endpoint}/${parent}/notebookRuntimeTemplates?${listQuery.toString()}`, "GET");
  const existing = Array.isArray(templates.notebookRuntimeTemplates) ? (templates.notebookRuntimeTemplates as unknown[]) : [];
  const existingId = notebookResourceId(mapping(existing[0]).name, "notebookRuntimeTemplates");
  if (existingId) return existingId;

  const network = `projects/${project}/global/networks/default`;
  const subnetwork = `projects/${project}/regions/${region}/subnetworks/default`;
  const operation = await googleApiRequest(profile, `${endpoint}/${parent}/notebookRuntimeTemplates`, "POST", {
    notebookRuntimeTemplate: {
      displayName: "default-one-click-notebook",
      notebookRuntimeType: "ONE_CLICK",
      machineSpec: { machineType: "e2-standard-4" },
      networkSpec: { enableInternetAccess: false, network, subnetwork },
    },
  });
  const operationName = stringValue(operation.name);
  if (!operationName)
    throw new DbtError("Google AI Platform did not return the runtime-template creation operation", { code: "BIGQUERY_PYTHON_SUBMISSION_FAILED" });
  const createdTemplate = await waitForAiplatformOperation(profile, endpoint, operationName, 15 * 60_000);
  const createdId = notebookResourceId(createdTemplate.name, "notebookRuntimeTemplates");
  if (createdId) return createdId;
  throw new DbtError("Google AI Platform created a runtime template without returning its resource name", { code: "BIGQUERY_PYTHON_SUBMISSION_FAILED" });
}

export async function executeBigQueryBigFramesPythonModel(options: { model: PythonModelOptions; profile: DbtProfile }): Promise<void> {
  const { model, profile } = options;
  const target = profile.target;
  const bucketValue = stringValue(model.config.gcs_bucket ?? target.gcs_bucket);
  const bucket = bucketValue?.replace(/^gs:\/\//, "").replace(/\/+$/, "");
  const region = stringValue(model.config.compute_region ?? target.compute_region);
  const project = stringValue(target.project ?? target.project_id ?? target.database) ?? profile.database;
  const location = stringValue(model.config.location ?? target.location);
  if (!bucket || bucket.includes("/"))
    throw new DbtError("BigQuery BigFrames models require gcs_bucket to be a Cloud Storage bucket name without an object path", { code: "INVALID_PROFILE" });
  if (!region) throw new DbtError("BigQuery BigFrames models require compute_region in the model config or profile target", { code: "INVALID_PROFILE" });
  if (!project) throw new DbtError("BigQuery BigFrames models require a project in the profile target", { code: "INVALID_PROFILE" });

  const packagesValue = model.config.packages;
  if (packagesValue !== undefined && (!Array.isArray(packagesValue) || packagesValue.some((value) => typeof value !== "string"))) {
    throw new DbtError("BigQuery BigFrames packages must be a list of package names", { code: "INVALID_PYTHON_CONFIG" });
  }
  const packages = (packagesValue ?? []) as string[];
  const timeoutValue = model.config.timeout ?? target.job_execution_timeout_seconds ?? 3600;
  if (typeof timeoutValue !== "number" || !Number.isInteger(timeoutValue) || timeoutValue < 0) {
    throw new DbtError("BigQuery Python model timeout must be a non-negative integer number of seconds", { code: "INVALID_PYTHON_CONFIG" });
  }
  const timeoutSeconds = timeoutValue || 3600;
  const jobId = batchId(model.relation.identifier);
  const notebookName = `${model.relation.schema ?? profile.schema}/${model.relation.identifier}-${randomUUID()}.ipynb`.replace(/[^A-Za-z0-9_./-]/g, "_");
  const objectName = `dbt-typescript/python-models/${notebookName}`;
  const sourceUri = `gs://${bucket}/${objectName}`;
  const outputUri = `gs://${bucket}/dbt-typescript/python-models/logs`;
  const apiEndpoint = `https://${region}-aiplatform.googleapis.com/v1`;
  const parent = `projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(region)}`;
  const jobName = `${parent}/notebookExecutionJobs/${encodeURIComponent(jobId)}`;
  const templateId = await getOrCreateNotebookRuntimeTemplate(
    profile,
    apiEndpoint,
    parent,
    project,
    region,
    model.config.notebook_template_id ?? target.notebook_template_id,
  );
  const identity = await googleCloudNotebookIdentity(profile);
  const notebook = bigFramesNotebook(bigFramesPythonCode(model, profile, project, location, packages));
  await uploadObject(profile, bucket, objectName, notebook, "application/x-ipynb+json");

  const createQuery = new URLSearchParams({ notebookExecutionJobId: jobId });
  const createResponse = await googleApiRequest(profile, `${apiEndpoint}/${parent}/notebookExecutionJobs?${createQuery.toString()}`, "POST", {
    displayName: jobId,
    executionTimeout: `${timeoutSeconds}s`,
    notebookRuntimeTemplateResourceName: `${parent}/notebookRuntimeTemplates/${encodeURIComponent(templateId)}`,
    gcsNotebookSource: { uri: sourceUri },
    gcsOutputUri: outputUri,
    labels: { "aiplatform.googleapis.com/notebook_runtime_out_of_org_warning": "ack" },
    ...identity,
  });
  const operationName = stringValue(createResponse.name);
  if (!operationName) throw new DbtError("Google AI Platform did not return the notebook-execution operation", { code: "BIGQUERY_PYTHON_SUBMISSION_FAILED" });
  await waitForAiplatformOperation(profile, apiEndpoint, operationName, timeoutSeconds * 1000 + 60_000);

  const deadline = Date.now() + timeoutSeconds * 1000;
  const terminalStates = new Set(["JOB_STATE_SUCCEEDED", "JOB_STATE_PARTIALLY_SUCCEEDED", "JOB_STATE_FAILED", "JOB_STATE_CANCELLED", "JOB_STATE_EXPIRED"]);
  while (true) {
    const job = await googleApiRequest(profile, `${apiEndpoint}/${jobName}`, "GET");
    const state = stringValue(job.jobState);
    if (state && terminalStates.has(state)) {
      if (state === "JOB_STATE_SUCCEEDED") return;
      const status = mapping(job.status);
      const message = stringValue(status.message) ?? stringValue(status.details) ?? state;
      throw new DbtError(`BigQuery BigFrames Python model failed in notebook job ${jobId}: ${message}`, { code: "BIGQUERY_PYTHON_MODEL_FAILED" });
    }
    if (Date.now() >= deadline) {
      throw new DbtError(`BigQuery BigFrames Python model exceeded its ${timeoutSeconds} second timeout in notebook job ${jobId}`, {
        code: "BIGQUERY_PYTHON_TIMEOUT",
      });
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 15_000));
  }
}

export async function executeBigQueryDataprocPythonModel(options: { model: PythonModelOptions; profile: DbtProfile }): Promise<void> {
  const { model, profile } = options;
  const target = profile.target;
  const submissionMethod =
    stringValue(model.config.submission_method ?? target.python_submission_method ?? target.submission_method) ??
    (stringValue(model.config.dataproc_cluster_name ?? target.dataproc_cluster_name) ? "cluster" : "serverless");
  if (submissionMethod !== "serverless" && submissionMethod !== "cluster") {
    throw new DbtError(`BigQuery Python submission method ${JSON.stringify(submissionMethod)} is not implemented`, {
      code: "UNSUPPORTED_PYTHON_SUBMISSION_METHOD",
    });
  }
  const isServerless = submissionMethod === "serverless";
  const clusterName = stringValue(model.config.dataproc_cluster_name ?? target.dataproc_cluster_name);
  if (!isServerless && !clusterName) {
    throw new DbtError("BigQuery Python models using submission_method 'cluster' require dataproc_cluster_name in the model config or profile target", {
      code: "INVALID_PROFILE",
    });
  }

  const bucketValue = stringValue(model.config.gcs_bucket ?? target.gcs_bucket);
  const bucket = bucketValue?.replace(/^gs:\/\//, "").replace(/\/+$/, "");
  const region = stringValue(model.config.dataproc_region ?? target.dataproc_region);
  const project = stringValue(target.project ?? target.project_id ?? target.database) ?? profile.database;
  if (!bucket || bucket.includes("/"))
    throw new DbtError("BigQuery Python models require gcs_bucket to be a Cloud Storage bucket name without an object path", { code: "INVALID_PROFILE" });
  if (!region) throw new DbtError("BigQuery Python models require dataproc_region in the model config or profile target", { code: "INVALID_PROFILE" });
  if (!project) throw new DbtError("BigQuery Python models require a project in the profile target", { code: "INVALID_PROFILE" });

  const timeoutValue = model.config.timeout ?? target.job_execution_timeout_seconds ?? 0;
  if (typeof timeoutValue !== "number" || !Number.isInteger(timeoutValue) || timeoutValue < 0) {
    throw new DbtError("BigQuery Python model timeout must be a non-negative integer number of seconds", { code: "INVALID_PYTHON_CONFIG" });
  }
  const configValue = isServerless ? (model.config.dataproc_batch ?? target.dataproc_batch) : undefined;
  if (configValue !== undefined && (typeof configValue !== "object" || configValue === null || Array.isArray(configValue))) {
    throw new DbtError("BigQuery dataproc_batch must be a mapping", { code: "INVALID_PYTHON_CONFIG" });
  }
  const batchConfig = mapping(camelCaseKeys(configValue));
  const configuredBatchId = batchConfig.batchId;
  const workloadId = batchId(isServerless ? configuredBatchId : undefined);
  const { batchId: _configuredBatchId, ...batchFields } = batchConfig;
  const code = pythonCode(model, profile, bucket);
  const objectName = `dbt-typescript/python-models/${model.relation.identifier.replace(/[^A-Za-z0-9_-]/g, "_")}-${randomUUID()}.py`;
  const sourceUri = `gs://${bucket}/${objectName}`;
  const workloadCollectionUrl = isServerless
    ? `https://dataproc.googleapis.com/v1/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(region)}/batches`
    : `https://dataproc.googleapis.com/v1/projects/${encodeURIComponent(project)}/regions/${encodeURIComponent(region)}/jobs`;
  const workloadUrl = `${workloadCollectionUrl}/${encodeURIComponent(workloadId)}`;
  let objectUploaded = false;
  let workloadCreated = false;
  let workloadTerminal = false;
  let operationName: string | undefined;
  const stateFor = (resource: Mapping): string | undefined => stringValue(isServerless ? resource.state : mapping(resource.status).state);
  const isTerminal = (state: string | undefined): boolean =>
    isServerless ? state === "SUCCEEDED" || state === "FAILED" || state === "CANCELLED" : state === "DONE" || state === "ERROR" || state === "CANCELLED";
  try {
    await uploadPythonCode(profile, bucket, objectName, code);
    objectUploaded = true;
    if (isServerless) {
      const operation = await googleApiRequest(
        profile,
        `${workloadCollectionUrl}?${new URLSearchParams({ batchId: workloadId, requestId: randomUUID() })}`,
        "POST",
        {
          ...batchFields,
          pysparkBatch: { mainPythonFileUri: sourceUri },
        },
      );
      workloadCreated = true;
      operationName = stringValue(operation.name);
    } else {
      await googleApiRequest(profile, `${workloadCollectionUrl}:submit`, "POST", {
        job: {
          reference: { jobId: workloadId },
          placement: { clusterName },
          pysparkJob: { mainPythonFileUri: sourceUri },
        },
        requestId: randomUUID(),
      });
      workloadCreated = true;
    }
    const deadline = timeoutValue === 0 ? Number.POSITIVE_INFINITY : Date.now() + timeoutValue * 1000;
    while (true) {
      const resource = await googleApiRequest(profile, workloadUrl, "GET");
      const state = stateFor(resource);
      if (state === "SUCCEEDED" || state === "DONE") {
        workloadTerminal = true;
        return;
      }
      if (state === "FAILED" || state === "ERROR" || state === "CANCELLED") {
        workloadTerminal = true;
        const details = isServerless ? stringValue(resource.stateMessage) : stringValue(mapping(resource.status).details);
        const workloadLabel = isServerless ? `batch ${workloadId}` : `cluster job ${workloadId}`;
        throw new DbtError(`BigQuery Python model failed in Dataproc ${workloadLabel}: ${details ?? state}`, { code: "BIGQUERY_PYTHON_MODEL_FAILED" });
      }
      if (Date.now() >= deadline) {
        const workloadLabel = isServerless ? `batch ${workloadId}` : `cluster job ${workloadId}`;
        throw new DbtError(`BigQuery Python model exceeded its ${timeoutValue} second timeout in Dataproc ${workloadLabel}`, {
          code: "BIGQUERY_PYTHON_TIMEOUT",
        });
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 2000));
    }
  } finally {
    if (workloadCreated) {
      if (!workloadTerminal) {
        const current: Mapping = await googleApiRequest(profile, workloadUrl, "GET").catch((): Mapping => ({}));
        workloadTerminal = isTerminal(stateFor(current));
      }
      if (!workloadTerminal && ((isServerless && operationName) || !isServerless)) {
        const cancelUrl = isServerless ? `https://dataproc.googleapis.com/v1/${operationName}:cancel` : `${workloadUrl}:cancel`;
        await googleApiRequest(profile, cancelUrl, "POST").catch(() => undefined);
        const cancelDeadline = Date.now() + 60_000;
        while (!workloadTerminal && Date.now() < cancelDeadline) {
          const current: Mapping = await googleApiRequest(profile, workloadUrl, "GET").catch((): Mapping => ({}));
          workloadTerminal = isTerminal(stateFor(current));
          if (!workloadTerminal) await new Promise<void>((resolve) => setTimeout(resolve, 2000));
        }
      }
      if (isServerless && workloadTerminal) await googleApiRequest(profile, workloadUrl, "DELETE").catch(() => undefined);
    }
    if (objectUploaded && (!workloadCreated || workloadTerminal)) {
      const objectUrl = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(objectName)}`;
      await googleApiRequest(profile, objectUrl, "DELETE").catch(() => undefined);
    }
  }
}
