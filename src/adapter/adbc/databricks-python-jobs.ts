import { randomUUID } from "node:crypto";
import { DbtError } from "../../core/errors.js";
import type { DbtProfile, PythonModelOptions } from "../../core/types.js";

type Mapping = Record<string, unknown>;
export type DatabricksHttpMethod = "GET" | "POST" | "PUT" | "PATCH";
export type DatabricksRequest = (method: DatabricksHttpMethod, endpoint: string, body?: Mapping) => Promise<Mapping>;

export function shouldUseDatabricksJobsApi(submissionMethod: string, createNotebook: boolean, hasNotebookScopedPackages: boolean): boolean {
  return submissionMethod !== "all_purpose_cluster" || createNotebook || hasNotebookScopedPackages;
}

const JOB_PERMISSIONS = new Set(["CAN_VIEW", "CAN_MANAGE_RUN", "CAN_MANAGE"]);
const NOTEBOOK_PERMISSIONS = new Set(["CAN_READ", "CAN_RUN", "CAN_EDIT", "CAN_MANAGE"]);
const WORKFLOW_ONLY_KEYS = new Set([
  "name",
  "grants",
  "existing_job_id",
  "existingJobId",
  "post_hook_tasks",
  "postHookTasks",
  "additional_task_settings",
  "additionalTaskSettings",
  "existing_cluster_id",
  "existingClusterId",
]);

function mapping(value: unknown): Mapping {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Mapping) : {};
}

function stringValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

function configValue(config: Mapping, snakeCase: string, camelCase?: string): unknown {
  return config[snakeCase] ?? (camelCase ? config[camelCase] : undefined);
}

function requiredObject(value: unknown, label: string, filePath: string): Mapping {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new DbtError(`${label} must be a mapping`, { code: "INVALID_PYTHON_CONFIG", filePath });
  }
  return value as Mapping;
}

function stringList(value: unknown, label: string, filePath: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new DbtError(`${label} must be a list of strings`, { code: "INVALID_PYTHON_CONFIG", filePath });
  }
  return value as string[];
}

function objectList(value: unknown, label: string, filePath: string): Mapping[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "object" || entry === null || Array.isArray(entry))) {
    throw new DbtError(`${label} must be a list of mappings`, { code: "INVALID_PYTHON_CONFIG", filePath });
  }
  return value as Mapping[];
}

