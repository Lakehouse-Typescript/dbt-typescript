import { DbtError } from "../../core/errors.js";
import type { ModelConfig, PythonModelOptions, QueryResult } from "../../core/types.js";

export interface DuckDbFlightsConfig {
  enabledByDefault: boolean;
  accessTokenName?: string;
  maxRuntimeSec?: number;
  instanceType?: string;
  timeoutSec: number;
  pollIntervalSec: number;
  logLines: number;
  logUrlTemplate?: string;
  requirements: string[];
  duckdbVersion?: string;
}

type Query = (sql: string) => Promise<QueryResult>;

function modelFileOptions(options: Pick<PythonModelOptions, "modelPath">): { filePath?: string } {
  return options.modelPath === undefined ? {} : { filePath: options.modelPath };
}

const maxSourceBytes = 200 * 1024;
const maxRequirementsBytes = 20 * 1024;
const maxFlightNameLength = 200;
const terminalStatuses = new Set(["SUCCEEDED", "FAILED", "CANCELLED"]);
const defaultLogUrlTemplate = "https://app.motherduck.com/flights/{flight_id}/runs/{run_number}";

function configMapping(value: unknown, field: string): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new DbtError(`DuckDB profile ${field} must be a mapping`, { code: "INVALID_PROFILE" });
  }
  return value as Record<string, unknown>;
}

function configString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new DbtError(`DuckDB profile ${field} must be a non-empty string`, { code: "INVALID_PROFILE" });
  }
  return value.trim();
}

function configNumber(value: unknown, field: string, defaultValue: number, minimum: number, allowZero = false, integer = false): number {
  if (value === undefined || value === null) return defaultValue;
  if (typeof value !== "number" || !Number.isFinite(value) || (allowZero ? value < minimum : value <= minimum)) {
    const comparator = allowZero ? "at least" : "greater than";
    throw new DbtError(`DuckDB profile ${field} must be a number ${comparator} ${minimum}`, { code: "INVALID_PROFILE" });
  }
  if (integer && !Number.isInteger(value)) {
    throw new DbtError(`DuckDB profile ${field} must be an integer`, { code: "INVALID_PROFILE" });
  }
  return value;
}

export function duckDbFlightsConfig(value: unknown): DuckDbFlightsConfig {
  const config = configMapping(value, "flights");
  const supportedKeys = new Set([
    "enabled_by_default",
    "access_token_name",
    "max_runtime_sec",
    "instance_type",
    "timeout_sec",
    "poll_interval_sec",
    "log_lines",
    "log_url_template",
    "requirements",
    "duckdb_version",
  ]);
  for (const key of Object.keys(config)) {
    if (!supportedKeys.has(key)) throw new DbtError(`DuckDB profile flights contains unknown setting ${JSON.stringify(key)}`, { code: "INVALID_PROFILE" });
  }
  if (config.enabled_by_default !== undefined && typeof config.enabled_by_default !== "boolean") {
    throw new DbtError("DuckDB profile flights.enabled_by_default must be a boolean", { code: "INVALID_PROFILE" });
  }
  if (config.requirements !== undefined && (!Array.isArray(config.requirements) || config.requirements.some((entry) => typeof entry !== "string"))) {
    throw new DbtError("DuckDB profile flights.requirements must be a list of strings", { code: "INVALID_PROFILE" });
  }
  return {
    enabledByDefault: config.enabled_by_default === true,
    ...(config.access_token_name === undefined || config.access_token_name === null
      ? {}
      : { accessTokenName: configString(config.access_token_name, "flights.access_token_name") }),
    ...(config.max_runtime_sec === undefined || config.max_runtime_sec === null
      ? {}
      : { maxRuntimeSec: configNumber(config.max_runtime_sec, "flights.max_runtime_sec", 0, 0, true, true) }),
    ...(config.instance_type === undefined || config.instance_type === null
      ? {}
      : { instanceType: configString(config.instance_type, "flights.instance_type").toUpperCase() }),
    timeoutSec: configNumber(config.timeout_sec, "flights.timeout_sec", 3600, 0, false, true),
    pollIntervalSec: configNumber(config.poll_interval_sec, "flights.poll_interval_sec", 2, 0),
    logLines: configNumber(config.log_lines, "flights.log_lines", 0, 0, true, true),
    ...(config.log_url_template === undefined || config.log_url_template === null
      ? {}
      : { logUrlTemplate: configString(config.log_url_template, "flights.log_url_template") }),
    requirements: (config.requirements as string[] | undefined)?.map((entry) => entry.trim()).filter(Boolean) ?? [],
    ...(config.duckdb_version === undefined || config.duckdb_version === null
      ? {}
      : { duckdbVersion: configString(config.duckdb_version, "flights.duckdb_version") }),
  };
}

