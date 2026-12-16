import { execFile as execFileCallback } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { isMap, isSeq, parseDocument, stringify } from "yaml";
import semver from "semver";
import { extract as extractTar, list as listTar } from "tar";
import nunjucks from "nunjucks";
import { DbtError } from "../core/errors.js";
import { yamlToJS } from "../core/yaml.js";
import { installJinjaExtensions } from "../core/jinja-extensions.js";
import { jinjaTojsonFilter } from "../core/jinja-serialization.js";
import { parsePythonLiteral, pythonBooleanValue, pythonNumberValue } from "../core/python-literal.js";
import { installNativeJinjaCaptureFilter, renderNativeJinjaExpression } from "../core/jinja-native.js";
import { DBT_VERSION } from "../core/version.js";
import { isDbtSecretEnvironmentVariable, redactDbtSecretValues } from "../config/environment.js";
import { resolveFeatureFlag } from "../config/feature-flags.js";
import type { DbtProject } from "../core/types.js";

const execFile = promisify(execFileCallback);
export const PACKAGE_SOURCE_KEYS = ["package", "git", "local", "private", "tarball"] as const;
const OMIT_DIRECTORIES = new Set([".git", "node_modules", "target", "dbt_packages"]);

export type PackageSource = (typeof PACKAGE_SOURCE_KEYS)[number];

export interface PackageProvenance {
  packageName: string;
  packageSource: PackageSource;
  version: string;
  gitUrl: string | null;
  gitRevision: string | null;
  localPath: string | null;
}

interface PackageSpec {
  source: PackageSource;
  value: string;
  installName?: string;
  version?: string[];
  versionValue?: string | number | string[];
  installPrerelease?: boolean;
  revision?: string;
  lockedVersion?: string;
  lockedRevision?: string;
  warnUnpinned?: boolean;
  subdirectory?: string;
  provider?: string;
  baseDirectory: string;
  raw: Record<string, unknown>;
}

interface PackageLockEntry {
  package?: string;
  git?: string;
  local?: string;
  private?: string;
  tarball?: string;
  name: string;
  version?: string;
  revision?: string;
  subdirectory?: string;
  provider?: string;
  "warn-unpinned"?: boolean;
}

interface PackageLockFile {
  packages: PackageLockEntry[];
  sha1_hash: string;
}

interface HubVersion {
  name?: string;
  packages?: unknown[];
  downloads?: {
    tarball?: string;
    sha1?: string;
    hub?: { tarball?: string; sha1?: string };
  };
}

interface HubPackage {
  versions?: Record<string, HubVersion>;
}

interface ResolvedPackage {
  spec: PackageSpec;
  name: string;
  sourceRoot: string;
  lock: PackageLockEntry;
  dependencies: PackageSpec[];
}

export interface PackageInstallOptions {
  upgrade?: boolean;
  lockOnly?: boolean;
  addPackages?: string[];
  packageSource?: "git" | "local";
  variables?: Record<string, unknown>;
}

export interface PackageInstallResult {
  count: number;
  lockPath: string;
  installed: boolean;
}

function asMapping(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function parseYaml(source: string, filePath: string): unknown {
  const document = parseDocument(source, { uniqueKeys: true, prettyErrors: true });
  if (document.errors.length > 0) {
    throw new DbtError(document.errors.map((error) => error.message).join("\n"), { code: "INVALID_PACKAGE_YAML", filePath });
  }
  return yamlToJS(() => document.toJS(), { code: "INVALID_PACKAGE_YAML", filePath });
}

function replacePackageSecrets(value: unknown, secrets: ReadonlyMap<string, string>): unknown {
  if (typeof value === "string") {
    let rendered = value;
    for (const [marker, secret] of secrets) rendered = rendered.replaceAll(marker, secret);
    return rendered;
  }
  if (Array.isArray(value)) return value.map((entry) => replacePackageSecrets(entry, secrets));
  if (typeof value === "object" && value !== null && !(value instanceof Date)) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, replacePackageSecrets(entry, secrets)]));
  }
  return value;
}

function renderPackageYaml(source: string, variables: Record<string, unknown>, filePath: string, usedEnvVars?: string[]): unknown {
  const raw = parseYaml(source, filePath);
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
    if (typeof name !== "string") throw new DbtError("env_var() in a package definition requires a string name", { code: "INVALID_PACKAGE_YAML", filePath });
    if (usedEnvVars && !usedEnvVars.includes(name)) usedEnvVars.push(name);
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
    if (typeof name !== "string") throw new DbtError("var() in a package definition requires a string name", { code: "INVALID_PACKAGE_YAML", filePath });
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
    throw new DbtError(`Cannot convert ${JSON.stringify(value)} to a boolean`, { code: "INVALID_PACKAGE_YAML", filePath });
  });
  environment.addFilter("as_number", (value: unknown) => {
    const converted = pythonNumberValue(value);
    if (converted !== undefined) return converted;
    throw new DbtError(`Cannot convert ${JSON.stringify(value)} to a number`, { code: "INVALID_PACKAGE_YAML", filePath });
  });
  environment.addFilter(
    "tojson",
    (value: unknown, ...arguments_: unknown[]) =>
      new nunjucks.runtime.SafeString(jinjaTojsonFilter(value, arguments_, { code: "INVALID_PACKAGE_YAML", filePath })),
  );
  const context: Record<string, unknown> = { env_var: envVar, var: variable, dbt_version: DBT_VERSION };
  context.builtins = { env_var: envVar, var: variable, dbt_version: DBT_VERSION };
  const renderValue = (value: unknown): unknown => {
    if (typeof value === "string") {
      if (!value.includes("{{") && !value.includes("%}") && !value.includes("{#")) return value;
      const expression = value.match(/^\s*\{\{\s*([\s\S]*?)\s*\}\}\s*$/);
      try {
        const rendered =
          expression?.[1] !== undefined ? renderNativeJinjaExpression(environment, expression[1], context) : environment.renderString(value, context);
        return replacePackageSecrets(rendered, secrets);
      } catch (error) {
        if (error instanceof DbtError) throw error;
        throw new DbtError(`Could not render package definition: ${error instanceof Error ? error.message : String(error)}`, {
          code: "INVALID_PACKAGE_YAML",
          filePath,
          cause: error,
        });
      }
    }
    if (Array.isArray(value)) return value.map(renderValue);
    if (typeof value === "object" && value !== null && !(value instanceof Date)) {
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, renderValue(entry)]));
    }
    return value;
  };
  return renderValue(raw);
}