function permissions(
  directValue: unknown,
  grantsValue: unknown,
  grantLevels: Readonly<Record<string, string>>,
  allowed: ReadonlySet<string>,
  label: string,
  filePath: string,
): Mapping[] {
  const direct = objectList(directValue, label, filePath);
  const normalized = direct.map((entry) => {
    const permission = stringValue(entry.permission_level);
    if (!permission || !allowed.has(permission)) {
      throw new DbtError(`${label} entries require a supported permission_level`, { code: "INVALID_PYTHON_CONFIG", filePath });
    }
    return { ...entry, permission_level: permission };
  });
  const grants = requiredObject(grantsValue ?? {}, "python_job_config.grants", filePath);
  for (const [grantName, permission] of Object.entries(grantLevels)) {
    const principals = objectList(grants[grantName], `python_job_config.grants.${grantName}`, filePath);
    for (const principal of principals) normalized.push({ ...principal, permission_level: permission });
  }
  const unique = new Map<string, Mapping>();
  for (const entry of normalized) {
    const permission = stringValue(entry.permission_level);
    if (!permission || !allowed.has(permission)) {
      throw new DbtError(`${label} contains an unsupported permission_level`, { code: "INVALID_PYTHON_CONFIG", filePath });
    }
    unique.set(JSON.stringify(entry), entry);
  }
  return [...unique.values()];
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function prepareDatabricksPythonCode(code: string, config: Mapping, filePath: string): string {
  const packages = stringList(configValue(config, "packages"), "Python model packages", filePath);
  const notebookScoped = configValue(config, "notebook_scoped_libraries", "notebookScopedLibraries") === true;
  if (!notebookScoped || packages.length === 0) return code;
  const indexUrl = stringValue(configValue(config, "index_url", "indexUrl"));
  const indexArgument = indexUrl ? ` --index-url ${shellQuote(indexUrl)}` : "";
  const install = `%pip install${indexArgument} -q ${packages.map(shellQuote).join(" ")}`;
  return [install, "# COMMAND ----------", "dbutils.library.restartPython()", "# COMMAND ----------", code].join("\n\n");
}

function jobLibraries(config: Mapping, filePath: string): Mapping[] {
  const packages = stringList(configValue(config, "packages"), "Python model packages", filePath);
  const indexUrl = stringValue(configValue(config, "index_url", "indexUrl"));
  const notebookScoped = configValue(config, "notebook_scoped_libraries", "notebookScopedLibraries") === true;
  const libraries: Mapping[] = notebookScoped
    ? []
    : packages.map((packageName) => ({ pypi: { package: packageName, ...(indexUrl ? { repo: indexUrl } : {}) } }));
  libraries.push(...objectList(configValue(config, "additional_libs", "additionalLibs"), "additional_libs", filePath));
  return libraries;
}

function extraJobSettings(config: Mapping): Mapping {
  const pythonJobConfig = mapping(configValue(config, "python_job_config", "pythonJobConfig"));
  return Object.fromEntries(Object.entries(pythonJobConfig).filter(([key]) => !WORKFLOW_ONLY_KEYS.has(key)));
}

function environmentSettings(modelConfig: Mapping, pythonJobConfig: Mapping, filePath: string): { task: Mapping; settings: Mapping } {
  const environmentKey = stringValue(configValue(modelConfig, "environment_key", "environmentKey"));
  if (!environmentKey) return { task: {}, settings: {} };
  const configuredEnvironments = configValue(pythonJobConfig, "environments");
  if (configuredEnvironments !== undefined) {
    const environments = objectList(configuredEnvironments, "python_job_config.environments", filePath);
    if (!environments.some((environment) => stringValue(environment.environment_key ?? environment.environmentKey) === environmentKey)) {
      throw new DbtError(`python_job_config.environments must include environment_key ${JSON.stringify(environmentKey)}`, {
        code: "INVALID_PYTHON_CONFIG",
        filePath,
      });
    }
    return { task: { environment_key: environmentKey }, settings: { environments } };
  }
  const dependencies = stringList(configValue(modelConfig, "environment_dependencies", "environmentDependencies"), "environment_dependencies", filePath);
  return {
    task: { environment_key: environmentKey },
    settings: dependencies.length > 0 ? { environments: [{ environment_key: environmentKey, spec: { environment_version: "4", dependencies } }] } : {},
  };
}

function relationPathPart(value: string): string {
  const part = value.trim().replace(/[\\/]/g, "_");
  return part || "default";
}

async function notebookPath(options: { model: PythonModelOptions; request: DatabricksRequest; workflow: boolean }): Promise<{ path: string; parent: string }> {
  const { model, request, workflow } = options;
  const filePath = model.relation.identifier;
  const modelConfig = model.config;
  const catalog = relationPathPart(model.relation.database ?? "hive_metastore");
  const schema = relationPathPart(model.relation.schema ?? "default");
  let parent: string;
  if (configValue(modelConfig, "user_folder_for_python", "userFolderForPython") === true) {
    const currentUser = await request("GET", "/api/2.0/preview/scim/v2/Me");
    const username = stringValue(currentUser.userName ?? currentUser.user_name);
    if (!username)
      throw new DbtError("Databricks did not return the current user name for the Python model folder", {
        code: "DATABRICKS_PYTHON_SUBMISSION_FAILED",
        filePath,
      });
    parent = `/Users/${username}/dbt_python_models/${catalog}/${schema}`;
  } else {
    parent = `/Shared/dbt_python_models/${schema}`;
  }
  const identifier = relationPathPart(model.relation.identifier);
  const filename = workflow ? identifier : `${identifier}_${randomUUID()}`;
  return { path: `${parent}/${filename}`, parent };
}

async function uploadNotebook(path: string, parent: string, code: string, request: DatabricksRequest): Promise<void> {
  await request("POST", "/api/2.0/workspace/mkdirs", { path: parent });
  await request("POST", "/api/2.0/workspace/import", {
    path,
    format: "SOURCE",
    language: "PYTHON",
    content: Buffer.from(code, "utf8").toString("base64"),
    overwrite: true,
  });
}

async function setNotebookPermissions(path: string, acl: Mapping[], request: DatabricksRequest): Promise<void> {
  if (acl.length === 0) return;
  const status = await request("GET", `/api/2.0/workspace/get-status?${new URLSearchParams({ path }).toString()}`);
  const objectId = stringValue(status.object_id ?? status.objectId);
  if (!objectId) throw new DbtError(`Databricks did not return a workspace object ID for notebook ${path}`, { code: "DATABRICKS_PYTHON_SUBMISSION_FAILED" });
  await request("PUT", `/api/2.0/permissions/notebooks/${encodeURIComponent(objectId)}`, { access_control_list: acl });
}

function jobIdNumber(value: unknown): number {
  const jobId = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(jobId) || jobId <= 0) throw new DbtError("Databricks job ID must be a positive integer", { code: "INVALID_PYTHON_CONFIG" });
  return jobId;
}