export function duckDbPythonSubmissionMethod(config: ModelConfig, flights: DuckDbFlightsConfig): "local" | "flight" {
  const value = config.submission_method;
  if (value === undefined || value === null) return flights.enabledByDefault ? "flight" : "local";
  if (typeof value !== "string") throw new DbtError("DuckDB Python model submission_method must be 'local' or 'flight'", { code: "INVALID_MODEL_CONFIG" });
  const method = value.trim().toLowerCase();
  if (method !== "local" && method !== "flight") {
    throw new DbtError(`Unsupported DuckDB Python model submission_method ${JSON.stringify(value)}; expected 'local' or 'flight'`, {
      code: "INVALID_MODEL_CONFIG",
    });
  }
  return method;
}

function quoteLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function pyString(value: string): string {
  return JSON.stringify(value).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
}

function distributionName(requirement: string): string | undefined {
  const match = /^([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[|[=<>!~;@]|$)/.exec(requirement);
  return match?.[1]?.replace(/[-_.]+/g, "-").toLowerCase();
}

function buildRequirements(config: DuckDbFlightsConfig, modelConfig: ModelConfig, duckdbVersion: string): string {
  const modelPackages = modelConfig.packages;
  if (modelPackages !== undefined && modelPackages !== null && (!Array.isArray(modelPackages) || modelPackages.some((entry) => typeof entry !== "string"))) {
    throw new DbtError("DuckDB Python model packages must be a list of strings when submitted to a Flight", { code: "INVALID_MODEL_CONFIG" });
  }
  const packages = [
    `duckdb==${config.duckdbVersion ?? duckdbVersion.replace(/^v/i, "")}`,
    ...config.requirements,
    ...((modelPackages as string[] | undefined) ?? []),
  ];
  const resolved = new Map<string, string>();
  const passthrough: string[] = [];
  for (const packageName of packages) {
    const entry = packageName.trim();
    if (!entry) continue;
    const name = distributionName(entry);
    if (name) resolved.set(name, entry);
    else passthrough.push(entry);
  }
  const requirements = [...passthrough, ...resolved.values()].join("\n") + "\n";
  const size = Buffer.byteLength(requirements, "utf8");
  if (size > maxRequirementsBytes) {
    throw new DbtError(`Python model requirements are too large for a MotherDuck Flight: ${size} bytes exceeds the ${maxRequirementsBytes} byte limit`, {
      code: "FLIGHT_REQUIREMENTS_TOO_LARGE",
    });
  }
  return requirements;
}

function buildFlightSource(
  options: PythonModelOptions,
  runtime: {
    refs: Record<string, string>;
    sources: Record<string, string>;
    thisSql: string;
    outputSql: string;
    outputSchemaSql: string;
    settingsSql: string[];
  },
): string {
  const payload = JSON.stringify({
    config: options.config,
    relation: options.relation,
    isIncremental: options.isIncremental,
    refs: runtime.refs,
    sources: runtime.sources,
    thisSql: runtime.thisSql,
    outputSql: runtime.outputSql,
    outputSchemaSql: runtime.outputSchemaSql,
    settingsSql: runtime.settingsSql,
  });
  const source = `${options.code.trimStart()}\n\nimport json as __dbt_json\n__dbt_flight_config = __dbt_json.loads(${pyString(payload)})\n\n${flightEntrypoint}`;
  const size = Buffer.byteLength(source, "utf8");
  if (size > maxSourceBytes) {
    throw new DbtError(`Python model is too large to run as a MotherDuck Flight: ${size} bytes exceeds the ${maxSourceBytes} byte limit`, {
      code: "FLIGHT_SOURCE_TOO_LARGE",
      ...modelFileOptions(options),
    });
  }
  return source;
}

const flightEntrypoint = `
import duckdb as __dbt_duckdb

def __dbt_quote_identifier(value):
    return '"' + value.replace('"', '""') + '"'

class __DbtFlightConfig:
    def __init__(self, values):
        self.values = dict(values or {})
    def __call__(self, **values):
        self.values.update(values)
    def get(self, name, default=None):
        return self.values.get(name, default)
    def meta_get(self, name, default=None):
        return (self.values.get('meta') or {}).get(name, default)

class __DbtFlightThis:
    def __init__(self, relation):
        self.database = relation.get('database')
        self.schema = relation.get('schema')
        self.identifier = relation.get('identifier')
    def __call__(self):
        return self
    def __str__(self):
        return __dbt_quote_identifier('__dbt_this')

class __DbtFlightContext:
    def __init__(self, session, config):
        self._session = session
        self._config = config
        self.config = __DbtFlightConfig(config.get('config'))
        self.this = __DbtFlightThis(config.get('relation') or {})
        self.is_incremental = bool(config.get('isIncremental'))
    def ref(self, model_name, package=None, version=None, v=None):
        selected_version = version if version is not None else v
        key = '.'.join(part for part in (package, model_name, None if selected_version is None else f'v{selected_version}') if part is not None)
        refs = self._config.get('refs') or {}
        if key not in refs:
            raise KeyError(f'Python model ref {key!r} was not resolved during project discovery')
        return self._session.sql('SELECT * FROM ' + refs[key])
    def source(self, source_name, table_name):
        key = f'{source_name}.{table_name}'
        sources = self._config.get('sources') or {}
        if key not in sources:
            raise KeyError(f'Python model source {key!r} was not resolved during project discovery')
        return self._session.sql('SELECT * FROM ' + sources[key])

def __dbt_run_flight_model():
    __config = __dbt_flight_config
    __session = __dbt_duckdb.connect('md:')
    for __statement in __config.get('settingsSql') or []:
        __session.execute(__statement)
    if __config.get('thisSql'):
        __session.execute('CREATE OR REPLACE TEMP VIEW ' + __dbt_quote_identifier('__dbt_this') + ' AS SELECT * FROM ' + __config['thisSql'])
    __dbt_context = __DbtFlightContext(__session, __config)
    __model_function = globals().get('model')
    if not callable(__model_function):
        raise RuntimeError('Python model must define a callable model(dbt, session)')
    __result = __model_function(__dbt_context, __session)
    if __result is None:
        raise RuntimeError('Python model returned None; return a DuckDB relation, dataframe, or Arrow table')
    __session.register('__dbt_model_result', __result)
    if __config.get('outputSchemaSql'):
        __session.execute('CREATE SCHEMA IF NOT EXISTS ' + __config['outputSchemaSql'])
    __session.execute('DROP TABLE IF EXISTS ' + __config['outputSql'])
    __session.execute('CREATE TABLE ' + __config['outputSql'] + ' AS SELECT * FROM ' + __dbt_quote_identifier('__dbt_model_result'))
    __session.close()

if __name__ == '__main__':
    __dbt_run_flight_model()
`;

interface FlightSpec {
  source: string;
  requirements: string;
  instanceType?: string;
  accessTokenName?: string;
  maxRuntimeSec?: number;
}

export class MotherDuckFlightRunner {
  private readonly flightIds = new Map<string, string>();

  constructor(
    private readonly config: DuckDbFlightsConfig,
    private readonly query: Query,
    private readonly log: (level: "debug" | "warn", message: string) => void = () => undefined,
  ) {}

  async submit(
    options: PythonModelOptions,
    runtime: {
      thisSql: string;
      outputSql: string;
      outputSchemaSql: string;
      settingsSql: string[];
      duckdbVersion: string;
    },
  ): Promise<void> {
    if (!options.outputRelation)
      throw new DbtError("DuckDB Python Flight requires an output relation", { code: "PYTHON_MODEL_OUTPUT_MISSING", ...modelFileOptions(options) });
    const name = this.flightName(options);
    const instanceType = this.instanceType(options.config);
    const spec: FlightSpec = {
      source: buildFlightSource(options, {
        refs: options.refs,
        sources: options.sources,
        thisSql: runtime.thisSql,
        outputSql: runtime.outputSql,
        outputSchemaSql: runtime.outputSchemaSql,
        settingsSql: runtime.settingsSql,
      }),
      requirements: buildRequirements(this.config, options.config, runtime.duckdbVersion),
      ...(instanceType ? { instanceType } : {}),
      ...(this.config.accessTokenName ? { accessTokenName: this.config.accessTokenName } : {}),
      ...(this.config.maxRuntimeSec !== undefined ? { maxRuntimeSec: this.config.maxRuntimeSec } : {}),
    };
    const flightId = await this.upsertFlight(name, spec);
    const runNumber = await this.startRun(flightId);
    this.log("debug", `MotherDuck Flight ${name} (${flightId}) started run ${runNumber}`);
    const result = await this.awaitRun(flightId, runNumber, name);
    if (result.status !== "SUCCEEDED") {
      throw new DbtError(
        `Python model failed on MotherDuck Flight '${name}' (run ${runNumber}, status ${result.status}, exit code ${result.exitCode ?? "unknown"}).\n${await this.logPointer(flightId, runNumber)}`,
        { code: "PYTHON_MODEL_EXECUTION_FAILED", ...modelFileOptions(options) },
      );
    }
  }

  private flightName(options: PythonModelOptions): string {
    const relation = options.relation;
    const name =
      options.flightName ??
      ["dbt", options.modelPackageName, relation.database, relation.schema, relation.identifier]
        .filter((part) => typeof part === "string" && part.length > 0)
        .join("-");
    const safeName = name.replace(/[^A-Za-z0-9_.-]+/g, "_").replace(/^[_-]+|[_-]+$/g, "");
    if (!safeName) throw new DbtError("The Flight name resolved to an empty value", { code: "INVALID_FLIGHT_NAME", ...modelFileOptions(options) });
    if (safeName.length > maxFlightNameLength) {
      throw new DbtError(`Flight name '${safeName}' is ${safeName.length} characters, over MotherDuck's ${maxFlightNameLength} character limit`, {
        code: "INVALID_FLIGHT_NAME",
        ...modelFileOptions(options),
      });
    }
    return safeName;
  }

  private instanceType(modelConfig: ModelConfig): string | undefined {
    const value = modelConfig.instance_type ?? this.config.instanceType;
    if (value === undefined || value === null || value === "") return undefined;
    if (typeof value !== "string") throw new DbtError("DuckDB Python model instance_type must be a string", { code: "INVALID_MODEL_CONFIG" });
    return value.trim().toUpperCase();
  }

  private async upsertFlight(name: string, spec: FlightSpec): Promise<string> {
    const flightId = await this.findFlight(name);
    if (!flightId) return this.createFlight(name, spec);
    if (await this.isCurrent(flightId, spec)) {
      this.log("debug", `MotherDuck Flight ${name} is up to date; reusing it`);
      return flightId;
    }
    await this.execute(`SELECT flight_id FROM MD_UPDATE_FLIGHT(${this.args(flightId, spec)})`);
    this.log("debug", `Updated MotherDuck Flight ${name} (${flightId})`);
    return flightId;
  }

  private async createFlight(name: string, spec: FlightSpec): Promise<string> {
    try {
      const row = await this.fetchOne(`SELECT flight_id FROM MD_CREATE_FLIGHT(name := ${quoteLiteral(name)}, ${this.specArgs(spec)})`);
      const flightId = String(row?.[0] ?? "");
      if (!flightId) throw new DbtError(`MotherDuck did not return an ID for Flight '${name}'`, { code: "FLIGHT_CREATE_FAILED" });
      this.flightIds.set(name, flightId);
      this.log("debug", `Created MotherDuck Flight ${name} (${flightId})`);
      return flightId;
    } catch (error) {
      if (!(error instanceof Error) || !error.message.toLowerCase().includes("already exists")) throw error;
      this.flightIds.delete(name);
      const existingId = await this.findFlight(name);
      if (!existingId) {
        throw new DbtError(
          `A MotherDuck Flight named '${name}' already exists but is not available to this account. Use a unique model alias to give this project's Flights distinct names.`,
          { code: "FLIGHT_NAME_CONFLICT", cause: error },
        );
      }
      return this.upsertFlight(name, spec);
    }
  }

  private async findFlight(name: string): Promise<string | undefined> {
    const cached = this.flightIds.get(name);
    if (cached) return cached;
    const pageSize = 200;
    for (let offset = 0; ; offset += pageSize) {
      const rows = await this.fetchRows(
        `SELECT flight_id, flight_name FROM MD_LIST_FLIGHTS("limit" := ${pageSize}, "offset" := ${offset}, owner_only := true)`,
      );
      for (const row of rows) {
        if (row[0] !== undefined && row[1] !== undefined) this.flightIds.set(String(row[1]), String(row[0]));
      }
      const match = this.flightIds.get(name);
      if (match) return match;
      if (rows.length < pageSize) return undefined;
    }
  }

  private async isCurrent(flightId: string, spec: FlightSpec): Promise<boolean> {
    const current = await this.fetchOne(`SELECT current_version FROM MD_GET_FLIGHT(flight_id := ${quoteLiteral(flightId)})`);
    const version = current?.[0];
    if (version === undefined || version === null) return false;
    const fields: Array<[string, string | number]> = [
      ["source_code", spec.source],
      ["requirements_txt", spec.requirements],
    ];
    if (spec.accessTokenName) fields.push(["access_token_name", spec.accessTokenName]);
    if (spec.maxRuntimeSec !== undefined) fields.push(["max_runtime_sec", spec.maxRuntimeSec]);
    if (spec.instanceType) fields.push(["instance_type", spec.instanceType]);
    const row = await this.fetchOne(
      `SELECT ${fields.map(([column]) => column).join(", ")} FROM MD_GET_FLIGHT_VERSION(flight_id := ${quoteLiteral(flightId)}, version_number := ${Number(version)})`,
    );
    return Boolean(row && row.length === fields.length && fields.every(([, expected], index) => row[index] === expected));
  }

  private async startRun(flightId: string): Promise<number> {
    const row = await this.fetchOne(`SELECT run_number FROM MD_RUN_FLIGHT(flight_id := ${quoteLiteral(flightId)})`);
    if (row?.[0] === undefined || row[0] === null) throw new DbtError(`MotherDuck did not start Flight '${flightId}'`, { code: "FLIGHT_RUN_FAILED" });
    return Number(row[0]);
  }

  private async awaitRun(flightId: string, runNumber: number, name: string): Promise<{ status: string; exitCode: unknown }> {
    const deadline = Date.now() + this.config.timeoutSec * 1000;
    while (true) {
      const row = await this.fetchOne(`SELECT status, exit_code FROM MD_GET_FLIGHT_RUN(flight_id := ${quoteLiteral(flightId)}, run_number := ${runNumber})`);
      const status = String(row?.[0] ?? "UNKNOWN");
      if (terminalStatuses.has(status)) return { status, exitCode: row?.[1] };
      if (Date.now() >= deadline) {
        let cancelled = false;
        try {
          await this.execute(`SELECT * FROM MD_CANCEL_FLIGHT_RUN(flight_id := ${quoteLiteral(flightId)}, run_number := ${runNumber})`);
          cancelled = await this.waitUntilStopped(flightId, runNumber);
        } catch {
          cancelled = false;
        }
        throw new DbtError(
          `Timed out after ${this.config.timeoutSec}s waiting for MotherDuck Flight '${name}' run ${runNumber} (last status: ${status}). ${cancelled ? "The run was cancelled." : "The run could not be confirmed as cancelled."}\n${await this.logPointer(flightId, runNumber)}`,
          { code: "FLIGHT_RUN_TIMEOUT" },
        );
      }
      await new Promise<void>((resolve) => setTimeout(resolve, this.config.pollIntervalSec * 1000));
    }
  }

  private async waitUntilStopped(flightId: string, runNumber: number): Promise<boolean> {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const row = await this.fetchOne(`SELECT status FROM MD_GET_FLIGHT_RUN(flight_id := ${quoteLiteral(flightId)}, run_number := ${runNumber})`);
      if (row?.[0] !== undefined && terminalStatuses.has(String(row[0]))) return true;
      await new Promise<void>((resolve) => setTimeout(resolve, this.config.pollIntervalSec * 1000));
    }
    this.log("warn", `MotherDuck Flight run ${runNumber} did not stop within 60s after cancellation`);
    return false;
  }

  private async logPointer(flightId: string, runNumber: number): Promise<string> {
    const template = this.config.logUrlTemplate ?? defaultLogUrlTemplate;
    const url = template.replaceAll("{flight_id}", flightId).replaceAll("{run_number}", String(runNumber));
    if (this.config.logLines <= 0) return `Logs: ${url}`;
    try {
      const rows = await this.fetchRows(
        `SELECT line FROM MD_GET_FLIGHT_LOGS(flight_id := ${quoteLiteral(flightId)}, run_number := ${runNumber}, "limit" := ${this.config.logLines}, "order" := 'desc') ORDER BY line_number`,
      );
      const tail = rows.map((row) => String(row[0] ?? "")).join("\n");
      return [`Logs: ${url}`, tail].filter(Boolean).join("\n");
    } catch (error) {
      return `Logs: ${url}\n(could not read Flight logs: ${error instanceof Error ? error.message : String(error)})`;
    }
  }

  private specArgs(spec: FlightSpec): string {
    const args = [`source_code := ${quoteLiteral(spec.source)}`, `requirements_txt := ${quoteLiteral(spec.requirements)}`];
    if (spec.accessTokenName) args.push(`access_token_name := ${quoteLiteral(spec.accessTokenName)}`);
    if (spec.maxRuntimeSec !== undefined) args.push(`max_runtime_sec := ${spec.maxRuntimeSec}`);
    if (spec.instanceType) args.push(`instance_type := ${quoteLiteral(spec.instanceType)}`);
    return args.join(", ");
  }

  private args(flightId: string, spec: FlightSpec): string {
    return `flight_id := ${quoteLiteral(flightId)}, ${this.specArgs(spec)}`;
  }

  private async fetchRows(sql: string): Promise<unknown[][]> {
    return (await this.execute(sql)).rows;
  }

  private async fetchOne(sql: string): Promise<unknown[] | undefined> {
    return (await this.fetchRows(sql))[0];
  }

  private async execute(sql: string): Promise<QueryResult> {
    try {
      return await this.query(sql);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const redacted = this.config.accessTokenName ? message.replaceAll(this.config.accessTokenName, "***") : message;
      throw new DbtError(redacted, { code: "MOTHERDUCK_FLIGHT_QUERY_FAILED", cause: error });
    }
  }
}
