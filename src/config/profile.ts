import { access, readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { parseDocument } from "yaml";
import nunjucks from "nunjucks";
import { DbtError } from "../core/errors.js";
import { installJinjaExtensions } from "../core/jinja-extensions.js";
import { jinjaTojsonFilter } from "../core/jinja-serialization.js";
import { parsePythonLiteral, pythonBooleanValue, pythonNumberValue } from "../core/python-literal.js";
import { installNativeJinjaCaptureFilter, renderNativeJinjaExpression } from "../core/jinja-native.js";
import { DBT_VERSION } from "../core/version.js";
import { emitDbtWarning } from "../core/warnings.js";
import { isDbtSecretEnvironmentVariable } from "./environment.js";
import { yamlToJS } from "../core/yaml.js";
import type { DbtProfile, DbtProfileAdapter, DbtProfileConnection, DbtProject } from "../core/types.js";

type Mapping = Record<string, unknown>;
const MULTI_ADAPTER_ENVIRONMENT_VARIABLE = "DBT_ENGINE_EXPERIMENTAL_MULTI_ADAPTER";

export function requireExperimentalMultiAdapter(feature: string): void {
  if (process.env[MULTI_ADAPTER_ENVIRONMENT_VARIABLE]?.trim().toLowerCase() === "true") return;
  throw new DbtError(`${feature} requires ${MULTI_ADAPTER_ENVIRONMENT_VARIABLE}=true`, { code: "MULTI_ADAPTER_EXPERIMENTAL" });
}

function asMapping(value: unknown, description: string, filePath: string): Mapping {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new DbtError(`${description} must be a YAML mapping`, { code: "INVALID_PROFILE", filePath });
  }
  return value as Mapping;
}

function resolveDuckDbProfilePath(value: string, profilesPath: string): string {
  if (value === ":memory:") return value;
  const windowsAbsolutePath = /^[A-Za-z]:[\\\\/]/.test(value);
  const hasUriScheme = /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value) && !windowsAbsolutePath;
  if (windowsAbsolutePath || hasUriScheme) return value;
  if (value.startsWith("~/") || value.startsWith("~\\")) return path.resolve(os.homedir(), value.slice(2));
  return path.resolve(path.dirname(profilesPath), value);
}

function duckDbProfileDatabaseName(databasePath: string | undefined): string {
  if (databasePath === undefined || databasePath === ":memory:") return "memory";
  let nameSource = databasePath;
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):(.*)$/.exec(databasePath);
  if (schemeMatch && !/^[A-Za-z]:[\\\\/]/.test(databasePath)) {
    const scheme = schemeMatch[1]!.toLowerCase();
    nameSource = schemeMatch[2]!.split("?", 1)[0]!;
    if ((scheme === "md" || scheme === "motherduck") && nameSource.length === 0) return "my_db";
    if (nameSource.startsWith("//")) {
      try {
        nameSource = new URL(databasePath).pathname;
      } catch {
        nameSource = nameSource.slice(2);
      }
    }
  }
  const baseName = /^[A-Za-z]:[\\\\/]/.test(nameSource) ? path.win32.basename(nameSource) : path.basename(nameSource);
  return path.parse(baseName).name || "memory";
}

interface RawProfileConnection {
  adapterType: string;
  name: string;
  named: boolean;
  isDefault: boolean;
  target: Mapping;
}