async function workflowJobId(name: string, existingJobId: unknown, settings: Mapping, request: DatabricksRequest): Promise<number> {
  if (existingJobId !== undefined && existingJobId !== null && existingJobId !== "") {
    const jobId = jobIdNumber(existingJobId);
    await request("POST", "/api/2.2/jobs/reset", { job_id: jobId, new_settings: settings });
    return jobId;
  }

  let pageToken: string | undefined;
  const matchingIds = new Set<number>();
  do {
    const query = new URLSearchParams({ name, limit: "100" });
    if (pageToken) query.set("page_token", pageToken);
    const response = await request("GET", `/api/2.2/jobs/list?${query.toString()}`);
    const jobs = Array.isArray(response.jobs) ? response.jobs : [];
    for (const jobValue of jobs) {
      const job = mapping(jobValue);
      const jobSettings = mapping(job.settings);
      if ((stringValue(jobSettings.name) ?? "").toLowerCase() === name.toLowerCase()) {
        const id = jobIdNumber(job.job_id);
        matchingIds.add(id);
      }
    }
    pageToken = stringValue(response.next_page_token);
  } while (pageToken);

  if (matchingIds.size > 1) {
    throw new DbtError(`Multiple Databricks jobs are named ${JSON.stringify(name)}; set python_job_config.existing_job_id to choose one`, {
      code: "DATABRICKS_PYTHON_JOB_AMBIGUOUS",
    });
  }
  const existing = matchingIds.values().next().value as number | undefined;
  if (existing !== undefined) {
    await request("POST", "/api/2.2/jobs/reset", { job_id: existing, new_settings: settings });
    return existing;
  }
  const created = await request("POST", "/api/2.2/jobs/create", settings);
  return jobIdNumber(created.job_id);
}

async function waitForRun(runId: number, timeoutSeconds: number, request: DatabricksRequest): Promise<void> {
  const startedAt = Date.now();
  const terminalStates = new Set(["TERMINATED", "SKIPPED", "INTERNAL_ERROR"]);
  while (true) {
    if (timeoutSeconds > 0 && Date.now() - startedAt >= timeoutSeconds * 1000) {
      await request("POST", "/api/2.2/jobs/runs/cancel", { run_id: runId }).catch(() => ({}));
      throw new DbtError(`Databricks Python model exceeded its ${timeoutSeconds} second timeout`, { code: "DATABRICKS_PYTHON_TIMEOUT" });
    }
    const run = await request("GET", `/api/2.2/jobs/runs/get?${new URLSearchParams({ run_id: String(runId) }).toString()}`);
    const status = mapping(run.status);
    const legacyState = mapping(run.state);
    const termination = mapping(status.termination_details ?? status.terminationDetails);
    const lifecycle = stringValue(status.state ?? legacyState.life_cycle_state);
    const result = stringValue(termination.code ?? legacyState.result_state ?? status.result_state);
    if (lifecycle && terminalStates.has(lifecycle)) {
      const succeeded = lifecycle === "TERMINATED" && (result === undefined || result === "SUCCESS" || result === "SUCCESS_WITH_FAILURES");
      if (succeeded) return;
      const detail = stringValue(termination.message ?? status.state_message ?? run.state_message ?? legacyState.state_message);
      const state = result ?? lifecycle;
      throw new DbtError(`Databricks Python model run ${runId} ended in ${state}${detail ? `: ${detail}` : ""}`, { code: "DATABRICKS_PYTHON_MODEL_FAILED" });
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 1000));
  }
}