function parsePackageSpec(value: unknown, baseDirectory: string, filePath: string): PackageSpec {
  const raw = asMapping(value);
  const sourceKeys = PACKAGE_SOURCE_KEYS.filter((key) => Object.hasOwn(raw, key));
  if (sourceKeys.length !== 1) {
    throw new DbtError("Each package must define exactly one source: package, git, local, private, or tarball", { code: "INVALID_PACKAGE_SPEC", filePath });
  }
  const source = sourceKeys[0];
  if (!source) throw new DbtError("Package source is missing", { code: "INVALID_PACKAGE_SPEC", filePath });
  const target = raw[source];
  if (typeof target !== "string" || target.length === 0) {
    throw new DbtError(`Package source ${source} must be a non-empty string`, { code: "INVALID_PACKAGE_SPEC", filePath });
  }
  const output: PackageSpec = { source, value: target, baseDirectory, raw };
  if (source === "package") {
    if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(target)) {
      throw new DbtError(`Hub package ${JSON.stringify(target)} must use namespace/name format`, { code: "INVALID_PACKAGE_SPEC", filePath });
    }
    const version = raw.version;
    if (typeof version === "string") {
      output.version = [version];
      output.versionValue = version;
    } else if (typeof version === "number") {
      output.version = [String(version)];
      output.versionValue = version;
    } else if (Array.isArray(version) && version.every((entry) => typeof entry === "string")) {
      output.version = version;
      output.versionValue = version;
    } else
      throw new DbtError(`Hub package ${JSON.stringify(target)} requires a version string or list of version constraints`, {
        code: "INVALID_PACKAGE_SPEC",
        filePath,
      });
    if (raw.install_prerelease !== undefined && typeof raw.install_prerelease !== "boolean") {
      throw new DbtError("install_prerelease must be a boolean", { code: "INVALID_PACKAGE_SPEC", filePath });
    }
    if (typeof raw.install_prerelease === "boolean") output.installPrerelease = raw.install_prerelease;
  } else {
    for (const [key, destination] of [
      ["revision", "revision"],
      ["subdirectory", "subdirectory"],
    ] as const) {
      const entry = raw[key];
      if (entry !== undefined && (typeof entry !== "string" || entry.length === 0)) {
        throw new DbtError(`${key} must be a non-empty string`, { code: "INVALID_PACKAGE_SPEC", filePath });
      }
      if (typeof entry === "string") output[destination] = entry;
    }
    const warnUnpinned = raw["warn-unpinned"];
    if (warnUnpinned !== undefined && typeof warnUnpinned !== "boolean") {
      throw new DbtError("warn-unpinned must be a boolean", { code: "INVALID_PACKAGE_SPEC", filePath });
    }
    if (typeof warnUnpinned === "boolean") output.warnUnpinned = warnUnpinned;
    const provider = raw.provider;
    if (provider !== undefined && typeof provider !== "string") throw new DbtError("provider must be a string", { code: "INVALID_PACKAGE_SPEC", filePath });
    if (typeof provider === "string") output.provider = provider;
    if (source === "private") {
      if (provider === undefined) {
        throw new DbtError("Private packages require a provider: github, gitlab, or ado", { code: "INVALID_PACKAGE_SPEC", filePath });
      }
      if (!["github", "gitlab", "ado", "azure_devops"].includes(provider)) {
        throw new DbtError(`Unsupported private package provider ${JSON.stringify(provider)}`, { code: "INVALID_PACKAGE_SPEC", filePath });
      }
    }
    if (source === "tarball" && raw.name !== undefined) {
      const installName = raw.name;
      if (typeof installName !== "string" || !/^[A-Za-z0-9_][A-Za-z0-9._-]{0,254}$/.test(installName)) {
        throw new DbtError("Tarball package name must be a safe directory name", { code: "INVALID_PACKAGE_SPEC", filePath });
      }
      output.installName = installName;
    }
  }
  return output;
}

async function readPackageDefinitions(directory: string, variables: Record<string, unknown>, usedEnvVars?: string[]): Promise<PackageSpec[]> {
  const packagePath = path.join(directory, "packages.yml");
  const dependenciesPath = path.join(directory, "dependencies.yml");
  const packageExists = await access(packagePath).then(
    () => true,
    () => false,
  );
  const dependenciesExists = await access(dependenciesPath).then(
    () => true,
    () => false,
  );
  const packageDefinitions = packageExists ? renderPackageYaml(await readFile(packagePath, "utf8"), variables, packagePath, usedEnvVars) : undefined;
  const dependencyDefinitions = dependenciesExists
    ? renderPackageYaml(await readFile(dependenciesPath, "utf8"), variables, dependenciesPath, usedEnvVars)
    : undefined;
  const packageList = packageDefinitions === undefined ? [] : asList(asMapping(packageDefinitions).packages);
  const dependencyList = dependencyDefinitions === undefined ? [] : asList(asMapping(dependencyDefinitions).packages);
  if (packageList.length > 0 && dependencyList.length > 0) {
    throw new DbtError("Package definitions cannot be non-empty in both packages.yml and dependencies.yml", {
      code: "INVALID_PACKAGE_CONFIG",
      filePath: dependenciesPath,
    });
  }
  const selected =
    packageList.length > 0
      ? packageList.map((entry) => ({ entry, filePath: packagePath }))
      : dependencyList.map((entry) => ({ entry, filePath: dependenciesPath }));
  return selected.map(({ entry, filePath }) => parsePackageSpec(entry, directory, filePath));
}

interface PackageDefinitionFile {
  filePath: string;
  exists: boolean;
  source: string;
  packages: unknown[];
}

async function readPackageDefinitionFile(filePath: string, variables: Record<string, unknown>, usedEnvVars?: string[]): Promise<PackageDefinitionFile> {
  let source: string;
  try {
    source = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { filePath, exists: false, source: "", packages: [] };
    throw error;
  }
  const parsed = asMapping(renderPackageYaml(source, variables, filePath, usedEnvVars));
  return { filePath, exists: true, source, packages: asList(parsed.packages) };
}

async function packageDefinitionFile(directory: string, variables: Record<string, unknown>, usedEnvVars?: string[]): Promise<PackageDefinitionFile> {
  const packages = await readPackageDefinitionFile(path.join(directory, "packages.yml"), variables, usedEnvVars);
  const dependencies = await readPackageDefinitionFile(path.join(directory, "dependencies.yml"), variables, usedEnvVars);
  if (packages.packages.length > 0 && dependencies.packages.length > 0) {
    throw new DbtError("Package definitions cannot be non-empty in both packages.yml and dependencies.yml", {
      code: "INVALID_PACKAGE_CONFIG",
      filePath: dependencies.filePath,
    });
  }
  if (packages.packages.length > 0) return packages;
  if (dependencies.packages.length > 0) return dependencies;
  if (packages.exists) return packages;
  if (dependencies.exists) return dependencies;
  return { ...packages, source: "packages: []\n" };
}

function gitRevisionSeparator(value: string): number {
  const scheme = value.indexOf("://");
  const pathStart = scheme >= 0 ? value.indexOf("/", scheme + 3) : value.startsWith("git@") ? value.indexOf(":", 4) : value.indexOf("/");
  const separator = value.lastIndexOf("@");
  return pathStart >= 0 && separator > pathStart && separator < value.length - 1 ? separator : -1;
}

function packageSpecFromArgument(value: string, source: PackageSource, directory: string, filePath: string): PackageSpec {
  let raw: Record<string, unknown>;
  if (source === "package") {
    const separator = value.lastIndexOf("@");
    if (separator <= 0 || separator === value.length - 1) {
      throw new DbtError("Hub packages use namespace/name@version syntax", { code: "INVALID_PACKAGE_SPEC", filePath });
    }
    raw = { package: value.slice(0, separator), version: value.slice(separator + 1) };
  } else if (source === "git") {
    const separator = gitRevisionSeparator(value);
    raw = {
      git: separator < 0 ? value : value.slice(0, separator),
      ...(separator < 0 ? {} : { revision: value.slice(separator + 1) }),
    };
  } else {
    raw = { local: value };
  }
  return parsePackageSpec(raw, directory, filePath);
}