function profileConnections(value: unknown, profileName: string, targetName: string, filePath: string): RawProfileConnection[] {
  let entries: unknown[];
  let listShape = Array.isArray(value);
  if (Array.isArray(value)) {
    entries = value;
  } else {
    const target = asMapping(value, `Target ${targetName}`, filePath);
    const lakeComputeExtension = target.lakecompute;
    const primaryType = typeof target.type === "string" ? target.type.trim().toLowerCase() : "";
    if (primaryType !== "lakecompute" && typeof lakeComputeExtension === "object" && lakeComputeExtension !== null && !Array.isArray(lakeComputeExtension)) {
      const primary: Mapping = { ...target, default: true };
      delete primary.lakecompute;
      entries = [primary, { ...asMapping(lakeComputeExtension, `Target ${targetName} lakecompute`, filePath), type: "lakecompute" }];
      listShape = true;
    } else {
      entries = [target];
    }
  }

  if (entries.length === 0)
    throw new DbtError(`Target ${JSON.stringify(targetName)} in profile ${profileName} must contain at least one connection`, {
      code: "INVALID_PROFILE",
      filePath,
    });
  const connections = entries.map((entry, index): RawProfileConnection => {
    const description = `Target ${targetName} connection ${index + 1}`;
    const rawTarget = asMapping(entry, description, filePath);
    const rawType = rawTarget.type;
    if (typeof rawType !== "string" || rawType.trim().length === 0) {
      throw new DbtError(`${description} must define a non-empty type`, { code: "INVALID_PROFILE", filePath });
    }
    const adapterType = rawType.trim().toLowerCase();
    if (!/^[a-z][a-z0-9_]*$/.test(adapterType)) {
      throw new DbtError(`${description} has an invalid adapter type ${JSON.stringify(rawType)}`, { code: "INVALID_PROFILE", filePath });
    }
    const rawName = listShape ? rawTarget.name : undefined;
    if (rawName !== undefined && (typeof rawName !== "string" || rawName.trim().length === 0)) {
      throw new DbtError(`${description} name must be a non-empty string`, { code: "INVALID_PROFILE", filePath });
    }
    const rawDefault = listShape ? rawTarget.default : undefined;
    if (rawDefault !== undefined && typeof rawDefault !== "boolean") {
      throw new DbtError(`${description} default must be a boolean`, { code: "INVALID_PROFILE", filePath });
    }
    const target: Mapping = { ...rawTarget, type: adapterType };
    if (listShape) {
      delete target.name;
      delete target.default;
    }
    return {
      adapterType,
      name: typeof rawName === "string" ? rawName.trim() : "default",
      named: typeof rawName === "string",
      isDefault: listShape ? rawDefault === true : true,
      target,
    };
  });

  const markedDefaults = connections.filter((connection) => connection.isDefault);
  if (markedDefaults.length > 1) {
    throw new DbtError(`Target ${JSON.stringify(targetName)} in profile ${profileName} marks more than one connection as default`, {
      code: "INVALID_PROFILE",
      filePath,
    });
  }

  const adapterTypes = new Set(connections.map((connection) => connection.adapterType));
  if (markedDefaults.length === 0 && adapterTypes.size > 1) {
    throw new DbtError(`Target ${JSON.stringify(targetName)} in profile ${profileName} must mark one connection with default: true`, {
      code: "INVALID_PROFILE",
      filePath,
    });
  }
  if (markedDefaults.length === 0) connections[0]!.isDefault = true;

  const explicitNames = new Set<string>();
  for (const connection of connections) {
    if (!connection.named) continue;
    const key = `${connection.adapterType}\0${connection.name}`;
    if (explicitNames.has(key)) {
      throw new DbtError(
        `Target ${JSON.stringify(targetName)} in profile ${profileName} repeats connection name ${JSON.stringify(connection.name)} for adapter ${JSON.stringify(connection.adapterType)}`,
        { code: "INVALID_PROFILE", filePath },
      );
    }
    explicitNames.add(key);
  }
  if (connections.some((connection) => connection.adapterType === "lakecompute")) {
    requireExperimentalMultiAdapter("Using type: lakecompute in profiles.yml");
  }
  return connections;
}