async function runNow(jobId: number, timeoutSeconds: number, request: DatabricksRequest): Promise<void> {
  const response = await request("POST", "/api/2.2/jobs/run-now", { job_id: jobId, queue: { enabled: true } });
  const runId = jobIdNumber(response.run_id);
  await waitForRun(runId, timeoutSeconds, request);
}

async function runOnce(runSettings: Mapping, jobAcl: Mapping[], timeoutSeconds: number, request: DatabricksRequest): Promise<void> {
  if (jobAcl.length > 0) runSettings.access_control_list = jobAcl;
  const response = await request("POST", "/api/2.2/jobs/runs/submit", runSettings);
  const runId = jobIdNumber(response.run_id);
  if (jobAcl.length > 0) {
    const run = await request("GET", `/api/2.2/jobs/runs/get?${new URLSearchParams({ run_id: String(runId) }).toString()}`);
    const jobId = jobIdNumber(run.job_id);
    await request("PATCH", `/api/2.0/permissions/jobs/${jobId}`, { access_control_list: jobAcl });
  }
  await waitForRun(runId, timeoutSeconds, request);
}

function timeoutSeconds(modelConfig: Mapping, profile: DbtProfile, filePath: string): number {
  const value = configValue(modelConfig, "timeout") ?? profile.target.job_execution_timeout_seconds ?? 0;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new DbtError("Databricks Python model timeout must be a non-negative integer number of seconds", { code: "INVALID_PYTHON_CONFIG", filePath });
  }
  return value;
}