function samePackage(left: PackageSpec, right: PackageSpec): boolean {
  if (left.source !== right.source) return false;
  if (left.source === "local") return path.resolve(left.baseDirectory, left.value) === path.resolve(right.baseDirectory, right.value);
  return left.value === right.value;
}

async function addPackageDefinitions(
  project: DbtProject,
  values: string[],
  source: "package" | "git" | "local",
  variables: Record<string, unknown>,
): Promise<string> {
  const file = await packageDefinitionFile(project.root, variables, project.config.usedEnvVars);
  const document = parseDocument(file.source, { uniqueKeys: true, prettyErrors: true });
  if (document.errors.length > 0) {
    throw new DbtError(document.errors.map((error) => error.message).join("\n"), { code: "INVALID_PACKAGE_YAML", filePath: file.filePath });
  }
  const root = yamlToJS(() => document.toJS(), { code: "INVALID_PACKAGE_YAML", filePath: file.filePath });
  if (root !== null && root !== undefined && (typeof root !== "object" || Array.isArray(root))) {
    throw new DbtError("Package definitions must be a YAML mapping", { code: "INVALID_PACKAGE_YAML", filePath: file.filePath });
  }
  let packageNode = document.get("packages", true);
  if (packageNode === undefined || packageNode === null) {
    document.set("packages", []);
    packageNode = document.get("packages", true);
  }
  if (!isSeq(packageNode)) throw new DbtError("Package definitions must include a packages list", { code: "INVALID_PACKAGE_YAML", filePath: file.filePath });
  const currentEntries = asList(asMapping(renderPackageYaml(file.source, variables, file.filePath, project.config.usedEnvVars)).packages);
  for (const value of values) {
    const addition = packageSpecFromArgument(value, source, project.root, file.filePath);
    const currentSpecs = currentEntries.map((entry) => parsePackageSpec(entry, project.root, file.filePath));
    const existingIndex = currentSpecs.findIndex((candidate) => samePackage(candidate, addition));
    if (existingIndex < 0) {
      packageNode.add(document.createNode(addition.raw));
      currentEntries.push(addition.raw);
      continue;
    }
    const existingNode = packageNode.items[existingIndex];
    if (!isMap(existingNode)) {
      packageNode.items[existingIndex] = document.createNode(addition.raw);
      currentEntries[existingIndex] = addition.raw;
      continue;
    }
    for (const [key, entry] of Object.entries(addition.raw)) existingNode.set(key, entry);
    if (addition.source === "git" && addition.revision === undefined) existingNode.delete("revision");
    currentEntries[existingIndex] = { ...asMapping(currentEntries[existingIndex]), ...addition.raw };
  }
  await writeFile(file.filePath, document.toString({ lineWidth: 0 }), "utf8");
  return file.filePath;
}

function gitUrlWithoutCredentials(value: string): string {
  try {
    const url = new URL(value);
    if ((url.protocol === "http:" || url.protocol === "https:") && (url.username || url.password)) {
      url.username = "";
      url.password = "";
      return url.toString();
    }
  } catch {
    const credentials = /^(https?:\/\/)[^/@\s]*@/i.exec(value);
    if (credentials?.[1]) return `${credentials[1]}${value.slice(credentials[0].length)}`;
    // Non-URL Git forms such as git@host:owner/repo.git do not carry HTTP credentials.
  }
  return value;
}

function serializePackageForHash(spec: PackageSpec, includeGitCredentials = false): string {
  const result: Record<string, unknown> = {};
  if (spec.source === "package") {
    result.package = spec.value;
    if (spec.versionValue !== undefined) result.version = spec.versionValue;
    else if (spec.version !== undefined) result.version = spec.version.length === 1 ? spec.version[0] : spec.version;
    if (spec.installPrerelease !== undefined) result.install_prerelease = spec.installPrerelease;
  } else if (spec.source === "git") {
    result.git = includeGitCredentials ? spec.value : gitUrlWithoutCredentials(spec.value);
    if (spec.revision !== undefined) result.revision = spec.revision;
    if (spec.warnUnpinned !== undefined) result["warn-unpinned"] = spec.warnUnpinned;
    if (spec.subdirectory !== undefined) result.subdirectory = spec.subdirectory;
  } else if (spec.source === "local") {
    result.local = spec.value;
  } else if (spec.source === "private") {
    result.private = spec.value;
    if (spec.provider !== undefined) result.provider = spec.provider === "azure_devops" ? "ado" : spec.provider;
    if (spec.revision !== undefined) result.revision = spec.revision;
    if (spec.warnUnpinned !== undefined) result["warn-unpinned"] = spec.warnUnpinned;
    if (spec.subdirectory !== undefined) result.subdirectory = spec.subdirectory;
  } else {
    result.tarball = spec.value;
    if (spec.installName !== undefined) result.name = spec.installName;
  }
  return JSON.stringify(result);
}

function packageConfigHash(specs: PackageSpec[], includeGitCredentials = false): string {
  const serialized = specs
    .map((spec) => serializePackageForHash(spec, includeGitCredentials))
    .sort()
    .join("\n");
  return createHash("sha1").update(serialized).digest("hex");
}

function packageKey(spec: PackageSpec): string {
  if (spec.source === "package") return `hub:${spec.value}`;
  if (spec.source === "local") return `local:${path.resolve(spec.baseDirectory, spec.value)}`;
  if (spec.source === "private") return `private:${spec.provider ?? "github"}:${spec.value}:${spec.subdirectory ?? ""}`;
  const value = spec.source === "git" ? gitUrlWithoutCredentials(spec.value) : spec.value;
  return `${spec.source}:${value}:${spec.subdirectory ?? ""}`;
}

async function fetchJson<T>(url: string, description: string): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, { headers: { accept: "application/json", "user-agent": "dbt-typescript" } });
  } catch (error) {
    throw new DbtError(`Could not connect to ${description}: ${error instanceof Error ? error.message : String(error)}`, {
      code: "PACKAGE_FETCH_FAILED",
      cause: error,
    });
  }
  if (!response.ok) throw new DbtError(`${description} returned HTTP ${response.status}`, { code: "PACKAGE_FETCH_FAILED" });
  try {
    return (await response.json()) as T;
  } catch (error) {
    throw new DbtError(`${description} returned invalid JSON`, { code: "PACKAGE_FETCH_FAILED", cause: error });
  }
}

async function fetchBytes(url: string, description: string, headers: Record<string, string> = {}): Promise<Uint8Array> {
  let response: Response;
  try {
    response = await fetch(url, { headers: { "user-agent": "dbt-typescript", ...headers } });
  } catch (error) {
    throw new DbtError(`Could not download ${description}: ${error instanceof Error ? error.message : String(error)}`, {
      code: "PACKAGE_FETCH_FAILED",
      cause: error,
    });
  }
  if (!response.ok) throw new DbtError(`${description} returned HTTP ${response.status}`, { code: "PACKAGE_FETCH_FAILED" });
  return new Uint8Array(await response.arrayBuffer());
}