function profileConnection(
  project: DbtProject,
  connection: RawProfileConnection,
  threads: number,
  profilesPath: string,
  inherited?: { database?: string | null; schema?: string },
): DbtProfileConnection {
  const { adapterType } = connection;
  const target = connection.target;
  const schema =
    target.schema ??
    target.dataset ??
    (adapterType === "lakecompute" ? inherited?.schema : undefined) ??
    (adapterType === "datafusion" ? "public" : undefined) ??
    (adapterType === "salesforce" ? "default" : undefined) ??
    (adapterType === "duckdb" || adapterType === "lakecompute" ? "main" : undefined);
  if (typeof schema !== "string") {
    throw new DbtError(`Target adapter ${JSON.stringify(adapterType)} must define a string schema (or dataset)`, {
      code: "INVALID_PROFILE",
      filePath: profilesPath,
    });
  }
  const databasePathValue = target.path;
  if (adapterType === "duckdb" && databasePathValue !== undefined && typeof databasePathValue !== "string") {
    throw new DbtError(`Target adapter ${JSON.stringify(adapterType)} path must be a string`, { code: "INVALID_PROFILE", filePath: profilesPath });
  }
  const resolvedDuckDbPath =
    adapterType === "duckdb" && typeof databasePathValue === "string" ? resolveDuckDbProfilePath(databasePathValue, profilesPath) : undefined;
  const rawDatabase =
    target.database ??
    target.project ??
    target.project_id ??
    target.catalog ??
    (adapterType === "datafusion" ? "datafusion" : undefined) ??
    (adapterType === "duckdb" ? duckDbProfileDatabaseName(typeof databasePathValue === "string" ? databasePathValue : undefined) : undefined) ??
    (adapterType === "lakecompute" ? inherited?.database : undefined);
  const pathValue = target.path;
  const resolvedPath =
    pathValue === undefined
      ? undefined
      : adapterType === "duckdb"
        ? resolvedDuckDbPath!
        : String(pathValue) === ":memory:"
          ? ":memory:"
          : path.resolve(project.root, String(pathValue));
  const targetWithThreads = { ...target, threads };
  return {
    name: connection.name,
    target: targetWithThreads,
    schema,
    ...(rawDatabase === undefined ? {} : { database: rawDatabase === null ? null : String(rawDatabase) }),
    ...(resolvedPath === undefined ? {} : { path: resolvedPath }),
    threads,
  };
}

function profileTemplateContext(
  variables: Record<string, unknown>,
  filePath: string,
): { environment: nunjucks.Environment; context: Record<string, unknown>; secrets: Map<string, string> } {
  const secrets = new Map<string, string>();
  const nonce = randomUUID().replace(/\D/g, "");
  const contextArgument = (args: unknown[], index: number, key: string): { found: boolean; value: unknown } => {
    const keywordArguments = args.at(-1);
    if (typeof keywordArguments === "object" && keywordArguments !== null && !Array.isArray(keywordArguments) && Object.hasOwn(keywordArguments, key)) {
      return { found: true, value: (keywordArguments as Record<string, unknown>)[key] };
    }
    return index < args.length ? { found: true, value: args[index] } : { found: false, value: undefined };
  };
  const envVar = (...args: unknown[]): unknown => {
    const name = args[0];
    const fallback = contextArgument(args, 1, "default");
    if (typeof name !== "string") throw new DbtError("env_var() in profiles.yml requires a string name", { code: "INVALID_PROFILE", filePath });
    const value = process.env[name];
    if (value === undefined && fallback.found && fallback.value !== undefined && fallback.value !== null) return fallback.value;
    if (value === undefined) throw new DbtError(`Environment variable ${JSON.stringify(name)} was not set`, { code: "MISSING_ENV_VAR", filePath });
    if (isDbtSecretEnvironmentVariable(name)) {
      const marker = `__${nonce}_${secrets.size}__`;
      secrets.set(marker, value);
      return marker;
    }
    return value;
  };
  const variable = (...args: unknown[]): unknown => {
    const name = args[0];
    const fallback = contextArgument(args, 1, "default");
    if (typeof name !== "string") throw new DbtError("var() in profiles.yml requires a string name", { code: "INVALID_PROFILE", filePath });
    if (Object.hasOwn(variables, name)) return variables[name];
    if (fallback.found) return fallback.value;
    throw new DbtError(`Required var ${JSON.stringify(name)} was not provided`, { code: "VAR_NOT_FOUND", filePath });
  };
  const environment = new nunjucks.Environment(null, { autoescape: false, throwOnUndefined: false, noCache: true });
  installJinjaExtensions(environment);
  installNativeJinjaCaptureFilter(environment);
  environment.addFilter("as_text", (value: unknown) => {
    if (value === undefined) return "";
    if (value === null) return "None";
    if (typeof value === "boolean") return value ? "True" : "False";
    return String(value);
  });
  environment.addFilter("as_native", (value: unknown) => {
    if (typeof value !== "string") return value;
    const parsed = parsePythonLiteral(value);
    return parsed.parsed ? parsed.value : value;
  });
  environment.addFilter("as_bool", (value: unknown) => {
    const converted = pythonBooleanValue(value);
    if (converted !== undefined) return converted;
    throw new DbtError(`Cannot convert ${JSON.stringify(value)} to a boolean`, { code: "INVALID_PROFILE", filePath });
  });
  environment.addFilter("as_number", (value: unknown) => {
    const converted = pythonNumberValue(value);
    if (converted !== undefined) return converted;
    throw new DbtError(`Cannot convert ${JSON.stringify(value)} to a number`, { code: "INVALID_PROFILE", filePath });
  });
  environment.addFilter(
    "tojson",
    (value: unknown, ...arguments_: unknown[]) => new nunjucks.runtime.SafeString(jinjaTojsonFilter(value, arguments_, { code: "INVALID_PROFILE", filePath })),
  );
  const context: Record<string, unknown> = { env_var: envVar, var: variable, dbt_version: DBT_VERSION };
  context.builtins = { env_var: envVar, var: variable, dbt_version: DBT_VERSION };
  return { environment, context, secrets };
}