export async function executeDatabricksPythonJob(options: {
  model: PythonModelOptions;
  profile: DbtProfile;
  submissionMethod: "all_purpose_cluster" | "job_cluster" | "serverless_cluster" | "workflow_job";
  code: string;
  request: DatabricksRequest;
}): Promise<void> {
  const { model, profile, submissionMethod, request } = options;
  const modelConfig = model.config;
  const filePath = model.relation.identifier;
  const pythonJobConfig = requiredObject(configValue(modelConfig, "python_job_config", "pythonJobConfig") ?? {}, "python_job_config", filePath);
  const jobAcl = permissions(
    configValue(modelConfig, "access_control_list", "accessControlList"),
    configValue(pythonJobConfig, "grants"),
    { view: "CAN_VIEW", run: "CAN_MANAGE_RUN", manage: "CAN_MANAGE" },
    JOB_PERMISSIONS,
    "access_control_list",
    filePath,
  );
  const notebookAcl = permissions(
    configValue(modelConfig, "notebook_access_control_list", "notebookAccessControlList"),
    configValue(pythonJobConfig, "grants"),
    { view: "CAN_READ", run: "CAN_RUN", manage: "CAN_MANAGE" },
    NOTEBOOK_PERMISSIONS,
    "notebook_access_control_list",
    filePath,
  );
  const timeout = timeoutSeconds(modelConfig, profile, filePath);
  const notebook = await notebookPath({ model, request, workflow: submissionMethod === "workflow_job" });
  const code = prepareDatabricksPythonCode(options.code, modelConfig, filePath);
  await uploadNotebook(notebook.path, notebook.parent, code, request);
  await setNotebookPermissions(notebook.path, notebookAcl, request);

  const libraries = jobLibraries(modelConfig, filePath);
  const environment = environmentSettings(modelConfig, pythonJobConfig, filePath);
  const task: Mapping = {
    task_key: "inner_notebook",
    notebook_task: { notebook_path: notebook.path, source: "WORKSPACE" },
    ...(libraries.length > 0 ? { libraries } : {}),
    ...environment.task,
  };
  const extraSettings = extraJobSettings(modelConfig);

  if (submissionMethod === "workflow_job") {
    const clusterConfigValue = configValue(modelConfig, "job_cluster_config", "jobClusterConfig");
    const clusterConfig = clusterConfigValue === undefined ? {} : requiredObject(clusterConfigValue, "job_cluster_config", filePath);
    const explicitCluster =
      stringValue(configValue(pythonJobConfig, "existing_cluster_id", "existingClusterId")) ?? stringValue(configValue(modelConfig, "cluster_id", "clusterId"));
    const taskSettings = {
      ...(Object.keys(clusterConfig).length > 0 ? { new_cluster: clusterConfig } : explicitCluster ? { existing_cluster_id: explicitCluster } : {}),
      ...environment.task,
      ...mapping(configValue(pythonJobConfig, "additional_task_settings", "additionalTaskSettings")),
    };
    Object.assign(task, taskSettings);
    const name =
      stringValue(configValue(pythonJobConfig, "name")) ??
      `dbt__${relationPathPart(model.relation.database ?? "hive_metastore")}-${relationPathPart(model.relation.schema ?? "default")}-${relationPathPart(model.relation.identifier)}`;
    const postHookTasks = objectList(configValue(pythonJobConfig, "post_hook_tasks", "postHookTasks"), "python_job_config.post_hook_tasks", filePath);
    const settings: Mapping = {
      ...extraSettings,
      ...environment.settings,
      name,
      tasks: [task, ...postHookTasks],
    };
    const existingJobId = configValue(pythonJobConfig, "existing_job_id", "existingJobId");
    const jobId = await workflowJobId(name, existingJobId, settings, request);
    if (jobAcl.length > 0) await request("PATCH", `/api/2.0/permissions/jobs/${jobId}`, { access_control_list: jobAcl });
    await runNow(jobId, timeout, request);
    return;
  }

  if (submissionMethod === "job_cluster") {
    const clusterConfig = requiredObject(configValue(modelConfig, "job_cluster_config", "jobClusterConfig"), "job_cluster_config", filePath);
    if (Object.keys(clusterConfig).length === 0) {
      throw new DbtError("job_cluster submission requires job_cluster_config", { code: "INVALID_PYTHON_CONFIG", filePath });
    }
    task.new_cluster = clusterConfig;
  } else if (submissionMethod === "all_purpose_cluster") {
    const httpPath = stringValue(configValue(modelConfig, "http_path", "httpPath")) ?? stringValue(profile.target.http_path);
    const clusterFromHttpPath = httpPath?.match(/\/sql\/protocolv1\/o\/[^/]+\/([^/?]+)/)?.[1];
    const clusterId =
      stringValue(configValue(modelConfig, "cluster_id", "clusterId")) ??
      stringValue(profile.target.cluster_id ?? profile.target.cluster) ??
      clusterFromHttpPath;
    if (!clusterId)
      throw new DbtError("Databricks Python models using notebook submission require cluster_id or an all-purpose cluster http_path", {
        code: "INVALID_PROFILE",
        filePath,
      });
    task.existing_cluster_id = clusterId;
  }

  const runName =
    `${relationPathPart(model.relation.database ?? "hive_metastore")}-${relationPathPart(model.relation.schema ?? "default")}-${relationPathPart(model.relation.identifier)}-${randomUUID()}`.slice(
      0,
      100,
    );
  await runOnce(
    {
      ...extraSettings,
      ...environment.settings,
      run_name: runName,
      tasks: [task],
      queue: { enabled: true },
    },
    jobAcl,
    timeout,
    request,
  );
}