async function extractArchive(archivePath: string, destination: string): Promise<void> {
  const firstComponents = new Set<string>();
  let hasTopLevelFile = false;
  await listTar({
    file: archivePath,
    onEntry: (entry) => {
      const segments = entry.path.split("/").filter(Boolean);
      if (segments.length === 0) return;
      firstComponents.add(segments[0] ?? "");
      if (segments.length === 1 && entry.type !== "Directory") hasTopLevelFile = true;
    },
  });
  const strip = firstComponents.size === 1 && !hasTopLevelFile ? 1 : 0;
  await mkdir(destination, { recursive: true });
  await extractTar({ file: archivePath, cwd: destination, strip, strict: true, maxDepth: 64 });
}

async function downloadTarball(url: string, destination: string, expectedSha1?: string, headers: Record<string, string> = {}): Promise<string> {
  const bytes = await fetchBytes(url, "package tarball", headers);
  if (expectedSha1) {
    const actualSha1 = createHash("sha1").update(bytes).digest("hex");
    if (actualSha1.toLowerCase() !== expectedSha1.toLowerCase()) {
      throw new DbtError(`Package tarball checksum did not match the registry value`, { code: "PACKAGE_CHECKSUM_MISMATCH" });
    }
  }
  const archivePath = path.join(destination, `package-${randomUUID()}.tgz`);
  await writeFile(archivePath, bytes);
  const packageRoot = path.join(destination, "package");
  await extractArchive(archivePath, packageRoot);
  await rm(archivePath, { force: true });
  return packageRoot;
}

function redactGitUrlCredentials(value: string): string {
  return value.replace(/([A-Za-z][A-Za-z\d+.-]*:\/\/)[^/@\s]*@/g, "$1*****@");
}

async function runGit(args: string[], cwd?: string): Promise<string> {
  try {
    const result = await execFile("git", args, {
      ...(cwd ? { cwd } : {}),
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      timeout: 5 * 60 * 1000,
      maxBuffer: 16 * 1024 * 1024,
    });
    return result.stdout.trim();
  } catch (error) {
    const details = error instanceof Error ? error.message : String(error);
    const safeDetails = redactGitUrlCredentials(redactDbtSecretValues(details));
    throw new DbtError(`Git package operation failed: ${safeDetails}`, { code: "PACKAGE_GIT_FAILED", cause: new Error(safeDetails) });
  }
}

interface GitAuthentication {
  url: string;
  environment: NodeJS.ProcessEnv;
  sensitiveValues: string[];
}

function gitAuthenticationForUrl(value: string): GitAuthentication {
  if (!/^https?:\/\//i.test(value)) return { url: value, environment: {}, sensitiveValues: [] };
  let url: URL;
  try {
    url = new URL(value);
  } catch (error) {
    throw new DbtError("Git package URL must be a valid HTTP or HTTPS URL", { code: "INVALID_PACKAGE_SPEC", cause: error });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { url: value, environment: {}, sensitiveValues: [] };
  }
  if (!url.username && !url.password) return { url: value, environment: {}, sensitiveValues: [] };

  let username: string;
  let password: string;
  try {
    username = decodeURIComponent(url.username);
    password = decodeURIComponent(url.password);
  } catch (error) {
    throw new DbtError("Git package URL contains invalid encoded credentials", { code: "INVALID_PACKAGE_SPEC", cause: error });
  }
  if (/[\r\n\0]/.test(username) || /[\r\n\0]/.test(password)) {
    throw new DbtError("Git package URL credentials cannot contain line breaks", { code: "INVALID_PACKAGE_SPEC" });
  }

  const environment: NodeJS.ProcessEnv = {};
  const prefix = `DBT_TYPESCRIPT_GIT_${randomUUID().replaceAll("-", "").toUpperCase()}`;
  const usernameVariable = `${prefix}_USERNAME`;
  const passwordVariable = `${prefix}_PASSWORD`;
  environment[usernameVariable] = username;
  environment[passwordVariable] = password;

  const configuredCount = process.env.GIT_CONFIG_COUNT ?? "0";
  const existingCount = /^\d+$/.test(configuredCount) ? Number(configuredCount) : Number.NaN;
  if (!Number.isSafeInteger(existingCount) || existingCount < 0 || existingCount > Number.MAX_SAFE_INTEGER - 2) {
    throw new DbtError("GIT_CONFIG_COUNT must be a non-negative integer when using an authenticated Git URL", { code: "PACKAGE_GIT_FAILED" });
  }
  const configKey = `credential.${url.protocol}//${url.host}.helper`;
  const helper = `!f() { if [ "$1" = get ]; then printf 'username=%s\\npassword=%s\\n' "$${usernameVariable}" "$${passwordVariable}"; fi; }; f`;
  environment.GIT_CONFIG_COUNT = String(existingCount + 2);
  environment[`GIT_CONFIG_KEY_${existingCount}`] = configKey;
  environment[`GIT_CONFIG_VALUE_${existingCount}`] = "";
  environment[`GIT_CONFIG_KEY_${existingCount + 1}`] = configKey;
  environment[`GIT_CONFIG_VALUE_${existingCount + 1}`] = helper;

  return {
    url: gitUrlWithoutCredentials(value),
    environment,
    sensitiveValues: [username, password, url.username, url.password].filter((entry) => entry.length > 0),
  };
}

async function runAuthenticatedGit(args: string[], authentication: GitAuthentication, cwd?: string): Promise<string> {
  try {
    const result = await execFile("git", args, {
      ...(cwd ? { cwd } : {}),
      env: { ...process.env, ...authentication.environment, GIT_TERMINAL_PROMPT: "0" },
      timeout: 5 * 60 * 1000,
      maxBuffer: 16 * 1024 * 1024,
    });
    return result.stdout.trim();
  } catch (error) {
    const details = error instanceof Error ? error.message : String(error);
    const safeDetails = authentication.sensitiveValues.reduce(
      (message, secret) => message.split(secret).join("*****"),
      redactGitUrlCredentials(redactDbtSecretValues(details)),
    );
    throw new DbtError(`Git package operation failed: ${safeDetails}`, { code: "PACKAGE_GIT_FAILED", cause: new Error(safeDetails) });
  }
}

function privateGitUrl(spec: PackageSpec): string {
  const provider = spec.provider ?? "github";
  if (provider === "github") return `git@github.com:${spec.value}.git`;
  if (provider === "gitlab") return `git@gitlab.com:${spec.value}.git`;
  if (provider === "ado" || provider === "azure_devops") return `git@ssh.dev.azure.com:v3/${spec.value}`;
  throw new DbtError(`Private package provider ${JSON.stringify(provider)} needs a managed provider connection`, {
    code: "PRIVATE_PACKAGE_PROVIDER_UNAVAILABLE",
  });
}

function packageRootFromSubdirectory(repositoryRoot: string, subdirectory?: string): string {
  const root = path.resolve(repositoryRoot);
  const selected = path.resolve(root, subdirectory ?? ".");
  const relative = path.relative(root, selected);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new DbtError("Package subdirectory must stay inside the Git repository", { code: "INVALID_PACKAGE_SPEC" });
  }
  return selected;
}

interface GitHubRepository {
  owner: string;
  repo: string;
  token?: string;
}