function replaceProfileSecrets(value: unknown, secrets: ReadonlyMap<string, string>): unknown {
  if (typeof value === "string") {
    let rendered = value;
    for (const [marker, secret] of secrets) rendered = rendered.replaceAll(marker, secret);
    return rendered;
  }
  if (Array.isArray(value)) return value.map((entry) => replaceProfileSecrets(entry, secrets));
  if (typeof value === "object" && value !== null && !(value instanceof Date)) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, replaceProfileSecrets(entry, secrets)]));
  }
  return value;
}

function renderProfileData(
  value: unknown,
  environment: nunjucks.Environment,
  context: Record<string, unknown>,
  filePath: string,
  secrets: ReadonlyMap<string, string>,
): unknown {
  if (typeof value === "string") {
    if (!value.includes("{{") && !value.includes("%}") && !value.includes("{#")) return value;
    const expression = value.match(/^\s*\{\{\s*([\s\S]*?)\s*\}\}\s*$/);
    try {
      const rendered =
        expression?.[1] !== undefined ? renderNativeJinjaExpression(environment, expression[1], context) : environment.renderString(value, context);
      return replaceProfileSecrets(rendered, secrets);
    } catch (error) {
      if (error instanceof DbtError) throw error;
      throw new DbtError(`Could not render profiles.yml: ${error instanceof Error ? error.message : String(error)}`, {
        code: "INVALID_PROFILE",
        filePath,
        cause: error,
      });
    }
  }
  if (Array.isArray(value)) return value.map((entry) => renderProfileData(entry, environment, context, filePath, secrets));
  if (typeof value === "object" && value !== null && !(value instanceof Date)) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, renderProfileData(entry, environment, context, filePath, secrets)]));
  }
  return value;
}

export async function resolveProfilesDirectory(project: DbtProject, requestedDirectory?: string): Promise<string> {
  if (requestedDirectory !== undefined) return path.resolve(requestedDirectory);
  const environmentDirectory = process.env.DBT_ENGINE_PROFILES_DIR?.trim();
  if (environmentDirectory) return path.resolve(environmentDirectory);

  const projectDirectory = project.root;
  try {
    await access(path.join(projectDirectory, "profiles.yml"));
    return projectDirectory;
  } catch {
    return path.join(os.homedir(), ".dbt");
  }
}

async function findProfilesFile(project: DbtProject, requestedDirectory?: string): Promise<string> {
  const directory = await resolveProfilesDirectory(project, requestedDirectory);
  const candidate = path.join(directory, "profiles.yml");
  try {
    await access(candidate);
    return candidate;
  } catch {
    throw new DbtError(`No profiles.yml found at ${candidate}`, { code: "PROFILES_NOT_FOUND", filePath: candidate });
  }
}

export async function loadProfile(
  project: DbtProject,
  options: { profilesDirectory?: string; profileName?: string; targetName?: string; threads?: number; variables?: Record<string, unknown> } = {},
): Promise<DbtProfile> {
  const environmentProfileName = process.env.DBT_ENGINE_PROFILE?.trim() || undefined;
  const profileName = options.profileName ?? environmentProfileName ?? project.config.profile ?? project.config.name;
  const filePath = await findProfilesFile(project, options.profilesDirectory);
  const readProfiles = async (candidate: string): Promise<Mapping> => {
    const source = await readFile(candidate, "utf8");
    const document = parseDocument(source, { uniqueKeys: true, prettyErrors: true });
    if (document.errors.length > 0) {
      throw new DbtError(document.errors.map((error) => error.message).join("\n"), { code: "INVALID_PROFILE_YAML", filePath: candidate });
    }
    const renderer = profileTemplateContext(options.variables ?? {}, candidate);
    const rendered = renderProfileData(
      yamlToJS(() => document.toJS(), { code: "INVALID_PROFILE_YAML", filePath: candidate }),
      renderer.environment,
      renderer.context,
      candidate,
      renderer.secrets,
    );
    return asMapping(rendered, "profiles.yml", candidate);
  };
  const profiles = await readProfiles(filePath);
  const definition = profiles[profileName];
  if (definition === undefined)
    throw new DbtError(`Profile ${JSON.stringify(profileName)} was not found in ${filePath}`, { code: "PROFILE_NOT_FOUND", filePath });
  const profile = asMapping(definition, `Profile ${profileName}`, filePath);
  const globalConfig = profile.config === undefined ? undefined : asMapping(profile.config, `Profile ${profileName} config`, filePath);
  if (globalConfig) {
    if (globalConfig.partial_parse !== undefined && typeof globalConfig.partial_parse !== "boolean") {
      throw new DbtError(`Profile ${profileName} config.partial_parse must be a boolean`, { code: "INVALID_PROFILE", filePath });
    }
    if (globalConfig.static_parser !== undefined && typeof globalConfig.static_parser !== "boolean") {
      throw new DbtError(`Profile ${profileName} config.static_parser must be a boolean`, { code: "INVALID_PROFILE", filePath });
    }
    for (const key of ["debug", "print", "quiet", "write_json", "use_colors", "use_colors_file", "send_anonymous_usage_stats"] as const) {
      const value = globalConfig[key];
      if (value !== undefined && typeof value !== "boolean") {
        throw new DbtError(`Profile ${profileName} config.${key} must be a boolean`, { code: "INVALID_PROFILE", filePath });
      }
    }
    for (const key of ["log_path", "log_format", "log_format_file", "log_level", "log_level_file"] as const) {
      const value = globalConfig[key];
      if (value !== undefined && typeof value !== "string") {
        throw new DbtError(`Profile ${profileName} config.${key} must be a string`, { code: "INVALID_PROFILE", filePath });
      }
    }
    if (globalConfig.log_format !== undefined && !["default", "text", "json", "otel"].includes(String(globalConfig.log_format))) {
      throw new DbtError(`Profile ${profileName} config.log_format must be default, text, json, or otel`, { code: "INVALID_PROFILE", filePath });
    }
    if (globalConfig.log_format_file !== undefined && !["default", "text", "json"].includes(String(globalConfig.log_format_file))) {
      throw new DbtError(`Profile ${profileName} config.log_format_file must be default, text, or json`, { code: "INVALID_PROFILE", filePath });
    }
    for (const key of ["log_level", "log_level_file"] as const) {
      const value = globalConfig[key];
      if (value !== undefined && !["debug", "info", "warn", "error", "none"].includes(String(value))) {
        throw new DbtError(`Profile ${profileName} config.${key} must be debug, info, warn, error, or none`, { code: "INVALID_PROFILE", filePath });
      }
    }
  }
  const outputs = asMapping(profile.outputs, `Profile ${profileName} outputs`, filePath);
  const environmentTargetName = process.env.DBT_ENGINE_TARGET?.trim() || process.env.DBT_TARGET?.trim() || undefined;
  const targetName = options.targetName ?? environmentTargetName ?? (typeof profile.target === "string" ? profile.target : undefined);
  if (!targetName) throw new DbtError(`Profile ${profileName} does not define a target`, { code: "PROFILE_TARGET_NOT_FOUND", filePath });
  const targetValue = outputs[targetName];
  if (targetValue === undefined)
    throw new DbtError(`Target ${JSON.stringify(targetName)} was not found in profile ${profileName}`, { code: "PROFILE_TARGET_NOT_FOUND", filePath });
  const connections = profileConnections(targetValue, profileName, targetName, filePath);
  const defaultConnection = connections.find((connection) => connection.isDefault);
  if (!defaultConnection)
    throw new DbtError(`Target ${JSON.stringify(targetName)} in profile ${profileName} has no default connection`, { code: "INVALID_PROFILE", filePath });
  const targetSettings = typeof targetValue === "object" && targetValue !== null && !Array.isArray(targetValue) ? (targetValue as Mapping) : undefined;
  const configuredAllowClones = targetSettings?.allow_clones !== undefined ? targetSettings.allow_clones : defaultConnection.target.allow_clones;
  if (configuredAllowClones !== undefined && typeof configuredAllowClones !== "boolean") {
    throw new DbtError(`Target ${targetName} allow_clones must be a boolean`, { code: "INVALID_PROFILE", filePath });
  }
  const adapterType = defaultConnection.adapterType;
  const threadValue = options.threads ?? defaultConnection.target.threads ?? 0;
  if (typeof threadValue !== "number" || !Number.isSafeInteger(threadValue) || threadValue < 0) {
    throw new DbtError(`Target ${targetName} threads must be a non-negative integer`, { code: "INVALID_PROFILE", filePath });
  }
  const defaultProfileConnection = profileConnection(project, defaultConnection, threadValue, filePath);
  const rawAdapters = new Map<string, RawProfileConnection[]>();
  for (const connection of connections) rawAdapters.set(connection.adapterType, [...(rawAdapters.get(connection.adapterType) ?? []), connection]);
  const adapters: Record<string, DbtProfileAdapter> = {};
  for (const [type, adapterConnections] of rawAdapters) {
    const defaultIndex = Math.max(
      0,
      adapterConnections.findIndex((connection) => connection.isDefault),
    );
    if (adapterConnections.length > 1) {
      const selectedName = adapterConnections[defaultIndex]?.name ?? adapterConnections[0]?.name ?? "default";
      emitDbtWarning(
        "ProfileConnectionSelection",
        `Target ${JSON.stringify(targetName)} declares ${adapterConnections.length} connections for adapter ${JSON.stringify(type)}; only ${JSON.stringify(selectedName)} is used.`,
        `WARNING: Target ${JSON.stringify(targetName)} declares multiple ${type} connections; using ${JSON.stringify(selectedName)}.`,
      );
    }
    const resolvedConnections = adapterConnections.map((connection) =>
      profileConnection(
        project,
        connection,
        threadValue,
        filePath,
        connection.adapterType === "lakecompute" && adapterType !== "lakecompute"
          ? {
              ...(defaultProfileConnection.database === undefined ? {} : { database: defaultProfileConnection.database }),
              schema: defaultProfileConnection.schema,
            }
          : undefined,
      ),
    );
    adapters[type] = { connections: resolvedConnections, defaultConnection: defaultIndex };
  }
  const selectedAdapter = adapters[adapterType];
  const selectedConnection = selectedAdapter?.connections[selectedAdapter.defaultConnection];
  if (!selectedConnection)
    throw new DbtError(`Target ${JSON.stringify(targetName)} has no usable ${JSON.stringify(adapterType)} connection`, { code: "INVALID_PROFILE", filePath });
  return {
    profileName,
    targetName,
    adapterType,
    allowClones: configuredAllowClones ?? true,
    defaultAdapterType: adapterType,
    adapters,
    schema: selectedConnection.schema,
    profilesPath: filePath,
    ...(globalConfig === undefined ? {} : { globalConfig }),
    ...(selectedConnection.database === undefined ? {} : { database: selectedConnection.database }),
    ...(selectedConnection.path === undefined ? {} : { path: selectedConnection.path }),
    threads: threadValue,
    credentials: selectedConnection.target,
    target: selectedConnection.target,
  };
}