function githubRepositoryForPackage(spec: PackageSpec): GitHubRepository | undefined {
  if (spec.source === "private") {
    if ((spec.provider ?? "github") !== "github") return undefined;
    const [owner, rawRepo, extra] = spec.value.replace(/\.git$/, "").split("/");
    if (owner && rawRepo && extra === undefined) return { owner, repo: rawRepo };
    return undefined;
  }

  let host: string | undefined;
  let owner: string | undefined;
  let repo: string | undefined;
  let token: string | undefined;
  if (spec.value.startsWith("https://") || spec.value.startsWith("ssh://")) {
    try {
      const url = new URL(spec.value);
      host = url.hostname.toLowerCase();
      const segments = url.pathname.split("/").filter(Boolean);
      owner = segments[0];
      repo = segments[1]?.replace(/\.git$/, "");
      if (url.protocol === "https:") {
        const username = url.username ? decodeURIComponent(url.username) : "";
        const password = url.password ? decodeURIComponent(url.password) : "";
        token = password || username || undefined;
      }
      if (segments.length !== 2) return undefined;
    } catch {
      return undefined;
    }
  } else {
    const match = /^git@([^:]+):([^/]+)\/([^/]+?)(?:\.git)?$/.exec(spec.value);
    if (!match) return undefined;
    host = match[1]?.toLowerCase();
    owner = match[2];
    repo = match[3];
  }
  if (host !== "github.com" || !owner || !repo) return undefined;
  if (![owner, repo].every((part) => /^[A-Za-z0-9_.-]+$/.test(part))) return undefined;
  return { owner, repo, ...(token ? { token } : {}) };
}

async function resolveGitHubRevision(repository: GitHubRepository, revision: string): Promise<string> {
  const escape = (value: string): string => value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
  const query = `{ repository(owner: "${escape(repository.owner)}", name: "${escape(repository.repo)}") { tag_ref: ref(qualifiedName: "refs/tags/${escape(revision)}") { target { oid } } object_ref: object(expression: "${escape(revision)}") { oid } } }`;
  const token = repository.token || process.env.GITHUB_TOKEN;
  let response: Response;
  try {
    response = await fetch("https://api.github.com/graphql", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "dbt-typescript",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ query }),
    });
  } catch (error) {
    throw new DbtError(`GitHub ref lookup failed: ${error instanceof Error ? error.message : String(error)}`, { code: "PACKAGE_FETCH_FAILED", cause: error });
  }
  if (!response.ok) throw new DbtError(`GitHub ref lookup returned HTTP ${response.status}`, { code: "PACKAGE_FETCH_FAILED" });
  let payload: Record<string, unknown>;
  try {
    payload = asMapping(await response.json());
  } catch (error) {
    throw new DbtError("GitHub ref lookup returned invalid JSON", { code: "PACKAGE_FETCH_FAILED", cause: error });
  }
  if (Array.isArray(payload.errors) && payload.errors.length > 0) {
    throw new DbtError("GitHub ref lookup did not resolve the requested revision", { code: "PACKAGE_FETCH_FAILED" });
  }
  const data = asMapping(payload.data);
  const repositoryData = asMapping(data.repository);
  const tagRef = asMapping(repositoryData.tag_ref);
  const target = asMapping(tagRef.target);
  const objectRef = asMapping(repositoryData.object_ref);
  const sha = typeof target.oid === "string" ? target.oid : objectRef.oid;
  if (typeof sha !== "string" || !/^[a-f0-9]{40}$/i.test(sha)) {
    throw new DbtError(`GitHub could not resolve ${repository.owner}/${repository.repo} revision ${JSON.stringify(revision)}`, {
      code: "PACKAGE_FETCH_FAILED",
    });
  }
  return sha;
}

async function resolveGitHubArchive(
  spec: PackageSpec,
  tempDirectory: string,
  variables: Record<string, unknown>,
  usedEnvVars?: string[],
): Promise<ResolvedPackage | undefined> {
  const repository = githubRepositoryForPackage(spec);
  if (!repository) return undefined;
  const requestedRevision = spec.lockedRevision?.trim() || spec.revision?.trim() || "HEAD";
  const revision = /^[a-f0-9]{40}$/i.test(requestedRevision) ? requestedRevision : await resolveGitHubRevision(repository, requestedRevision);
  const workspace = path.join(tempDirectory, `git-archive-${randomUUID()}`);
  await mkdir(workspace, { recursive: true });
  const url = `https://github.com/${repository.owner}/${repository.repo}/archive/${revision}.tar.gz`;
  const token = repository.token || process.env.GITHUB_TOKEN;
  const archiveRoot = await downloadTarball(url, workspace, undefined, token ? { authorization: `Bearer ${token}` } : {});
  const sourceRoot = packageRootFromSubdirectory(archiveRoot, spec.subdirectory);
  const name = await readProjectName(sourceRoot);
  const dependencies = await readInstalledPackageDependencies(sourceRoot, variables, usedEnvVars);
  return { spec, name, sourceRoot, lock: lockEntryFor(spec, name, revision), dependencies };
}

async function readProjectName(directory: string): Promise<string> {
  const projectPath = path.join(directory, "dbt_project.yml");
  let project: unknown;
  try {
    project = parseYaml(await readFile(projectPath, "utf8"), projectPath);
  } catch (error) {
    if (error instanceof DbtError) throw error;
    throw new DbtError(`Package does not contain dbt_project.yml at ${directory}`, { code: "INVALID_DBT_PACKAGE", filePath: projectPath, cause: error });
  }
  const name = asMapping(project).name;
  if (typeof name !== "string" || !/^[a-z_][a-z0-9_]*$/.test(name)) {
    throw new DbtError(`Package project name in ${projectPath} must contain lowercase letters, digits, and underscores`, {
      code: "INVALID_DBT_PACKAGE",
      filePath: projectPath,
    });
  }
  return name;
}

async function readInstalledPackageDependencies(directory: string, variables: Record<string, unknown>, usedEnvVars?: string[]): Promise<PackageSpec[]> {
  return readPackageDefinitions(directory, variables, usedEnvVars);
}

function lockEntryFor(spec: PackageSpec, name: string, revisionOrVersion?: string): PackageLockEntry {
  if (spec.source === "package") return { package: spec.value, name, version: revisionOrVersion ?? "" };
  if (spec.source === "git")
    return {
      git: gitUrlWithoutCredentials(spec.value),
      name,
      revision: revisionOrVersion ?? spec.lockedRevision ?? spec.revision ?? "HEAD",
      ...(spec.warnUnpinned === undefined ? {} : { "warn-unpinned": spec.warnUnpinned }),
      ...(spec.subdirectory === undefined ? {} : { subdirectory: spec.subdirectory }),
    };
  if (spec.source === "local") {
    const localPath = path.relative(spec.baseDirectory, path.resolve(spec.baseDirectory, spec.value)).split(path.sep).join("/");
    return { local: localPath, name };
  }
  if (spec.source === "private")
    return {
      private: spec.value,
      name,
      revision: revisionOrVersion ?? spec.lockedRevision ?? spec.revision ?? "HEAD",
      ...(spec.provider === undefined ? {} : { provider: spec.provider === "azure_devops" ? "ado" : spec.provider }),
      ...(spec.warnUnpinned === undefined ? {} : { "warn-unpinned": spec.warnUnpinned }),
      ...(spec.subdirectory === undefined ? {} : { subdirectory: spec.subdirectory }),
    };
  return { tarball: spec.value, name: spec.installName ?? name };
}