export function profileForAdapterType(profile: DbtProfile, adapterType: string): DbtProfile {
  const normalized = adapterType.trim().toLowerCase();
  const adapter = profile.adapters?.[normalized];
  const connection = adapter?.connections[adapter.defaultConnection];
  if (!adapter || !connection) {
    throw new DbtError(`Adapter ${JSON.stringify(adapterType)} is not declared by profile target ${JSON.stringify(profile.targetName)}`, {
      code: "ADAPTER_NOT_IN_PROFILE",
    });
  }
  const { database: _database, path: _path, ...base } = profile;
  return {
    ...base,
    adapterType: normalized,
    schema: connection.schema,
    ...(connection.database === undefined ? {} : { database: connection.database }),
    ...(connection.path === undefined ? {} : { path: connection.path }),
    threads: connection.threads,
    credentials: connection.target,
    target: connection.target,
  };
}

export function adapterTypeForNode(node: { config?: Record<string, unknown> }, profile?: DbtProfile): string {
  const defaultAdapterType = profile?.defaultAdapterType ?? profile?.adapterType ?? "duckdb";
  const configuredAdapter = node.config?.adapter;
  if (configuredAdapter === undefined || configuredAdapter === null) return defaultAdapterType;
  if (typeof configuredAdapter !== "string" || configuredAdapter.trim().length === 0) {
    throw new DbtError("A node's adapter config must be a non-empty string", { code: "INVALID_ADAPTER_TYPE" });
  }
  const adapterType = configuredAdapter.trim().toLowerCase();
  if (!/^[a-z][a-z0-9_]*$/.test(adapterType)) {
    throw new DbtError(`Invalid node adapter type ${JSON.stringify(configuredAdapter)}`, { code: "INVALID_ADAPTER_TYPE" });
  }
  requireExperimentalMultiAdapter(`Selecting a node adapter with adapter: ${adapterType}`);
  return adapterType;
}