function lockSpec(entry: PackageLockEntry, root: string): PackageSpec {
  const raw: Record<string, unknown> = {};
  let source: PackageSource;
  let value: string;
  if (entry.package !== undefined) {
    source = "package";
    value = entry.package;
    raw.package = value;
    raw.version = entry.version;
  } else if (entry.git !== undefined) {
    source = "git";
    value = entry.git;
    raw.git = value;
    raw.revision = entry.revision;
  } else if (entry.local !== undefined) {
    source = "local";
    value = entry.local;
    raw.local = value;
  } else if (entry.private !== undefined) {
    source = "private";
    value = entry.private;
    raw.private = value;
    raw.revision = entry.revision;
  } else if (entry.tarball !== undefined) {
    source = "tarball";
    value = entry.tarball;
    raw.tarball = value;
    raw.name = entry.name;
  } else throw new DbtError("A package-lock.yml entry has no package source", { code: "INVALID_PACKAGE_LOCK" });
  if (entry.subdirectory !== undefined) raw.subdirectory = entry.subdirectory;
  if (entry.provider !== undefined) raw.provider = entry.provider;
  if (entry["warn-unpinned"] !== undefined) raw["warn-unpinned"] = entry["warn-unpinned"];
  const spec: PackageSpec = { source, value, baseDirectory: root, raw };
  if (source === "package" && entry.version !== undefined) {
    spec.version = [entry.version];
    spec.versionValue = entry.version;
  }
  if ((source === "git" || source === "private") && entry.revision !== undefined) spec.revision = entry.revision;
  if (source === "tarball") spec.installName = entry.name;
  if (entry.subdirectory !== undefined) spec.subdirectory = entry.subdirectory;
  if (entry.provider !== undefined) spec.provider = entry.provider;
  if (entry["warn-unpinned"] !== undefined) spec.warnUnpinned = entry["warn-unpinned"];
  return spec;
}