export function resolvePropagationTarget(
  profile: DbtProfile | undefined,
  selectedAdapterType: string,
  config: Record<string, unknown>,
  catalogRequiresSnowflake = false,
): string | undefined {
  if (selectedAdapterType !== "lakecompute") return undefined;
  const rawPropagation = config.propagate;
  if (rawPropagation !== undefined && rawPropagation !== null && !Array.isArray(rawPropagation)) {
    throw new DbtError("propagate must be a list of adapter types", { code: "INVALID_PROPAGATION_TARGET" });
  }
  const explicit = (Array.isArray(rawPropagation) ? rawPropagation : []).map((value) => {
    if (typeof value !== "string" || value.trim().length === 0) {
      throw new DbtError("propagate entries must be non-empty adapter type strings", { code: "INVALID_PROPAGATION_TARGET" });
    }
    return value.trim().toLowerCase();
  });
  if (explicit.length > 1) {
    throw new DbtError("A Lake Compute node can propagate to only one adapter", { code: "INVALID_PROPAGATION_TARGET" });
  }
  const defaultAdapterType = profile?.defaultAdapterType ?? profile?.adapterType ?? selectedAdapterType;
  const profileAdapterTypes = Object.keys(profile?.adapters ?? { [defaultAdapterType]: undefined });
  if (defaultAdapterType === "bigquery" && catalogRequiresSnowflake) {
    throw new DbtError("This catalog requires Snowflake propagation, which is not supported with a BigQuery default adapter", {
      code: "INVALID_PROPAGATION_TARGET",
    });
  }
  const target = explicit[0];
  if (target !== undefined) {
    if (!["snowflake", "databricks", "bigquery"].includes(target)) {
      throw new DbtError(`Adapter ${JSON.stringify(target)} is not a supported Lake Compute propagation target`, { code: "INVALID_PROPAGATION_TARGET" });
    }
    if (!profileAdapterTypes.includes(target)) {
      throw new DbtError(`Propagation target ${JSON.stringify(target)} is not declared by profile target ${JSON.stringify(profile?.targetName ?? "default")}`, {
        code: "ADAPTER_NOT_IN_PROFILE",
      });
    }
    if (target === "bigquery" && defaultAdapterType !== "bigquery") {
      throw new DbtError("BigQuery propagation requires BigQuery to be the profile's default adapter", { code: "INVALID_PROPAGATION_TARGET" });
    }
    if (defaultAdapterType === "bigquery" && target === "snowflake") {
      throw new DbtError("Snowflake propagation is not supported with a BigQuery default adapter", { code: "INVALID_PROPAGATION_TARGET" });
    }
    if (catalogRequiresSnowflake && target === "databricks") {
      throw new DbtError("Databricks propagation conflicts with a catalog that requires Snowflake", { code: "INVALID_PROPAGATION_TARGET" });
    }
    return target;
  }
  if (catalogRequiresSnowflake) {
    if (profileAdapterTypes.includes("snowflake")) return "snowflake";
    throw new DbtError("This catalog requires a Snowflake profile output for Lake Compute propagation", { code: "INVALID_PROPAGATION_TARGET" });
  }
  if (!profileAdapterTypes.includes("lakecompute")) return undefined;
  return ["snowflake", "databricks", "bigquery"].includes(defaultAdapterType) ? defaultAdapterType : undefined;
}

export function profileForNode(profile: DbtProfile, node: { config?: Record<string, unknown> }): DbtProfile {
  const adapterType = adapterTypeForNode(node, profile);
  return adapterType === profile.adapterType ? profile : profileForAdapterType(profile, adapterType);
}