async function readPackageLock(lockPath: string): Promise<PackageLockFile | undefined> {
  try {
    const raw = asMapping(parseYaml(await readFile(lockPath, "utf8"), lockPath));
    const entries = asList(raw.packages).map((item) => {
      const candidate = asMapping(item);
      const name = candidate.name;
      if (typeof name !== "string")
        throw new DbtError("Every package-lock.yml entry must include a package name", { code: "INVALID_PACKAGE_LOCK", filePath: lockPath });
      const entry: PackageLockEntry = { name };
      for (const key of ["package", "git", "local", "private", "tarball", "version", "revision", "subdirectory", "provider", "warn-unpinned"] as const) {
        const value = candidate[key];
        if (typeof value === "string") Object.assign(entry, { [key]: value });
        else if (typeof value === "boolean" && key === "warn-unpinned") entry["warn-unpinned"] = value;
      }
      return entry;
    });
    return { packages: entries, sha1_hash: typeof raw.sha1_hash === "string" ? raw.sha1_hash : "" };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function informationSchemaGitUrl(value: string): string {
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString().replace(/\/$/, "");
  } catch {
    const scpUrl = /^(?:[^@]+@)?([^:]+):(.+)$/.exec(value);
    return scpUrl ? `git@${scpUrl[1]}:${scpUrl[2]}` : value;
  }
}

export async function packageProvenanceForProjects(project: DbtProject, resourceProjects: readonly DbtProject[]): Promise<PackageProvenance[]> {
  const lock = await readPackageLock(path.join(project.root, "package-lock.yml"));
  const entries = new Map((lock?.packages ?? []).map((entry) => [entry.name, entry]));
  return resourceProjects.map((resourceProject) => {
    const isRootProject = path.resolve(resourceProject.root) === path.resolve(project.root);
    const entry = isRootProject ? undefined : (entries.get(path.basename(resourceProject.root)) ?? entries.get(resourceProject.config.name));
    const source = entry ? (PACKAGE_SOURCE_KEYS.find((key) => Object.hasOwn(entry, key)) ?? "package") : isRootProject ? "local" : "package";
    let gitUrl: string | null = null;
    if (entry?.git) gitUrl = informationSchemaGitUrl(entry.git);
    else if (entry?.private) {
      try {
        gitUrl = informationSchemaGitUrl(
          privateGitUrl({
            source: "private",
            value: entry.private,
            baseDirectory: project.root,
            raw: {},
            ...(entry.provider === undefined ? {} : { provider: entry.provider }),
          }),
        );
      } catch {
        gitUrl = entry.private;
      }
    }
    return {
      packageName: resourceProject.config.name,
      packageSource: source,
      version: source === "package" && entry?.version ? entry.version : resourceProject.config.version,
      gitUrl,
      gitRevision: entry?.revision ?? null,
      localPath: source === "local" ? (entry?.local ?? resourceProject.root) : null,
    };
  });
}

async function getHubPackage(packageName: string): Promise<HubPackage> {
  const baseUrl = (process.env.DBT_ENGINE_PACKAGE_HUB_URL ?? "https://hub.getdbt.com").replace(/\/$/, "");
  const [namespace, name] = packageName.split("/");
  const url = `${baseUrl}/api/v1/${encodeURIComponent(namespace ?? "")}/${encodeURIComponent(name ?? "")}.json`;
  return fetchJson<HubPackage>(url, `dbt package registry for ${packageName}`);
}

function hubVersionSatisfies(version: string, constraints: string[], includePrerelease: boolean): boolean {
  const range = constraints.join(" ");
  return semver.satisfies(version, range, { includePrerelease });
}

function selectHubVersion(packageName: string, versions: Record<string, HubVersion>, constraints: string[], includePrerelease: boolean): [string, HubVersion] {
  const validVersions = Object.keys(versions).filter((version) => semver.valid(version) !== null);
  const range = constraints.join(" ");
  const selected = semver.maxSatisfying(validVersions, range, { includePrerelease });
  if (!selected) throw new DbtError(`No published version of ${packageName} satisfies ${constraints.join(" and ")}`, { code: "PACKAGE_VERSION_NOT_FOUND" });
  const entry = versions[selected];
  if (!entry) throw new DbtError(`Registry version ${selected} for ${packageName} has no package metadata`, { code: "PACKAGE_VERSION_NOT_FOUND" });
  return [selected, entry];
}

async function resolveHub(spec: PackageSpec, exactVersion?: string, tempDirectory?: string): Promise<ResolvedPackage> {
  const registry = await getHubPackage(spec.value);
  const versions = registry.versions ?? {};
  const constraints = exactVersion ? [exactVersion] : (spec.version ?? []);
  if (constraints.length === 0) throw new DbtError(`Hub package ${spec.value} requires a version`, { code: "INVALID_PACKAGE_SPEC" });
  const ranges = constraints.map((constraint) => semver.validRange(constraint));
  if (ranges.some((value) => value === null))
    throw new DbtError(`Hub package ${spec.value} has an invalid semantic version constraint`, { code: "INVALID_PACKAGE_SPEC" });
  const includePrerelease =
    Boolean(spec.installPrerelease) || constraints.some((constraint) => semver.valid(constraint) !== null && semver.prerelease(constraint) !== null);
  const [version, versionEntry] = selectHubVersion(spec.value, versions, constraints, includePrerelease);
  if (!hubVersionSatisfies(version, constraints, includePrerelease))
    throw new DbtError(`Hub registry selected incompatible version ${version} for ${spec.value}`, { code: "PACKAGE_VERSION_NOT_FOUND" });
  const download = versionEntry.downloads?.hub ?? versionEntry.downloads;
  const tarballUrl = download?.tarball ?? versionEntry.downloads?.tarball;
  if (!tarballUrl) throw new DbtError(`Hub version ${spec.value}@${version} has no download URL`, { code: "PACKAGE_FETCH_FAILED" });
  const parent = tempDirectory ?? (await mkdtemp(path.join(os.tmpdir(), "dbt-typescript-package-")));
  const workspace = path.join(parent, `hub-${randomUUID()}`);
  await mkdir(workspace, { recursive: true });
  const sourceRoot = await downloadTarball(tarballUrl, workspace, download?.sha1 ?? versionEntry.downloads?.sha1);
  const name = versionEntry.name ?? (await readProjectName(sourceRoot));
  const dependencies = asList(versionEntry.packages).map((entry) => parsePackageSpec(entry, sourceRoot, `${spec.value}@${version}`));
  return {
    spec,
    name,
    sourceRoot,
    lock: lockEntryFor(spec, name, version),
    dependencies,
  };
}

async function resolveGit(spec: PackageSpec, tempDirectory: string, variables: Record<string, unknown>, usedEnvVars?: string[]): Promise<ResolvedPackage> {
  if (resolveFeatureFlag("git_deps_fast_path")) {
    try {
      const packageFromArchive = await resolveGitHubArchive(spec, tempDirectory, variables, usedEnvVars);
      if (packageFromArchive) return packageFromArchive;
    } catch {
      // Fall through to git so package installs remain available when the archive path cannot resolve.
    }
  }
  const repositoryPath = path.join(tempDirectory, `git-${randomUUID()}`);
  const url = spec.source === "private" ? privateGitUrl(spec) : spec.value;
  const authentication = gitAuthenticationForUrl(url);
  await runAuthenticatedGit(["clone", "--quiet", "--no-checkout", authentication.url, repositoryPath], authentication);
  const revisionToCheckout = spec.lockedRevision ?? spec.revision;
  if (revisionToCheckout) await runAuthenticatedGit(["checkout", "--quiet", revisionToCheckout], authentication, repositoryPath);
  else await runGit(["checkout", "--quiet", "HEAD"], repositoryPath);
  const revision = await runAuthenticatedGit(["rev-parse", "HEAD"], authentication, repositoryPath);
  const sourceRoot = packageRootFromSubdirectory(repositoryPath, spec.subdirectory);
  const name = await readProjectName(sourceRoot);
  const dependencies = await readInstalledPackageDependencies(sourceRoot, variables, usedEnvVars);
  return { spec, name, sourceRoot, lock: lockEntryFor(spec, name, revision), dependencies };
}

async function resolveLocal(spec: PackageSpec, root: string, variables: Record<string, unknown>, usedEnvVars?: string[]): Promise<ResolvedPackage> {
  const sourceRoot = path.resolve(spec.baseDirectory, spec.value);
  const name = await readProjectName(sourceRoot);
  const dependencies = await readInstalledPackageDependencies(sourceRoot, variables, usedEnvVars);
  const localPath = path.relative(root, sourceRoot).split(path.sep).join("/");
  return { spec, name, sourceRoot, lock: { local: localPath, name }, dependencies };
}

async function resolveTarball(spec: PackageSpec, tempDirectory: string, variables: Record<string, unknown>, usedEnvVars?: string[]): Promise<ResolvedPackage> {
  const workspace = path.join(tempDirectory, `tarball-${randomUUID()}`);
  await mkdir(workspace, { recursive: true });
  const sourceRoot = await downloadTarball(spec.value, workspace);
  const name = await readProjectName(sourceRoot);
  const dependencies = await readInstalledPackageDependencies(sourceRoot, variables, usedEnvVars);
  return { spec, name, sourceRoot, lock: lockEntryFor(spec, name), dependencies };
}

function mergeHubConstraints(specs: PackageSpec[]): PackageSpec {
  const first = specs[0];
  if (first?.source !== "package") throw new DbtError("Cannot resolve an empty Hub package group", { code: "INVALID_PACKAGE_SPEC" });
  const version = specs.flatMap((spec) => spec.version ?? []);
  const installPrerelease = specs.some((spec) => spec.installPrerelease === true);
  return { ...first, version, ...(installPrerelease ? { installPrerelease: true } : {}) };
}

function lockedEntriesByPackage(root: string, entries: PackageLockEntry[]): Map<string, PackageLockEntry> {
  return new Map(
    entries.map((entry) => {
      const spec = lockSpec(entry, root);
      return [packageKey(spec), entry];
    }),
  );
}

function applyLockedRevision(spec: PackageSpec, lockEntries?: Map<string, PackageLockEntry>): PackageSpec {
  const entry = lockEntries?.get(packageKey(spec));
  if (!entry) return spec;
  if (spec.source === "package" && entry.version !== undefined) return { ...spec, lockedVersion: entry.version };
  if ((spec.source === "git" || spec.source === "private") && entry.revision !== undefined) return { ...spec, lockedRevision: entry.revision };
  return spec;
}

async function resolveDependencyTree(
  root: string,
  initialSpecs: PackageSpec[],
  variables: Record<string, unknown>,
  tempDirectory: string,
  usedEnvVars?: string[],
  lockEntries?: Map<string, PackageLockEntry>,
): Promise<ResolvedPackage[]> {
  const resolved = new Map<string, ResolvedPackage>();
  const hubConstraints = new Map<string, PackageSpec[]>();
  const processedVersions = new Set<string>();
  const processedSources = new Set<string>();
  let queue = initialSpecs;
  let iterations = 0;
  while (queue.length > 0) {
    iterations += 1;
    if (iterations > 100) throw new DbtError("Package dependencies exceeded 100 resolution steps", { code: "PACKAGE_DEPENDENCY_CYCLE" });
    const groups = new Map<string, PackageSpec[]>();
    for (const unpinnedSpec of queue) {
      const spec = applyLockedRevision(unpinnedSpec, lockEntries);
      const key = packageKey(spec);
      if (spec.source === "package") {
        const current = hubConstraints.get(key) ?? [];
        hubConstraints.set(key, [...current, spec]);
        groups.set(key, hubConstraints.get(key) ?? []);
      } else if (!processedSources.has(key)) {
        groups.set(key, [...(groups.get(key) ?? []), spec]);
      }
    }
    queue = [];
    const nextDependencies: PackageSpec[] = [];
    for (const [key, group] of groups) {
      const first = group[0];
      if (!first) continue;
      if (first.source === "package") {
        const merged = mergeHubConstraints(group);
        const candidate = await resolveHub(merged, merged.lockedVersion, tempDirectory);
        const previous = resolved.get(key);
        const version = candidate.lock.version ?? "";
        if (previous?.lock.version === version || processedVersions.has(`${key}@${version}`)) continue;
        resolved.set(key, candidate);
        processedVersions.add(`${key}@${version}`);
        nextDependencies.push(...candidate.dependencies);
      } else {
        processedSources.add(key);
        const candidate =
          first.source === "local"
            ? await resolveLocal(first, root, variables, usedEnvVars)
            : first.source === "git" || first.source === "private"
              ? await resolveGit(first, tempDirectory, variables, usedEnvVars)
              : await resolveTarball(first, tempDirectory, variables, usedEnvVars);
        if (!resolved.has(key)) resolved.set(key, candidate);
        nextDependencies.push(...candidate.dependencies);
      }
    }
    queue = nextDependencies;
  }

  const uniqueByName = new Map<string, ResolvedPackage>();
  for (const entry of resolved.values()) {
    if (!uniqueByName.has(entry.name)) uniqueByName.set(entry.name, entry);
  }
  return [...uniqueByName.values()].sort((left, right) => left.name.localeCompare(right.name));
}

function resolveLockedPackages(root: string, entries: PackageLockEntry[]): PackageSpec[] {
  return entries.map((entry) => lockSpec(entry, root));
}

async function installPackageTree(project: DbtProject, packages: ResolvedPackage[]): Promise<void> {
  const installPath = path.resolve(project.root, project.config.packagesInstallPath);
  const relative = path.relative(project.root, installPath);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new DbtError("packages-install-path must be a directory inside the project", { code: "INVALID_PROJECT_CONFIG", filePath: project.configPath });
  }
  const parentPath = path.dirname(installPath);
  await mkdir(parentPath, { recursive: true });
  const stagingPath = path.join(parentPath, `.${path.basename(installPath)}-stage-${randomUUID()}`);
  const backupPath = path.join(parentPath, `.${path.basename(installPath)}-backup-${randomUUID()}`);
  await mkdir(stagingPath, { recursive: true });
  let preserveBackup = false;
  try {
    const priorEntries = await readdir(installPath, { withFileTypes: true }).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    });
    for (const entry of priorEntries) {
      await cp(path.join(installPath, entry.name), path.join(stagingPath, entry.name), { recursive: true, force: true });
    }
    for (const pkg of packages) {
      const installName = pkg.spec.installName ?? pkg.name;
      if (!/^[A-Za-z0-9_][A-Za-z0-9._-]{0,254}$/.test(installName)) {
        throw new DbtError(`Package name ${JSON.stringify(installName)} cannot be used as an install directory`, { code: "INVALID_DBT_PACKAGE" });
      }
      const destination = path.join(stagingPath, installName);
      await rm(destination, { recursive: true, force: true });
      await cp(pkg.sourceRoot, destination, {
        recursive: true,
        force: true,
        filter: (sourcePath) =>
          !path
            .relative(pkg.sourceRoot, sourcePath)
            .split(path.sep)
            .some((segment) => OMIT_DIRECTORIES.has(segment)),
      });
    }
    const hadInstallPath = await access(installPath).then(
      () => true,
      () => false,
    );
    if (hadInstallPath) await rename(installPath, backupPath);
    try {
      await rename(stagingPath, installPath);
    } catch (error) {
      if (hadInstallPath) {
        try {
          await rename(backupPath, installPath);
        } catch (restoreError) {
          preserveBackup = true;
          throw new DbtError(`Could not restore the package installation. The previous installation is at ${backupPath}`, {
            code: "PACKAGE_INSTALL_RESTORE_FAILED",
            cause: new AggregateError([error, restoreError]),
          });
        }
      }
      throw error;
    }
    if (hadInstallPath) await rm(backupPath, { recursive: true, force: true });
  } finally {
    await rm(stagingPath, { recursive: true, force: true });
    if (!preserveBackup) await rm(backupPath, { recursive: true, force: true });
  }
}

async function writePackageLock(lockPath: string, value: PackageLockFile): Promise<void> {
  await writeFile(lockPath, stringify(value, { lineWidth: 0 }), "utf8");
}

export async function installProjectPackages(project: DbtProject, options: PackageInstallOptions = {}): Promise<PackageInstallResult> {
  const variables = options.variables ?? {};
  if (options.addPackages?.length) {
    await addPackageDefinitions(project, options.addPackages, options.packageSource ?? "package", variables);
  }
  const rootSpecs = await readPackageDefinitions(project.root, variables, project.config.usedEnvVars);
  const hasDefinitions =
    (await access(path.join(project.root, "packages.yml")).then(
      () => true,
      () => false,
    )) ||
    (await access(path.join(project.root, "dependencies.yml")).then(
      () => true,
      () => false,
    ));
  const lockPath = path.join(project.root, "package-lock.yml");
  const existingLock = await readPackageLock(lockPath);
  const configHash = packageConfigHash(rootSpecs);
  const legacyConfigHash = packageConfigHash(rootSpecs, true);
  const lockMatchesDefinitions = existingLock !== undefined && (existingLock.sha1_hash === configHash || existingLock.sha1_hash === legacyConfigHash);
  const useExistingLock = existingLock !== undefined && (!hasDefinitions || (!options.upgrade && lockMatchesDefinitions));
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), "dbt-typescript-deps-"));
  try {
    let packages: ResolvedPackage[];
    let lock: PackageLockFile;
    if (useExistingLock && existingLock) {
      if (hasDefinitions) {
        packages = await resolveDependencyTree(
          project.root,
          rootSpecs,
          variables,
          tempDirectory,
          project.config.usedEnvVars,
          lockedEntriesByPackage(project.root, existingLock.packages),
        );
      } else {
        const lockedSpecs = resolveLockedPackages(project.root, existingLock.packages);
        packages = [];
        for (const spec of lockedSpecs) {
          const resolved =
            spec.source === "package"
              ? await resolveHub(spec, spec.version?.[0], tempDirectory)
              : spec.source === "local"
                ? await resolveLocal(spec, project.root, variables, project.config.usedEnvVars)
                : spec.source === "git" || spec.source === "private"
                  ? await resolveGit(spec, tempDirectory, variables, project.config.usedEnvVars)
                  : await resolveTarball(spec, tempDirectory, variables, project.config.usedEnvVars);
          packages.push(resolved);
        }
      }
      const entries = packages.map((pkg) => pkg.lock).sort((left, right) => left.name.localeCompare(right.name));
      lock = { packages: entries, sha1_hash: configHash };
    } else {
      const resolvedPackages = await resolveDependencyTree(project.root, rootSpecs, variables, tempDirectory, project.config.usedEnvVars);
      packages = resolvedPackages;
      const entries = packages.map((pkg) => pkg.lock).sort((left, right) => left.name.localeCompare(right.name));
      lock = { packages: entries, sha1_hash: configHash };
    }
    if (options.lockOnly) {
      await writePackageLock(lockPath, lock);
      return { count: lock.packages.length, lockPath, installed: false };
    }
    await installPackageTree(project, packages);
    await writePackageLock(lockPath, lock);
    return { count: packages.length, lockPath, installed: true };
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

export function installedPackageDirectory(project: DbtProject): string {
  return path.resolve(project.root, project.config.packagesInstallPath);
}
