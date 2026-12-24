import { createHash } from "node:crypto";
import type { Dirent } from "node:fs";
import { access, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { DbtError } from "../core/errors.js";
import { JINJA_IDENTIFIER_PATTERN, JINJA_IDENTIFIER_RE } from "../core/jinja-identifiers.js";
import { emitDbtWarningOnce } from "../core/warnings.js";
import { validateSyncConfig } from "../core/schema-refresh-interval.js";
import type {
  CheckDefinition,
  ColumnProperty,
  DbtCatalogDefinition,
  DbtConstraint,
  DbtFunctionArgument,
  DbtFunctionMetadata,
  DbtFunctionOverload,
  DbtNode,
  DbtProject,
  DbtProjectConfig,
  DbtProjectFlagType,
  DbtSchemaOrigin,
  DbtSourceNode,
  DbtSourceQuoting,
  ExposureDefinition,
  ExposureType,
  GroupDefinition,
  MetricDefinition,
  ModelConfig,
  SavedQueryDefinition,
  SemanticModelDefinition,
  SourceDefinition,
  TimeSpineConfig,
  UnitTestDefinition,
  UnitTestFixture,
  UnitTestFixtureFormat,
} from "../core/types.js";
import { loadProject, resolveProjectPath, warnDeprecatedProjectConfig } from "../config/project.js";
import { resolveFeatureFlag } from "../config/feature-flags.js";
import { parsePythonModelConfig } from "./python-model.js";
import { PropertyYamlParser } from "./yaml-parser.js";
import { parsePropertyYaml, parseUnrenderedPropertyYaml, type ParsedPropertyYaml } from "./yaml-parse.js";
import { installedPackageDirectory } from "./package-manager.js";
import { loadProjectSelectors } from "./selectors.js";
import type { NamedSelector } from "./selectors.js";
import { isDbtPathIgnored, loadDbtIgnore } from "./dbt-ignore.js";
import type { DbtIgnoreMatcher } from "./dbt-ignore.js";
import { mergeGrantsConfig } from "./grants-config.js";
import { validateFreshnessMeasurementMethod, warnOnIncompleteModelFreshnessThresholds } from "../core/freshness.js";
import { readCatalogs, resolveCatalogModelConfig } from "./catalogs.js";
import { selectRefCandidates } from "./ref-resolution.js";
import { discoverOsiResources } from "./osi-input.js";
import { validateSemanticModelName } from "./semantic-model-name.js";
import {
  PARTIAL_PARSE_CACHE_VERSION,
  partialParseCachePath,
  partialParseFromEnvironment,
  partialParseProjectContextKey,
  projectInputKey,
  readPartialParseCache,
  registerPartialParseContext,
  writePartialParseCache,
} from "./partial-parse.js";

interface ResourceProperties {
  description: string;
  config: ModelConfig;
  unrenderedConfig?: ModelConfig;
  unrenderedTests?: NonNullable<DbtNode["unrenderedTests"]>;
  columns: ColumnProperty[];
  tags: string[];
  tests?: Array<string | Record<string, unknown>>;
  constraints?: DbtConstraint[];
  meta?: Record<string, unknown>;
}

interface ModelProperties extends ResourceProperties {
  filePath: string;
  versions?: ModelVersionProperties[];
  latestVersion?: string | number;
  versionOrder?: "numeric" | "lexical";
  deprecationDate?: string;
  semanticModel?: Record<string, unknown> | boolean;
  primaryEntity?: string;
  aggTimeDimension?: string;
  timeSpine?: TimeSpineConfig;
  derivedSemantics?: Record<string, unknown>;
  metrics: Array<Record<string, unknown>>;
}

interface ModelVersionProperties extends ResourceProperties {
  version: string | number;
  definedIn?: string;
  includeColumns?: "all" | string[];
  excludeColumns?: string[];
  deprecationDate?: string;
}

export interface MacroFile {
  absolutePath: string;
  relativePath: string;
  projectRoot: string;
  packageName: string;
  source: string;
}

interface DiscoveredTestFile {
  name: string;
  absolutePath: string;
  relativePath: string;
  projectRoot: string;
  packageName: string;
  rawCode: string;
}

interface FunctionProperties {
  name: string;
  description: string;
  config: ModelConfig;
  metadata: DbtFunctionMetadata;
  overloads: Array<{ definedIn: string; metadata: DbtFunctionMetadata }>;
  filePath: string;
}

export interface GenericTestDefinition {
  name: string;
  packageName: string;
  args: Array<{ name: string; defaultValue?: string }>;
  absolutePath: string;
  relativePath: string;
  projectRoot: string;
  source: string;
  block: string;
}

export interface MacroArgumentProperty {
  name: string;
  type?: string;
  description?: string;
}

export interface MacroProperties {
  name: string;
  description: string;
  arguments?: MacroArgumentProperty[];
  meta: Record<string, unknown>;
  docsShow?: boolean;
  nodeColor?: string | null;
  patchPath: string | null;
  filePath: string;
}

export interface MacroSignature {
  name: string;
  args: string[];
  source: string;
}

export interface DocsBlockDefinition {
  name: string;
  packageName: string;
  absolutePath: string;
  relativePath: string;
  originalFilePath: string;
  projectRoot: string;
  contents: string;
}

export interface DiscoveredProject {
  project: DbtProject;
  resourceProjects: DbtProject[];
  projectEnvVars: string[];
  catalogs: DbtCatalogDefinition[];
  selectors: NamedSelector[];
  nodes: DbtNode[];
  disabledNodes: DbtNode[];
  sources: DbtSourceNode[];
  sourceDefinitions: Map<string, SourceDefinition>;
  macroFiles: MacroFile[];
  macroProperties: Map<string, MacroProperties>;
  schemaFiles: string[];
  analysisFiles: string[];
  seedFiles: string[];
  testFiles: DiscoveredTestFile[];
  genericTests: GenericTestDefinition[];
  docs: DocsBlockDefinition[];
  unitTests: UnitTestDefinition[];
  exposures: ExposureDefinition[];
  disabledExposures: ExposureDefinition[];
  groups: GroupDefinition[];
  semanticModels: SemanticModelDefinition[];
  disabledSemanticModels: SemanticModelDefinition[];
  metrics: MetricDefinition[];
  disabledMetrics: MetricDefinition[];
  savedQueries: SavedQueryDefinition[];
  disabledSavedQueries: SavedQueryDefinition[];
  checks: CheckDefinition[];
  disabledChecks: CheckDefinition[];
  warnings: string[];
}

export interface ProjectParsePerformanceParser {
  parser: string;
  elapsed: number;
  path_count: number;
}

export interface ProjectParsePerformanceProject {
  project_name: string;
  elapsed: number;
  parsers: ProjectParsePerformanceParser[];
  path_count: number;
}

export interface ProjectParsePerformance {
  is_partial_parse_enabled: boolean;
  parse_project_elapsed: number;
  patch_sources_elapsed: number;
  path_count: number;
  projects: ProjectParsePerformanceProject[];
}

const projectParsePerformance = new WeakMap<DiscoveredProject, ProjectParsePerformance>();

export function getProjectParsePerformance(discovered: DiscoveredProject): ProjectParsePerformance | undefined {
  return projectParsePerformance.get(discovered);
}

interface MutableParserPerformance {
  elapsed: number;
  paths: Set<string>;
}

interface MutableProjectPerformance {
  projectName: string;
  elapsed: number;
  paths: Set<string>;
  parsers: Map<string, MutableParserPerformance>;
}

class ProjectParseTimingCollector {
  private readonly projects = new Map<string, MutableProjectPerformance>();
  private patchSourcesElapsed = 0;

  constructor(resourceProjects: DbtProject[]) {
    for (const resourceProject of resourceProjects) {
      this.projects.set(resourceProject.config.name, {
        projectName: resourceProject.config.name,
        elapsed: 0,
        paths: new Set(),
        parsers: new Map(),
      });
    }
  }

  record(projectName: string, parser: string, startedAt: number, paths: string[]): void {
    this.recordElapsed(projectName, parser, (performance.now() - startedAt) / 1_000, paths);
  }

  recordElapsed(projectName: string, parser: string, elapsed: number, paths: string[]): void {
    const project = this.projects.get(projectName);
    if (!project) return;
    const parserTiming = project.parsers.get(parser) ?? { elapsed: 0, paths: new Set<string>() };
    parserTiming.elapsed += elapsed;
    for (const filePath of paths) {
      parserTiming.paths.add(path.resolve(filePath));
      project.paths.add(path.resolve(filePath));
    }
    project.elapsed += elapsed;
    project.parsers.set(parser, parserTiming);
  }

  recordPatchSources(startedAt: number): void {
    this.patchSourcesElapsed += (performance.now() - startedAt) / 1_000;
  }

  snapshot(parseProjectElapsed: number, partialParseEnabled: boolean): ProjectParsePerformance {
    const projects = [...this.projects.values()].map((project) => ({
      project_name: project.projectName,
      elapsed: project.elapsed,
      parsers: [...project.parsers].map(([parser, timing]) => ({ parser, elapsed: timing.elapsed, path_count: timing.paths.size })),
      path_count: project.paths.size,
    }));
    return {
      is_partial_parse_enabled: partialParseEnabled,
      parse_project_elapsed: parseProjectElapsed,
      patch_sources_elapsed: this.patchSourcesElapsed,
      path_count: projects.reduce((count, project) => count + project.path_count, 0),
      projects,
    };
  }
}

function discoveredFilePathsByProject(discovered: DiscoveredProject): Map<string, Set<string>> {
  const paths = new Map(discovered.resourceProjects.map((resourceProject) => [resourceProject.config.name, new Set<string>()]));
  const add = (packageName: string | undefined, filePath: string | undefined): void => {
    if (!packageName || !filePath) return;
    paths.get(packageName)?.add(filePath);
  };
  const addResourcePath = (value: { packageName?: string; originalFilePath?: string; absolutePath?: string; filePath?: string; path?: string }): void => {
    add(value.packageName, value.originalFilePath ?? value.absolutePath ?? value.filePath ?? value.path);
  };
  for (const node of [...discovered.nodes, ...discovered.disabledNodes]) addResourcePath(node);
  for (const source of discovered.sources) addResourcePath(source);
  for (const doc of discovered.docs) addResourcePath(doc);
  for (const macro of discovered.macroFiles) addResourcePath(macro);
  for (const file of discovered.testFiles) addResourcePath(file);
  for (const test of discovered.genericTests) addResourcePath(test);
  for (const resource of [
    ...discovered.unitTests,
    ...discovered.exposures,
    ...discovered.disabledExposures,
    ...discovered.semanticModels,
    ...discovered.disabledSemanticModels,
    ...discovered.metrics,
    ...discovered.disabledMetrics,
    ...discovered.savedQueries,
    ...discovered.disabledSavedQueries,
    ...discovered.checks,
    ...discovered.disabledChecks,
  ])
    addResourcePath(resource);
  for (const filePath of [...discovered.schemaFiles, ...discovered.analysisFiles, ...discovered.seedFiles]) {
    const absolutePath = path.resolve(filePath);
    const owner = [...discovered.resourceProjects]
      .sort((left, right) => right.root.length - left.root.length)
      .find(
        (resourceProject) => absolutePath === path.resolve(resourceProject.root) || absolutePath.startsWith(`${path.resolve(resourceProject.root)}${path.sep}`),
      );
    add(owner?.config.name, filePath);
  }
  return paths;
}

function asMapping(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function parseSourceQuoting(value: unknown, filePath: string, resourceName: string): DbtSourceQuoting {
  if (value === undefined) return {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new DbtError(`${resourceName} quoting must be a mapping`, { code: "INVALID_SOURCE_QUOTING", filePath });
  }
  const source = value as Record<string, unknown>;
  const quoting: DbtSourceQuoting = {};
  for (const key of Object.keys(source)) {
    if (key !== "database" && key !== "schema" && key !== "identifier") {
      throw new DbtError(`${resourceName} quoting does not support ${JSON.stringify(key)}`, { code: "INVALID_SOURCE_QUOTING", filePath });
    }
    const setting = source[key];
    if (setting === null || setting === undefined) continue;
    if (typeof setting !== "boolean") {
      throw new DbtError(`${resourceName} quoting.${key} must be a boolean`, { code: "INVALID_SOURCE_QUOTING", filePath });
    }
    quoting[key] = setting;
  }
  return quoting;
}

function mergeSourceQuoting(...levels: DbtSourceQuoting[]): DbtSourceQuoting {
  const quoting: DbtSourceQuoting = {};
  for (const key of ["database", "schema", "identifier"] as const) {
    for (const level of levels) {
      const setting = level[key];
      if (setting !== undefined) quoting[key] = setting;
    }
  }
  return quoting;
}

function string(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

const uniqueProjectResourceTypes = new Set(["model", "seed", "snapshot"]);

function validateUniqueProjectResourceNames(nodes: readonly DbtNode[], requireUnique: boolean): void {
  const firstByPackageAndName = new Map<string, DbtNode>();
  for (const node of nodes) {
    if (!uniqueProjectResourceTypes.has(node.resourceType) || node.version !== undefined) continue;
    const key = JSON.stringify([node.packageName, node.name]);
    const first = firstByPackageAndName.get(key);
    if (!first) {
      firstByPackageAndName.set(key, node);
      continue;
    }

    const message = `Found resources with the same name '${node.name}' in package '${node.packageName}': '${first.uniqueId}' and '${node.uniqueId}'. Please update one of the resources to have a unique name.`;
    if (requireUnique) throw new DbtError(message, { code: "DUPLICATE_RESOURCE_NAME", filePath: node.originalFilePath });
    emitDbtWarningOnce(
      "DuplicateNameDistinctNodeTypesDeprecation",
      message,
      `[WARNING][DuplicateNameDistinctNodeTypesDeprecation]: Deprecated functionality\n${message}`,
    );
  }
}

function validateNameWithoutSpaces(name: string, uniqueId: string, filePath: string, requireNamesWithoutSpaces: boolean): void {
  if (!/\s/.test(name)) return;
  const message = `Found spaces in the name of ${uniqueId}`;
  if (requireNamesWithoutSpaces) {
    throw new DbtError(message, { code: "RESOURCE_NAME_WITH_SPACES", filePath });
  }
  emitDbtWarningOnce("ResourceNamesWithSpacesDeprecation", message, `[WARNING][ResourceNamesWithSpacesDeprecation]: Deprecated functionality\n${message}`);
}

function schemaList(resource: Record<string, unknown>, key: string, filePath: string): unknown[] {
  const value = resource[key];
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new DbtError(`${key} must be a list`, { code: "INVALID_PROPERTY_YAML", filePath });
  return value;
}

interface CheckProperties {
  description?: string;
  config: ModelConfig;
  tags: string[];
  meta: Record<string, unknown>;
  filePath: string;
}

function readCheckProperties(source: string, filePath: string, parsed?: ParsedPropertyYaml): Map<string, CheckProperties> {
  const yaml = parseYaml<Record<string, unknown>>(source, filePath, parsed);
  const properties = new Map<string, CheckProperties>();
  for (const value of schemaList(yaml, "checks", filePath)) {
    const definition = asMapping(value);
    const name = string(definition.name).trim();
    if (!name) throw new DbtError("Each check property requires a name", { code: "INVALID_CHECK_PROPERTY", filePath });
    if (properties.has(name))
      throw new DbtError(`Check ${JSON.stringify(name)} is defined more than once in this properties file`, { code: "DUPLICATE_CHECK", filePath });
    if (definition.enabled !== undefined && typeof definition.enabled !== "boolean") {
      throw new DbtError(`Check ${JSON.stringify(name)} enabled must be a boolean`, { code: "INVALID_CHECK_CONFIG", filePath });
    }
    if (definition.severity !== undefined && typeof definition.severity !== "string") {
      throw new DbtError(`Check ${JSON.stringify(name)} severity must be warn or error`, { code: "INVALID_CHECK_CONFIG", filePath });
    }
    if (definition.config !== undefined && (typeof definition.config !== "object" || definition.config === null || Array.isArray(definition.config))) {
      throw new DbtError(`Check ${JSON.stringify(name)} config must be a mapping`, { code: "INVALID_CHECK_CONFIG", filePath });
    }
    const tags = normalizeTags(definition.tags);
    const config = normalizeConfig({
      ...(typeof definition.enabled === "boolean" ? { enabled: definition.enabled } : {}),
      ...(typeof definition.severity === "string" ? { severity: definition.severity } : {}),
      ...asMapping(definition.config),
    });
    if (config.severity !== undefined && config.severity !== "warn" && config.severity !== "error") {
      throw new DbtError(`Check ${JSON.stringify(name)} severity must be warn or error`, { code: "INVALID_CHECK_CONFIG", filePath });
    }
    const selectionFilter = config.selection_filter_on ?? config.selectionFilterOn;
    if (
      selectionFilter !== undefined &&
      selectionFilter !== "none" &&
      !(typeof selectionFilter === "string" && selectionFilter.trim().length > 0) &&
      !(
        Array.isArray(selectionFilter) &&
        selectionFilter.length > 0 &&
        selectionFilter.every((column) => typeof column === "string" && column.trim().length > 0)
      )
    ) {
      throw new DbtError(`Check ${JSON.stringify(name)} selection_filter_on must be a column name, a list of column names, or none`, {
        code: "INVALID_CHECK_CONFIG",
        filePath,
      });
    }
    properties.set(name, {
      ...(typeof definition.description === "string" ? { description: definition.description } : {}),
      config,
      tags,
      meta: { ...asMapping(definition.meta), ...asMapping(config.meta) },
      filePath,
    });
  }
  return properties;
}

function readMacroProperties(
  source: string,
  filePath: string,
  projectRoot: string,
  docs: DocsBlockDefinition[],
  packageName: string,
  rootPackageName: string,
  parsed?: ParsedPropertyYaml,
): Map<string, MacroProperties> {
  const yaml = parseYaml<Record<string, unknown>>(source, filePath, parsed);
  const properties = new Map<string, MacroProperties>();
  for (const value of schemaList(yaml, "macros", filePath)) {
    const definition = asMapping(value);
    const name = string(definition.name).trim();
    if (!name) throw new DbtError("Each macro property requires a name", { code: "INVALID_MACRO_PROPERTY", filePath });
    if (properties.has(name))
      throw new DbtError(`Macro ${JSON.stringify(name)} is defined more than once in this properties file`, { code: "DUPLICATE_MACRO_PROPERTY", filePath });
    const rawArguments = definition.arguments;
    if (rawArguments !== undefined && rawArguments !== null && !Array.isArray(rawArguments)) {
      throw new DbtError(`Macro ${name} arguments must be a list`, { code: "INVALID_MACRO_PROPERTY", filePath });
    }
    const argumentNames = new Set<string>();
    const arguments_ = list(rawArguments).map((argumentValue, index) => {
      const argument = asMapping(argumentValue);
      const argumentName = string(argument.name).trim();
      if (!argumentName) throw new DbtError(`Macro ${name} argument ${index + 1} requires a name`, { code: "INVALID_MACRO_PROPERTY", filePath });
      if (argumentNames.has(argumentName))
        throw new DbtError(`Macro ${name} argument ${JSON.stringify(argumentName)} is duplicated`, { code: "DUPLICATE_MACRO_ARGUMENT", filePath });
      argumentNames.add(argumentName);
      const type = argument.type === undefined ? undefined : typeof argument.type === "string" ? argument.type : String(argument.type);
      return {
        name: argumentName,
        ...(type === undefined ? {} : { type }),
        ...(typeof argument.description === "string"
          ? { description: resolveDocReferences(argument.description, docs, packageName, rootPackageName, filePath) }
          : {}),
      } satisfies MacroArgumentProperty;
    });
    const config = asMapping(definition.config);
    const docsConfig = { ...asMapping(config.docs), ...asMapping(definition.docs) };
    if (docsConfig.show !== undefined && typeof docsConfig.show !== "boolean") {
      throw new DbtError(`Macro ${name} docs.show must be a boolean`, { code: "INVALID_MACRO_PROPERTY", filePath });
    }
    if (docsConfig.node_color !== undefined && docsConfig.node_color !== null && typeof docsConfig.node_color !== "string") {
      throw new DbtError(`Macro ${name} docs.node_color must be a string or null`, { code: "INVALID_MACRO_PROPERTY", filePath });
    }
    properties.set(name, {
      name,
      description: typeof definition.description === "string" ? resolveDocReferences(definition.description, docs, packageName, rootPackageName, filePath) : "",
      ...(arguments_.length > 0 ? { arguments: arguments_ } : {}),
      meta: { ...asMapping(definition.meta), ...asMapping(config.meta) },
      ...(typeof docsConfig.show === "boolean" ? { docsShow: docsConfig.show } : {}),
      ...(docsConfig.node_color === null || typeof docsConfig.node_color === "string" ? { nodeColor: docsConfig.node_color } : {}),
      patchPath: path.relative(projectRoot, filePath).split(path.sep).join("/"),
      filePath,
    });
  }
  return properties;
}

function isSupportedMacroArgumentType(value: string): boolean {
  const primitiveTypes = new Set(["string", "str", "boolean", "bool", "integer", "int", "float", "any", "relation", "column"]);
  const parse = (type: string): boolean => {
    const normalized = type.trim().toLowerCase();
    if (primitiveTypes.has(normalized)) return true;
    const opening = normalized.indexOf("[");
    if (opening <= 0 || !normalized.endsWith("]")) return false;
    const container = normalized.slice(0, opening).trim();
    const parameters = splitTopLevel(normalized.slice(opening + 1, -1), ",");
    if (container === "list" || container === "optional") return parameters.length === 1 && parse(parameters[0] ?? "");
    return container === "dict" && parameters.length === 2 && parameters.every(parse);
  };
  return parse(value);
}

function validateMacroProperties(properties: Map<string, MacroProperties>, macroFiles: MacroFile[], genericTests: GenericTestDefinition[]): void {
  const signatures = new Map<string, { args: string[]; filePath: string }>();
  for (const file of macroFiles) {
    for (const signature of macroSignaturesInSource(file.source)) {
      signatures.set(`${file.packageName}.${signature.name}`, { args: signature.args, filePath: file.absolutePath });
    }
  }
  for (const test of genericTests) {
    signatures.set(`${test.packageName}.test_${test.name}`, { args: test.args.map((argument) => argument.name), filePath: test.absolutePath });
  }
  for (const [uniqueName, property] of properties) {
    const signature = signatures.get(uniqueName);
    if (!signature) {
      emitDbtWarningOnce(
        "InvalidMacroAnnotation",
        `Macro property ${JSON.stringify(property.name)} in ${property.filePath} does not match a macro definition.`,
        `WARN Macro property ${JSON.stringify(property.name)} in ${property.filePath} does not match a macro definition.`,
      );
      continue;
    }
    for (const argument of property.arguments ?? []) {
      if (!signature.args.includes(argument.name)) {
        emitDbtWarningOnce(
          "InvalidMacroAnnotation",
          `Macro ${property.name} documents argument ${JSON.stringify(argument.name)}, which is not present in its definition at ${signature.filePath}.`,
          `WARN Macro ${property.name} documents argument ${JSON.stringify(argument.name)}, which is not present in its definition at ${signature.filePath}.`,
        );
      }
      if (argument.type !== undefined && !isSupportedMacroArgumentType(argument.type)) {
        emitDbtWarningOnce(
          "InvalidMacroAnnotation",
          `Macro ${property.name} argument ${JSON.stringify(argument.name)} uses unsupported type ${JSON.stringify(argument.type)} in ${property.filePath}.`,
          `WARN Macro ${property.name} argument ${JSON.stringify(argument.name)} uses unsupported type ${JSON.stringify(argument.type)} in ${property.filePath}.`,
        );
      }
    }
  }
}

function applyMacroProjectConfig(
  properties: Map<string, MacroProperties>,
  macroFiles: MacroFile[],
  genericTests: GenericTestDefinition[],
  resourceProjects: DbtProject[],
  project: DbtProject,
): void {
  const projectsByName = new Map(resourceProjects.map((resourceProject) => [resourceProject.config.name, resourceProject]));
  const definitions = [
    ...macroFiles.flatMap((file) =>
      macroSignaturesInSource(file.source).map((signature) => ({
        name: signature.name,
        packageName: file.packageName,
        relativePath: file.relativePath,
        filePath: file.absolutePath,
      })),
    ),
    ...genericTests.map((test) => ({
      name: `test_${test.name}`,
      packageName: test.packageName,
      relativePath: test.relativePath,
      filePath: test.absolutePath,
    })),
  ];
  for (const definition of definitions) {
    const resourceProject = projectsByName.get(definition.packageName);
    if (!resourceProject) continue;
    const directory = path.dirname(definition.relativePath);
    const fqn = [definition.packageName, ...directory.split("/").filter((segment) => segment && segment !== "."), definition.name];
    const packageConfig = findInheritedConfig(resourceProject.config.macroConfig, definition.packageName, fqn);
    const rootOverrides = resourceProject.root === project.root ? {} : findInheritedConfig(project.config.macroConfig, definition.packageName, fqn);
    const inherited = mergeConfigs(packageConfig, rootOverrides);
    const inheritedDocs = { ...asMapping(packageConfig.docs), ...asMapping(rootOverrides.docs) };
    const key = `${definition.packageName}.${definition.name}`;
    const existing = properties.get(key);
    properties.set(key, {
      name: definition.name,
      description: existing?.description ?? "",
      ...(existing?.arguments ? { arguments: existing.arguments } : {}),
      meta: { ...asMapping(inherited.meta), ...(existing?.meta ?? {}) },
      ...(existing?.docsShow !== undefined ? { docsShow: existing.docsShow } : typeof inheritedDocs.show === "boolean" ? { docsShow: inheritedDocs.show } : {}),
      ...(existing?.nodeColor !== undefined
        ? { nodeColor: existing.nodeColor }
        : inheritedDocs.node_color === null || typeof inheritedDocs.node_color === "string"
          ? { nodeColor: inheritedDocs.node_color }
          : {}),
      patchPath: existing?.patchPath ?? null,
      filePath: existing?.filePath ?? definition.filePath,
    });
  }
}

function readFunctionProperties(
  source: string,
  filePath: string,
  docs: DocsBlockDefinition[],
  packageName: string,
  rootPackageName: string,
  parsed?: ParsedPropertyYaml,
): Map<string, FunctionProperties> {
  const yaml = parseYaml<Record<string, unknown>>(source, filePath, parsed);
  const properties = new Map<string, FunctionProperties>();
  for (const value of schemaList(yaml, "functions", filePath)) {
    const definition = asMapping(value);
    const name = string(definition.name).trim();
    if (!name) throw new DbtError("Each function property requires a name", { code: "INVALID_FUNCTION", filePath });
    if (properties.has(name))
      throw new DbtError(`Function ${JSON.stringify(name)} is defined more than once in this properties file`, { code: "DUPLICATE_FUNCTION", filePath });
    const config = normalizeConfig({ ...asMapping(definition.config), ...(definition.tags === undefined ? {} : { tags: definition.tags }) });
    if (config.type !== undefined && typeof config.type !== "string")
      throw new DbtError(`Function ${name} type must be scalar or aggregate`, { code: "INVALID_FUNCTION", filePath });
    const functionType = typeof config.type === "string" ? config.type : "scalar";
    if (functionType !== "scalar" && functionType !== "aggregate")
      throw new DbtError(`Function ${name} uses unsupported type ${JSON.stringify(functionType)}`, { code: "UNSUPPORTED_FUNCTION_TYPE", filePath });
    const volatilityValue = config.volatility;
    if (volatilityValue !== undefined && !["deterministic", "stable", "non-deterministic"].includes(String(volatilityValue))) {
      throw new DbtError(`Function ${name} volatility must be deterministic, stable, or non-deterministic`, { code: "INVALID_FUNCTION", filePath });
    }
    const parseArguments = (argumentsValue: unknown): DbtFunctionArgument[] => {
      if (argumentsValue !== undefined && !Array.isArray(argumentsValue))
        throw new DbtError(`Function ${name} arguments must be a list`, { code: "INVALID_FUNCTION", filePath });
      const argumentNames = new Set<string>();
      return list(argumentsValue).map((entry, index) => {
        const argument = asMapping(entry);
        const argumentName = string(argument.name).trim();
        const dataType = string(argument.data_type).trim();
        if (!argumentName || !dataType)
          throw new DbtError(`Function ${name} argument ${index + 1} requires name and data_type`, { code: "INVALID_FUNCTION", filePath });
        if (argumentNames.has(argumentName))
          throw new DbtError(`Function ${name} argument ${JSON.stringify(argumentName)} is duplicated`, { code: "INVALID_FUNCTION", filePath });
        argumentNames.add(argumentName);
        const defaultValue = argument.default_value;
        if (defaultValue !== undefined && typeof defaultValue !== "string" && typeof defaultValue !== "number" && typeof defaultValue !== "boolean") {
          throw new DbtError(`Function ${name} argument ${argumentName} default_value must be a string, number, or boolean`, {
            code: "INVALID_FUNCTION",
            filePath,
          });
        }
        return {
          name: argumentName,
          dataType,
          ...(typeof argument.description === "string"
            ? { description: resolveDocReferences(argument.description, docs, packageName, rootPackageName, filePath) }
            : {}),
          ...(defaultValue === undefined ? {} : { defaultValue }),
        };
      });
    };
    const parseReturns = (value: unknown, inherited?: DbtFunctionMetadata["returns"]): DbtFunctionMetadata["returns"] => {
      if (value === undefined && inherited) return inherited;
      const returns = asMapping(value);
      const returnType = string(returns.data_type).trim();
      if (!returnType) throw new DbtError(`Function ${name} requires returns.data_type`, { code: "INVALID_FUNCTION", filePath });
      return {
        dataType: returnType,
        ...(typeof returns.description === "string"
          ? { description: resolveDocReferences(returns.description, docs, packageName, rootPackageName, filePath) }
          : {}),
      };
    };
    const args = parseArguments(definition.arguments);
    const returns = parseReturns(definition.returns);
    const metadata: DbtFunctionMetadata = {
      language: "sql",
      type: functionType as DbtFunctionMetadata["type"],
      ...(volatilityValue === undefined ? {} : { volatility: volatilityValue as NonNullable<DbtFunctionMetadata["volatility"]> }),
      arguments: args,
      returns,
    };
    const overloadValues = definition.overloads;
    if (overloadValues !== undefined && !Array.isArray(overloadValues))
      throw new DbtError(`Function ${name} overloads must be a list`, { code: "INVALID_FUNCTION_OVERLOAD", filePath });
    const overloadNames = new Set<string>([name]);
    const overloads = list(overloadValues).map((overloadValue, index) => {
      const overload = asMapping(overloadValue);
      const definedIn = string(overload.defined_in).trim().replaceAll("\\", "/");
      if (!definedIn || path.extname(definedIn))
        throw new DbtError(`Function ${name} overload ${index + 1} requires defined_in without a file extension`, {
          code: "INVALID_FUNCTION_OVERLOAD",
          filePath,
        });
      const normalizedDefinedIn = path.posix.normalize(definedIn);
      if (normalizedDefinedIn === "." || normalizedDefinedIn.startsWith("../") || path.posix.isAbsolute(normalizedDefinedIn)) {
        throw new DbtError(`Function ${name} overload ${index + 1} defined_in must be a relative function file path`, {
          code: "INVALID_FUNCTION_OVERLOAD",
          filePath,
        });
      }
      if (overloadNames.has(normalizedDefinedIn))
        throw new DbtError(`Function ${name} overload file ${JSON.stringify(normalizedDefinedIn)} is duplicated`, {
          code: "INVALID_FUNCTION_OVERLOAD",
          filePath,
        });
      overloadNames.add(normalizedDefinedIn);
      const overloadArgs = overload.arguments === undefined ? args : parseArguments(overload.arguments);
      const overloadReturns = parseReturns(overload.returns, returns);
      return {
        definedIn: normalizedDefinedIn,
        metadata: { ...metadata, arguments: overloadArgs, returns: overloadReturns },
      };
    });
    properties.set(name, {
      name,
      description: typeof definition.description === "string" ? resolveDocReferences(definition.description, docs, packageName, rootPackageName, filePath) : "",
      config,
      metadata,
      overloads,
      filePath,
    });
  }
  return properties;
}

function normalizeTags(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return list(value).filter((entry): entry is string => typeof entry === "string");
}

function hookList(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function normalizeStateConfig(value: unknown, allowUnrenderedTemplates = false): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new DbtError("state must be a mapping", { code: "INVALID_STATE_CONFIG" });
  }
  const state = value as Record<string, unknown>;
  for (const key of ["compare_unrendered_code", "compareUnrenderedCode", "ignore_external_modifications", "ignoreExternalModifications"]) {
    const value = state[key];
    const isTemplate = allowUnrenderedTemplates && typeof value === "string" && /\{[{%#]/.test(value);
    if (value !== undefined && typeof value !== "boolean" && !isTemplate) {
      throw new DbtError(`state.${key} must be a boolean`, { code: "INVALID_STATE_CONFIG" });
    }
  }
  return { ...state };
}

function normalizeConfig(value: unknown): ModelConfig {
  const input = asMapping(value);
  const result: ModelConfig = {};
  let legacySchemaOrigin: DbtSchemaOrigin | undefined;
  let configuredSchemaOrigin: DbtSchemaOrigin | undefined;
  let schemaOriginConfigKey: ModelConfig["schemaOriginConfigKey"];
  for (const [rawKey, entry] of Object.entries(input)) {
    const key = rawKey.startsWith("+") ? rawKey.slice(1) : rawKey;
    if (key === "incremental_strategy") result.incrementalStrategy = entry;
    else if (key === "unique_key") result.uniqueKey = entry;
    else if (key === "latest_version_pointer" || key === "latestVersionPointer")
      result.latestVersionPointer = entry as NonNullable<ModelConfig["latestVersionPointer"]>;
    else if (key === "event_time" || key === "eventTime") {
      if (typeof entry !== "string" || entry.trim().length === 0)
        throw new DbtError("event_time must be a non-empty column name", { code: "INVALID_MICROBATCH_CONFIG" });
      result.eventTime = entry.trim();
    } else if (key === "batch_size" || key === "batchSize") result.batchSize = entry as string;
    else if (key === "concurrent_batches" || key === "concurrentBatches") result.concurrentBatches = entry as boolean;
    else if (key === "full_refresh" && typeof entry === "boolean") result.fullRefresh = entry;
    else if (key === "state") result.state = normalizeStateConfig(entry);
    else if (key === "persist_docs" && typeof entry === "object" && entry !== null && !Array.isArray(entry))
      result.persistDocs = entry as ModelConfig["persistDocs"] & {};
    else if (key === "sync") {
      if (entry !== null) result.sync = validateSyncConfig(entry);
    } else if (key === "schema_origin" || key === "schemaOrigin") {
      if (entry !== null) {
        legacySchemaOrigin = normalizeSchemaOrigin(entry, "schema_origin");
        schemaOriginConfigKey = "schema_origin";
      }
    } else if (key === "static_analysis_config" || key === "staticAnalysisConfig") {
      configuredSchemaOrigin = normalizeStaticAnalysisSchemaOrigin(entry);
      if (configuredSchemaOrigin !== undefined) schemaOriginConfigKey = "static_analysis_config";
    } else if (key === "on_schema_change") result.onSchemaChange = entry;
    else if (key === "pre-hook" || key === "pre_hook" || key === "preHook") result.preHook = hookList(entry);
    else if (key === "post-hook" || key === "post_hook" || key === "postHook") result.postHook = hookList(entry);
    else if (key === "materialized" && typeof entry === "string") result.materialized = entry;
    else if (key === "static_analysis" || key === "staticAnalysis") {
      if (entry !== "baseline" && entry !== "strict" && entry !== "off") {
        throw new DbtError("static_analysis must be baseline, strict, or off", { code: "INVALID_STATIC_ANALYSIS_MODE" });
      }
      result.staticAnalysis = entry;
    } else if (key === "compute") {
      if (entry !== "local" && entry !== "remote") {
        throw new DbtError("compute must be local or remote", { code: "INVALID_UNIT_TEST_CONFIG" });
      }
      result.compute = entry;
    } else if (key === "schema" && typeof entry === "string") result.schema = entry;
    else if (key === "alias" && typeof entry === "string") result.alias = entry;
    else if (key === "database" && (typeof entry === "string" || entry === null)) result.database = entry;
    else if (key === "enabled" && typeof entry === "boolean") result.enabled = entry;
    else if (key === "tags") result.tags = normalizeTags(entry);
    else if (key === "meta") result.meta = asMapping(entry);
    else result[key] = entry;
  }
  if (legacySchemaOrigin !== undefined && configuredSchemaOrigin !== undefined) {
    throw new DbtError("A config block cannot set both schema_origin and static_analysis_config.schema_origin", { code: "INVALID_SCHEMA_ORIGIN" });
  }
  const schemaOrigin = configuredSchemaOrigin ?? legacySchemaOrigin;
  if (schemaOrigin !== undefined) {
    result.schemaOrigin = schemaOrigin;
    if (schemaOriginConfigKey !== undefined) result.schemaOriginConfigKey = schemaOriginConfigKey;
  }
  return result;
}

function normalizeSchemaOrigin(value: unknown, context: string): DbtSchemaOrigin {
  if (value === "analysis" || value === "local" || value === "remote") return value;
  throw new DbtError(`${context} must be analysis, local, or remote`, { code: "INVALID_SCHEMA_ORIGIN" });
}

function normalizeStaticAnalysisSchemaOrigin(value: unknown): DbtSchemaOrigin | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new DbtError("static_analysis_config must be a mapping", { code: "INVALID_SCHEMA_ORIGIN" });
  }
  const config = asMapping(value);
  const unexpected = Object.keys(config).find((key) => key !== "schema_origin" && key !== "schemaOrigin");
  if (unexpected !== undefined) {
    throw new DbtError(`static_analysis_config does not support ${JSON.stringify(unexpected)}`, { code: "INVALID_SCHEMA_ORIGIN" });
  }
  const origin = config.schema_origin ?? config.schemaOrigin;
  return origin === undefined || origin === null ? undefined : normalizeSchemaOrigin(origin, "static_analysis_config.schema_origin");
}

function validateSchemaOriginForResource(config: ModelConfig, resourceType: string, filePath?: string): void {
  if (config.schemaOrigin === undefined) return;
  if (config.schemaOriginConfigKey === "schema_origin" && resourceType !== "source") {
    throw new DbtError("schema_origin is only valid for sources; use static_analysis_config.schema_origin for models and snapshots", {
      code: "INVALID_SCHEMA_ORIGIN",
      ...(filePath ? { filePath } : {}),
    });
  }
  if (resourceType !== "source" && resourceType !== "model" && resourceType !== "snapshot") {
    throw new DbtError(`static_analysis_config.schema_origin is not supported for ${resourceType} resources`, {
      code: "INVALID_SCHEMA_ORIGIN",
      ...(filePath ? { filePath } : {}),
    });
  }
  const allowed = resourceType === "source" ? ["local", "remote"] : ["analysis", "local"];
  if (!allowed.includes(config.schemaOrigin)) {
    const key = config.schemaOriginConfigKey === "schema_origin" ? "schema_origin" : `${resourceType} static_analysis_config.schema_origin`;
    throw new DbtError(`${key} must be ${allowed.join(" or ")}`, { code: "INVALID_SCHEMA_ORIGIN", ...(filePath ? { filePath } : {}) });
  }
}

function validateLocalSchemaForResource(
  resourceType: "model" | "snapshot" | "source",
  name: string,
  config: ModelConfig,
  columns: readonly ColumnProperty[],
  filePath: string,
): void {
  if (config.schemaOrigin !== "local") return;
  if (columns.length === 0) {
    throw new DbtError(
      `${resourceType} ${name} has schema_origin: local but declares no columns. Declare every column with a data_type or set static_analysis_config.schema_origin to ${resourceType === "source" ? "remote" : "analysis"}.`,
      {
        code: "LOCAL_SCHEMA_NOT_DECLARED",
        filePath,
      },
    );
  }
  const missingType = columns.find((column) => typeof column.dataType !== "string" || column.dataType.trim().length === 0);
  if (missingType) {
    throw new DbtError(`Column ${JSON.stringify(missingType.name)} of ${resourceType} ${name} has schema_origin: local but no data_type`, {
      code: "LOCAL_SCHEMA_NOT_DECLARED",
      filePath,
    });
  }
}

function inheritSyncConfig(config: ModelConfig, resourceProject: DbtProject, rootProject: DbtProject): void {
  if (config.sync !== undefined) return;
  const sync = resourceProject.config.sync ?? rootProject.config.sync;
  if (sync !== undefined) config.sync = sync;
}

function normalizeUnrenderedConfig(value: unknown): ModelConfig {
  const result: ModelConfig = {};
  let legacySchemaOrigin: DbtSchemaOrigin | undefined;
  let configuredSchemaOrigin: DbtSchemaOrigin | undefined;
  let schemaOriginConfigKey: ModelConfig["schemaOriginConfigKey"];
  for (const [rawKey, entry] of Object.entries(asMapping(value))) {
    const key = rawKey.startsWith("+") ? rawKey.slice(1) : rawKey;
    if (key === "incremental_strategy") result.incrementalStrategy = entry;
    else if (key === "unique_key") result.uniqueKey = entry;
    else if (key === "latest_version_pointer" || key === "latestVersionPointer")
      result.latestVersionPointer = entry as NonNullable<ModelConfig["latestVersionPointer"]>;
    else if (key === "event_time" || key === "eventTime") result.eventTime = entry as string;
    else if (key === "batch_size" || key === "batchSize") result.batchSize = entry as string;
    else if (key === "concurrent_batches" || key === "concurrentBatches") result.concurrentBatches = entry as boolean;
    else if (key === "full_refresh" || key === "fullRefresh") result.fullRefresh = entry as boolean;
    else if (key === "state") result.state = normalizeStateConfig(entry, true);
    else if (key === "persist_docs" || key === "persistDocs") result.persistDocs = entry as NonNullable<ModelConfig["persistDocs"]>;
    else if (key === "sync") {
      if (entry !== null) result.sync = validateSyncConfig(entry);
    } else if (key === "schema_origin" || key === "schemaOrigin") {
      if (entry !== null) {
        legacySchemaOrigin = normalizeSchemaOrigin(entry, "schema_origin");
        schemaOriginConfigKey = "schema_origin";
      }
    } else if (key === "static_analysis_config" || key === "staticAnalysisConfig") {
      configuredSchemaOrigin = normalizeStaticAnalysisSchemaOrigin(entry);
      if (configuredSchemaOrigin !== undefined) schemaOriginConfigKey = "static_analysis_config";
    } else if (key === "on_schema_change") result.onSchemaChange = entry;
    else if (key === "pre-hook" || key === "pre_hook" || key === "preHook") result.preHook = hookList(entry);
    else if (key === "post-hook" || key === "post_hook" || key === "postHook") result.postHook = hookList(entry);
    else if (key === "static_analysis" || key === "staticAnalysis") result.staticAnalysis = entry as NonNullable<ModelConfig["staticAnalysis"]>;
    else if (key === "meta") result.meta = entry as Record<string, unknown>;
    else if (key === "tags") result.tags = (Array.isArray(entry) ? entry : [entry]) as string[];
    else result[key] = entry;
  }
  if (legacySchemaOrigin !== undefined && configuredSchemaOrigin !== undefined) {
    throw new DbtError("A config block cannot set both schema_origin and static_analysis_config.schema_origin", { code: "INVALID_SCHEMA_ORIGIN" });
  }
  const schemaOrigin = configuredSchemaOrigin ?? legacySchemaOrigin;
  if (schemaOrigin !== undefined) {
    result.schemaOrigin = schemaOrigin;
    if (schemaOriginConfigKey !== undefined) result.schemaOriginConfigKey = schemaOriginConfigKey;
  }
  return result;
}

function mergeUnrenderedConfigs(...configs: ModelConfig[]): ModelConfig {
  const merged: ModelConfig = {};
  for (const config of configs) {
    for (const [key, value] of Object.entries(config)) {
      if ((key === "preHook" || key === "postHook") && value !== undefined) {
        merged[key] = [...hookList(merged[key]), ...hookList(value)];
      } else if (key === "tags" && Array.isArray(value)) {
        merged.tags = [...new Set([...(merged.tags ?? []), ...(value as string[])])];
      } else if ((key === "meta" || key === "docs") && typeof value === "object" && value !== null && !Array.isArray(value)) {
        merged[key] = { ...asMapping(merged[key]), ...asMapping(value) };
      } else if (key === "state" && typeof value === "object" && value !== null && !Array.isArray(value)) {
        merged.state = { ...asMapping(merged.state), ...asMapping(value) };
      } else if (key === "latestVersionPointer") {
        merged.latestVersionPointer = mergeLatestVersionPointerConfig(merged.latestVersionPointer, value) as NonNullable<ModelConfig["latestVersionPointer"]>;
      } else if (key === "grants" && typeof value === "object" && value !== null && !Array.isArray(value)) {
        merged.grants = { ...asMapping(merged.grants), ...asMapping(value) } as NonNullable<ModelConfig["grants"]>;
      } else {
        merged[key] = value;
      }
    }
  }
  return merged;
}

function readConstraints(values: unknown, filePath: string): DbtConstraint[] {
  if (values === undefined || values === null) return [];
  if (!Array.isArray(values)) throw new DbtError("constraints must be a list", { code: "INVALID_PROPERTY_YAML", filePath });
  const validTypes = new Set(["not_null", "unique", "primary_key", "foreign_key", "check", "custom"]);
  return values.map((value, index) => {
    const constraint = asMapping(value);
    const type = string(constraint.type).trim();
    const location = `Constraint at position ${index + 1}`;
    if (!type) throw new DbtError(`${location} requires a type`, { code: "INVALID_PROPERTY_YAML", filePath });
    if (!validTypes.has(type)) {
      throw new DbtError(`${location} has unsupported type ${JSON.stringify(type)}`, { code: "INVALID_PROPERTY_YAML", filePath });
    }
    for (const key of ["name", "expression", "to"]) {
      if (constraint[key] !== undefined && typeof constraint[key] !== "string") {
        throw new DbtError(`${location} field ${key} must be a string`, { code: "INVALID_PROPERTY_YAML", filePath });
      }
    }
    if (typeof constraint.name === "string" && constraint.name.trim().length === 0) {
      throw new DbtError(`${location} field name must be a non-empty string`, { code: "INVALID_PROPERTY_YAML", filePath });
    }
    for (const key of ["columns", "to_columns"]) {
      if (constraint[key] === undefined) continue;
      const columns = constraint[key];
      if (!Array.isArray(columns) || columns.length === 0 || columns.some((column) => typeof column !== "string" || column.trim().length === 0)) {
        throw new DbtError(`${location} field ${key} must be a list of non-empty strings`, { code: "INVALID_PROPERTY_YAML", filePath });
      }
    }
    for (const key of ["warn_unsupported", "warn_unenforced"]) {
      if (constraint[key] !== undefined && typeof constraint[key] !== "boolean") {
        throw new DbtError(`${location} field ${key} must be a boolean`, { code: "INVALID_PROPERTY_YAML", filePath });
      }
    }
    const expression = string(constraint.expression).trim();
    if ((type === "check" || type === "custom") && !expression) {
      throw new DbtError(`${location} of type ${type} requires an expression`, { code: "INVALID_PROPERTY_YAML", filePath });
    }
    if (type === "foreign_key" && !string(constraint.to).trim()) {
      throw new DbtError(`${location} of type foreign_key requires a to reference`, { code: "INVALID_PROPERTY_YAML", filePath });
    }
    if (constraint.to_columns !== undefined && type !== "foreign_key") {
      throw new DbtError(`${location} can use to_columns only for a foreign_key`, { code: "INVALID_PROPERTY_YAML", filePath });
    }
    return {
      ...constraint,
      type,
      ...(Array.isArray(constraint.columns) ? { columns: constraint.columns as string[] } : {}),
      ...(Array.isArray(constraint.to_columns) ? { toColumns: constraint.to_columns as string[] } : {}),
    };
  });
}

function readColumns(values: unknown, filePath: string): ColumnProperty[] {
  return list(values)
    .map((entry) => {
      const column = asMapping(entry);
      const config = asMapping(column.config);
      const constraints = readConstraints(column.constraints, filePath);
      for (const key of ["codec", "ttl"] as const) {
        if (column[key] !== undefined && typeof column[key] !== "string") {
          throw new DbtError(`Column ${string(column.name)} ${key} must be a string`, { code: "INVALID_PROPERTY_YAML", filePath });
        }
      }
      return {
        name: string(column.name),
        ...(typeof column.description === "string" ? { description: column.description } : {}),
        ...(typeof column.quote === "boolean" ? { quote: column.quote } : {}),
        ...(typeof column.data_type === "string" ? { dataType: column.data_type } : {}),
        ...(typeof column.codec === "string" ? { codec: column.codec } : {}),
        ...(typeof column.ttl === "string" ? { ttl: column.ttl } : {}),
        ...(constraints.length > 0 ? { constraints } : {}),
        ...(typeof column.granularity === "string" ? { granularity: column.granularity } : {}),
        ...(Object.keys(asMapping(column.entity)).length > 0 ? { entity: asMapping(column.entity) } : {}),
        ...(Object.keys(asMapping(column.dimension)).length > 0 ? { dimension: asMapping(column.dimension) } : {}),
        tests: readDataTests(column, filePath),
        ...(Object.keys(asMapping(config.meta)).length > 0 ? { meta: asMapping(config.meta) } : {}),
      };
    })
    .filter((column) => column.name.length > 0);
}

function readTimeSpineConfiguration(value: unknown, modelName: string, columns: ColumnProperty[], filePath: string): TimeSpineConfig | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new DbtError(`Model ${modelName} time_spine must be a mapping`, { code: "INVALID_TIME_SPINE", filePath });
  }
  const definition = asMapping(value);
  const standardGranularityColumn = string(definition.standard_granularity_column).trim();
  if (!standardGranularityColumn) {
    throw new DbtError(`Model ${modelName} time_spine requires standard_granularity_column`, { code: "INVALID_TIME_SPINE", filePath });
  }
  const standardColumn = columns.find((column) => column.name === standardGranularityColumn);
  if (!standardColumn) {
    throw new DbtError(`Model ${modelName} time_spine column ${JSON.stringify(standardGranularityColumn)} must be declared under columns`, {
      code: "INVALID_TIME_SPINE",
      filePath,
    });
  }
  const supportedGrains = new Set(["nanosecond", "microsecond", "millisecond", "second", "minute", "hour", "day", "week", "month", "quarter", "year"]);
  if (!standardColumn.granularity || !supportedGrains.has(standardColumn.granularity)) {
    throw new DbtError(`Model ${modelName} time_spine column ${JSON.stringify(standardGranularityColumn)} requires a supported granularity`, {
      code: "INVALID_TIME_SPINE",
      filePath,
    });
  }
  const customValues = schemaList(definition, "custom_granularities", filePath);
  const seenNames = new Set<string>();
  const seenColumns = new Set<string>([standardGranularityColumn]);
  const customGranularities = customValues.map((entry, index) => {
    const custom = asMapping(entry);
    const name = string(custom.name).trim();
    const columnName = string(custom.column_name).trim();
    if (!name || name !== name.toLowerCase() || !columnName) {
      throw new DbtError(`Model ${modelName} time_spine custom_granularities entry ${index + 1} requires a lowercase name and column_name`, {
        code: "INVALID_TIME_SPINE",
        filePath,
      });
    }
    if (seenNames.has(name))
      throw new DbtError(`Model ${modelName} time_spine custom granularity ${JSON.stringify(name)} is duplicated`, { code: "INVALID_TIME_SPINE", filePath });
    if (seenColumns.has(columnName))
      throw new DbtError(`Model ${modelName} time_spine column ${JSON.stringify(columnName)} is configured more than once`, {
        code: "INVALID_TIME_SPINE",
        filePath,
      });
    if (!columns.some((column) => column.name === columnName)) {
      throw new DbtError(`Model ${modelName} time_spine custom granularity column ${JSON.stringify(columnName)} must be declared under columns`, {
        code: "INVALID_TIME_SPINE",
        filePath,
      });
    }
    seenNames.add(name);
    seenColumns.add(columnName);
    return { name, columnName };
  });
  return { standardGranularityColumn, customGranularities };
}

function legacyMetricFlowTimeSpineColumns(columns: ColumnProperty[]): ColumnProperty[] {
  const dateDayColumn = columns.find((column) => column.name === "date_day");
  if (!dateDayColumn) return [...columns, { name: "date_day", granularity: "day", tests: [] }];
  return columns.map((column) => (column === dateDayColumn ? { ...column, granularity: "day" } : column));
}

function versionedColumns(baseColumns: ColumnProperty[], version: ModelVersionProperties): ColumnProperty[] {
  const included =
    version.includeColumns === undefined || version.includeColumns === "all"
      ? baseColumns
      : baseColumns.filter((column) => version.includeColumns?.includes(column.name));
  const excluded = new Set(version.excludeColumns ?? []);
  const columns = new Map(included.filter((column) => !excluded.has(column.name)).map((column) => [column.name, column]));
  for (const column of version.columns) {
    const base = columns.get(column.name);
    columns.set(
      column.name,
      base ? { ...base, ...column, tests: [...new Map([...base.tests, ...column.tests].map((test) => [stableJson(test), test])).values()] } : column,
    );
  }
  return [...columns.values()];
}

function compareModelVersions(left: string | number, right: string | number, order: "numeric" | "lexical"): number {
  const leftNumber = typeof left === "number" ? left : Number(left);
  const rightNumber = typeof right === "number" ? right : Number(right);
  return order === "numeric" ? leftNumber - rightNumber : String(left).localeCompare(String(right));
}

function versionMatches(left: string | number | undefined, right: string | number | undefined): boolean {
  return left !== undefined && right !== undefined && String(left) === String(right);
}

function readDataTests(resource: Record<string, unknown>, filePath: string): Array<string | Record<string, unknown>> {
  const hasDataTests = Object.hasOwn(resource, "data_tests");
  const hasTests = Object.hasOwn(resource, "tests");
  if (hasDataTests && hasTests) {
    throw new DbtError("A resource cannot define both `tests` and `data_tests`", { code: "INVALID_PROPERTY_YAML", filePath });
  }
  const values = schemaList(resource, hasDataTests ? "data_tests" : "tests", filePath);
  return values.map((value, index) => {
    if (typeof value === "string" && value.trim().length > 0) return value;
    if (typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length > 0) {
      return value as Record<string, unknown>;
    }
    throw new DbtError(`Data test at position ${index + 1} must be a non-empty name or mapping`, { code: "INVALID_PROPERTY_YAML", filePath });
  });
}

function unrenderedTestDefinitions(resource: Record<string, unknown>): NonNullable<DbtNode["unrenderedTests"]> {
  const definitions = (value: unknown): Array<string | Record<string, unknown>> => {
    const result: Array<string | Record<string, unknown>> = [];
    for (const entry of list(value)) {
      if (typeof entry === "string") result.push(entry);
      else {
        const mapping = asMapping(entry);
        if (Object.keys(mapping).length > 0) result.push(mapping);
      }
    }
    return result;
  };
  const columns: NonNullable<DbtNode["unrenderedTests"]>["columns"] = {};
  for (const columnValue of list(resource.columns)) {
    const column = asMapping(columnValue);
    const name = string(column.name);
    if (!name) continue;
    columns[name] = definitions(column.data_tests ?? column.tests);
  }
  return { tests: definitions(resource.data_tests ?? resource.tests), columns };
}

function mergeUnrenderedTestDefinitions(...values: Array<NonNullable<DbtNode["unrenderedTests"]> | undefined>): NonNullable<DbtNode["unrenderedTests"]> {
  const merged: NonNullable<DbtNode["unrenderedTests"]> = { tests: [], columns: {} };
  for (const value of values) {
    if (!value) continue;
    merged.tests.push(...value.tests);
    for (const [column, definitions] of Object.entries(value.columns)) {
      merged.columns[column] = [...(merged.columns[column] ?? []), ...definitions];
    }
  }
  return merged;
}

function splitTopLevel(source: string, delimiter: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = "";
  let escaped = false;
  let start = 0;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index] ?? "";
    if (quote) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === quote) quote = "";
      continue;
    }
    if (character === "'" || character === '"') quote = character;
    else if (character === "(" || character === "[" || character === "{") depth += 1;
    else if (character === ")" || character === "]" || character === "}") depth -= 1;
    else if (character === delimiter && depth === 0) {
      parts.push(source.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(source.slice(start).trim());
  return parts.filter(Boolean);
}

export function macroSignaturesInSource(source: string): MacroSignature[] {
  const definitions: MacroSignature[] = [];
  const openingPattern = new RegExp(String.raw`\{%[-+]?\s*macro\s+(${JINJA_IDENTIFIER_PATTERN})\s*\(`, "gu");
  for (const opening of source.matchAll(openingPattern)) {
    const name = opening[1] ?? "";
    const openingStart = opening.index ?? 0;
    const signatureStart = openingStart + (opening[0]?.length ?? 0);
    let depth = 1;
    let quote = "";
    let escaped = false;
    let signatureEnd = -1;
    for (let index = signatureStart; index < source.length; index += 1) {
      const character = source[index] ?? "";
      if (quote) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === quote) quote = "";
        continue;
      }
      if (character === "'" || character === '"') quote = character;
      else if (character === "(") depth += 1;
      else if (character === ")" && --depth === 0) {
        signatureEnd = index;
        break;
      }
    }
    if (!name || signatureEnd < 0) continue;
    const tagEnd = /\s*[-+]?%\}/.exec(source.slice(signatureEnd + 1));
    if (!tagEnd) continue;
    const bodyStart = signatureEnd + 1 + tagEnd[0].length;
    const closingPattern = /\{%[-+]?\s*endmacro\s*[-+]?%\}/g;
    closingPattern.lastIndex = bodyStart;
    const closing = closingPattern.exec(source);
    if (!closing) continue;
    const signature = source.slice(signatureStart, signatureEnd);
    const args = splitTopLevel(signature, ",")
      .map((argument) => {
        const namePart = splitTopLevel(argument, "=")[0] ?? "";
        return namePart.trim().replace(/^\*+/, "").trim();
      })
      .filter((argument) => JINJA_IDENTIFIER_RE.test(argument));
    definitions.push({
      name,
      args,
      source: source.slice(openingStart, closing.index + closing[0].length),
    });
  }
  return definitions;
}

function genericTestsInFile(file: Pick<MacroFile, "absolutePath" | "relativePath" | "projectRoot" | "packageName" | "source">): GenericTestDefinition[] {
  const definitions: GenericTestDefinition[] = [];
  const openingPattern = /\{%[-+]?\s*test\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
  for (const opening of file.source.matchAll(openingPattern)) {
    const name = opening[1] ?? "";
    const openingStart = opening.index ?? 0;
    const signatureStart = openingStart + (opening[0]?.length ?? 0);
    let depth = 1;
    let quote = "";
    let escaped = false;
    let signatureEnd = -1;
    for (let index = signatureStart; index < file.source.length; index += 1) {
      const character = file.source[index] ?? "";
      if (quote) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === quote) quote = "";
        continue;
      }
      if (character === "'" || character === '"') quote = character;
      else if (character === "(") depth += 1;
      else if (character === ")" && --depth === 0) {
        signatureEnd = index;
        break;
      }
    }
    if (!name || signatureEnd < 0) continue;
    const tagEnd = /\s*[-+]?%\}/.exec(file.source.slice(signatureEnd + 1));
    if (!tagEnd) continue;
    const bodyStart = signatureEnd + 1 + tagEnd[0].length;
    const closingPattern = /\{%[-+]?\s*endtest\s*[-+]?%\}/g;
    closingPattern.lastIndex = bodyStart;
    const closing = closingPattern.exec(file.source);
    if (!closing) continue;
    const blockEnd = closing.index + closing[0].length;
    const signature = file.source.slice(signatureStart, signatureEnd);
    const args = splitTopLevel(signature, ",")
      .map((part) => {
        const [argName, defaultValue] = splitTopLevel(part, "=");
        return argName ? { name: argName.trim(), ...(defaultValue === undefined ? {} : { defaultValue }) } : undefined;
      })
      .filter((argument): argument is { name: string; defaultValue?: string } => argument !== undefined);
    definitions.push({
      name,
      packageName: file.packageName,
      args,
      absolutePath: file.absolutePath,
      relativePath: file.relativePath,
      projectRoot: file.projectRoot,
      source: file.source,
      block: file.source.slice(openingStart, blockEnd),
    });
  }
  return definitions;
}

export function genericTestMacroBlock(definition: GenericTestDefinition): string {
  return definition.block
    .replace(
      /(\{%[-+]?\s*)test(\s+)([A-Za-z_][A-Za-z0-9_]*)/,
      (_match, prefix: string, spacing: string, name: string) => `${prefix}macro${spacing}test_${name}`,
    )
    .replace(/\{%([-+]?\s*)endtest(\s*[-+]?)%\}/, "{%$1endmacro$2%}");
}

const JINJA_FILE_SUFFIXES = [".j2", ".jinja", ".jinja2"] as const;

function allowsJinjaFileExtensions(project: DbtProject): boolean {
  return asMapping(project.config.raw.flags).allow_jinja_file_extensions === true;
}

function resourceFileExtensions(extension: ".sql" | ".md", allowJinjaExtensions: boolean): Set<string> {
  return new Set([extension, ...(allowJinjaExtensions ? JINJA_FILE_SUFFIXES.map((suffix) => `${extension}${suffix}`) : [])]);
}

function stripJinjaFileSuffix(filePath: string, allowJinjaExtensions: boolean): string {
  return allowJinjaExtensions ? filePath.replace(/\.(?:j2|jinja|jinja2)$/i, "") : filePath;
}

function isResourceFile(filePath: string, extension: ".sql" | ".md", allowJinjaExtensions: boolean): boolean {
  const normalized = filePath.toLowerCase();
  return normalized.endsWith(extension) || (allowJinjaExtensions && JINJA_FILE_SUFFIXES.some((suffix) => normalized.endsWith(`${extension}${suffix}`)));
}

function resourceFileBaseName(filePath: string, allowJinjaExtensions: boolean): string {
  const normalizedPath = stripJinjaFileSuffix(filePath, allowJinjaExtensions);
  return path.basename(normalizedPath, path.extname(normalizedPath));
}

function resourceFileExtension(filePath: string, allowJinjaExtensions: boolean): string {
  return path.extname(stripJinjaFileSuffix(filePath, allowJinjaExtensions)).toLowerCase();
}

function isFunctionBodyFile(filePath: string, allowJinjaExtensions: boolean): boolean {
  const extension = resourceFileExtension(filePath, allowJinjaExtensions);
  return extension === ".py" || extension === ".js" || isResourceFile(filePath, ".sql", allowJinjaExtensions);
}

async function walkFiles(directory: string, extensions: Set<string> | undefined, projectRoot: string, ignoreMatcher: DbtIgnoreMatcher): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw error;
  }
  entries.sort((left, right) => left.name.localeCompare(right.name));
  const found: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "target" || entry.name === "dbt_packages") continue;
    const entryPath = path.join(directory, entry.name);
    if (isDbtPathIgnored(projectRoot, entryPath, ignoreMatcher, entry.isDirectory())) continue;
    if (entry.isDirectory()) found.push(...(await walkFiles(entryPath, extensions, projectRoot, ignoreMatcher)));
    else if (entry.isFile() && (extensions === undefined || [...extensions].some((extension) => entry.name.toLowerCase().endsWith(extension))))
      found.push(entryPath);
  }
  return found;
}

function docsBlocksInFile(file: { absolutePath: string; docsRoot: string; project: DbtProject; source: string }): DocsBlockDefinition[] {
  const blocks: DocsBlockDefinition[] = [];
  const pattern = /\{%[-+]?\s*docs\s+([A-Za-z_][A-Za-z0-9_]*)\s*[-+]?%\}([\s\S]*?)\{%[-+]?\s*enddocs\s*[-+]?%\}/g;
  for (const match of file.source.matchAll(pattern)) {
    const name = match[1] ?? "";
    if (!name) continue;
    blocks.push({
      name,
      packageName: file.project.config.name,
      absolutePath: file.absolutePath,
      relativePath: path.relative(file.docsRoot, file.absolutePath).split(path.sep).join("/"),
      originalFilePath: path.relative(file.project.root, file.absolutePath).split(path.sep).join("/"),
      projectRoot: file.project.root,
      contents: match[2] ?? "",
    });
  }
  return blocks;
}

export function findDocsBlock(
  docs: DocsBlockDefinition[],
  requestedName: string,
  currentPackage: string,
  rootPackage: string,
  requestedPackage?: string,
): DocsBlockDefinition | undefined {
  const separator = requestedName.lastIndexOf(".");
  const packageName = requestedPackage ?? (separator < 0 ? undefined : requestedName.slice(0, separator));
  const name = separator < 0 || requestedPackage !== undefined ? requestedName : requestedName.slice(separator + 1);
  const candidates = docs.filter((doc) => doc.name === name);
  if (packageName !== undefined) return candidates.find((doc) => doc.packageName === packageName);
  return candidates.find((doc) => doc.packageName === currentPackage) ?? candidates.find((doc) => doc.packageName === rootPackage) ?? candidates[0];
}

function resolveDocReferences(value: string, docs: DocsBlockDefinition[], currentPackage: string, rootPackage: string, filePath: string, depth = 0): string {
  if (depth > 10) throw new DbtError(`Documentation references are nested too deeply in ${filePath}`, { code: "DOC_BLOCK_CYCLE", filePath });
  const expression = /\{\{\s*doc\(\s*(['"])([^'"]+)\1\s*(?:,\s*(['"])([^'"]+)\3\s*)?\)\s*\}\}/g;
  return value.replace(expression, (_match, _nameQuote: string, name: string, _packageQuote: string | undefined, requestedPackage: string | undefined) => {
    const block = findDocsBlock(docs, name, currentPackage, rootPackage, requestedPackage);
    if (!block) throw new DbtError(`Documentation block ${JSON.stringify(name)} was not found`, { code: "DOC_BLOCK_NOT_FOUND", filePath });
    return resolveDocReferences(block.contents, docs, block.packageName, rootPackage, block.absolutePath, depth + 1);
  });
}

function resolveColumnDocs(
  columns: ColumnProperty[],
  docs: DocsBlockDefinition[],
  packageName: string,
  rootPackageName: string,
  filePath: string,
): ColumnProperty[] {
  return columns.map((column) => ({
    ...column,
    ...(typeof column.description === "string" ? { description: resolveDocReferences(column.description, docs, packageName, rootPackageName, filePath) } : {}),
    ...(column.entity && typeof column.entity.description === "string"
      ? { entity: { ...column.entity, description: resolveDocReferences(column.entity.description, docs, packageName, rootPackageName, filePath) } }
      : {}),
    ...(column.dimension && typeof column.dimension.description === "string"
      ? { dimension: { ...column.dimension, description: resolveDocReferences(column.dimension.description, docs, packageName, rootPackageName, filePath) } }
      : {}),
  }));
}

function isYamlFile(filePath: string): boolean {
  return filePath.endsWith(".yml") || filePath.endsWith(".yaml");
}

function isInheritedConfigValue(key: string, value: unknown, child?: string, grandchild?: string): boolean {
  if (key === child && typeof value === "object" && value !== null && !Array.isArray(value) && key.startsWith("+")) return false;
  if (key.startsWith("+") || typeof value !== "object" || value === null || Array.isArray(value)) return true;
  if (!RESOURCE_CONFIG_OBJECT_VALUE_KEYS.has(key)) return false;
  const keys = Object.keys(value);
  if (keys.some((nested) => nested.startsWith("+"))) return false;
  return key !== child || !keys.some((nested) => nested === grandchild || (key !== "meta" && RESOURCE_CONFIG_VALUE_KEYS.has(nested)));
}

function inheritedConfigLayers(configRoot: Record<string, unknown>, projectName: string, fqn: string[]): Record<string, unknown>[] {
  let cursor = asMapping(configRoot[projectName] ?? configRoot);
  const layers: Record<string, unknown>[] = [];
  const segments = fqn.slice(1);
  for (let index = 0; index <= segments.length; index += 1) {
    const child = segments[index];
    const grandchild = segments[index + 1];
    layers.push(Object.fromEntries(Object.entries(cursor).filter(([key, value]) => isInheritedConfigValue(key, value, child, grandchild))));
    if (child === undefined || isInheritedConfigValue(child, cursor[child], child, grandchild)) break;
    cursor = asMapping(cursor[child]);
  }
  return layers;
}

function findInheritedConfig(configRoot: Record<string, unknown>, projectName: string, fqn: string[]): ModelConfig {
  const merged: ModelConfig = {};
  const mergeLayer = (value: unknown): void => {
    const layer = normalizeConfig(value);
    const latestVersionPointer = mergeLatestVersionPointerConfig(merged.latestVersionPointer, layer.latestVersionPointer);
    const grants = mergeGrantsConfig(merged.grants, layer.grants);
    if (layer.tags) layer.tags = [...new Set([...(merged.tags ?? []), ...layer.tags])];
    if (layer.meta) layer.meta = { ...(merged.meta ?? {}), ...layer.meta };
    if (layer.docs !== undefined) layer.docs = { ...asMapping(merged.docs), ...asMapping(layer.docs) };
    if (layer.preHook) layer.preHook = [...hookList(merged.preHook), ...hookList(layer.preHook)];
    if (layer.postHook) layer.postHook = [...hookList(merged.postHook), ...hookList(layer.postHook)];
    Object.assign(merged, layer);
    if (layer.latestVersionPointer !== undefined) merged.latestVersionPointer = latestVersionPointer as NonNullable<ModelConfig["latestVersionPointer"]>;
    if (grants !== undefined) merged.grants = grants;
  };
  for (const layer of inheritedConfigLayers(configRoot, projectName, fqn)) mergeLayer(layer);
  return merged;
}

function findInheritedUnrenderedConfig(configRoot: Record<string, unknown>, projectName: string, fqn: string[]): ModelConfig {
  return mergeUnrenderedConfigs(...inheritedConfigLayers(configRoot, projectName, fqn).map(normalizeUnrenderedConfig));
}

function projectDataTestsKey(raw: Record<string, unknown>): "tests" | "data_tests" {
  return raw.data_tests !== undefined && raw.data_tests !== null ? "data_tests" : "tests";
}

function projectDataTestsRoot(project: DbtProject, unrendered = false): Record<string, unknown> {
  const raw = unrendered ? (project.config.unrendered ?? project.config.raw) : project.config.raw;
  return asMapping(raw[projectDataTestsKey(raw)]);
}

function projectConfigRootsForResource(project: DbtProject, resourceType: string): Record<string, unknown>[] {
  switch (resourceType) {
    case "model":
      return [project.config.modelConfig];
    case "seed":
      return [project.config.seedConfig];
    case "snapshot":
      return [project.config.snapshotConfig];
    case "analysis":
      return [project.config.analysisConfig];
    case "function":
      return [project.config.functionConfig];
    case "check":
      return [project.config.checkConfig];
    case "saved_query":
      return [project.config.savedQueryConfig];
    case "macro":
      return [project.config.macroConfig];
    case "test":
      return [projectDataTestsRoot(project)];
    case "unit_test":
      return [asMapping(project.config.raw.unit_tests)];
    default:
      return [];
  }
}

function unrenderedProjectConfigRoot(project: DbtProject, resourceType: string): Record<string, unknown> {
  const raw = project.config.unrendered ?? project.config.raw;
  const key =
    resourceType === "model"
      ? "models"
      : resourceType === "seed"
        ? "seeds"
        : resourceType === "snapshot"
          ? "snapshots"
          : resourceType === "analysis"
            ? "analyses"
            : resourceType === "function"
              ? "functions"
              : resourceType === "check"
                ? "checks"
                : resourceType === "saved_query"
                  ? "saved-queries"
                  : resourceType === "macro"
                    ? "macros"
                    : resourceType === "test"
                      ? projectDataTestsKey(raw)
                      : "";
  return key ? asMapping(raw[key]) : {};
}

function validateResourceNamesWithoutPlusPrefix(
  nodes: DbtNode[],
  disabledNodes: DbtNode[],
  rootProject: DbtProject,
  resourceProjects: DbtProject[],
  requireResourceNamesWithoutPlusPrefix: boolean,
): void {
  const reported = new Set<string>();
  for (const node of [...nodes, ...disabledNodes]) {
    const resourcePath = node.fqn.slice(1);
    if (!resourcePath.some((segment) => segment.startsWith("+"))) continue;
    for (const configProject of resourceProjects) {
      if (configProject.root !== rootProject.root && configProject.config.name !== node.packageName) continue;
      for (const configRoot of projectConfigRootsForResource(configProject, node.resourceType)) {
        let cursor = asMapping(configRoot[node.packageName] ?? configRoot);
        const pathSegments: string[] = [];
        for (const segment of resourcePath) {
          pathSegments.push(segment);
          if (segment.startsWith("+") && Object.hasOwn(cursor, segment)) {
            const configPath = pathSegments.join(".");
            const reportKey = `${configProject.configPath}\0${configPath}`;
            if (!reported.has(reportKey)) {
              reported.add(reportKey);
              if (requireResourceNamesWithoutPlusPrefix) {
                throw new DbtError(
                  `Invalid resource definition ${JSON.stringify(configPath)}: Unrecognized key ${JSON.stringify(configPath)}. Custom keys must go under +meta.`,
                  { code: "INVALID_RESOURCE_PATH", filePath: configProject.configPath },
                );
              }
              const message = `Resource path ${JSON.stringify(configPath)} in dbt_project.yml starts with +. This will be deprecated in future versions of dbt.`;
              emitDbtWarningOnce("InvalidConfig", message, `[warning] [InvalidConfig (dbt1005)]: ${message}`);
            }
          }
          cursor = asMapping(cursor[segment]);
        }
      }
    }
  }
}

const RESOURCE_CONFIG_VALUE_KEYS = new Set([
  "access",
  "alias",
  "arguments",
  "batch_size",
  "begin",
  "capabilities",
  "check_cols",
  "cluster_by",
  "column_types",
  "columns",
  "concurrent_batches",
  "config",
  "contract",
  "copy_grants",
  "database",
  "definer",
  "data_tests",
  "docs",
  "enabled",
  "error_if",
  "event_time",
  "exports",
  "external_location",
  "fail_calc",
  "file_format",
  "filesystems",
  "format",
  "freshness",
  "full_refresh",
  "grants",
  "group",
  "identifier",
  "disable_on_cluster",
  "fields",
  "incremental_predicates",
  "incremental_strategy",
  "indexes",
  "invalidate_hard_deletes",
  "layout",
  "language",
  "labels",
  "latest_version_pointer",
  "loaded_at_field",
  "loaded_at_query",
  "location",
  "lookback",
  "materialized",
  "lifetime",
  "max_staleness",
  "merge_exclude_columns",
  "merge_update_columns",
  "meta",
  "metrics",
  "on_configuration_change",
  "mv_on_schema_change",
  "on_schema_change",
  "options",
  "order_by",
  "partition_by",
  "partitioned_by",
  "persist_docs",
  "post-hook",
  "post_hook",
  "pre-hook",
  "pre_hook",
  "primary_key",
  "query_params",
  "query_settings",
  "quoting",
  "returns",
  "range",
  "schema",
  "secure",
  "severity",
  "snapshot_meta_column_names",
  "source_type",
  "sorted_by",
  "static_analysis",
  "store_failures",
  "repopulate_from_mvs_on_full_refresh",
  "store_failures_as",
  "strategy",
  "table_format",
  "table_properties",
  "tags",
  "target",
  "transient",
  "type",
  "compute",
  "settings",
  "sharding_key",
  "sql_security",
  "table",
  "unique_key",
  "update_field",
  "update_lag",
  "updated_at",
  "url",
  "vars",
  "volatility",
  "warn_if",
  "where",
]);

const RESOURCE_CONFIG_OBJECT_VALUE_KEYS = new Set([
  "arguments",
  "capabilities",
  "cluster_by",
  "column_types",
  "columns",
  "config",
  "contract",
  "data_tests",
  "docs",
  "exports",
  "filesystems",
  "freshness",
  "grants",
  "indexes",
  "labels",
  "latestVersionPointer",
  "latest_version_pointer",
  "meta",
  "metrics",
  "options",
  "partition_by",
  "post-hook",
  "post_hook",
  "postHook",
  "pre-hook",
  "pre_hook",
  "preHook",
  "persist_docs",
  "persistDocs",
  "projections",
  "query_params",
  "query_settings",
  "quoting",
  "returns",
  "settings",
  "state",
  "staticAnalysisConfig",
  "static_analysis_config",
  "sync",
  "table_properties",
  "vars",
  "connection_overrides",
]);

function validateUnusedResourceConfigPaths(
  resources: Array<{ packageName: string; resourceType: string; fqn: string[] }>,
  rootProject: DbtProject,
  resourceProjects: DbtProject[],
): void {
  const packageNames = new Set(resourceProjects.map((resourceProject) => resourceProject.config.name));
  const resourcePathPrefixesByType = new Map<string, Set<string>>();
  const resourcePathPrefixesByTypeAndPackage = new Map<string, Set<string>>();
  const pathKey = (segments: string[]): string => JSON.stringify(segments);
  for (const resource of resources) {
    const resourcePath = resource.fqn.slice(1);
    for (let length = 1; length <= resourcePath.length; length += 1) {
      const prefix = pathKey(resourcePath.slice(0, length));
      const typePrefixes = resourcePathPrefixesByType.get(resource.resourceType) ?? new Set<string>();
      typePrefixes.add(prefix);
      resourcePathPrefixesByType.set(resource.resourceType, typePrefixes);
      const packageKey = `${resource.resourceType}\0${resource.packageName}`;
      const packagePrefixes = resourcePathPrefixesByTypeAndPackage.get(packageKey) ?? new Set<string>();
      packagePrefixes.add(prefix);
      resourcePathPrefixesByTypeAndPackage.set(packageKey, packagePrefixes);
    }
  }
  const matchesResourcePath = (resourceType: string, pathSegments: string[], packageScope?: string): boolean => {
    const prefixes =
      packageScope === undefined ? resourcePathPrefixesByType.get(resourceType) : resourcePathPrefixesByTypeAndPackage.get(`${resourceType}\0${packageScope}`);
    return prefixes?.has(pathKey(pathSegments)) ?? false;
  };
  const resourceTypes = ["model", "seed", "snapshot", "analysis", "function", "check", "saved_query", "macro", "test", "unit_test"];
  const projectConfigNames: Record<string, string> = {
    model: "models",
    seed: "seeds",
    snapshot: "snapshots",
    analysis: "analyses",
    function: "functions",
    check: "checks",
    saved_query: "saved-queries",
    macro: "macros",
    test: "data_tests",
    unit_test: "unit_tests",
  };
  const isMapping = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

  for (const configProject of resourceProjects) {
    const unusedPaths: string[] = [];
    for (const resourceType of resourceTypes) {
      const configPathName = resourceType === "test" ? projectDataTestsKey(configProject.config.raw) : projectConfigNames[resourceType]!;
      for (const configRoot of projectConfigRootsForResource(configProject, resourceType)) {
        const scan = (value: Record<string, unknown>, pathSegments: string[], packageScope: string | undefined, displayPrefix: string[]): void => {
          for (const [key, entry] of Object.entries(value)) {
            if (key.startsWith("+") || RESOURCE_CONFIG_OBJECT_VALUE_KEYS.has(key)) continue;
            if (!isMapping(entry)) continue;
            const nextPath = [...pathSegments, key];
            const matchesResource = matchesResourcePath(resourceType, nextPath, packageScope);
            const displayPath = [configPathName, ...displayPrefix, ...nextPath].join(".");
            if (!matchesResource) {
              if (!RESOURCE_CONFIG_VALUE_KEYS.has(key)) unusedPaths.push(displayPath);
              continue;
            }
            scan(entry, nextPath, packageScope, displayPrefix);
          }
        };

        const rootEntries = Object.entries(configRoot);
        for (const [key, entry] of rootEntries) {
          if (!packageNames.has(key) || !isMapping(entry)) continue;
          scan(entry, [], key, [key]);
        }
        for (const [key, entry] of rootEntries) {
          if (packageNames.has(key) || key.startsWith("+") || RESOURCE_CONFIG_OBJECT_VALUE_KEYS.has(key) || !isMapping(entry)) continue;
          const defaultScope = configProject.root === rootProject.root ? undefined : configProject.config.name;
          const nextPath = [key];
          const matchesResource = matchesResourcePath(resourceType, nextPath, defaultScope);
          if (!matchesResource) {
            if (!RESOURCE_CONFIG_VALUE_KEYS.has(key)) unusedPaths.push([configPathName, key].join("."));
            continue;
          }
          scan(entry, nextPath, defaultScope, []);
        }
      }
    }
    if (unusedPaths.length > 0) {
      const uniquePaths = [...new Set(unusedPaths)].sort();
      throw new DbtError(
        `Configuration paths in dbt_project.yml do not apply to any resources:\n${uniquePaths.map((configPath) => `- ${configPath}`).join("\n")}`,
        { code: "UNUSED_CONFIG_PATH", filePath: configProject.configPath },
      );
    }
  }
}

function mergeConfigs(...configs: ModelConfig[]): ModelConfig {
  const merged: ModelConfig = {};
  for (const config of configs) {
    const latestVersionPointer = mergeLatestVersionPointerConfig(merged.latestVersionPointer, config.latestVersionPointer);
    const grants = mergeGrantsConfig(merged.grants, config.grants);
    const state = config.state === undefined ? undefined : { ...asMapping(merged.state), ...config.state };
    if (config.tags) config.tags = [...new Set([...(merged.tags ?? []), ...config.tags])];
    if (config.meta) config.meta = { ...(merged.meta ?? {}), ...config.meta };
    if (config.docs !== undefined) config.docs = { ...asMapping(merged.docs), ...asMapping(config.docs) };
    if (config.preHook) config.preHook = [...hookList(merged.preHook), ...hookList(config.preHook)];
    if (config.postHook) config.postHook = [...hookList(merged.postHook), ...hookList(config.postHook)];
    Object.assign(merged, config);
    if (state !== undefined) merged.state = state;
    if (config.latestVersionPointer !== undefined) merged.latestVersionPointer = latestVersionPointer as NonNullable<ModelConfig["latestVersionPointer"]>;
    if (grants !== undefined) merged.grants = grants;
  }
  return merged;
}

function mergeLatestVersionPointerConfig(base: unknown, override: unknown): unknown {
  if (override === undefined) return base;
  if (typeof base === "object" && base !== null && !Array.isArray(base) && typeof override === "object" && override !== null && !Array.isArray(override)) {
    return { ...(base as Record<string, unknown>), ...(override as Record<string, unknown>) };
  }
  return override;
}

function jinjaString(value: string): string {
  return `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
}

function sqlString(value: unknown): string {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function sqlLiteral(value: unknown, quote: boolean): string {
  if (quote) return sqlString(value);
  if (value === null) return "NULL";
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (typeof value === "string" && /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(value)) return value;
  if (typeof value === "string" && /^(?:true|false|null)$/i.test(value)) return value.toUpperCase();
  throw new DbtError(`accepted_values value ${JSON.stringify(value)} cannot be used with quote: false`, { code: "INVALID_GENERIC_TEST" });
}

function genericTestRelation(owner: DbtNode | DbtSourceNode, projectName: string): string {
  if (owner.resourceType === "source") return `{{ source(${jinjaString(owner.sourceName)}, ${jinjaString(owner.name)}) }}`;
  const modelArgument = jinjaString(owner.name);
  const packageArguments = owner.packageName === projectName ? modelArgument : `${jinjaString(owner.packageName)}, ${modelArgument}`;
  const versionArgument =
    owner.version === undefined ? "" : `, version=${typeof owner.version === "number" ? String(owner.version) : jinjaString(owner.version)}`;
  return `{{ ref(${packageArguments}${versionArgument}) }}`;
}

function genericTestRelationExpression(owner: DbtNode | DbtSourceNode, projectName: string): string {
  return genericTestRelation(owner, projectName).slice(2, -2).trim();
}

function genericRelationshipRelation(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const relation = value.trim();
  if (/^ref\(\s*(['"])[^'"]+\1\s*(?:,\s*(['"])[^'"]+\2\s*)?(?:,\s*(?:version|v)\s*=\s*(?:\d+(?:\.\d+)?|(['"])[^'"]+\3)\s*)?\)$/.test(relation))
    return `{{ ${relation} }}`;
  if (/^source\(\s*(['"])[^'"]+\1\s*,\s*(['"])[^'"]+\2\s*\)$/.test(relation)) return `{{ ${relation} }}`;
  return undefined;
}

function genericTestArgumentExpression(value: unknown): string {
  if (typeof value === "string") {
    const relation = genericRelationshipRelation(value);
    return relation ? relation.slice(2, -2).trim() : jinjaString(value);
  }
  if (value === null) return "none";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (Array.isArray(value)) return `[${value.map(genericTestArgumentExpression).join(", ")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>);
    return `dbt_dict(${entries.flatMap(([key, entry]) => [jinjaString(key), genericTestArgumentExpression(entry)]).join(", ")})`;
  }
  return "none";
}

const genericTestRawCodeConfigKeys = [
  "severity",
  "tags",
  "enabled",
  "where",
  "limit",
  "warn_if",
  "error_if",
  "fail_calc",
  "store_failures",
  "store_failures_as",
  "sql_header",
  "meta",
  "database",
  "schema",
  "alias",
] as const;

function genericTestRawCodeConfigKey(value: string): string {
  return value
    .replace(/^\+/, "")
    .replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)
    .replaceAll("-", "_");
}

function genericTestRawCodeConfigArgument(value: unknown): string {
  if (typeof value === "string") {
    if (value.startsWith("get_where_subquery(") || /^\s*(?:env_var|ref|var|source|doc)\s*\(.+\)\s*$/.test(value)) return value;
    if (value.startsWith("{{") && value.endsWith("}}")) return value.slice(2, -2).trim();
    return JSON.stringify(value);
  }
  if (value === null || value === undefined) return "none";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map(genericTestRawCodeConfigArgument).join(",")}]`;
  if (typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${genericTestRawCodeConfigArgument((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  }
  return "none";
}

function genericTestRawCodeConfig(configs: Record<string, unknown>[], alias?: string): string {
  const supportedKeys = new Set<string>(genericTestRawCodeConfigKeys);
  const values = new Map<string, unknown>();
  for (const config of configs) {
    for (const [key, value] of Object.entries(config)) {
      const normalizedKey = genericTestRawCodeConfigKey(key);
      if (supportedKeys.has(normalizedKey)) values.set(normalizedKey, value);
    }
  }
  if (alias !== undefined && !values.has("alias")) values.set("alias", alias);

  const args = genericTestRawCodeConfigKeys.flatMap((key) => {
    if (!values.has(key)) return [];
    let value = values.get(key);
    if (
      value === undefined ||
      (Array.isArray(value) && value.length === 0) ||
      (typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length === 0)
    )
      return [];
    if (key === "severity" && typeof value === "string" && !(value.includes("{{") && value.includes("}}"))) {
      value = value.toLowerCase();
    }
    return [`${key}=${genericTestRawCodeConfigArgument(value)}`];
  });

  return args.length === 0 ? "" : `{{ config(${args.join(", ")}) }}`;
}

function resolveGenericTest(
  name: string,
  owner: DbtNode | DbtSourceNode,
  projectName: string,
  definitions: GenericTestDefinition[],
): { definition?: GenericTestDefinition; name: string; namespace?: string } {
  const separator = name.lastIndexOf(".");
  const namespace = separator < 0 ? undefined : name.slice(0, separator);
  const baseName = separator < 0 ? name : name.slice(separator + 1);
  const candidates = definitions.filter((definition) => definition.name === baseName);
  const definition = namespace
    ? candidates.find((candidate) => candidate.packageName === namespace)
    : (candidates.find((candidate) => candidate.packageName === projectName) ??
      candidates.find((candidate) => candidate.packageName === owner.packageName) ??
      candidates[0]);
  return { ...(definition === undefined ? {} : { definition }), name: baseName, ...(namespace === undefined ? {} : { namespace }) };
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function aggregatedGenericTestSql(
  testName: "aggregated_not_null" | "aggregated_unique",
  relation: string,
  columnNames: string[],
  where: string | undefined,
): string {
  const columns = JSON.stringify(columnNames);
  const columnLabels = `dbt_dict(${columnNames.flatMap((columnName) => [JSON.stringify(columnName), JSON.stringify(sqlString(columnName))]).join(", ")})`;
  const filteredColumns = `{% set column_names = ${columns} %}
{% set column_labels = ${columnLabels} %}
{% set skip_column_names = var("aggregated_test_skip_column_names", []) %}
{% set filtered_columns = [] %}
{% for column_name in column_names %}
    {% if column_name not in skip_column_names %}
        {% do filtered_columns.append(column_name) %}
    {% endif %}
{% endfor %}`;
  const whereClause = where && where.trim().length > 0 ? ` WHERE (${where})` : "";

  if (testName === "aggregated_not_null") {
    return `${filteredColumns}
{% if filtered_columns | length > 0 %}
select
    column_name,
    failures
from (
    select
        test_columns.column_name as column_name,
        case test_columns.column_name
        {% for column_name in filtered_columns %}
            when {{ column_labels[column_name] }} then null_counts.failures_{{ loop.index0 }}
        {% endfor %}
        end as failures
from (
    select
    {% for column_name in filtered_columns %}
        count(*) - count({{ adapter.quote(column_name) }}) as failures_{{ loop.index0 }}{% if not loop.last %}, {% endif %}
    {% endfor %}
    from ${relation}${whereClause}
) null_counts
    cross join (
    {% for column_name in filtered_columns %}
        select {{ column_labels[column_name] }} as column_name{% if not loop.last %} union all {% endif %}
    {% endfor %}
) test_columns
) results
where failures > 0
order by column_name
{% else %}
select null as column_name, null as failures where 1 = 0
{% endif %}`;
  }

  const stringCast = `{% if adapter.type() in ["bigquery", "spark", "databricks"] %}
cast({{ adapter.quote(column_name) }} as string)
{% elif adapter.type() == "clickhouse" %}
toString({{ adapter.quote(column_name) }})
{% elif adapter.type() == "postgres" %}
cast({{ adapter.quote(column_name) }} as text)
{% else %}
cast({{ adapter.quote(column_name) }} as varchar)
{% endif %}`;
  const uniqueWhere = where && where.trim().length > 0 ? ` AND (${where})` : "";
  return `${filteredColumns}
{% set union_queries = [] %}
{% for column_name in filtered_columns %}
    {% set query %}
select
    {{ column_labels[column_name] }} as column_name,
    ${stringCast} as unique_field,
    count(*) as n_records,
    1 as failures
from ${relation}
where {{ adapter.quote(column_name) }} is not null${uniqueWhere}
group by {{ adapter.quote(column_name) }}
having count(*) > 1
    {% endset %}
    {% do union_queries.append(query) %}
{% endfor %}
{% if union_queries | length > 0 %}
    {{ union_queries | join(" union all ") }}
    order by column_name, n_records desc
{% else %}
    select null as column_name, null as unique_field, null as n_records, null as failures where 1 = 0
{% endif %}`;
}

function genericTestNodes(
  owner: DbtNode | DbtSourceNode,
  projectName: string,
  genericTests: GenericTestDefinition[],
  dataTestConfigRoot: Record<string, unknown>,
  unrenderedDataTestConfigRoot: Record<string, unknown>,
  requireArgumentsProperty: boolean,
): DbtNode[] {
  const generated: DbtNode[] = [];
  const addTest = (definition: string | Record<string, unknown>, columnName?: string, unrenderedDefinition?: string | Record<string, unknown>): void => {
    const definitionMapping = typeof definition === "string" ? {} : definition;
    let testName: string;
    let configValue: Record<string, unknown>;
    if (typeof definition === "string") {
      testName = definition;
      configValue = {};
    } else if (Object.hasOwn(definitionMapping, "test_name")) {
      const configuredTestName = definitionMapping.test_name;
      if (typeof configuredTestName !== "string" || configuredTestName.trim().length === 0) {
        throw new DbtError("Generic test test_name must be a non-empty string", { code: "INVALID_GENERIC_TEST", filePath: owner.originalFilePath });
      }
      testName = configuredTestName;
      configValue = definitionMapping;
    } else {
      const definitionKeys = Object.keys(definitionMapping);
      if (definitionKeys.length !== 1) {
        throw new DbtError("A keyed generic test definition must contain exactly one test name", {
          code: "INVALID_GENERIC_TEST",
          filePath: owner.originalFilePath,
        });
      }
      const keyedTestName = definitionKeys[0] ?? "";
      if (keyedTestName.trim().length === 0) {
        throw new DbtError("Generic test name must be a non-empty string", { code: "INVALID_GENERIC_TEST", filePath: owner.originalFilePath });
      }
      const keyedConfig = definitionMapping[keyedTestName];
      if (keyedConfig !== null && (typeof keyedConfig !== "object" || Array.isArray(keyedConfig))) {
        throw new DbtError(`Generic test ${keyedTestName} definition must be a mapping`, { code: "INVALID_GENERIC_TEST", filePath: owner.originalFilePath });
      }
      testName = keyedTestName;
      configValue = asMapping(keyedConfig);
    }
    const resolved = resolveGenericTest(testName, owner, projectName, genericTests);
    if (configValue.description !== undefined && configValue.description !== null && typeof configValue.description !== "string") {
      throw new DbtError(`Generic test ${testName} description must be a string`, { code: "INVALID_GENERIC_TEST", filePath: owner.originalFilePath });
    }
    const testConfigKeys = new Set([
      "alias",
      "database",
      "enabled",
      "error_if",
      "fail_calc",
      "limit",
      "meta",
      "schema",
      "severity",
      "sql_header",
      "store_failures",
      "store_failures_as",
      "tags",
      "where",
      "warn_if",
    ]);
    const directTestConfigKeys = Object.keys(configValue).filter((key) => testConfigKeys.has(key));
    if (requireArgumentsProperty && directTestConfigKeys.length > 0) {
      throw new DbtError(`Generic test ${testName} configuration must be nested under config: (${directTestConfigKeys.join(", ")})`, {
        code: "INVALID_GENERIC_TEST",
        filePath: owner.originalFilePath,
      });
    }
    const unexpectedTopLevelKeys = Object.keys(configValue).filter(
      (key) => !["arguments", "config", "description", "name", "test_name"].includes(key) && !testConfigKeys.has(key),
    );
    if (requireArgumentsProperty && unexpectedTopLevelKeys.length > 0) {
      throw new DbtError(
        `Generic test ${testName} has unexpected top-level field${unexpectedTopLevelKeys.length === 1 ? "" : "s"} ${unexpectedTopLevelKeys.map((key) => JSON.stringify(key)).join(", ")}; use arguments: for test inputs and config: for framework settings`,
        { code: "INVALID_GENERIC_TEST", filePath: owner.originalFilePath },
      );
    }
    if (Object.hasOwn(configValue, "name") && (typeof configValue.name !== "string" || configValue.name.trim().length === 0)) {
      throw new DbtError(`Generic test ${testName} name must be a non-empty string`, { code: "INVALID_GENERIC_TEST", filePath: owner.originalFilePath });
    }
    if (configValue.config !== undefined && (typeof configValue.config !== "object" || configValue.config === null || Array.isArray(configValue.config))) {
      throw new DbtError(`Generic test ${testName} config must be a mapping`, { code: "INVALID_GENERIC_TEST", filePath: owner.originalFilePath });
    }
    const legacyTestConfig = requireArgumentsProperty ? {} : Object.fromEntries(directTestConfigKeys.map((key) => [key, configValue[key]]));
    const testConfig = { ...legacyTestConfig, ...asMapping(configValue.config) };
    const nestedArgumentsAreMapping = typeof configValue.arguments === "object" && configValue.arguments !== null && !Array.isArray(configValue.arguments);
    if (requireArgumentsProperty && configValue.arguments !== undefined && !nestedArgumentsAreMapping) {
      throw new DbtError(`Generic test ${testName} arguments must be a mapping`, { code: "INVALID_GENERIC_TEST", filePath: owner.originalFilePath });
    }
    const legacyArguments: Record<string, unknown> = {};
    if (!requireArgumentsProperty) {
      for (const key of unexpectedTopLevelKeys) legacyArguments[key] = configValue[key];
      if (unexpectedTopLevelKeys.length > 0) {
        const message = `Generic test ${testName} on ${owner.name} uses top-level argument properties; nest these values under arguments`;
        emitDbtWarningOnce(
          "MissingArgumentsPropertyInGenericTestDeprecation",
          message,
          `[WARNING][MissingArgumentsPropertyInGenericTestDeprecation]: Deprecated functionality\n${message}`,
        );
      }
      if (Object.hasOwn(configValue, "arguments") && !nestedArgumentsAreMapping) {
        legacyArguments.arguments = configValue.arguments;
        const message = `Generic test ${testName} on ${owner.name} uses a custom top-level arguments property; nest this value under arguments.arguments`;
        emitDbtWarningOnce(
          "ArgumentsPropertyInGenericTestDeprecation",
          message,
          `[WARNING][ArgumentsPropertyInGenericTestDeprecation]: Deprecated functionality\n${message}`,
        );
      }
    }
    const args = { ...legacyArguments, ...asMapping(configValue.arguments) };
    if (columnName && args.column_name === undefined) args.column_name = columnName;
    const column = typeof args.column_name === "string" ? args.column_name : undefined;
    const aggregatedBuiltIn = ["aggregated_not_null", "aggregated_unique"].includes(resolved.name) && resolved.namespace === undefined;
    const builtIn =
      ["not_null", "unique", "accepted_values", "relationships", "aggregated_not_null", "aggregated_unique"].includes(resolved.name) &&
      resolved.namespace === undefined;
    if (!resolved.definition && builtIn) {
      const supportedArguments = new Set(
        aggregatedBuiltIn
          ? ["column_names"]
          : resolved.name === "accepted_values"
            ? ["column_name", "values", "quote"]
            : resolved.name === "relationships"
              ? ["column_name", "to", "field"]
              : ["column_name"],
      );
      const unsupportedArguments = Object.keys(args).filter((key) => !supportedArguments.has(key));
      if (unsupportedArguments.length > 0) {
        throw new DbtError(
          `Built-in test ${testName} does not accept argument${unsupportedArguments.length === 1 ? "" : "s"} ${unsupportedArguments.map((key) => JSON.stringify(key)).join(", ")}`,
          { code: "INVALID_GENERIC_TEST", filePath: owner.originalFilePath },
        );
      }
      if (resolved.name === "accepted_values") {
        if (args.quote !== undefined && typeof args.quote !== "boolean") {
          throw new DbtError(`accepted_values on ${owner.name}.${column} quote must be a boolean`, {
            code: "INVALID_GENERIC_TEST",
            filePath: owner.originalFilePath,
          });
        }
        if (
          !Array.isArray(args.values) ||
          args.values.length === 0 ||
          args.values.some(
            (value) => value !== null && typeof value !== "string" && typeof value !== "boolean" && !(typeof value === "number" && Number.isFinite(value)),
          )
        ) {
          throw new DbtError(`accepted_values on ${owner.name}.${column} requires a non-empty list of scalar values`, {
            code: "INVALID_GENERIC_TEST",
            filePath: owner.originalFilePath,
          });
        }
      }
      if (resolved.name === "relationships" && (typeof args.field !== "string" || args.field.trim().length === 0)) {
        throw new DbtError(`relationships on ${owner.name}.${column} requires a non-empty field`, {
          code: "INVALID_GENERIC_TEST",
          filePath: owner.originalFilePath,
        });
      }
      if (
        aggregatedBuiltIn &&
        (!Array.isArray(args.column_names) || args.column_names.some((value) => typeof value !== "string" || value.trim().length === 0))
      ) {
        throw new DbtError(`${testName} on ${owner.name} requires column_names to be a list of non-empty strings`, {
          code: "INVALID_GENERIC_TEST",
          filePath: owner.originalFilePath,
        });
      }
    }
    if (!resolved.definition && builtIn && !aggregatedBuiltIn && !column) {
      throw new DbtError(`Generic test ${testName} on ${owner.name} requires a column`, { code: "INVALID_GENERIC_TEST", filePath: owner.originalFilePath });
    }
    if (!resolved.definition && !builtIn) {
      throw new DbtError(`Generic test ${JSON.stringify(testName)} is not implemented`, { code: "UNSUPPORTED_GENERIC_TEST", filePath: owner.originalFilePath });
    }
    const testSignature = stableJson({ name: testName, args });
    const hash = createHash("sha256").update(testSignature).digest("hex").slice(0, 10);
    const explicitName = typeof configValue.name === "string" ? configValue.name : undefined;
    const argumentName = Object.entries(args)
      .filter(([key]) => key !== "column_name")
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, value]) => `${key}_${stableJson(value)}`)
      .join("_")
      .replace(/[^A-Za-z0-9_]+/g, "_")
      .replace(/^_+|_+$/g, "");
    const synthesizedName = [testName, owner.name, ...(column ? [column] : []), ...(argumentName ? [argumentName] : [])].join("_");
    const autoTruncatedName = explicitName === undefined && synthesizedName.length > 100;
    const name = explicitName ?? (autoTruncatedName ? `${synthesizedName.slice(0, 88)}_${hash}` : synthesizedName);
    const directory = path.dirname(owner.path);
    const testFqn = [...owner.fqn.slice(0, -1), name];
    const inheritedTestConfig = findInheritedConfig(dataTestConfigRoot, owner.packageName, testFqn);
    const inheritedTestConfigWithAlias =
      autoTruncatedName && inheritedTestConfig.alias === undefined ? { ...inheritedTestConfig, alias: name } : inheritedTestConfig;
    const mergedTestConfig = mergeConfigs(inheritedTestConfig, normalizeConfig(testConfig));
    const normalizedTestConfig = autoTruncatedName && mergedTestConfig.alias === undefined ? { ...mergedTestConfig, alias: name } : mergedTestConfig;
    const normalizedTestOverrides = normalizeConfig(testConfig);
    const unrenderedTestMapping = typeof unrenderedDefinition === "string" || unrenderedDefinition === undefined ? {} : unrenderedDefinition;
    const unrenderedConfigValue = Object.hasOwn(unrenderedTestMapping, "test_name")
      ? unrenderedTestMapping
      : asMapping(unrenderedTestMapping[Object.keys(unrenderedTestMapping)[0] ?? ""]);
    const unrenderedDirectTestConfig = Object.fromEntries(Object.entries(unrenderedConfigValue).filter(([key]) => testConfigKeys.has(key)));
    const unrenderedTestOverrides = normalizeUnrenderedConfig({
      ...unrenderedDirectTestConfig,
      ...asMapping(unrenderedConfigValue.config),
    });
    const unrenderedInheritedTestConfig = findInheritedUnrenderedConfig(unrenderedDataTestConfigRoot, owner.packageName, testFqn);
    const unrenderedConfig = {
      ...normalizedTestConfig,
      ...mergeUnrenderedConfigs(unrenderedInheritedTestConfig, unrenderedTestOverrides),
    };
    const testTags = normalizeTags(normalizedTestConfig.tags);
    const versionSuffix = owner.version === undefined ? "" : `.v${owner.version}`;
    const relation = genericTestRelation(owner, projectName);
    const columnSql = column === undefined ? undefined : `{{ adapter.quote(${jinjaString(column)}) }}`;
    const whereValue = normalizedTestConfig.where;
    if (whereValue !== undefined && whereValue !== null && typeof whereValue !== "string") {
      throw new DbtError(`Generic test ${testName} where must be a SQL string`, { code: "INVALID_GENERIC_TEST", filePath: owner.originalFilePath });
    }
    const whereSqlValue = Object.hasOwn(unrenderedConfig, "where") ? unrenderedConfig.where : whereValue;
    const where = typeof whereSqlValue === "string" && whereSqlValue.trim().length > 0 ? `(${whereSqlValue}) AND ` : "";
    let rawCode: string;
    if (resolved.definition) {
      const formalArguments = new Set(resolved.definition.args.map((argument) => argument.name));
      const callArguments: string[] = [];
      if (formalArguments.has("model")) callArguments.push(`model=${genericTestRelationExpression(owner, projectName)}`);
      if (formalArguments.has("column_name") && column !== undefined) callArguments.push(`column_name=${jinjaString(column)}`);
      for (const [argumentName, value] of Object.entries(args)) {
        if (argumentName === "column_name" || argumentName === "model") continue;
        if (!formalArguments.has(argumentName)) {
          throw new DbtError(`Generic test ${testName} does not accept argument ${JSON.stringify(argumentName)}`, {
            code: "INVALID_GENERIC_TEST",
            filePath: owner.originalFilePath,
          });
        }
        callArguments.push(`${argumentName}=${genericTestArgumentExpression(value)}`);
      }
      for (const argument of resolved.definition.args) {
        if (argument.name === "model") continue;
        if (argument.name === "column_name") {
          if (column === undefined && argument.defaultValue === undefined) {
            throw new DbtError(`Generic test ${testName} requires a column`, { code: "INVALID_GENERIC_TEST", filePath: owner.originalFilePath });
          }
          continue;
        }
        if (argument.defaultValue === undefined && !Object.hasOwn(args, argument.name)) {
          throw new DbtError(`Generic test ${testName} requires argument ${JSON.stringify(argument.name)}`, {
            code: "INVALID_GENERIC_TEST",
            filePath: owner.originalFilePath,
          });
        }
      }
      const macroName = `test_${resolved.definition.name}`;
      const macroReference = resolved.definition.packageName === projectName ? macroName : `${resolved.definition.packageName}.${macroName}`;
      rawCode = `{{ ${macroReference}(${callArguments.join(", ")}) }}`;
    } else if (resolved.name === "not_null") {
      rawCode = `SELECT * FROM ${relation} WHERE ${where}${columnSql} IS NULL`;
    } else if (resolved.name === "unique") {
      rawCode = `SELECT ${columnSql} FROM ${relation} WHERE ${where}${columnSql} IS NOT NULL GROUP BY ${columnSql} HAVING COUNT(*) > 1`;
    } else if (resolved.name === "accepted_values") {
      const values = args.values;
      if (!Array.isArray(values) || values.length === 0)
        throw new DbtError(`accepted_values on ${owner.name}.${column} requires a non-empty values list`, {
          code: "INVALID_GENERIC_TEST",
          filePath: owner.originalFilePath,
        });
      const quote = args.quote !== false;
      rawCode = `SELECT DISTINCT ${columnSql} AS value_field FROM ${relation} WHERE ${where}${columnSql} NOT IN (${values.map((value) => sqlLiteral(value, quote)).join(", ")})`;
    } else if (aggregatedBuiltIn) {
      rawCode = aggregatedGenericTestSql(
        resolved.name as "aggregated_not_null" | "aggregated_unique",
        relation,
        args.column_names as string[],
        typeof whereSqlValue === "string" ? whereSqlValue : undefined,
      );
    } else {
      const parent = genericRelationshipRelation(args.to);
      if (!parent)
        throw new DbtError(`relationships on ${owner.name}.${column} requires to: ref(...) or source(...)`, {
          code: "INVALID_GENERIC_TEST",
          filePath: owner.originalFilePath,
        });
      const parentField = `{{ adapter.quote(${jinjaString(args.field as string)}) }}`;
      rawCode = `SELECT child.${columnSql} FROM ${relation} AS child LEFT JOIN ${parent} AS parent ON child.${columnSql} = parent.${parentField} WHERE ${where}child.${columnSql} IS NOT NULL AND parent.${parentField} IS NULL`;
    }
    const rawCodeTestConfig = [configValue, asMapping(configValue.config), unrenderedConfigValue, asMapping(unrenderedConfigValue.config)];
    rawCode += genericTestRawCodeConfig(rawCodeTestConfig, normalizedTestConfig.alias);
    const namespace = resolved.namespace;
    const node: DbtNode = {
      name,
      uniqueId: `test.${owner.packageName}.${name}${versionSuffix}.${hash}`,
      resourceType: "test",
      packageName: owner.packageName,
      path: path.join(directory, `${name}${versionSuffix}.sql`).split(path.sep).join("/"),
      originalFilePath: owner.originalFilePath,
      rootPath: owner.rootPath,
      fqn: testFqn,
      database: owner.database,
      schema: owner.schema,
      alias: name,
      rawCode,
      config: { ...normalizedTestConfig, materialized: "test" },
      unrenderedConfig: { ...unrenderedConfig, materialized: "test" },
      testConfigBase: { ...inheritedTestConfigWithAlias, materialized: "test" },
      testConfigOverrides: normalizedTestOverrides,
      tests: [],
      testMetadata: {
        name: resolved.name,
        kwargs: args,
        ...(namespace === undefined ? {} : { namespace }),
        attachedNode: owner.uniqueId,
        ...(column === undefined ? {} : { columnName: column }),
      },
      testType: "generic",
      dependsOn: [owner.uniqueId],
      refs: [],
      sources: [],
      description: typeof configValue.description === "string" ? configValue.description : "",
      columns: [],
      tags: testTags,
      checksum: { name: "none", checksum: "" },
      language: "sql",
    };
    const duplicate = generated.find((candidate) => candidate.name === node.name && candidate.testMetadata?.columnName === node.testMetadata?.columnName);
    if (duplicate) {
      const location = column ? `${owner.name}.${column}` : owner.name;
      throw new DbtError(`Generic test name ${JSON.stringify(node.name)} is duplicated on ${location}`, {
        code: "DUPLICATE_GENERIC_TEST",
        filePath: owner.originalFilePath,
      });
    }
    generated.push(node);
  };
  const unrenderedTests = owner.unrenderedTests;
  for (const [index, test] of (owner.tests ?? []).entries()) addTest(test, undefined, unrenderedTests?.tests[index]);
  for (const column of owner.columns) {
    const rawColumnTests = unrenderedTests?.columns[column.name] ?? column.tests;
    for (const [index, test] of column.tests.entries()) addTest(test, column.name, rawColumnTests[index]);
  }
  return generated;
}

export const PROPERTY_YAML_TOP_LEVEL_KEYS = new Set([
  "version",
  "anchors",
  "models",
  "analyses",
  "seeds",
  "snapshots",
  "unit_tests",
  "exposures",
  "groups",
  "semantic_models",
  "metrics",
  "saved_queries",
  "sources",
  "macros",
  "functions",
  "checks",
]);

function parseYaml<T>(source: string, filePath: string, prepared?: ParsedPropertyYaml): T {
  if (prepared?.error) {
    throw new DbtError(prepared.error.message, {
      code: prepared.error.code,
      ...(prepared.error.filePath === undefined ? {} : { filePath: prepared.error.filePath }),
    });
  }
  const parsed = prepared === undefined ? parsePropertyYaml(source, filePath) : prepared.value;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new DbtError("Property YAML must contain a top-level mapping", { code: "INVALID_PROPERTY_YAML", filePath });
  }
  const properties = parsed as Record<string, unknown>;
  for (const key of Object.keys(properties)) {
    if (!PROPERTY_YAML_TOP_LEVEL_KEYS.has(key)) {
      throw new DbtError(`Unexpected top-level key ${JSON.stringify(key)} in property YAML`, { code: "INVALID_PROPERTY_YAML", filePath });
    }
  }
  if (properties.version !== undefined && properties.version !== 2) {
    throw new DbtError("Property YAML version must be 2 when specified", { code: "INVALID_PROPERTY_YAML", filePath });
  }
  return properties as T;
}

function parseUnrenderedYaml(source: string, prepared?: ParsedPropertyYaml): Record<string, unknown> | undefined {
  return prepared === undefined ? parseUnrenderedPropertyYaml(source) : prepared.unrenderedValue;
}

function validateOwner(owner: Record<string, unknown>, resource: string, filePath: string, code: string): void {
  const name = owner.name;
  const email = owner.email;
  if (name !== undefined && name !== null && typeof name !== "string") throw new DbtError(`${resource} owner name must be a string`, { code, filePath });
  if (email !== undefined && email !== null && typeof email !== "string" && !(Array.isArray(email) && email.every((value) => typeof value === "string"))) {
    throw new DbtError(`${resource} owner email must be a string or list of strings`, { code, filePath });
  }
  const hasName = typeof name === "string" && name.trim().length > 0;
  const hasEmail =
    typeof email === "string" ? email.trim().length > 0 : Array.isArray(email) && email.some((value) => typeof value === "string" && value.trim().length > 0);
  if (!hasName && !hasEmail) throw new DbtError(`${resource} requires an owner name or email`, { code, filePath });
}

function parseExposureDependencies(
  value: unknown,
  exposureName: string,
  filePath: string,
): {
  refs: ExposureDefinition["refs"];
  sources: ExposureDefinition["sources"];
  metrics: ExposureDefinition["metrics"];
} {
  const refs: ExposureDefinition["refs"] = [];
  const sources: ExposureDefinition["sources"] = [];
  const metrics: ExposureDefinition["metrics"] = [];
  const entries = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
  const expressionPattern = /\b(ref|source|metric)\s*\(\s*([^)]*)\)/g;
  const readArguments = (raw: string): { positional: Array<string | number>; keywords: Record<string, string | number> } => {
    const positional: Array<string | number> = [];
    const keywords: Record<string, string | number> = {};
    for (const argument of splitTopLevel(raw, ",")) {
      const [key, value] = splitTopLevel(argument, "=");
      const parseLiteral = (input: string): string | number => {
        const normalized = input.trim();
        const quoted = /^(['"])([\s\S]*)\1$/.exec(normalized);
        if (quoted) return quoted[2] ?? "";
        if (/^-?\d+(?:\.\d+)?$/.test(normalized)) return Number(normalized);
        throw new DbtError(`Exposure ${exposureName} dependencies must use literal string or numeric arguments`, {
          code: "INVALID_EXPOSURE_DEPENDENCY",
          filePath,
        });
      };
      if (value !== undefined) {
        const normalizedKey = key?.trim() ?? "";
        if (normalizedKey !== "version" && normalizedKey !== "v")
          throw new DbtError(`Exposure ${exposureName} ref() supports only the version keyword`, { code: "INVALID_EXPOSURE_DEPENDENCY", filePath });
        keywords[normalizedKey] = parseLiteral(value);
      } else positional.push(parseLiteral(key ?? ""));
    }
    return { positional, keywords };
  };
  for (const entry of entries) {
    if (typeof entry !== "string")
      throw new DbtError(`Exposure ${exposureName} dependencies must be ref(), source(), or metric() expressions`, {
        code: "INVALID_EXPOSURE_DEPENDENCY",
        filePath,
      });
    const matches = [...entry.matchAll(expressionPattern)];
    if (matches.length === 0)
      throw new DbtError(`Exposure ${exposureName} has an invalid dependency expression ${JSON.stringify(entry)}`, {
        code: "INVALID_EXPOSURE_DEPENDENCY",
        filePath,
      });
    for (const match of matches) {
      const kind = match[1];
      const { positional: args, keywords } = readArguments(match[2] ?? "");
      if (kind === "ref") {
        const version = keywords.version ?? keywords.v ?? (typeof args[2] === "number" || typeof args[2] === "string" ? args[2] : undefined);
        refs.push({
          name: typeof args[1] === "string" ? args[1] : String(args[0] ?? ""),
          ...(typeof args[1] === "string" ? { packageName: String(args[0]) } : {}),
          ...(version === undefined ? {} : { version }),
        });
      } else if (kind === "source") {
        if (typeof args[0] !== "string" || typeof args[1] !== "string")
          throw new DbtError(`Exposure ${exposureName} source() dependencies require a source and table name`, {
            code: "INVALID_EXPOSURE_DEPENDENCY",
            filePath,
          });
        sources.push([args[0], args[1]]);
      } else if (kind === "metric") {
        if (typeof args[0] !== "string")
          throw new DbtError(`Exposure ${exposureName} metric() dependencies require a metric name`, { code: "INVALID_EXPOSURE_DEPENDENCY", filePath });
        metrics.push(typeof args[1] === "string" ? [args[0], args[1]] : [args[0]]);
      }
    }
  }
  return { refs, sources, metrics };
}

function parseModelReference(
  value: unknown,
  defaultPackage: string,
  resourceName: string,
  filePath: string,
): { packageName: string; modelName: string; version?: string | number } {
  if (typeof value !== "string") throw new DbtError(`Semantic model ${resourceName} requires a model ref()`, { code: "INVALID_SEMANTIC_MODEL", filePath });
  const expression = value
    .trim()
    .replace(/^\{\{\s*/, "")
    .replace(/\s*\}\}$/, "");
  const reference = /^ref\(\s*(['"])([^'"]+)\1(?:\s*,\s*(['"])([^'"]+)\3)?(?:\s*,\s*(?:version|v)\s*=\s*(\d+(?:\.\d+)?|(['"])([^'"]+)\6))?\s*\)$/.exec(
    expression,
  );
  if (reference) {
    const version = reference[5] ? Number(reference[5]) : reference[7];
    return reference[4]
      ? { packageName: reference[2] ?? defaultPackage, modelName: reference[4], ...(version === undefined ? {} : { version }) }
      : { packageName: defaultPackage, modelName: reference[2] ?? "", ...(version === undefined ? {} : { version }) };
  }
  if (/^[A-Za-z0-9_.-]+$/.test(expression)) return { packageName: defaultPackage, modelName: expression };
  throw new DbtError(`Semantic model ${resourceName} model must be a ref() expression`, { code: "INVALID_SEMANTIC_MODEL", filePath });
}

function metricDependencyNames(definition: Record<string, unknown>): MetricDefinition["dependencyNames"] {
  const params = asMapping(definition.type_params);
  const dependencies: MetricDefinition["dependencyNames"] = [];
  const addDependency = (value: unknown, defaultKind: "metric" | "measure"): void => {
    const mapping = asMapping(value);
    if (typeof mapping.measure === "string") {
      dependencies.push({ kind: "measure", name: mapping.measure });
      return;
    }
    if (typeof mapping.metric === "string") {
      dependencies.push({ kind: "metric", name: mapping.metric });
      return;
    }
    const name = typeof value === "string" ? value : string(mapping.name);
    if (name) dependencies.push({ kind: defaultKind, name });
  };
  addDependency(params.measure, "measure");
  for (const measure of list(params.input_measures)) addDependency(measure, "measure");
  addDependency(params.base_measure, "measure");
  addDependency(params.conversion_measure, "measure");
  for (const key of ["metrics", "input_metrics"]) for (const metric of list(params[key])) addDependency(metric, "metric");
  for (const key of ["metric", "numerator", "denominator", "input_metric", "base_metric", "conversion_metric"]) addDependency(params[key], "metric");
  const nested = asMapping(params.cumulative);
  addDependency(nested.measure, "measure");
  addDependency(nested.metric, "metric");
  const conversion = asMapping(params.conversion_type_params);
  addDependency(conversion.base_measure, "measure");
  addDependency(conversion.conversion_measure, "measure");
  addDependency(conversion.base_metric, "metric");
  addDependency(conversion.conversion_metric, "metric");
  const cumulative = asMapping(params.cumulative_type_params);
  addDependency(cumulative.measure, "measure");
  addDependency(cumulative.metric, "metric");
  addDependency(definition.measure, "measure");
  addDependency(definition.base_measure, "measure");
  addDependency(definition.conversion_measure, "measure");
  for (const measure of list(definition.input_measures)) addDependency(measure, "measure");
  for (const key of ["metrics", "input_metrics"]) for (const metric of list(definition[key])) addDependency(metric, "metric");
  for (const key of ["metric", "numerator", "denominator", "input_metric", "base_metric", "conversion_metric"]) addDependency(definition[key], "metric");
  return dependencies.filter(
    (dependency, index) => dependencies.findIndex((candidate) => candidate.kind === dependency.kind && candidate.name === dependency.name) === index,
  );
}

function inferredDerivedMetricDependencyNames(
  definition: Record<string, unknown>,
  availableMetrics: readonly MetricDefinition[],
): MetricDefinition["dependencyNames"] {
  const params = asMapping(definition.type_params);
  if ([definition.input_metrics, params.input_metrics, definition.metrics, params.metrics].some((value) => value !== undefined)) return [];
  const expression = string(definition.expr ?? params.expr);
  if (!expression) return [];

  const references: string[] = [];
  const metricReferencePattern = /\{\{\s*Metric\s*\(\s*(['"])([^'"]+)\1\s*\)\s*\}\}/gi;
  const withoutMetricCalls = expression.replace(metricReferencePattern, (match, _quote: string, name: string) => {
    references.push(name.trim());
    return " ".repeat(match.length);
  });
  const withoutJinja = withoutMetricCalls.replace(/\{\{[\s\S]*?\}\}/g, " ");
  let quoted = false;
  let quote = "";
  let unquotedExpression = "";
  for (let index = 0; index < withoutJinja.length; index += 1) {
    const character = withoutJinja[index]!;
    if (quoted) {
      unquotedExpression += " ";
      if (character === "\\") {
        if (index + 1 < withoutJinja.length) {
          unquotedExpression += " ";
          index += 1;
        }
      } else if (character === quote) {
        if (withoutJinja[index + 1] === quote) {
          unquotedExpression += " ";
          index += 1;
        } else {
          quoted = false;
        }
      }
    } else if (character === "'" || character === '"' || character === "`") {
      quoted = true;
      quote = character;
      unquotedExpression += " ";
    } else {
      unquotedExpression += character;
    }
  }

  const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const knownReferences = [...new Set(availableMetrics.flatMap((metric) => [metric.name, `${metric.packageName}.${metric.name}`]))].sort(
    (left, right) => right.length - left.length,
  );
  if (knownReferences.length > 0) {
    const pattern = new RegExp(`(?<![\\w$.])(${knownReferences.map(escapeRegExp).join("|")})(?![\\w$.])`, "g");
    for (const match of unquotedExpression.matchAll(pattern)) {
      const nextText = unquotedExpression.slice((match.index ?? 0) + match[1]!.length);
      if (/^\s*\(/.test(nextText)) continue;
      references.push(match[1]!);
    }
  }
  return [...new Set(references.filter((name) => name.length > 0))].map((name) => ({ kind: "metric" as const, name }));
}

function validateCumulativeMetricTypeParams(definition: Record<string, unknown>, name: string, filePath: string): void {
  if (definition.type !== "cumulative") return;
  const typeParams = asMapping(definition.type_params);
  const legacyKeys = ["window", "grain_to_date"].filter((key) => Object.hasOwn(typeParams, key));
  if (legacyKeys.length === 0) return;
  throw new DbtError(
    `Cumulative metric ${name} must nest ${legacyKeys.map((key) => `type_params.${key}`).join(" and ")} under type_params.cumulative_type_params`,
    { code: "INVALID_METRIC", filePath },
  );
}

const METRIC_TYPES = new Set(["simple", "ratio", "cumulative", "derived", "conversion"]);
const MEASURE_AGGREGATIONS = new Set(["sum", "min", "max", "count_distinct", "sum_boolean", "average", "percentile", "median", "count"]);

function makeSourceNodes(
  project: DbtProject,
  rootProject: DbtProject,
  schemaFiles: string[],
  schemaContents: Map<string, string>,
  rawSchemaContents: Map<string, string>,
  defaultSchema: string,
  docs: DocsBlockDefinition[],
  rootPackageName: string,
  parsedSchemaContents: ReadonlyMap<string, ParsedPropertyYaml>,
): {
  sourceNodes: DbtSourceNode[];
  sourceDefinitions: Map<string, SourceDefinition>;
  modelProperties: Map<string, ModelProperties>;
  analysisProperties: Map<string, ResourceProperties>;
  seedProperties: Map<string, ResourceProperties>;
  snapshotProperties: Map<string, ResourceProperties>;
  unitTests: UnitTestDefinition[];
  exposures: ExposureDefinition[];
  disabledExposures: ExposureDefinition[];
  groups: GroupDefinition[];
  semanticModels: SemanticModelDefinition[];
  metrics: MetricDefinition[];
  savedQueries: SavedQueryDefinition[];
} {
  const sourceNodes: DbtSourceNode[] = [];
  const sourceDefinitions = new Map<string, SourceDefinition>();
  const modelProperties = new Map<string, ModelProperties>();
  const analysisProperties = new Map<string, ResourceProperties>();
  const seedProperties = new Map<string, ResourceProperties>();
  const snapshotProperties = new Map<string, ResourceProperties>();
  const unitTests: UnitTestDefinition[] = [];
  const exposures: ExposureDefinition[] = [];
  const disabledExposures: ExposureDefinition[] = [];
  const groups: GroupDefinition[] = [];
  const semanticModels: SemanticModelDefinition[] = [];
  const metrics: MetricDefinition[] = [];
  const savedQueries: SavedQueryDefinition[] = [];
  const deprecatedSchemaOriginTables: string[] = [];

  for (const filePath of schemaFiles) {
    const relativePath = path.relative(project.root, filePath).split(path.sep).join("/");
    const resolveDescription = (value: unknown): string => resolveDocReferences(string(value), docs, project.config.name, rootPackageName, filePath);
    const prepared = parsedSchemaContents.get(filePath);
    const yaml = parseYaml<Record<string, unknown>>(schemaContents.get(filePath) ?? "", filePath, prepared);
    const parsedUnrenderedYaml = parseUnrenderedYaml(rawSchemaContents.get(filePath) ?? "", prepared);
    const unrenderedYaml = parsedUnrenderedYaml ?? {};
    for (const [modelIndex, modelValue] of list(yaml.models).entries()) {
      const model = asMapping(modelValue);
      const unrenderedModel = asMapping(list(unrenderedYaml.models)[modelIndex]);
      const name = string(model.name);
      if (!name) continue;
      const previousProperty = modelProperties.get(name);
      if (previousProperty) {
        throw new DbtError(
          `Model ${JSON.stringify(name)} has properties in both ${previousProperty.filePath} and ${filePath}`,
          { code: "DUPLICATE_MODEL", filePath },
        );
      }
      const config = normalizeConfig({ ...(typeof model.access === "string" ? { access: model.access } : {}), ...asMapping(model.config) });
      const unrenderedConfig =
        parsedUnrenderedYaml && (Object.hasOwn(unrenderedModel, "config") || Object.hasOwn(unrenderedModel, "access"))
          ? normalizeUnrenderedConfig({
              ...(typeof unrenderedModel.access === "string" ? { access: unrenderedModel.access } : {}),
              ...asMapping(unrenderedModel.config),
            })
          : config;
      const versionValues = schemaList(model, "versions", filePath);
      const versionsSeen = new Set<string>();
      if (Object.hasOwn(model, "versions") && versionValues.length === 0)
        throw new DbtError(`Model ${name} versions must contain at least one version`, { code: "INVALID_MODEL_VERSION", filePath });
      const versions: ModelVersionProperties[] | undefined =
        versionValues.length === 0
          ? undefined
          : versionValues.map((versionValue, index) => {
              const version = asMapping(versionValue);
              const unrenderedVersion = asMapping(list(unrenderedModel.versions)[index]);
              const identifier = version.v;
              if (
                (typeof identifier !== "string" && typeof identifier !== "number") ||
                (typeof identifier === "string" && identifier.trim().length === 0) ||
                (typeof identifier === "number" && !Number.isFinite(identifier))
              ) {
                throw new DbtError(`Model ${name} version ${index + 1} requires a numeric or string v identifier`, { code: "INVALID_MODEL_VERSION", filePath });
              }
              if (versionsSeen.has(String(identifier)))
                throw new DbtError(`Model ${name} defines version ${JSON.stringify(identifier)} more than once`, { code: "DUPLICATE_MODEL_VERSION", filePath });
              versionsSeen.add(String(identifier));
              const definedIn = typeof version.defined_in === "string" ? version.defined_in.trim().replaceAll("\\", "/") : undefined;
              if (version.defined_in !== undefined && (!definedIn || path.posix.extname(definedIn))) {
                throw new DbtError(`Model ${name} version ${JSON.stringify(identifier)} defined_in must be a file name without an extension`, {
                  code: "INVALID_MODEL_VERSION",
                  filePath,
                });
              }
              const normalizedDefinedIn = definedIn === undefined ? undefined : path.posix.normalize(definedIn);
              if (normalizedDefinedIn === "." || normalizedDefinedIn?.startsWith("../") || path.posix.isAbsolute(normalizedDefinedIn ?? "")) {
                throw new DbtError(`Model ${name} version ${JSON.stringify(identifier)} defined_in must be a relative file name`, {
                  code: "INVALID_MODEL_VERSION",
                  filePath,
                });
              }
              const rawVersionColumns = schemaList(version, "columns", filePath);
              const directives = rawVersionColumns.filter((entry) => {
                const mapping = asMapping(entry);
                return Object.hasOwn(mapping, "include") || Object.hasOwn(mapping, "exclude");
              });
              if (directives.length > 1)
                throw new DbtError(`Model ${name} version ${JSON.stringify(identifier)} may define at most one columns include/exclude entry`, {
                  code: "INVALID_MODEL_VERSION",
                  filePath,
                });
              let includeColumns: ModelVersionProperties["includeColumns"];
              let excludeColumns: string[] | undefined;
              if (directives.length === 1) {
                const directive = asMapping(directives[0]);
                const include = directive.include;
                if (include === "*" || include === "all") includeColumns = "all";
                else if (Array.isArray(include) && include.every((column) => typeof column === "string")) includeColumns = include as string[];
                else
                  throw new DbtError(`Model ${name} version ${JSON.stringify(identifier)} columns include must be '*', 'all', or a list of column names`, {
                    code: "INVALID_MODEL_VERSION",
                    filePath,
                  });
                if (directive.exclude !== undefined) {
                  if (includeColumns !== "all" || !Array.isArray(directive.exclude) || !directive.exclude.every((column) => typeof column === "string")) {
                    throw new DbtError(
                      `Model ${name} version ${JSON.stringify(identifier)} columns exclude requires include: '*' or 'all' and a list of column names`,
                      { code: "INVALID_MODEL_VERSION", filePath },
                    );
                  }
                  excludeColumns = directive.exclude as string[];
                }
              }
              const versionConfig = normalizeConfig({
                ...(typeof version.access === "string" ? { access: version.access } : {}),
                ...(version.tags === undefined ? {} : { tags: version.tags }),
                ...asMapping(version.config),
              });
              const unrenderedVersionConfig =
                parsedUnrenderedYaml &&
                (Object.hasOwn(unrenderedVersion, "config") || Object.hasOwn(unrenderedVersion, "access") || Object.hasOwn(unrenderedVersion, "tags"))
                  ? normalizeUnrenderedConfig({
                      ...(typeof unrenderedVersion.access === "string" ? { access: unrenderedVersion.access } : {}),
                      ...(unrenderedVersion.tags === undefined ? {} : { tags: unrenderedVersion.tags }),
                      ...asMapping(unrenderedVersion.config),
                    })
                  : versionConfig;
              const versionDeprecationDate = version.deprecation_date ?? version.deprecationDate;
              if (versionDeprecationDate !== undefined && typeof versionDeprecationDate !== "string") {
                throw new DbtError(`Model ${name} version ${JSON.stringify(identifier)} deprecation_date must be a string`, {
                  code: "INVALID_MODEL_VERSION",
                  filePath,
                });
              }
              return {
                version: identifier,
                ...(normalizedDefinedIn === undefined ? {} : { definedIn: normalizedDefinedIn }),
                description: typeof version.description === "string" ? resolveDescription(version.description) : "",
                config: versionConfig,
                unrenderedConfig: unrenderedVersionConfig,
                unrenderedTests: unrenderedTestDefinitions(parsedUnrenderedYaml ? unrenderedVersion : version),
                columns: resolveColumnDocs(
                  readColumns(
                    rawVersionColumns.filter((entry) => !directives.includes(entry)),
                    filePath,
                  ),
                  docs,
                  project.config.name,
                  rootPackageName,
                  filePath,
                ),
                tags: normalizeTags(version.tags),
                ...(includeColumns === undefined ? {} : { includeColumns }),
                ...(excludeColumns === undefined ? {} : { excludeColumns }),
                ...(Object.hasOwn(version, "constraints") ? { constraints: readConstraints(version.constraints, filePath) } : {}),
                ...(typeof versionDeprecationDate === "string" ? { deprecationDate: versionDeprecationDate } : {}),
                ...(Object.keys(asMapping(versionConfig.meta)).length > 0 ? { meta: asMapping(versionConfig.meta) } : {}),
              };
            });
      const latestVersionValue = model.latest_version ?? model.latestVersion;
      if (
        latestVersionValue !== undefined &&
        ((typeof latestVersionValue !== "string" && typeof latestVersionValue !== "number") ||
          (typeof latestVersionValue === "string" && latestVersionValue.trim().length === 0) ||
          (typeof latestVersionValue === "number" && !Number.isFinite(latestVersionValue)))
      ) {
        throw new DbtError(`Model ${name} latest_version must be a numeric or string version identifier`, { code: "INVALID_MODEL_VERSION", filePath });
      }
      if (latestVersionValue !== undefined && !versions)
        throw new DbtError(`Model ${name} latest_version requires a versions list`, { code: "INVALID_MODEL_VERSION", filePath });
      if (typeof latestVersionValue === "string" || typeof latestVersionValue === "number") {
        if (!versions?.some((version) => versionMatches(version.version, latestVersionValue))) {
          throw new DbtError(`Model ${name} latest_version ${JSON.stringify(latestVersionValue)} is not declared in versions`, {
            code: "INVALID_MODEL_VERSION",
            filePath,
          });
        }
      }
      const versionOrder: "numeric" | "lexical" | undefined = versions?.length
        ? versions.every((version) => String(version.version).trim() !== "" && Number.isFinite(Number(version.version)))
          ? "numeric"
          : "lexical"
        : undefined;
      const latestVersion = versions?.length
        ? typeof latestVersionValue === "string" || typeof latestVersionValue === "number"
          ? latestVersionValue
          : [...versions].sort((left, right) => compareModelVersions(left.version, right.version, versionOrder!)).at(-1)!.version
        : undefined;
      if (model.deprecation_date !== undefined && typeof model.deprecation_date !== "string") {
        throw new DbtError(`Model ${name} deprecation_date must be a string`, { code: "INVALID_MODEL_VERSION", filePath });
      }
      const semanticSetting = model.semantic_model;
      if (
        semanticSetting !== undefined &&
        semanticSetting !== null &&
        typeof semanticSetting !== "boolean" &&
        (typeof semanticSetting !== "object" || Array.isArray(semanticSetting))
      ) {
        throw new DbtError(`Model ${name} semantic_model must be a mapping`, { code: "INVALID_SEMANTIC_MODEL", filePath });
      }
      const semanticModel =
        typeof semanticSetting === "object" && semanticSetting !== null && !Array.isArray(semanticSetting)
          ? {
              ...asMapping(semanticSetting),
              ...(typeof asMapping(semanticSetting).description === "string"
                ? { description: resolveDescription(asMapping(semanticSetting).description) }
                : {}),
            }
          : semanticSetting;
      const modelMetrics = schemaList(model, "metrics", filePath).map((value) => {
        const metric = asMapping(value);
        if (Object.keys(metric).length === 0 || !string(metric.name))
          throw new DbtError(`Each metric on model ${name} requires a name`, { code: "INVALID_METRIC", filePath });
        return {
          ...metric,
          ...(typeof metric.description === "string" ? { description: resolveDescription(metric.description) } : {}),
        };
      });
      const modelColumns = resolveColumnDocs(readColumns(model.columns, filePath), docs, project.config.name, rootPackageName, filePath);
      const timeSpine = readTimeSpineConfiguration(model.time_spine, name, modelColumns, filePath);
      const property: ModelProperties = {
        description: resolveDescription(model.description),
        config,
        unrenderedConfig,
        unrenderedTests: unrenderedTestDefinitions(parsedUnrenderedYaml ? unrenderedModel : model),
        columns: modelColumns,
        constraints: readConstraints(model.constraints, filePath),
        tags: normalizeTags(model.tags),
        filePath,
        ...(versions ? { versions } : {}),
        ...(latestVersion === undefined ? {} : { latestVersion }),
        ...(versionOrder === undefined ? {} : { versionOrder }),
        ...(typeof model.deprecation_date === "string" ? { deprecationDate: model.deprecation_date } : {}),
        ...(Object.hasOwn(model, "semantic_model") ? { semanticModel: typeof semanticModel === "boolean" ? semanticModel : asMapping(semanticModel) } : {}),
        ...(typeof model.primary_entity === "string" ? { primaryEntity: model.primary_entity } : {}),
        ...(typeof model.agg_time_dimension === "string" ? { aggTimeDimension: model.agg_time_dimension } : {}),
        ...(timeSpine ? { timeSpine } : {}),
        ...(Object.keys(asMapping(model.derived_semantics)).length > 0 ? { derivedSemantics: asMapping(model.derived_semantics) } : {}),
        metrics: modelMetrics,
        tests: readDataTests(model, filePath),
      };
      if (Object.keys(asMapping(config.meta)).length > 0) property.meta = asMapping(config.meta);
      modelProperties.set(name, property);
    }

    for (const [analysisIndex, analysisValue] of list(yaml.analyses).entries()) {
      const analysis = asMapping(analysisValue);
      const unrenderedAnalysis = asMapping(list(unrenderedYaml.analyses)[analysisIndex]);
      const name = string(analysis.name);
      if (!name) continue;
      const config = normalizeConfig(analysis.config);
      const property: ResourceProperties = {
        description: resolveDescription(analysis.description),
        config,
        unrenderedConfig: parsedUnrenderedYaml && Object.hasOwn(unrenderedAnalysis, "config") ? normalizeUnrenderedConfig(unrenderedAnalysis.config) : config,
        columns: resolveColumnDocs(readColumns(analysis.columns, filePath), docs, project.config.name, rootPackageName, filePath),
        tags: normalizeTags(analysis.tags),
      };
      if (Object.keys(asMapping(config.meta)).length > 0) property.meta = asMapping(config.meta);
      analysisProperties.set(name, property);
    }

    for (const [seedIndex, seedValue] of list(yaml.seeds).entries()) {
      const seed = asMapping(seedValue);
      const unrenderedSeed = asMapping(list(unrenderedYaml.seeds)[seedIndex]);
      const name = string(seed.name);
      if (!name) continue;
      const property: ResourceProperties = {
        description: resolveDescription(seed.description),
        config: normalizeConfig(seed.config),
        unrenderedConfig:
          parsedUnrenderedYaml && Object.hasOwn(unrenderedSeed, "config") ? normalizeUnrenderedConfig(unrenderedSeed.config) : normalizeConfig(seed.config),
        unrenderedTests: unrenderedTestDefinitions(parsedUnrenderedYaml ? unrenderedSeed : seed),
        columns: resolveColumnDocs(readColumns(seed.columns, filePath), docs, project.config.name, rootPackageName, filePath),
        tags: normalizeTags(seed.tags),
        tests: readDataTests(seed, filePath),
      };
      seedProperties.set(name, property);
    }

    for (const [snapshotIndex, snapshotValue] of list(yaml.snapshots).entries()) {
      const snapshot = asMapping(snapshotValue);
      const unrenderedSnapshot = asMapping(list(unrenderedYaml.snapshots)[snapshotIndex]);
      const name = string(snapshot.name);
      if (!name) continue;
      snapshotProperties.set(name, {
        description: resolveDescription(snapshot.description),
        config: normalizeConfig(snapshot.config),
        unrenderedConfig:
          parsedUnrenderedYaml && Object.hasOwn(unrenderedSnapshot, "config")
            ? normalizeUnrenderedConfig(unrenderedSnapshot.config)
            : normalizeConfig(snapshot.config),
        unrenderedTests: unrenderedTestDefinitions(parsedUnrenderedYaml ? unrenderedSnapshot : snapshot),
        columns: resolveColumnDocs(readColumns(snapshot.columns, filePath), docs, project.config.name, rootPackageName, filePath),
        tags: normalizeTags(snapshot.tags),
        tests: readDataTests(snapshot, filePath),
      });
    }

    for (const unitTestValue of list(yaml.unit_tests)) {
      const unitTest = asMapping(unitTestValue);
      const name = string(unitTest.name);
      const modelName = string(unitTest.model);
      if (!name || !modelName) throw new DbtError("Each unit test requires a name and model", { code: "INVALID_UNIT_TEST", filePath });
      let versions: UnitTestDefinition["versions"];
      if (unitTest.versions !== undefined && unitTest.versions !== null) {
        if (typeof unitTest.versions !== "object" || Array.isArray(unitTest.versions)) {
          throw new DbtError(`Unit test ${name} versions must be a mapping`, { code: "INVALID_UNIT_TEST", filePath });
        }
        const versionMapping = asMapping(unitTest.versions);
        const unknownVersionKeys = Object.keys(versionMapping).filter((key) => key !== "include" && key !== "exclude");
        if (unknownVersionKeys.length > 0) {
          throw new DbtError(`Unit test ${name} versions only supports include and exclude`, { code: "INVALID_UNIT_TEST", filePath });
        }
        const readVersions = (key: "include" | "exclude"): Array<string | number> | undefined => {
          const value = versionMapping[key];
          if (value === undefined || value === null) return undefined;
          if (!Array.isArray(value)) throw new DbtError(`Unit test ${name} versions.${key} must be a list`, { code: "INVALID_UNIT_TEST", filePath });
          const normalized = value.map((entry, index) => {
            if (typeof entry === "number" && Number.isFinite(entry)) return entry;
            if (typeof entry === "string" && entry.trim().length > 0) return entry;
            throw new DbtError(`Unit test ${name} versions.${key} entry ${index + 1} must be a non-empty string or finite number`, {
              code: "INVALID_UNIT_TEST",
              filePath,
            });
          });
          if (new Set(normalized.map(String)).size !== normalized.length) {
            throw new DbtError(`Unit test ${name} versions.${key} cannot contain duplicate versions`, { code: "INVALID_UNIT_TEST", filePath });
          }
          return normalized;
        };
        const include = readVersions("include");
        const exclude = readVersions("exclude");
        versions = {
          ...(include === undefined ? {} : { include }),
          ...(exclude === undefined ? {} : { exclude }),
        };
      }
      const fixture = (value: unknown, includeInput: boolean): UnitTestFixture => {
        const definition = asMapping(value);
        const formatValue = definition.format;
        if (formatValue !== undefined && !["dict", "csv", "sql"].includes(String(formatValue))) {
          throw new DbtError(`Unit test ${name} uses unsupported fixture format ${JSON.stringify(formatValue)}`, { code: "INVALID_UNIT_TEST", filePath });
        }
        const input = string(definition.input);
        if (includeInput && !input) throw new DbtError(`Unit test ${name} has a given fixture without an input`, { code: "INVALID_UNIT_TEST", filePath });
        return {
          ...(input ? { input } : {}),
          ...(formatValue === undefined ? {} : { format: formatValue as UnitTestFixtureFormat }),
          ...(definition.rows === undefined ? {} : { rows: definition.rows }),
          ...(typeof definition.fixture === "string" ? { fixture: definition.fixture } : {}),
        };
      };
      const expected = unitTest.expect;
      if (typeof expected !== "object" || expected === null || Array.isArray(expected)) {
        throw new DbtError(`Unit test ${name} requires an expect fixture`, { code: "INVALID_UNIT_TEST", filePath });
      }
      const relativePath = path.relative(project.root, filePath).split(path.sep).join("/");
      const relativeDirectory = path.dirname(relativePath);
      const fqn = [project.config.name, ...relativeDirectory.split("/").filter((segment) => segment && segment !== "."), name];
      const inheritedConfig = findInheritedConfig(asMapping(project.config.raw.unit_tests), project.config.name, fqn);
      const config = mergeConfigs(inheritedConfig, normalizeConfig(unitTest.config));
      if (config.compute === "local") {
        if (process.env.DBT_ENGINE_EXPERIMENTAL_LOCAL_UNIT_TESTS?.trim().toLowerCase() !== "true") {
          throw new DbtError("Unit test compute: local requires DBT_ENGINE_EXPERIMENTAL_LOCAL_UNIT_TESTS=true", {
            code: "LOCAL_UNIT_TESTS_EXPERIMENTAL",
            filePath,
          });
        }
        if (config.staticAnalysis === "off") {
          throw new DbtError("Unit test compute: local requires static_analysis to be enabled", { code: "LOCAL_UNIT_TEST_STATIC_ANALYSIS_OFF", filePath });
        }
      }
      const uniqueId = `unit_test.${project.config.name}.${name}`;
      unitTests.push({
        name,
        uniqueId,
        resourceType: "unit_test",
        packageName: project.config.name,
        path: relativePath,
        originalFilePath: relativePath,
        rootPath: project.root,
        fqn,
        tags: normalizeTags(config.tags),
        testType: "unit",
        modelName,
        modelUniqueId: "",
        given: list(unitTest.given).map((entry) => fixture(entry, true)),
        expect: fixture(expected, false),
        ...(versions === undefined ? {} : { versions }),
        ...(typeof unitTest.overrides === "object" && unitTest.overrides !== null && !Array.isArray(unitTest.overrides)
          ? { overrides: asMapping(unitTest.overrides) }
          : {}),
        config,
        description: string(unitTest.description),
        dependsOn: [],
      });
    }

    const projectExposureConfig = asMapping(project.config.raw.exposures);
    for (const exposureValue of list(yaml.exposures)) {
      const exposure = asMapping(exposureValue);
      const name = string(exposure.name);
      const type = string(exposure.type);
      const owner = asMapping(exposure.owner);
      if (!name || !/^[A-Za-z0-9_]+$/.test(name))
        throw new DbtError("Each exposure requires a name containing only letters, numbers, and underscores", { code: "INVALID_EXPOSURE", filePath });
      if (!["dashboard", "notebook", "analysis", "ml", "application"].includes(type))
        throw new DbtError(`Exposure ${name} requires a supported type`, { code: "INVALID_EXPOSURE", filePath });
      validateOwner(owner, `Exposure ${name}`, filePath, "INVALID_EXPOSURE");
      if (
        exposure.maturity !== undefined &&
        exposure.maturity !== null &&
        (typeof exposure.maturity !== "string" || !["low", "medium", "high"].includes(exposure.maturity))
      )
        throw new DbtError(`Exposure ${name} maturity must be low, medium, or high`, { code: "INVALID_EXPOSURE", filePath });
      if (exposure.url !== undefined && exposure.url !== null && typeof exposure.url !== "string")
        throw new DbtError(`Exposure ${name} URL must be a string`, { code: "INVALID_EXPOSURE", filePath });
      if (exposure.label !== undefined && exposure.label !== null && typeof exposure.label !== "string")
        throw new DbtError(`Exposure ${name} label must be a string`, { code: "INVALID_EXPOSURE", filePath });
      const config = normalizeConfig(exposure.config);
      const rawConfig = asMapping(exposure.config);
      if (rawConfig.enabled !== undefined && typeof rawConfig.enabled !== "boolean")
        throw new DbtError(`Exposure ${name} config.enabled must be a boolean`, { code: "INVALID_EXPOSURE", filePath });
      if (exposure.enabled !== undefined && typeof exposure.enabled !== "boolean")
        throw new DbtError(`Exposure ${name} enabled must be a boolean`, { code: "INVALID_EXPOSURE", filePath });
      const maturity = typeof exposure.maturity === "string" ? exposure.maturity : "";
      const propertyTags = normalizeTags(exposure.tags);
      const tags = [...new Set([...(config.tags ?? []), ...propertyTags])];
      const meta = { ...asMapping(exposure.meta), ...asMapping(config.meta) };
      const relativePath = path.relative(project.root, filePath).split(path.sep).join("/");
      const relativeDirectory = path.dirname(relativePath);
      const parsedDependencies = parseExposureDependencies(exposure.depends_on, name, filePath);
      const enabled =
        config.enabled ??
        (typeof exposure.enabled === "boolean" ? exposure.enabled : undefined) ??
        (typeof projectExposureConfig["+enabled"] === "boolean"
          ? (projectExposureConfig["+enabled"] as boolean)
          : typeof projectExposureConfig.enabled === "boolean"
            ? projectExposureConfig.enabled
            : true);
      const definition: ExposureDefinition = {
        name,
        uniqueId: `exposure.${project.config.name}.${name}`,
        resourceType: "exposure",
        packageName: project.config.name,
        path: relativePath,
        originalFilePath: relativePath,
        rootPath: project.root,
        fqn: [project.config.name, ...relativeDirectory.split("/").filter((segment) => segment && segment !== "."), name],
        type: type as ExposureType,
        owner: owner as ExposureDefinition["owner"],
        description: resolveDescription(exposure.description),
        ...(typeof exposure.label === "string" ? { label: exposure.label } : {}),
        ...(maturity ? { maturity: maturity as NonNullable<ExposureDefinition["maturity"]> } : {}),
        ...(typeof exposure.url === "string" ? { url: exposure.url } : {}),
        tags,
        meta,
        config: { ...config, enabled, tags, meta },
        ...parsedDependencies,
        dependsOn: [],
      };
      (enabled ? exposures : disabledExposures).push(definition);
    }

    for (const groupValue of list(yaml.groups)) {
      const group = asMapping(groupValue);
      const name = string(group.name);
      const owner = asMapping(group.owner);
      if (!name) throw new DbtError("Each group requires a name", { code: "INVALID_GROUP", filePath });
      validateOwner(owner, `Group ${name}`, filePath, "INVALID_GROUP");
      const relativePath = path.relative(project.root, filePath).split(path.sep).join("/");
      const config = asMapping(group.config);
      groups.push({
        name,
        uniqueId: `group.${project.config.name}.${name}`,
        packageName: project.config.name,
        path: relativePath,
        originalFilePath: relativePath,
        owner: owner as GroupDefinition["owner"],
        ...(typeof group.description === "string" ? { description: resolveDescription(group.description) } : {}),
        meta: { ...asMapping(group.meta), ...asMapping(config.meta) },
      });
    }

    for (const semanticModelValue of schemaList(yaml, "semantic_models", filePath)) {
      const semanticModel = asMapping(semanticModelValue);
      const name = string(semanticModel.name);
      if (!name) throw new DbtError("Each semantic model requires a name", { code: "INVALID_SEMANTIC_MODEL", filePath });
      validateSemanticModelName(name, filePath);
      const modelReference = parseModelReference(semanticModel.model, project.config.name, name, filePath);
      const config = normalizeConfig({
        ...(typeof semanticModel.enabled === "boolean" ? { enabled: semanticModel.enabled } : {}),
        ...(typeof semanticModel.group === "string" ? { group: semanticModel.group } : {}),
        ...(Object.keys(asMapping(semanticModel.meta)).length > 0 ? { meta: asMapping(semanticModel.meta) } : {}),
        ...asMapping(semanticModel.config),
      });
      const defaults = asMapping(semanticModel.defaults);
      const relativeDirectory = path.dirname(relativePath);
      const enabled = config.enabled ?? (typeof semanticModel.enabled === "boolean" ? semanticModel.enabled : true);
      const semanticEntries = (value: unknown): Array<Record<string, unknown>> =>
        list(value)
          .map(asMapping)
          .filter((entry) => Object.keys(entry).length > 0)
          .map((entry) => ({
            ...entry,
            ...(typeof entry.description === "string" ? { description: resolveDescription(entry.description) } : {}),
          }));
      semanticModels.push({
        name,
        uniqueId: `semantic_model.${project.config.name}.${name}`,
        resourceType: "semantic_model",
        packageName: project.config.name,
        path: relativePath,
        originalFilePath: relativePath,
        rootPath: project.root,
        fqn: [project.config.name, ...relativeDirectory.split("/").filter((segment) => segment && segment !== "."), name],
        modelName: modelReference.modelName,
        modelPackageName: modelReference.packageName,
        ...(modelReference.version === undefined ? {} : { modelVersion: modelReference.version }),
        modelUniqueId: "",
        description: resolveDescription(semanticModel.description),
        ...(typeof semanticModel.label === "string" ? { label: semanticModel.label } : {}),
        ...(typeof semanticModel.primary_entity === "string" ? { primaryEntity: semanticModel.primary_entity } : {}),
        ...(typeof (defaults.agg_time_dimension ?? semanticModel.agg_time_dimension) === "string"
          ? { aggTimeDimension: String(defaults.agg_time_dimension ?? semanticModel.agg_time_dimension) }
          : {}),
        ...(Object.keys(defaults).length > 0 ? { defaults } : {}),
        entities: semanticEntries(semanticModel.entities),
        measures: semanticEntries(semanticModel.measures),
        dimensions: semanticEntries(semanticModel.dimensions),
        config,
        tags: [...new Set([...normalizeTags(semanticModel.tags), ...(config.tags ?? [])])],
        meta: { ...asMapping(semanticModel.meta), ...asMapping(config.meta) },
        enabled,
        dependsOn: [],
      });
    }

    for (const metricValue of schemaList(yaml, "metrics", filePath)) {
      const definition = asMapping(metricValue);
      const name = string(definition.name);
      const type = string(definition.type);
      if (!name || !type) throw new DbtError("Each metric requires a name and type", { code: "INVALID_METRIC", filePath });
      if (!METRIC_TYPES.has(type)) throw new DbtError(`Metric ${name} uses unsupported type ${JSON.stringify(type)}`, { code: "INVALID_METRIC", filePath });
      validateCumulativeMetricTypeParams(definition, name, filePath);
      const config = normalizeConfig(definition.config);
      const relativeDirectory = path.dirname(relativePath);
      const metric: MetricDefinition = {
        name,
        uniqueId: `metric.${project.config.name}.${name}`,
        resourceType: "metric",
        packageName: project.config.name,
        path: relativePath,
        originalFilePath: relativePath,
        rootPath: project.root,
        fqn: [project.config.name, ...relativeDirectory.split("/").filter((segment) => segment && segment !== "."), name],
        type,
        description: resolveDescription(definition.description),
        ...(typeof definition.label === "string" ? { label: definition.label } : {}),
        definition,
        config,
        tags: [...new Set([...normalizeTags(definition.tags), ...(config.tags ?? [])])],
        meta: { ...asMapping(definition.meta), ...asMapping(config.meta) },
        enabled: config.enabled ?? (typeof definition.enabled === "boolean" ? definition.enabled : true),
        dependencyNames: metricDependencyNames(definition),
        dependsOn: [],
      };
      metrics.push(metric);
    }

    for (const savedQueryValue of schemaList(yaml, "saved_queries", filePath)) {
      const definition = asMapping(savedQueryValue);
      const name = string(definition.name).trim();
      if (!name) throw new DbtError("Each saved query requires a name", { code: "INVALID_SAVED_QUERY", filePath });
      const queryParams = asMapping(definition.query_params);
      if (!Object.hasOwn(definition, "query_params") || Object.keys(queryParams).length === 0) {
        throw new DbtError(`Saved query ${name} requires query_params`, { code: "INVALID_SAVED_QUERY", filePath });
      }
      const metricNames = schemaList(queryParams, "metrics", filePath).map((value) => {
        if (typeof value !== "string" || value.trim().length === 0)
          throw new DbtError(`Saved query ${name} metrics must contain non-empty names`, { code: "INVALID_SAVED_QUERY", filePath });
        return value.trim();
      });
      if (metricNames.length === 0) throw new DbtError(`Saved query ${name} requires at least one metric`, { code: "INVALID_SAVED_QUERY", filePath });
      if (
        queryParams.group_by !== undefined &&
        (!Array.isArray(queryParams.group_by) || queryParams.group_by.some((value) => typeof value !== "string" || value.trim().length === 0))
      ) {
        throw new DbtError(`Saved query ${name} group_by must be a list of non-empty strings`, { code: "INVALID_SAVED_QUERY", filePath });
      }
      const where = queryParams.where;
      if (where !== undefined && typeof where !== "string" && (!Array.isArray(where) || where.some((value) => typeof value !== "string"))) {
        throw new DbtError(`Saved query ${name} where must be a string or a list of strings`, { code: "INVALID_SAVED_QUERY", filePath });
      }
      const config = normalizeConfig({
        ...(typeof definition.enabled === "boolean" ? { enabled: definition.enabled } : {}),
        ...(typeof definition.group === "string" ? { group: definition.group } : {}),
        ...(Object.keys(asMapping(definition.meta)).length > 0 ? { meta: asMapping(definition.meta) } : {}),
        ...asMapping(definition.config),
      });
      const exportNames = new Set<string>();
      const exports = schemaList(definition, "exports", filePath).map((exportValue) => {
        const exportDefinition = asMapping(exportValue);
        const exportName = string(exportDefinition.name).trim();
        if (!exportName) throw new DbtError(`Saved query ${name} exports require a name`, { code: "INVALID_SAVED_QUERY", filePath });
        if (exportNames.has(exportName))
          throw new DbtError(`Saved query ${name} defines export ${JSON.stringify(exportName)} more than once`, {
            code: "DUPLICATE_SAVED_QUERY_EXPORT",
            filePath,
          });
        exportNames.add(exportName);
        const exportConfig = asMapping(exportDefinition.config);
        const exportAs = exportConfig.export_as;
        if (exportAs !== undefined && exportAs !== "table" && exportAs !== "view") {
          throw new DbtError(`Saved query ${name} export ${exportName} export_as must be table or view`, { code: "INVALID_SAVED_QUERY", filePath });
        }
        return { name: exportName, config: exportConfig };
      });
      const relativeDirectory = path.dirname(relativePath);
      const enabled = config.enabled ?? (typeof definition.enabled === "boolean" ? definition.enabled : true);
      savedQueries.push({
        name,
        uniqueId: `saved_query.${project.config.name}.${name}`,
        resourceType: "saved_query",
        packageName: project.config.name,
        path: relativePath,
        originalFilePath: relativePath,
        rootPath: project.root,
        fqn: [project.config.name, ...relativeDirectory.split("/").filter((segment) => segment && segment !== "."), name],
        description: resolveDescription(definition.description),
        ...(typeof definition.label === "string" ? { label: definition.label } : {}),
        queryParams,
        metricNames: [...new Set(metricNames)],
        exports,
        config,
        tags: [...new Set([...normalizeTags(definition.tags), ...(config.tags ?? [])])],
        meta: { ...asMapping(definition.meta), ...asMapping(config.meta) },
        enabled,
        dependsOn: [],
      });
    }

    for (const [sourceIndex, sourceValue] of list(yaml.sources).entries()) {
      const source = asMapping(sourceValue);
      const unrenderedSource = asMapping(list(unrenderedYaml.sources)[sourceIndex]);
      const sourceName = string(source.name);
      if (!sourceName) continue;
      const sourceSchema = string(source.schema, defaultSchema);
      const sourceLoader = string(source.loader);
      const sourceTags = normalizeTags(source.tags);
      const sourceConfig = asMapping(source.config);
      const sourceDescription = resolveDescription(source.description);
      const sourceMeta = asMapping(source.meta);
      if (source.external !== undefined && source.external !== null && (typeof source.external !== "object" || Array.isArray(source.external))) {
        throw new DbtError(`Source ${sourceName} external must be an object or null`, { code: "INVALID_PROPERTY_YAML", filePath });
      }
      const sourceFreshness = source.freshness ?? sourceConfig.freshness;
      const sourceLoadedAtField = typeof source.loaded_at_field === "string" ? source.loaded_at_field : sourceConfig.loaded_at_field;
      const sourceLoadedAtQuery = typeof source.loaded_at_query === "string" ? source.loaded_at_query : sourceConfig.loaded_at_query;
      const sourceQuoting = parseSourceQuoting(source.quoting, filePath, `Source ${sourceName}`);
      for (const [tableIndex, tableValue] of list(source.tables).entries()) {
        const table = asMapping(tableValue);
        const unrenderedTable = asMapping(list(unrenderedSource.tables)[tableIndex]);
        const tableName = string(table.name);
        if (!tableName) continue;
        const rawSourceDatabase = typeof table.database === "string" ? table.database : typeof source.database === "string" ? source.database : null;
        const identifier = string(table.identifier, tableName);
        const tableQuoting = parseSourceQuoting(table.quoting, filePath, `Source table ${sourceName}.${tableName}`);
        const quoting = mergeSourceQuoting(sourceQuoting, tableQuoting);
        const uniqueId = `source.${project.config.name}.${sourceName}.${tableName}`;
        const columns = resolveColumnDocs(readColumns(table.columns, filePath), docs, project.config.name, rootPackageName, filePath);
        const tableConfig = asMapping(table.config);
        if (table.external !== undefined && table.external !== null && (typeof table.external !== "object" || Array.isArray(table.external))) {
          throw new DbtError(`Source table ${sourceName}.${tableName} external must be an object or null`, { code: "INVALID_PROPERTY_YAML", filePath });
        }
        let external: Record<string, unknown> | null | undefined;
        if (source.external !== undefined || table.external !== undefined) {
          external =
            table.external === null
              ? null
              : source.external === null
                ? asMapping(table.external)
                : { ...asMapping(source.external), ...asMapping(table.external) };
        }
        const unrenderedSourceConfig = asMapping(unrenderedSource.config);
        const unrenderedTableConfig = asMapping(unrenderedTable.config);
        const hasUnrenderedSource = parsedUnrenderedYaml !== undefined && Object.keys(unrenderedSource).length > 0;
        const hasUnrenderedTable = hasUnrenderedSource && Object.keys(unrenderedTable).length > 0;
        const tableEventTimeValue =
          typeof tableConfig.event_time === "string"
            ? tableConfig.event_time
            : typeof tableConfig.eventTime === "string"
              ? tableConfig.eventTime
              : typeof sourceConfig.event_time === "string"
                ? sourceConfig.event_time
                : typeof sourceConfig.eventTime === "string"
                  ? sourceConfig.eventTime
                  : undefined;
        const tableEventTime = tableEventTimeValue?.trim() || undefined;
        const tableFreshness = table.freshness !== undefined ? table.freshness : tableConfig.freshness !== undefined ? tableConfig.freshness : sourceFreshness;
        const tableLoadedAtField = typeof table.loaded_at_field === "string" ? table.loaded_at_field : (tableConfig.loaded_at_field ?? sourceLoadedAtField);
        const tableLoadedAtQuery = typeof table.loaded_at_query === "string" ? table.loaded_at_query : (tableConfig.loaded_at_query ?? sourceLoadedAtQuery);
        const sourceFqn = [project.config.name, sourceName, tableName];
        const packageSourceConfig = findInheritedConfig(asMapping(project.config.raw.sources), project.config.name, sourceFqn);
        const rootSourceConfig =
          project.root === rootProject.root ? {} : findInheritedConfig(asMapping(rootProject.config.raw.sources), project.config.name, sourceFqn);
        const inheritedSourceConfig = mergeConfigs(packageSourceConfig, rootSourceConfig);
        const inheritedRelationConfig: ModelConfig = {};
        for (const key of ["adapter", "catalog_name", "external_location", "formatter"] as const) {
          if (inheritedSourceConfig[key] !== undefined) inheritedRelationConfig[key] = inheritedSourceConfig[key];
        }
        if (inheritedSourceConfig.sync !== undefined) inheritedRelationConfig.sync = inheritedSourceConfig.sync;
        if (inheritedSourceConfig.schemaOrigin !== undefined) {
          inheritedRelationConfig.schemaOrigin = inheritedSourceConfig.schemaOrigin;
          if (inheritedSourceConfig.schemaOriginConfigKey !== undefined) {
            inheritedRelationConfig.schemaOriginConfigKey = inheritedSourceConfig.schemaOriginConfigKey;
          }
        }
        const inheritedMeta = inheritedSourceConfig.meta;
        if (typeof inheritedMeta === "object" && inheritedMeta !== null && !Array.isArray(inheritedMeta)) {
          inheritedRelationConfig.meta = inheritedMeta as Record<string, unknown>;
        }
        const tableConfigValue = mergeConfigs(
          inheritedRelationConfig,
          normalizeConfig(sourceConfig),
          normalizeConfig(tableConfig),
          normalizeConfig({ meta: table.meta }),
        );
        inheritSyncConfig(tableConfigValue, project, rootProject);
        validateSchemaOriginForResource(tableConfigValue, "source", filePath);
        validateLocalSchemaForResource("source", `${sourceName}.${tableName}`, tableConfigValue, columns, filePath);
        if (tableConfigValue.schemaOriginConfigKey === "schema_origin") {
          deprecatedSchemaOriginTables.push(`${sourceName}.${tableName}`);
        }
        if (tableEventTime) tableConfigValue.eventTime = tableEventTime;
        if (tableFreshness !== undefined) tableConfigValue.freshness = tableFreshness;
        if (tableLoadedAtField !== undefined) tableConfigValue.loadedAtField = tableLoadedAtField;
        if (tableLoadedAtQuery !== undefined) tableConfigValue.loadedAtQuery = tableLoadedAtQuery;
        validateFreshnessMeasurementMethod({
          resourceName: `source ${sourceName}.${tableName}`,
          freshness: tableFreshness,
          loadedAtField: tableLoadedAtField,
          loadedAtQuery: tableLoadedAtQuery,
          filePath,
        });
        const configDatabase = tableConfigValue.database;
        const sourceDatabase =
          typeof table.database === "string"
            ? table.database
            : typeof source.database === "string"
              ? source.database
              : typeof configDatabase === "string" || configDatabase === null
                ? configDatabase
                : rawSourceDatabase;
        const databaseExplicit =
          typeof table.database === "string" || typeof source.database === "string" || typeof configDatabase === "string" || configDatabase === null;
        const configSchema = typeof tableConfigValue.schema === "string" ? tableConfigValue.schema : undefined;
        const renderedTableSchema =
          typeof table.schema === "string" ? table.schema : typeof source.schema === "string" ? source.schema : (configSchema ?? sourceSchema);
        const schemaExplicit = typeof table.schema === "string" || typeof source.schema === "string" || configSchema !== undefined;
        const rawRenderedTableSchema = string(table.schema, sourceSchema);
        const unrenderedDatabaseValue =
          hasUnrenderedTable && Object.hasOwn(unrenderedTable, "database")
            ? unrenderedTable.database
            : hasUnrenderedSource
              ? (unrenderedSource.database ?? null)
              : rawSourceDatabase;
        const unrenderedSchemaValue =
          hasUnrenderedTable && Object.hasOwn(unrenderedTable, "schema")
            ? unrenderedTable.schema
            : hasUnrenderedSource && Object.hasOwn(unrenderedSource, "schema")
              ? unrenderedSource.schema
              : hasUnrenderedSource
                ? null
                : rawRenderedTableSchema;
        const unrenderedDatabase =
          typeof unrenderedDatabaseValue === "string" || unrenderedDatabaseValue === null ? unrenderedDatabaseValue : rawSourceDatabase;
        const unrenderedSchema = typeof unrenderedSchemaValue === "string" || unrenderedSchemaValue === null ? unrenderedSchemaValue : rawRenderedTableSchema;
        const rawTableEventTime =
          unrenderedTableConfig.event_time ?? unrenderedTableConfig.eventTime ?? unrenderedSourceConfig.event_time ?? unrenderedSourceConfig.eventTime;
        const rawFreshness =
          unrenderedTable.freshness !== undefined
            ? unrenderedTable.freshness
            : unrenderedTableConfig.freshness !== undefined
              ? unrenderedTableConfig.freshness
              : unrenderedSource.freshness !== undefined
                ? unrenderedSource.freshness
                : unrenderedSourceConfig.freshness;
        const rawLoadedAtField =
          unrenderedTable.loaded_at_field ??
          unrenderedTableConfig.loaded_at_field ??
          unrenderedSource.loaded_at_field ??
          unrenderedSourceConfig.loaded_at_field;
        const rawLoadedAtQuery =
          unrenderedTable.loaded_at_query ??
          unrenderedTableConfig.loaded_at_query ??
          unrenderedSource.loaded_at_query ??
          unrenderedSourceConfig.loaded_at_query;
        const rawUnrenderedConfig = hasUnrenderedSource
          ? normalizeUnrenderedConfig({
              ...unrenderedSourceConfig,
              ...unrenderedTableConfig,
              ...(rawTableEventTime === undefined ? {} : { event_time: rawTableEventTime }),
              ...(rawFreshness === undefined ? {} : { freshness: rawFreshness }),
              ...(rawLoadedAtField === undefined ? {} : { loaded_at_field: rawLoadedAtField }),
              ...(rawLoadedAtQuery === undefined ? {} : { loaded_at_query: rawLoadedAtQuery }),
              tags: [
                ...normalizeTags(unrenderedSource.tags),
                ...normalizeTags(unrenderedSourceConfig.tags),
                ...normalizeTags(unrenderedTable.tags),
                ...normalizeTags(unrenderedTableConfig.tags),
              ],
              meta: {
                ...asMapping(unrenderedSourceConfig.meta),
                ...asMapping(unrenderedTableConfig.meta),
                ...asMapping(unrenderedTable.meta),
              },
            })
          : normalizeUnrenderedConfig({
              ...sourceConfig,
              ...tableConfig,
              ...(tableEventTime ? { event_time: tableEventTime } : {}),
              ...(tableFreshness === undefined ? {} : { freshness: tableFreshness }),
              ...(tableLoadedAtField === undefined ? {} : { loaded_at_field: tableLoadedAtField }),
              ...(tableLoadedAtQuery === undefined ? {} : { loaded_at_query: tableLoadedAtQuery }),
              tags: [...sourceTags, ...normalizeTags(sourceConfig.tags), ...normalizeTags(table.tags), ...normalizeTags(tableConfig.tags)],
              meta: { ...asMapping(sourceConfig.meta), ...asMapping(tableConfig.meta), ...asMapping(table.meta) },
            });
        const definition: SourceDefinition = {
          name: sourceName,
          tableName,
          identifier,
          quoting,
          database: sourceDatabase,
          schema: renderedTableSchema,
          databaseExplicit,
          schemaExplicit,
          sourceDescription,
          sourceMeta,
          ...(external === undefined ? {} : { external }),
          ...(typeof table.description === "string" ? { description: resolveDescription(table.description) } : {}),
          ...(typeof tableFreshness === "object" && tableFreshness !== null ? { freshness: asMapping(tableFreshness) } : {}),
          ...(typeof tableLoadedAtField === "string" ? { loadedAtField: tableLoadedAtField } : {}),
          ...(typeof tableLoadedAtQuery === "string" ? { loadedAtQuery: tableLoadedAtQuery } : {}),
          ...(tableEventTime ? { eventTime: tableEventTime } : {}),
          columns,
          tags: [...new Set([...sourceTags, ...normalizeTags(sourceConfig.tags), ...normalizeTags(table.tags), ...normalizeTags(tableConfig.tags)])],
          ...(Object.keys(asMapping(tableConfigValue.meta)).length > 0 ? { meta: asMapping(tableConfigValue.meta) } : {}),
          tests: readDataTests(table, filePath),
          originalFilePath: relativePath,
        };
        sourceDefinitions.set(`${project.config.name}.${sourceName}.${tableName}`, definition);
        sourceNodes.push({
          name: tableName,
          uniqueId,
          resourceType: "source",
          packageName: project.config.name,
          path: path.basename(relativePath),
          originalFilePath: relativePath,
          rootPath: project.root,
          fqn: [project.config.name, ...path.dirname(relativePath).split(path.sep).filter(Boolean), sourceName, tableName],
          database: sourceDatabase,
          schema: definition.schema,
          databaseExplicit,
          schemaExplicit,
          alias: identifier,
          dependsOn: [],
          description: resolveDescription(table.description),
          sourceDescription,
          sourceMeta,
          ...(external === undefined ? {} : { external }),
          columns,
          tags: definition.tags,
          sourceName,
          identifier,
          quoting,
          unrenderedDatabase,
          unrenderedSchema,
          ...(sourceLoader ? { loader: sourceLoader } : {}),
          ...(definition.loadedAtField ? { loadedAtField: definition.loadedAtField } : {}),
          ...(definition.loadedAtQuery ? { loadedAtQuery: definition.loadedAtQuery } : {}),
          ...(definition.freshness ? { freshness: definition.freshness } : {}),
          ...(definition.tests ? { tests: definition.tests } : {}),
          unrenderedTests: unrenderedTestDefinitions(parsedUnrenderedYaml ? unrenderedTable : table),
          config: tableConfigValue,
          unrenderedConfig: rawUnrenderedConfig,
        });
      }
    }
  }

  if (deprecatedSchemaOriginTables.length > 0) {
    const namedTables = [...new Set(deprecatedSchemaOriginTables)].sort();
    const named = namedTables
      .slice(0, 5)
      .map((table) => `source:${table}`)
      .join(", ");
    const moreCount = namedTables.length - 5;
    const more = moreCount > 0 ? ` and ${moreCount} more` : "";
    const message = `Config schema_origin for resource type source is deprecated and may stop being supported in a future release. It is still applied. Use static_analysis_config: {schema_origin: <local or remote>} instead. Set on ${named}${more}.`;
    emitDbtWarningOnce("DeprecatedConfigKey", message, `[WARNING][DeprecatedConfigKey]: ${message}`);
  }

  return {
    sourceNodes,
    sourceDefinitions,
    modelProperties,
    analysisProperties,
    seedProperties,
    snapshotProperties,
    unitTests,
    exposures,
    disabledExposures,
    groups,
    semanticModels,
    metrics,
    savedQueries,
  };
}

function embeddedSemanticModel(node: DbtNode, property: ModelProperties): SemanticModelDefinition | undefined {
  const setting = property.semanticModel;
  if (setting === undefined || setting === false) {
    if (property.metrics.length > 0)
      throw new DbtError(`Model ${node.name} defines metrics without semantic_model`, { code: "METRIC_WITHOUT_SEMANTIC_MODEL", filePath: property.filePath });
    return undefined;
  }
  const definition = typeof setting === "boolean" ? {} : asMapping(setting);
  const name = string(definition.name, node.name);
  validateSemanticModelName(name, property.filePath);
  const config = normalizeConfig({
    ...(typeof definition.enabled === "boolean" ? { enabled: definition.enabled } : {}),
    ...(typeof definition.group === "string" ? { group: definition.group } : {}),
    ...(Object.keys(asMapping(definition.meta)).length > 0 ? { meta: asMapping(definition.meta) } : {}),
    ...asMapping(definition.config),
  });
  const entities: Array<Record<string, unknown>> = [];
  const dimensions: Array<Record<string, unknown>> = [];
  for (const column of property.columns) {
    if (column.entity) {
      const entity = column.entity;
      const type = string(entity.type);
      if (!["primary", "foreign", "unique", "natural"].includes(type))
        throw new DbtError(`Semantic entity on ${node.name}.${column.name} requires a supported type`, {
          code: "INVALID_SEMANTIC_MODEL",
          filePath: property.filePath,
        });
      entities.push({
        name: string(entity.name, column.name),
        type,
        description: typeof entity.description === "string" ? entity.description : null,
        label: typeof entity.label === "string" ? entity.label : null,
        role: typeof entity.role === "string" ? entity.role : null,
        expr: typeof entity.expr === "string" ? entity.expr : column.name,
        config: { meta: asMapping(asMapping(entity.config).meta) },
      });
    }
    if (column.dimension) {
      const dimension = column.dimension;
      const type = string(dimension.type);
      if (!["time", "categorical"].includes(type))
        throw new DbtError(`Semantic dimension on ${node.name}.${column.name} requires a supported type`, {
          code: "INVALID_SEMANTIC_MODEL",
          filePath: property.filePath,
        });
      const granularity = column.granularity ?? string(dimension.granularity);
      if (type === "time" && !granularity)
        throw new DbtError(`Time dimension ${node.name}.${column.name} requires a granularity`, {
          code: "INVALID_SEMANTIC_MODEL",
          filePath: property.filePath,
        });
      dimensions.push({
        name: string(dimension.name, column.name),
        type,
        description: typeof dimension.description === "string" ? dimension.description : null,
        label: typeof dimension.label === "string" ? dimension.label : null,
        is_partition: typeof dimension.is_partition === "boolean" ? dimension.is_partition : false,
        type_params: type === "time" ? { time_granularity: granularity } : null,
        expr: typeof dimension.expr === "string" ? dimension.expr : column.name,
        config: { meta: asMapping(asMapping(dimension.config).meta) },
      });
    }
  }
  const derived = property.derivedSemantics ?? {};
  for (const entityValue of list(derived.entities)) {
    const entity = asMapping(entityValue);
    if (!string(entity.name) || !["primary", "foreign", "unique", "natural"].includes(string(entity.type)) || typeof entity.expr !== "string")
      throw new DbtError(`Derived entity on ${node.name} requires a name, supported type, and expr`, {
        code: "INVALID_SEMANTIC_MODEL",
        filePath: property.filePath,
      });
    entities.push({
      ...entity,
      description: entity.description ?? null,
      label: entity.label ?? null,
      role: entity.role ?? null,
      expr: entity.expr ?? null,
      config: { meta: asMapping(asMapping(entity.config).meta) },
    });
  }
  for (const dimensionValue of list(derived.dimensions)) {
    const dimension = asMapping(dimensionValue);
    const type = string(dimension.type);
    if (!string(dimension.name) || !["time", "categorical"].includes(type) || typeof dimension.expr !== "string")
      throw new DbtError(`Derived dimension on ${node.name} requires a name, supported type, and expr`, {
        code: "INVALID_SEMANTIC_MODEL",
        filePath: property.filePath,
      });
    const granularity = string(dimension.granularity);
    if (type === "time" && !granularity)
      throw new DbtError(`Derived time dimension ${node.name}.${string(dimension.name)} requires a granularity`, {
        code: "INVALID_SEMANTIC_MODEL",
        filePath: property.filePath,
      });
    dimensions.push({
      ...dimension,
      description: dimension.description ?? null,
      label: dimension.label ?? null,
      is_partition: dimension.is_partition ?? false,
      type_params: type === "time" ? { time_granularity: granularity } : null,
      config: { meta: asMapping(asMapping(dimension.config).meta) },
    });
  }
  const aggTimeDimension = property.aggTimeDimension ?? (typeof definition.agg_time_dimension === "string" ? definition.agg_time_dimension : undefined);
  if (property.metrics.length > 0 && (!aggTimeDimension || !dimensions.some((dimension) => dimension.name === aggTimeDimension && dimension.type === "time"))) {
    throw new DbtError(`Semantic model ${name} with metrics requires agg_time_dimension to name a time dimension`, {
      code: "INVALID_SEMANTIC_MODEL",
      filePath: property.filePath,
    });
  }
  const enabled = node.config.enabled !== false && (config.enabled ?? (typeof definition.enabled === "boolean" ? definition.enabled : true));
  const relativePath = path.relative(node.rootPath, property.filePath).split(path.sep).join("/");
  const relativeDirectory = path.dirname(relativePath);
  return {
    name,
    uniqueId: `semantic_model.${node.packageName}.${name}`,
    resourceType: "semantic_model",
    packageName: node.packageName,
    path: relativePath,
    originalFilePath: relativePath,
    rootPath: node.rootPath,
    fqn: [node.packageName, ...relativeDirectory.split("/").filter((segment) => segment && segment !== "."), name],
    modelName: node.name,
    modelPackageName: node.packageName,
    modelUniqueId: node.uniqueId,
    description: node.description,
    ...(typeof definition.label === "string" ? { label: definition.label } : {}),
    ...((property.primaryEntity ?? (typeof definition.primary_entity === "string" ? definition.primary_entity : undefined))
      ? { primaryEntity: property.primaryEntity ?? String(definition.primary_entity) }
      : {}),
    ...(aggTimeDimension ? { aggTimeDimension } : {}),
    ...(aggTimeDimension ? { defaults: { agg_time_dimension: aggTimeDimension } } : {}),
    entities,
    measures: [],
    dimensions,
    config,
    tags: [...new Set([...(config.tags ?? []), ...property.tags])],
    meta: { ...asMapping(config.meta), ...asMapping(definition.meta) },
    enabled,
    dependsOn: [node.uniqueId],
  };
}

function embeddedMetric(
  node: DbtNode,
  property: ModelProperties,
  semanticModel: SemanticModelDefinition,
  definition: Record<string, unknown>,
): MetricDefinition {
  const name = string(definition.name);
  if (!name) throw new DbtError(`Metric on ${node.name} requires a name`, { code: "INVALID_METRIC", filePath: property.filePath });
  const type = string(definition.type);
  if (!METRIC_TYPES.has(type)) throw new DbtError(`Metric ${name} requires a supported type`, { code: "INVALID_METRIC", filePath: property.filePath });
  validateCumulativeMetricTypeParams(definition, name, property.filePath);
  if (type === "simple" && (typeof definition.agg !== "string" || !MEASURE_AGGREGATIONS.has(definition.agg)))
    throw new DbtError(`Simple metric ${name} requires a supported aggregation`, { code: "INVALID_METRIC", filePath: property.filePath });
  const config = normalizeConfig({
    ...(typeof definition.enabled === "boolean" ? { enabled: definition.enabled } : {}),
    ...(typeof definition.group === "string" ? { group: definition.group } : {}),
    ...(Object.keys(asMapping(definition.meta)).length > 0 ? { meta: asMapping(definition.meta) } : {}),
    ...asMapping(definition.config),
  });
  const relativePath = path.relative(node.rootPath, property.filePath).split(path.sep).join("/");
  const relativeDirectory = path.dirname(relativePath);
  return {
    name,
    uniqueId: `metric.${node.packageName}.${name}`,
    resourceType: "metric",
    packageName: node.packageName,
    path: relativePath,
    originalFilePath: relativePath,
    rootPath: node.rootPath,
    fqn: [node.packageName, ...relativeDirectory.split("/").filter((segment) => segment && segment !== "."), name],
    type,
    description: string(definition.description),
    ...(typeof definition.label === "string" ? { label: definition.label } : {}),
    semanticModelName: semanticModel.name,
    semanticModelPackageName: semanticModel.packageName,
    ...(semanticModel.aggTimeDimension ? { aggTimeDimension: semanticModel.aggTimeDimension } : {}),
    definition,
    config,
    tags: [...new Set([...property.tags, ...normalizeTags(definition.tags), ...(config.tags ?? [])])],
    meta: { ...asMapping(definition.meta), ...asMapping(config.meta) },
    enabled: semanticModel.enabled && (config.enabled ?? (typeof definition.enabled === "boolean" ? definition.enabled : true)),
    dependencyNames: metricDependencyNames(definition),
    dependsOn: [],
  };
}

async function installedProjects(
  project: DbtProject,
  options: {
    variables?: Record<string, unknown>;
    target?: Record<string, unknown>;
    projectFlagTypes?: Readonly<Record<string, DbtProjectFlagType>>;
  } = {},
): Promise<DbtProject[]> {
  const directory = installedPackageDirectory(project);
  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const projects: DbtProject[] = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const projectFile = path.join(directory, entry.name, "dbt_project.yml");
    if (
      !(await access(projectFile).then(
        () => true,
        () => false,
      ))
    )
      continue;
    projects.push(
      await loadProject(path.dirname(projectFile), {
        ...(options.variables ? { variables: options.variables } : {}),
        ...(options.target ? { target: options.target } : {}),
        ...(options.projectFlagTypes ? { projectFlagTypes: options.projectFlagTypes } : {}),
      }),
    );
  }
  return projects;
}

export function loadInstalledProjectConfigs(
  project: DbtProject,
  options: {
    variables?: Record<string, unknown>;
    target?: Record<string, unknown>;
    projectFlagTypes?: Readonly<Record<string, DbtProjectFlagType>>;
  } = {},
): Promise<DbtProject[]> {
  return installedProjects(project, options);
}

async function discoverMacroFiles(
  resourceProjects: DbtProject[],
  ignoreMatchers: ReadonlyMap<string, DbtIgnoreMatcher>,
  allowJinjaExtensions: boolean,
  timing: ProjectParseTimingCollector,
): Promise<MacroFile[]> {
  const macroFiles: MacroFile[] = [];
  for (const resourceProject of resourceProjects) {
    const startedAt = performance.now();
    const projectMacroPaths: string[] = [];
    const entries = await Promise.all(
      resourceProject.config.macroPaths.map(async (resourcePath) => ({
        resourcePath,
        files: await walkFiles(
          resolveProjectPath(resourceProject, resourcePath),
          resourceFileExtensions(".sql", allowJinjaExtensions),
          resourceProject.root,
          ignoreMatchers.get(path.resolve(resourceProject.root))!,
        ),
      })),
    );
    for (const { resourcePath, files } of entries) {
      const macroRoot = resolveProjectPath(resourceProject, resourcePath);
      for (const absolutePath of files) {
        projectMacroPaths.push(absolutePath);
        macroFiles.push({
          absolutePath,
          relativePath: path.relative(macroRoot, absolutePath).split(path.sep).join("/"),
          projectRoot: resourceProject.root,
          packageName: resourceProject.config.name,
          source: await readFile(absolutePath, "utf8"),
        });
      }
    }
    timing.record(resourceProject.config.name, "macro", startedAt, projectMacroPaths);
  }
  return macroFiles;
}

interface DiscoverProjectOptions {
  schema?: string;
  database?: string | null;
  targetName?: string;
  target?: Record<string, unknown>;
  variables?: Record<string, unknown>;
  projectFlagTypes?: Readonly<Record<string, DbtProjectFlagType>>;
  partialParse?: boolean;
  resolveSelectorDefaults?: boolean;
  noParallel?: boolean;
}

async function discoverProjectInternal(
  project: DbtProject,
  options: DiscoverProjectOptions,
  preparedResourceProjects: DbtProject[],
): Promise<DiscoveredProject> {
  const yamlParser = new PropertyYamlParser(options.noParallel !== true);
  const timing = new ProjectParseTimingCollector(preparedResourceProjects);
  try {
    return await discoverProjectWithYamlParser(project, options, preparedResourceProjects, yamlParser, timing);
  } finally {
    await yamlParser.close();
  }
}

async function discoverProjectWithYamlParser(
  project: DbtProject,
  options: DiscoverProjectOptions,
  preparedResourceProjects: DbtProject[],
  yamlParser: PropertyYamlParser,
  timing: ProjectParseTimingCollector,
): Promise<DiscoveredProject> {
  const projectFlags = asMapping(project.config.raw.flags);
  const allowJinjaExtensions = allowsJinjaFileExtensions(project);
  const requireCorrectedAnalysisFqns = projectFlags.require_corrected_analysis_fqns === true;
  const latestVersionPointerSetting = projectFlags.latest_version_pointer_enabled_by_default;
  if (latestVersionPointerSetting !== undefined && typeof latestVersionPointerSetting !== "boolean") {
    throw new DbtError("flags.latest_version_pointer_enabled_by_default must be a boolean", { code: "INVALID_PROJECT_CONFIG", filePath: project.configPath });
  }
  const latestVersionPointerEnabledByDefault = resolveFeatureFlag("latest_version_pointer_enabled_by_default", projectFlags);
  const validateMacroArgs = projectFlags.validate_macro_args;
  if (validateMacroArgs !== undefined && typeof validateMacroArgs !== "boolean") {
    throw new DbtError("flags.validate_macro_args must be a boolean", { code: "INVALID_PROJECT_CONFIG", filePath: project.configPath });
  }
  const resourceProjects = preparedResourceProjects;
  const projectEnvVars = [...new Set(resourceProjects.flatMap((resourceProject) => resourceProject.config.usedEnvVars))];
  const ignoreMatchers = new Map<string, DbtIgnoreMatcher>();
  for (const resourceProject of resourceProjects) {
    const root = path.resolve(resourceProject.root);
    if (!ignoreMatchers.has(root)) ignoreMatchers.set(root, await loadDbtIgnore(root));
  }
  const docs: DocsBlockDefinition[] = [];
  const unitTests: UnitTestDefinition[] = [];
  const exposures: ExposureDefinition[] = [];
  const disabledExposures: ExposureDefinition[] = [];
  const groups: GroupDefinition[] = [];
  const semanticModels: SemanticModelDefinition[] = [];
  const disabledSemanticModels: SemanticModelDefinition[] = [];
  const metrics: MetricDefinition[] = [];
  const disabledMetrics: MetricDefinition[] = [];
  const savedQueries: SavedQueryDefinition[] = [];
  const disabledSavedQueries: SavedQueryDefinition[] = [];
  const checks: CheckDefinition[] = [];
  const disabledChecks: CheckDefinition[] = [];
  const seenDocsFiles = new Set<string>();
  const docsByName = new Map<string, DocsBlockDefinition>();
  for (const resourceProject of resourceProjects) {
    const docsStartedAt = performance.now();
    const projectDocsPaths: string[] = [];
    const walkProjectFiles = (directory: string, extensions?: Set<string>): Promise<string[]> =>
      walkFiles(directory, extensions, resourceProject.root, ignoreMatchers.get(path.resolve(resourceProject.root))!);
    for (const docsPath of resourceProject.config.docsPaths) {
      const docsRoot = resolveProjectPath(resourceProject, docsPath);
      for (const absolutePath of await walkProjectFiles(docsRoot, resourceFileExtensions(".md", allowJinjaExtensions))) {
        if (seenDocsFiles.has(absolutePath)) continue;
        seenDocsFiles.add(absolutePath);
        projectDocsPaths.push(absolutePath);
        const source = await readFile(absolutePath, "utf8");
        for (const block of docsBlocksInFile({ absolutePath, docsRoot, project: resourceProject, source })) {
          const prior = docsByName.get(block.name);
          if (prior)
            throw new DbtError(`Documentation block ${JSON.stringify(block.name)} is defined by both ${prior.originalFilePath} and ${block.originalFilePath}`, {
              code: "DUPLICATE_DOC_BLOCK",
              filePath: absolutePath,
            });
          docsByName.set(block.name, block);
          docs.push(block);
        }
      }
    }
    timing.record(resourceProject.config.name, "docs", docsStartedAt, projectDocsPaths);
  }
  const macroFiles = await discoverMacroFiles(resourceProjects, ignoreMatchers, allowJinjaExtensions, timing);
  const { ProjectYamlRenderer } = await import("../compiler/renderer.js");
  const yamlRenderer = new ProjectYamlRenderer({
    project,
    resourceProjects,
    macroFiles,
    docs,
    projectEnvVars,
    ...(options.variables ? { variables: options.variables } : {}),
    ...(options.targetName === undefined ? {} : { targetName: options.targetName }),
    ...(options.target === undefined ? {} : { target: options.target }),
  });
  const selectors = await loadProjectSelectors(project.root, {
    ...(options.targetName === undefined ? {} : { targetName: options.targetName }),
    ...(options.target === undefined ? {} : { target: options.target }),
    ...(options.resolveSelectorDefaults === undefined ? {} : { resolveDefaults: options.resolveSelectorDefaults }),
    render: (source, filePath) => yamlRenderer.render(source, filePath, project.config.name),
  });
  const adapterType = typeof options.target?.type === "string" ? options.target.type : undefined;
  const catalogs = await readCatalogs({
    projectRoot: project.root,
    useV2: projectFlags.use_catalogs_v2 !== false,
    ...(adapterType ? { adapterType } : {}),
    render: (source, filePath) => yamlRenderer.render(source, filePath, project.config.name),
  });
  const nodes: DbtNode[] = [];
  const disabledNodes: DbtNode[] = [];
  const sources: DbtSourceNode[] = [];
  const sourceDefinitions = new Map<string, SourceDefinition>();
  const macroProperties = new Map<string, MacroProperties>();
  const schemaFiles: string[] = [];
  const analysisFiles: string[] = [];
  const seedFiles: string[] = [];
  const testFiles: DiscoveredTestFile[] = [];
  const modelsByPackageAndName = new Map<string, DbtNode>();
  const modelVersionKeysByPackageAndName = new Map<string, Set<string>>();
  const functionsByPackageAndName = new Map<string, DbtNode>();
  const seedsByPackageAndName = new Map<string, DbtNode>();
  const snapshotsByPackageAndName = new Map<string, DbtNode>();

  for (const resourceProject of resourceProjects) {
    const walkProjectFiles = (directory: string, extensions?: Set<string>): Promise<string[]> =>
      walkFiles(directory, extensions, resourceProject.root, ignoreMatchers.get(path.resolve(resourceProject.root))!);
    const checksStartedAt = performance.now();
    const checkFileEntries = await Promise.all(
      resourceProject.config.checkPaths.map(async (resourcePath) => ({
        resourcePath,
        files: await walkProjectFiles(resolveProjectPath(resourceProject, resourcePath)),
      })),
    );
    const checkSqlFiles = [
      ...new Set(checkFileEntries.flatMap(({ files }) => files.filter((filePath) => isResourceFile(filePath, ".sql", allowJinjaExtensions)))),
    ].sort();
    const checkPropertyFiles = [...new Set(checkFileEntries.flatMap(({ files }) => files.filter(isYamlFile)))].sort();
    const checkProperties = new Map<string, CheckProperties>();
    for (const filePath of checkPropertyFiles) {
      const source = await readFile(filePath, "utf8");
      const rendered = yamlRenderer.renderSchema(source, filePath, resourceProject.config.name);
      for (const [name, property] of readCheckProperties(rendered, filePath)) {
        if (checkProperties.has(name))
          throw new DbtError(`Check ${JSON.stringify(name)} has properties in more than one file`, { code: "DUPLICATE_CHECK", filePath });
        checkProperties.set(name, property);
      }
    }
    const discoveredCheckNames = new Set<string>();
    for (const filePath of checkSqlFiles) {
      const checkRoot = checkFileEntries.find(({ files }) => files.includes(filePath))?.resourcePath ?? resourceProject.config.checkPaths[0] ?? "checks";
      const relativePath = stripJinjaFileSuffix(
        path.relative(resolveProjectPath(resourceProject, checkRoot), filePath).split(path.sep).join("/"),
        allowJinjaExtensions,
      );
      const relativeDirectory = path.dirname(relativePath);
      const name = resourceFileBaseName(filePath, allowJinjaExtensions);
      if (discoveredCheckNames.has(name))
        throw new DbtError(`Check ${JSON.stringify(name)} is defined more than once in ${resourceProject.config.name}`, { code: "DUPLICATE_CHECK", filePath });
      discoveredCheckNames.add(name);
      const fqn = [resourceProject.config.name, ...relativeDirectory.split("/").filter((segment) => segment && segment !== "."), name];
      const property = checkProperties.get(name);
      const inherited = findInheritedConfig(resourceProject.config.checkConfig, resourceProject.config.name, fqn);
      const config = mergeConfigs(inherited, property?.config ?? {});
      if (config.severity !== undefined && config.severity !== "warn" && config.severity !== "error") {
        throw new DbtError(`Check ${JSON.stringify(name)} severity must be warn or error`, {
          code: "INVALID_CHECK_CONFIG",
          filePath: property?.filePath ?? filePath,
        });
      }
      const rawCode = await readFile(filePath, "utf8");
      const check: CheckDefinition = {
        name,
        uniqueId: `check.${resourceProject.config.name}.${name}`,
        resourceType: "check",
        packageName: resourceProject.config.name,
        path: relativePath,
        originalFilePath: path.relative(resourceProject.root, filePath).split(path.sep).join("/"),
        rootPath: resourceProject.root,
        fqn,
        description: property?.description
          ? resolveDocReferences(property.description, docs, resourceProject.config.name, project.config.name, property.filePath)
          : "",
        rawCode,
        config: { ...config, severity: config.severity ?? "error" },
        tags: [...new Set([...(config.tags ?? []), ...(property?.tags ?? [])])],
        meta: { ...asMapping(config.meta), ...(property?.meta ?? {}) },
        enabled: config.enabled !== false,
        dependsOn: [],
        checksum: { name: "sha256", checksum: createHash("sha256").update(rawCode).digest("hex") },
      };
      (check.enabled ? checks : disabledChecks).push(check);
    }
    for (const name of checkProperties.keys()) {
      if (!discoveredCheckNames.has(name))
        throw new DbtError(`Check properties for ${JSON.stringify(name)} do not match a SQL file in check-paths`, {
          code: "CHECK_NOT_FOUND",
          filePath: checkProperties.get(name)?.filePath ?? resourceProject.configPath,
        });
    }
    timing.record(
      resourceProject.config.name,
      "check",
      checksStartedAt,
      checkFileEntries.flatMap(({ files }) => files),
    );

    const schemaStartedAt = performance.now();
    const modelFileEntries = await Promise.all(
      resourceProject.config.modelPaths.map(async (resourcePath) => ({
        resourcePath,
        files: await walkProjectFiles(resolveProjectPath(resourceProject, resourcePath)),
      })),
    );
    const analysisFileEntries = await Promise.all(
      resourceProject.config.analysisPaths.map(async (resourcePath) => ({
        resourcePath,
        files: await walkProjectFiles(resolveProjectPath(resourceProject, resourcePath)),
      })),
    );
    const functionFileEntries = await Promise.all(
      resourceProject.config.functionPaths.map(async (resourcePath) => ({
        resourcePath,
        files: await walkProjectFiles(resolveProjectPath(resourceProject, resourcePath)),
      })),
    );
    const macroPropertyFileEntries = await Promise.all(
      resourceProject.config.macroPaths.map(async (resourcePath) => ({
        resourcePath,
        files: await walkProjectFiles(resolveProjectPath(resourceProject, resourcePath)),
      })),
    );
    const packageAnalysisFiles = [
      ...new Set(analysisFileEntries.flatMap(({ files }) => files.filter((filePath) => isResourceFile(filePath, ".sql", allowJinjaExtensions)))),
    ].sort();
    const functionPropertyFiles = [...new Set(functionFileEntries.flatMap(({ files }) => files.filter(isYamlFile)))].sort();
    const macroPropertyFiles = [...new Set(macroPropertyFileEntries.flatMap(({ files }) => files.filter(isYamlFile)))].sort();
    const packageSchemaFiles = [
      ...new Set([
        ...modelFileEntries.flatMap(({ files }) => files.filter(isYamlFile)),
        ...analysisFileEntries.flatMap(({ files }) => files.filter(isYamlFile)),
        ...functionPropertyFiles,
        ...macroPropertyFiles,
      ]),
    ].sort();
    analysisFiles.push(...packageAnalysisFiles);
    schemaFiles.push(...packageSchemaFiles);
    const schemaContents = new Map<string, string>();
    const rawSchemaContents = new Map<string, string>();
    const rawSchemaFiles = await Promise.all(packageSchemaFiles.map(async (filePath) => ({ filePath, source: await readFile(filePath, "utf8") })));
    const schemaInputs = rawSchemaFiles.map(({ filePath, source }) => {
      rawSchemaContents.set(filePath, source);
      schemaContents.set(filePath, yamlRenderer.renderSchema(source, filePath, resourceProject.config.name));
      return { filePath, source: schemaContents.get(filePath) ?? "", rawSource: source };
    });
    const parsedSchemaContents = await yamlParser.parse(schemaInputs);
    for (const filePath of macroPropertyFiles) {
      for (const [name, property] of readMacroProperties(
        schemaContents.get(filePath) ?? "",
        filePath,
        resourceProject.root,
        docs,
        resourceProject.config.name,
        project.config.name,
        parsedSchemaContents.get(filePath),
      )) {
        const uniqueName = `${resourceProject.config.name}.${name}`;
        if (macroProperties.has(uniqueName))
          throw new DbtError(`Macro ${JSON.stringify(name)} has properties in more than one file`, { code: "DUPLICATE_MACRO_PROPERTY", filePath });
        macroProperties.set(uniqueName, property);
      }
    }
    const patchSourcesStartedAt = performance.now();
    const parsed = makeSourceNodes(
      resourceProject,
      project,
      packageSchemaFiles,
      schemaContents,
      rawSchemaContents,
      options.schema ?? "main",
      docs,
      project.config.name,
      parsedSchemaContents,
    );
    timing.recordPatchSources(patchSourcesStartedAt);
    const functionProperties = new Map<string, FunctionProperties>();
    for (const filePath of functionPropertyFiles) {
      for (const [name, property] of readFunctionProperties(
        schemaContents.get(filePath) ?? "",
        filePath,
        docs,
        resourceProject.config.name,
        project.config.name,
        parsedSchemaContents.get(filePath),
      )) {
        if (functionProperties.has(name))
          throw new DbtError(`Function ${JSON.stringify(name)} has properties in more than one file`, { code: "DUPLICATE_FUNCTION", filePath });
        functionProperties.set(name, property);
      }
    }
    timing.record(resourceProject.config.name, "schema", schemaStartedAt, packageSchemaFiles);
    const matchedFunctionProperties = new Set<string>();
    if (resourceProject.root === project.root) unitTests.push(...parsed.unitTests);
    exposures.push(...parsed.exposures);
    disabledExposures.push(...parsed.disabledExposures);
    groups.push(...parsed.groups);
    semanticModels.push(...parsed.semanticModels.filter((semanticModel) => semanticModel.enabled));
    disabledSemanticModels.push(...parsed.semanticModels.filter((semanticModel) => !semanticModel.enabled));
    metrics.push(...parsed.metrics.filter((metric) => metric.enabled));
    disabledMetrics.push(...parsed.metrics.filter((metric) => !metric.enabled));
    const configuredSavedQueries = parsed.savedQueries.map((savedQuery) => {
      const packageConfig = findInheritedConfig(resourceProject.config.savedQueryConfig, resourceProject.config.name, savedQuery.fqn);
      const rootOverrides =
        resourceProject.root === project.root ? {} : findInheritedConfig(project.config.savedQueryConfig, resourceProject.config.name, savedQuery.fqn);
      const config = mergeConfigs(packageConfig, rootOverrides, savedQuery.config);
      if (config.export_as !== undefined && config.export_as !== "table" && config.export_as !== "view") {
        throw new DbtError(`Saved query ${savedQuery.name} config export_as must be table or view`, {
          code: "INVALID_SAVED_QUERY",
          filePath: savedQuery.originalFilePath,
        });
      }
      return {
        ...savedQuery,
        config,
        tags: [...new Set([...savedQuery.tags, ...(config.tags ?? [])])],
        meta: { ...savedQuery.meta, ...asMapping(config.meta) },
        enabled: config.enabled ?? savedQuery.enabled,
      };
    });
    savedQueries.push(...configuredSavedQueries.filter((savedQuery) => savedQuery.enabled));
    disabledSavedQueries.push(...configuredSavedQueries.filter((savedQuery) => !savedQuery.enabled));
    sources.push(...parsed.sourceNodes);
    for (const [key, definition] of parsed.sourceDefinitions) sourceDefinitions.set(key, definition);

    const matchedFunctionFiles = new Set<string>();
    const overloadFiles = new Set<string>();
    const functionsStartedAt = performance.now();
    for (const { resourcePath, files } of functionFileEntries) {
      const functionRoot = resolveProjectPath(resourceProject, resourcePath);
      for (const filePath of files.filter((entry) => isFunctionBodyFile(entry, allowJinjaExtensions))) {
        const relativePath = stripJinjaFileSuffix(path.relative(functionRoot, filePath).split(path.sep).join("/"), allowJinjaExtensions);
        const relativeDirectory = path.dirname(relativePath);
        const extension = resourceFileExtension(filePath, allowJinjaExtensions);
        const language = extension === ".py" ? "python" : extension === ".js" ? "javascript" : "sql";
        const fileName = resourceFileBaseName(filePath, allowJinjaExtensions);
        const property = functionProperties.get(fileName);
        if (!property) {
          continue;
        }
        if (matchedFunctionProperties.has(fileName))
          throw new DbtError(`Function ${JSON.stringify(fileName)} has more than one definition`, { code: "DUPLICATE_FUNCTION", filePath });
        matchedFunctionProperties.add(fileName);
        matchedFunctionFiles.add(filePath);
        const fqn = [resourceProject.config.name, ...relativeDirectory.split("/").filter((segment) => segment && segment !== "."), fileName];
        const packageConfig = findInheritedConfig(resourceProject.config.functionConfig, resourceProject.config.name, fqn);
        const rootOverrides = resourceProject.root === project.root ? {} : findInheritedConfig(project.config.functionConfig, resourceProject.config.name, fqn);
        const config = mergeConfigs(packageConfig, rootOverrides, property.config);
        const rawCode = await readFile(filePath, "utf8");
        const overloads: DbtFunctionOverload[] = [];
        for (const overloadProperty of property.overloads) {
          const normalizedDefinedIn = path.posix.normalize(overloadProperty.definedIn);
          const candidates = files.filter(
            (candidate) =>
              isFunctionBodyFile(candidate, allowJinjaExtensions) &&
              (stripJinjaFileSuffix(path.relative(functionRoot, candidate).split(path.sep).join("/"), allowJinjaExtensions).replace(/\.(sql|py|js)$/i, "") ===
                normalizedDefinedIn ||
                (!normalizedDefinedIn.includes("/") && resourceFileBaseName(candidate, allowJinjaExtensions) === normalizedDefinedIn)),
          );
          if (candidates.length !== 1) {
            throw new DbtError(
              `Function ${property.name} overload ${JSON.stringify(overloadProperty.definedIn)} ${candidates.length === 0 ? "does not match a function body file" : "matches more than one function body file"}`,
              { code: "FUNCTION_OVERLOAD_FILE_NOT_FOUND", filePath: property.filePath },
            );
          }
          const overloadFilePath = candidates[0]!;
          if (overloadFilePath === filePath)
            throw new DbtError(`Function ${property.name} overload ${JSON.stringify(overloadProperty.definedIn)} cannot reuse the root function body`, {
              code: "INVALID_FUNCTION_OVERLOAD",
              filePath: property.filePath,
            });
          if (overloadFiles.has(overloadFilePath))
            throw new DbtError(`Function body ${JSON.stringify(overloadProperty.definedIn)} is referenced by more than one UDF overload`, {
              code: "DUPLICATE_FUNCTION_OVERLOAD_FILE",
              filePath: property.filePath,
            });
          const overloadFileName = resourceFileBaseName(overloadFilePath, allowJinjaExtensions);
          if (functionProperties.has(overloadFileName))
            throw new DbtError(`Function body ${JSON.stringify(overloadProperty.definedIn)} cannot also define a separate function`, {
              code: "DUPLICATE_FUNCTION_OVERLOAD_FILE",
              filePath: property.filePath,
            });
          const overloadExtension = resourceFileExtension(overloadFilePath, allowJinjaExtensions);
          const overloadLanguage = overloadExtension === ".py" ? "python" : overloadExtension === ".js" ? "javascript" : "sql";
          if (overloadLanguage !== language)
            throw new DbtError(`Function ${property.name} overloads must use the same language as the root body`, {
              code: "INVALID_FUNCTION_OVERLOAD",
              filePath: overloadFilePath,
            });
          overloadFiles.add(overloadFilePath);
          const overloadRelativePath = stripJinjaFileSuffix(path.relative(functionRoot, overloadFilePath).split(path.sep).join("/"), allowJinjaExtensions);
          overloads.push({
            definedIn: overloadProperty.definedIn,
            path: overloadRelativePath,
            originalFilePath: path.relative(resourceProject.root, overloadFilePath).split(path.sep).join("/"),
            rawCode: await readFile(overloadFilePath, "utf8"),
            metadata: { ...overloadProperty.metadata, language: overloadLanguage },
          });
        }
        const name = property.name;
        const alias = typeof config.alias === "string" ? config.alias : name;
        const node: DbtNode = {
          name,
          uniqueId: `function.${resourceProject.config.name}.${name}`,
          resourceType: "function",
          packageName: resourceProject.config.name,
          path: relativePath,
          originalFilePath: path.relative(resourceProject.root, filePath).split(path.sep).join("/"),
          rootPath: resourceProject.root,
          fqn,
          database: config.database ?? options.database ?? null,
          schema: typeof config.schema === "string" ? config.schema : (options.schema ?? "main"),
          alias,
          rawCode,
          config: { ...config, materialized: "function" },
          functionMetadata: { ...property.metadata, language },
          ...(overloads.length ? { functionOverloads: overloads } : {}),
          dependsOn: [],
          refs: [],
          sources: [],
          functionRefs: [],
          description: property.description,
          columns: [],
          tags: [...new Set([...(config.tags ?? []), ...normalizeTags(asMapping(config.meta).tags)])],
          checksum: {
            name: "sha256",
            checksum: createHash("sha256")
              .update(
                JSON.stringify([
                  { rawCode, metadata: { ...property.metadata, language } },
                  ...overloads.map((overload) => ({ rawCode: overload.rawCode, metadata: overload.metadata })),
                ]),
              )
              .digest("hex"),
          },
          language,
        };
        const duplicateKey = `${node.packageName}.${node.name}`;
        if (functionsByPackageAndName.has(duplicateKey))
          throw new DbtError(`Function ${JSON.stringify(name)} is defined more than once in ${resourceProject.config.name}`, {
            code: "DUPLICATE_FUNCTION",
            filePath,
          });
        functionsByPackageAndName.set(duplicateKey, node);
        if (node.config.enabled === false) disabledNodes.push(node);
        else nodes.push(node);
      }
    }
    for (const [name, property] of functionProperties) {
      if (!matchedFunctionProperties.has(name))
        throw new DbtError(`Function properties for ${JSON.stringify(name)} do not match a SQL, Python, or JavaScript file in function-paths`, {
          code: "FUNCTION_NOT_FOUND",
          filePath: property.filePath,
        });
    }
    for (const { files } of functionFileEntries) {
      for (const filePath of files.filter((entry) => isFunctionBodyFile(entry, allowJinjaExtensions))) {
        if (matchedFunctionFiles.has(filePath) || overloadFiles.has(filePath)) continue;
        const fileName = resourceFileBaseName(filePath, allowJinjaExtensions);
        if (!functionProperties.has(fileName))
          throw new DbtError(`Function ${JSON.stringify(fileName)} requires a matching functions property or an overload definition`, {
            code: "FUNCTION_PROPERTIES_NOT_FOUND",
            filePath,
          });
      }
    }
    timing.record(
      resourceProject.config.name,
      "function",
      functionsStartedAt,
      functionFileEntries.flatMap(({ files }) => files.filter((entry) => isFunctionBodyFile(entry, allowJinjaExtensions))),
    );

    const allModelFiles = modelFileEntries.flatMap(({ resourcePath, files }) => {
      const modelRoot = resolveProjectPath(resourceProject, resourcePath);
      return files
        .filter((entry) => isResourceFile(entry, ".sql", allowJinjaExtensions) || resourceFileExtension(entry, allowJinjaExtensions) === ".py")
        .map((filePath) => ({
          filePath,
          modelRoot,
          modelPath: stripJinjaFileSuffix(path.relative(modelRoot, filePath).split(path.sep).join("/"), allowJinjaExtensions),
        }));
    });
    const versionDefinitions = new Map<string, { modelName: string; property: ModelProperties; version: ModelVersionProperties }>();
    for (const [modelName, property] of parsed.modelProperties) {
      if (!property.versions) continue;
      for (const version of property.versions) {
        const isLatest = versionMatches(version.version, property.latestVersion);
        const conventionalName =
          isLatest && allModelFiles.some((file) => resourceFileBaseName(file.filePath, allowJinjaExtensions) === modelName)
            ? modelName
            : `${modelName}_v${version.version}`;
        const expectedName = version.definedIn ?? conventionalName;
        const matchingFiles = allModelFiles.filter((file) => {
          const extensionlessPath = file.modelPath.replace(/\.(?:sql|py)$/i, "");
          return extensionlessPath === expectedName || path.posix.basename(extensionlessPath) === expectedName;
        });
        if (matchingFiles.length === 0) {
          throw new DbtError(
            `Model ${modelName} version ${JSON.stringify(version.version)} requires a matching model file named ${JSON.stringify(expectedName)}`,
            { code: "MODEL_VERSION_FILE_NOT_FOUND", filePath: property.filePath },
          );
        }
        if (matchingFiles.length > 1) {
          throw new DbtError(
            `Model ${modelName} version ${JSON.stringify(version.version)} file ${JSON.stringify(expectedName)} is ambiguous across model paths`,
            { code: "MODEL_VERSION_FILE_AMBIGUOUS", filePath: property.filePath },
          );
        }
        const file = matchingFiles[0]!;
        if (versionDefinitions.has(file.filePath)) {
          const prior = versionDefinitions.get(file.filePath)!;
          throw new DbtError(
            `Model file ${file.modelPath} defines both ${prior.modelName} version ${JSON.stringify(prior.version.version)} and ${modelName} version ${JSON.stringify(version.version)}`,
            { code: "MODEL_VERSION_FILE_DUPLICATE", filePath: property.filePath },
          );
        }
        versionDefinitions.set(file.filePath, { modelName, property, version });
      }
    }

    const modelsStartedAt = performance.now();
    for (const { resourcePath, files } of modelFileEntries) {
      const modelRoot = resolveProjectPath(resourceProject, resourcePath);
      for (const filePath of files.filter(
        (entry) => isResourceFile(entry, ".sql", allowJinjaExtensions) || resourceFileExtension(entry, allowJinjaExtensions) === ".py",
      )) {
        const rawCode = await readFile(filePath, "utf8");
        const modelPath = stripJinjaFileSuffix(path.relative(modelRoot, filePath).split(path.sep).join("/"), allowJinjaExtensions);
        const modelLanguage = resourceFileExtension(filePath, allowJinjaExtensions) === ".py" ? "python" : "sql";
        const relativeDirectory = path.dirname(modelPath);
        const fileName = resourceFileBaseName(filePath, allowJinjaExtensions);
        const versionDefinition = versionDefinitions.get(filePath);
        const name = versionDefinition?.modelName ?? fileName;
        const property = versionDefinition?.property ?? parsed.modelProperties.get(name);
        const version = versionDefinition?.version;
        const fqn = [resourceProject.config.name, ...relativeDirectory.split("/").filter((segment) => segment && segment !== "."), name];
        const packageConfig = findInheritedConfig(resourceProject.config.modelConfig, resourceProject.config.name, fqn);
        const rootOverrides = resourceProject.root === project.root ? {} : findInheritedConfig(project.config.modelConfig, resourceProject.config.name, fqn);
        const inherited = mergeConfigs(packageConfig, rootOverrides);
        Object.assign(inherited, mergeConfigs(inherited, property?.config ?? {}));
        if (version) Object.assign(inherited, mergeConfigs(inherited, version.config));
        if (modelLanguage === "python") {
          const pythonConfig = normalizeConfig(parsePythonModelConfig(rawCode));
          Object.assign(inherited, mergeConfigs(inherited, pythonConfig));
          inherited.materialized ??= "table";
          if (inherited.materialized !== "table" && inherited.materialized !== "incremental" && inherited.materialized !== "external") {
            throw new DbtError(`Python model ${name} supports table, incremental, and external materializations`, {
              code: "UNSUPPORTED_PYTHON_MATERIALIZATION",
              filePath,
            });
          }
        }
        inheritSyncConfig(inherited, resourceProject, project);
        validateSchemaOriginForResource(inherited, "model", property?.filePath ?? filePath);
        const modelAdapterType = typeof inherited.adapter === "string" ? inherited.adapter : adapterType;
        Object.assign(inherited, resolveCatalogModelConfig(inherited, catalogs, modelAdapterType, property?.filePath ?? filePath));
        warnOnIncompleteModelFreshnessThresholds({
          resourceName: name,
          freshness: inherited.freshness,
          filePath: property?.filePath ?? filePath,
        });
        validateFreshnessMeasurementMethod({
          resourceName: `model ${name}`,
          freshness: inherited.freshness,
          loadedAtField: inherited.loaded_at_field,
          loadedAtQuery: inherited.loaded_at_query,
          materialized: inherited.materialized ?? "view",
          filePath: property?.filePath ?? filePath,
        });
        if (version) {
          const rawPointer = inherited.latestVersionPointer;
          if (rawPointer !== undefined && (typeof rawPointer !== "object" || rawPointer === null || Array.isArray(rawPointer))) {
            throw new DbtError(`Model ${name} latest_version_pointer must be a mapping`, {
              code: "INVALID_MODEL_VERSION",
              filePath: property?.filePath ?? filePath,
            });
          }
          const pointerConfig = asMapping(rawPointer);
          if (pointerConfig.enabled !== undefined && typeof pointerConfig.enabled !== "boolean") {
            throw new DbtError(`Model ${name} latest_version_pointer.enabled must be a boolean`, {
              code: "INVALID_MODEL_VERSION",
              filePath: property?.filePath ?? filePath,
            });
          }
          if (pointerConfig.alias !== undefined && (typeof pointerConfig.alias !== "string" || pointerConfig.alias.trim().length === 0)) {
            throw new DbtError(`Model ${name} latest_version_pointer.alias must be a non-empty string`, {
              code: "INVALID_MODEL_VERSION",
              filePath: property?.filePath ?? filePath,
            });
          }
          inherited.latestVersionPointer = {
            ...pointerConfig,
            enabled: pointerConfig.enabled ?? latestVersionPointerEnabledByDefault ?? true,
            ...(typeof pointerConfig.alias === "string" ? { alias: pointerConfig.alias.trim() } : {}),
          };
        }
        const unrenderedPackageConfig = findInheritedUnrenderedConfig(unrenderedProjectConfigRoot(resourceProject, "model"), resourceProject.config.name, fqn);
        const unrenderedRootOverrides =
          resourceProject.root === project.root
            ? {}
            : findInheritedUnrenderedConfig(unrenderedProjectConfigRoot(project, "model"), resourceProject.config.name, fqn);
        const unrenderedConfig = {
          ...inherited,
          ...mergeUnrenderedConfigs(
            unrenderedPackageConfig,
            unrenderedRootOverrides,
            property?.unrenderedConfig ?? property?.config ?? {},
            version?.unrenderedConfig ?? version?.config ?? {},
          ),
        };
        const schema = inherited.schema ?? options.schema ?? "main";
        const alias = inherited.alias ?? (version ? `${name}_v${version.version}` : name);
        const modelId = `model.${resourceProject.config.name}.${name}`;
        const uniqueId = version ? `${modelId}.v${version.version}` : modelId;
        const checksum = createHash("sha256").update(rawCode).digest("hex");
        const isLegacyMetricFlowTimeSpine =
          resourceProject.root === project.root && name === "metricflow_time_spine" && version === undefined && property?.timeSpine === undefined;
        const timeSpine = property?.timeSpine ?? (isLegacyMetricFlowTimeSpine ? { standardGranularityColumn: "date_day", customGranularities: [] } : undefined);
        const modelColumns = version ? versionedColumns(property?.columns ?? [], version) : (property?.columns ?? []);
        const columns = isLegacyMetricFlowTimeSpine ? legacyMetricFlowTimeSpineColumns(modelColumns) : modelColumns;
        if (inherited.materialized !== "ephemeral") {
          validateLocalSchemaForResource("model", name, inherited, columns, property?.filePath ?? filePath);
        }
        if (timeSpine) {
          const requiredSpineColumns = [timeSpine.standardGranularityColumn, ...timeSpine.customGranularities.map((entry) => entry.columnName)];
          const missingSpineColumn = requiredSpineColumns.find((columnName) => !columns.some((column) => column.name === columnName));
          if (missingSpineColumn)
            throw new DbtError(
              `Time spine configuration on model ${name} references column ${JSON.stringify(missingSpineColumn)} that is absent from version ${JSON.stringify(version?.version)}`,
              { code: "INVALID_TIME_SPINE", filePath: property?.filePath ?? filePath },
            );
        }
        const deprecationDate = version?.deprecationDate ?? property?.deprecationDate;
        const constraints = version?.constraints ?? property?.constraints;
        const node: DbtNode = {
          name,
          uniqueId,
          resourceType: "model",
          packageName: resourceProject.config.name,
          path: modelPath,
          originalFilePath: path.relative(resourceProject.root, filePath).split(path.sep).join("/"),
          rootPath: resourceProject.root,
          fqn,
          database: inherited.database ?? options.database ?? null,
          schema,
          alias,
          rawCode,
          config: inherited,
          unrenderedConfig,
          unrenderedTests: mergeUnrenderedTestDefinitions(property?.unrenderedTests, version?.unrenderedTests),
          ...(version ? { version: version.version } : {}),
          ...(property?.latestVersion === undefined ? {} : { latestVersion: property.latestVersion }),
          ...(version && property?.versionOrder ? { versionOrder: property.versionOrder } : {}),
          ...(deprecationDate === undefined ? {} : { deprecationDate }),
          ...(timeSpine ? { timeSpine } : {}),
          dependsOn: [],
          refs: [],
          sources: [],
          ...(property?.tests || version?.tests ? { tests: [...(property?.tests ?? []), ...(version?.tests ?? [])] } : {}),
          description: version?.description || property?.description || "",
          columns,
          ...(constraints ? { constraints } : {}),
          tags: [...new Set([...(inherited.tags ?? []), ...(property?.tags ?? []), ...(version?.tags ?? [])])],
          checksum: { name: "sha256", checksum },
          language: modelLanguage,
        };
        const semanticModel =
          property && (!property.versions || versionMatches(node.version, node.latestVersion)) ? embeddedSemanticModel(node, property) : undefined;
        if (semanticModel) {
          (semanticModel.enabled ? semanticModels : disabledSemanticModels).push(semanticModel);
          for (const metricDefinition of property?.metrics ?? []) {
            const metric = embeddedMetric(node, property!, semanticModel, metricDefinition);
            (metric.enabled ? metrics : disabledMetrics).push(metric);
          }
        }
        const duplicateKey = `${node.packageName}.${node.name}`;
        const versionKey = version ? String(version.version) : "<unversioned>";
        const existingVersions = modelVersionKeysByPackageAndName.get(duplicateKey) ?? new Set<string>();
        if (existingVersions.has(versionKey) || (existingVersions.size > 0 && (versionKey === "<unversioned>" || existingVersions.has("<unversioned>")))) {
          const prior = modelsByPackageAndName.get(duplicateKey);
          throw new DbtError(
            `Model ${JSON.stringify(name)} is defined by both ${prior?.originalFilePath ?? "another model file"} and ${node.originalFilePath}`,
            { code: "DUPLICATE_MODEL" },
          );
        }
        existingVersions.add(versionKey);
        modelVersionKeysByPackageAndName.set(duplicateKey, existingVersions);
        if (node.config.enabled === false) {
          disabledNodes.push(node);
          continue;
        }
        const prior = modelsByPackageAndName.get(duplicateKey);
        if (!prior || (version && versionMatches(version.version, property?.latestVersion))) modelsByPackageAndName.set(duplicateKey, node);
        nodes.push(node);
      }
    }

    timing.record(
      resourceProject.config.name,
      "model",
      modelsStartedAt,
      allModelFiles.map(({ filePath }) => filePath),
    );
    const analysesStartedAt = performance.now();
    for (const { resourcePath, files } of analysisFileEntries) {
      const analysisRoot = resolveProjectPath(resourceProject, resourcePath);
      for (const filePath of files.filter((entry) => isResourceFile(entry, ".sql", allowJinjaExtensions))) {
        const rawCode = await readFile(filePath, "utf8");
        const analysisPath = stripJinjaFileSuffix(path.relative(analysisRoot, filePath).split(path.sep).join("/"), allowJinjaExtensions);
        const relativeDirectory = path.dirname(analysisPath);
        const name = resourceFileBaseName(filePath, allowJinjaExtensions);
        const legacyAnalysisRoot = requireCorrectedAnalysisFqns
          ? []
          : path
              .relative(resourceProject.root, analysisRoot)
              .split(path.sep)
              .filter((segment) => segment && segment !== ".");
        const fqn = [resourceProject.config.name, ...legacyAnalysisRoot, ...relativeDirectory.split("/").filter((segment) => segment && segment !== "."), name];
        const packageConfig =
          resourceProject.root === project.root && !requireCorrectedAnalysisFqns
            ? {}
            : findInheritedConfig(resourceProject.config.analysisConfig, resourceProject.config.name, fqn);
        const rootOverrides =
          resourceProject.root === project.root || !requireCorrectedAnalysisFqns
            ? {}
            : findInheritedConfig(project.config.analysisConfig, resourceProject.config.name, fqn);
        const inherited = mergeConfigs(packageConfig, rootOverrides);
        const property = parsed.analysisProperties.get(name);
        Object.assign(inherited, mergeConfigs(inherited, property?.config ?? {}));
        const schema = typeof inherited.schema === "string" ? inherited.schema : (options.schema ?? "main");
        const alias = typeof inherited.alias === "string" ? inherited.alias : name;
        const uniqueId = `analysis.${resourceProject.config.name}.${name}`;
        const node: DbtNode = {
          name,
          uniqueId,
          resourceType: "analysis",
          packageName: resourceProject.config.name,
          path: analysisPath,
          originalFilePath: path.relative(resourceProject.root, filePath).split(path.sep).join("/"),
          rootPath: resourceProject.root,
          fqn,
          database: typeof inherited.database === "string" ? inherited.database : (options.database ?? null),
          schema,
          alias,
          rawCode,
          config: inherited,
          dependsOn: [],
          refs: [],
          sources: [],
          description: property?.description ?? "",
          columns: property?.columns ?? [],
          tags: [...new Set([...(inherited.tags ?? []), ...(property?.tags ?? [])])],
          checksum: { name: "sha256", checksum: createHash("sha256").update(rawCode).digest("hex") },
          language: "sql",
        };
        if (node.config.enabled === false) {
          disabledNodes.push(node);
          continue;
        }
        nodes.push(node);
      }
    }

    timing.record(resourceProject.config.name, "analysis", analysesStartedAt, packageAnalysisFiles);
    const seedsStartedAt = performance.now();
    const seedFileEntries = await Promise.all(
      resourceProject.config.seedPaths.map(async (resourcePath) => ({
        resourcePath,
        files: await walkProjectFiles(resolveProjectPath(resourceProject, resourcePath), new Set([".csv"])),
      })),
    );
    for (const { resourcePath, files } of seedFileEntries) {
      const seedRoot = resolveProjectPath(resourceProject, resourcePath);
      for (const filePath of files) {
        const rawCode = await readFile(filePath, "utf8");
        const seedPath = path.relative(seedRoot, filePath).split(path.sep).join("/");
        const relativeDirectory = path.dirname(seedPath);
        const name = path.basename(filePath, path.extname(filePath));
        const fqn = [resourceProject.config.name, ...relativeDirectory.split("/").filter((segment) => segment && segment !== "."), name];
        const packageConfig = findInheritedConfig(resourceProject.config.seedConfig, resourceProject.config.name, fqn);
        const rootOverrides = resourceProject.root === project.root ? {} : findInheritedConfig(project.config.seedConfig, resourceProject.config.name, fqn);
        const inherited = mergeConfigs(packageConfig, rootOverrides);
        const property = parsed.seedProperties.get(name);
        Object.assign(inherited, mergeConfigs(inherited, property?.config ?? {}));
        const unrenderedPackageConfig = findInheritedUnrenderedConfig(unrenderedProjectConfigRoot(resourceProject, "seed"), resourceProject.config.name, fqn);
        const unrenderedRootOverrides =
          resourceProject.root === project.root
            ? {}
            : findInheritedUnrenderedConfig(unrenderedProjectConfigRoot(project, "seed"), resourceProject.config.name, fqn);
        const unrenderedConfig = {
          ...inherited,
          ...mergeUnrenderedConfigs(unrenderedPackageConfig, unrenderedRootOverrides, property?.unrenderedConfig ?? property?.config ?? {}),
        };
        const schema = inherited.schema ?? options.schema ?? "main";
        const alias = inherited.alias ?? name;
        const uniqueId = `seed.${resourceProject.config.name}.${name}`;
        const node: DbtNode = {
          name,
          uniqueId,
          resourceType: "seed",
          packageName: resourceProject.config.name,
          path: seedPath,
          originalFilePath: path.relative(resourceProject.root, filePath).split(path.sep).join("/"),
          rootPath: resourceProject.root,
          fqn,
          database: inherited.database ?? options.database ?? null,
          schema,
          alias,
          rawCode,
          config: { ...inherited, materialized: "seed" },
          unrenderedConfig,
          ...(property?.unrenderedTests ? { unrenderedTests: property.unrenderedTests } : {}),
          dependsOn: [],
          refs: [],
          sources: [],
          description: property?.description ?? "",
          columns: property?.columns ?? [],
          ...(property?.tests ? { tests: property.tests } : {}),
          tags: [...new Set([...(inherited.tags ?? []), ...(property?.tags ?? [])])],
          checksum: { name: "sha256", checksum: createHash("sha256").update(rawCode).digest("hex") },
          language: "csv",
        };
        if (node.config.enabled === false) {
          disabledNodes.push(node);
          continue;
        }
        const duplicateKey = `${node.packageName}.${node.name}`;
        const prior = seedsByPackageAndName.get(duplicateKey);
        if (prior)
          throw new DbtError(`Seed ${JSON.stringify(name)} is defined by both ${prior.originalFilePath} and ${node.originalFilePath}`, {
            code: "DUPLICATE_SEED",
          });
        seedsByPackageAndName.set(duplicateKey, node);
        nodes.push(node);
        seedFiles.push(filePath);
      }
    }

    timing.record(
      resourceProject.config.name,
      "seed",
      seedsStartedAt,
      seedFileEntries.flatMap(({ files }) => files),
    );
    const snapshotsStartedAt = performance.now();
    const snapshotFileEntries = await Promise.all(
      resourceProject.config.snapshotPaths.map(async (resourcePath) => ({
        resourcePath,
        files: await walkProjectFiles(resolveProjectPath(resourceProject, resourcePath), resourceFileExtensions(".sql", allowJinjaExtensions)),
      })),
    );
    const snapshotBlock = /\{%[-+]?\s*snapshot\s+([A-Za-z_][A-Za-z0-9_]*)\s*[-+]?%\}([\s\S]*?)\{%[-+]?\s*endsnapshot\s*[-+]?%\}/g;
    for (const { resourcePath, files } of snapshotFileEntries) {
      const snapshotRoot = resolveProjectPath(resourceProject, resourcePath);
      for (const filePath of files) {
        const fileContents = await readFile(filePath, "utf8");
        const relativePath = stripJinjaFileSuffix(path.relative(snapshotRoot, filePath).split(path.sep).join("/"), allowJinjaExtensions);
        const relativeDirectory = path.dirname(relativePath);
        for (const match of fileContents.matchAll(snapshotBlock)) {
          const name = match[1] ?? "";
          const rawCode = (match[2] ?? "").trim();
          if (!name || !rawCode) continue;
          const fqn = [resourceProject.config.name, ...relativeDirectory.split("/").filter((segment) => segment && segment !== "."), name];
          const packageConfig = findInheritedConfig(resourceProject.config.snapshotConfig, resourceProject.config.name, fqn);
          const rootOverrides =
            resourceProject.root === project.root ? {} : findInheritedConfig(project.config.snapshotConfig, resourceProject.config.name, fqn);
          const inherited = mergeConfigs(packageConfig, rootOverrides);
          const property = parsed.snapshotProperties.get(name);
          Object.assign(inherited, mergeConfigs(inherited, property?.config ?? {}));
          inheritSyncConfig(inherited, resourceProject, project);
          validateSchemaOriginForResource(inherited, "snapshot", filePath);
          validateLocalSchemaForResource("snapshot", name, inherited, property?.columns ?? [], filePath);
          const unrenderedPackageConfig = findInheritedUnrenderedConfig(
            unrenderedProjectConfigRoot(resourceProject, "snapshot"),
            resourceProject.config.name,
            fqn,
          );
          const unrenderedRootOverrides =
            resourceProject.root === project.root
              ? {}
              : findInheritedUnrenderedConfig(unrenderedProjectConfigRoot(project, "snapshot"), resourceProject.config.name, fqn);
          const unrenderedConfig = {
            ...inherited,
            ...mergeUnrenderedConfigs(unrenderedPackageConfig, unrenderedRootOverrides, property?.unrenderedConfig ?? property?.config ?? {}),
          };
          const schema = inherited.target_schema ?? inherited.targetSchema ?? inherited.schema ?? options.schema ?? "main";
          const database = inherited.target_database ?? inherited.targetDatabase ?? inherited.database ?? options.database ?? null;
          const alias = inherited.alias ?? name;
          const node: DbtNode = {
            name,
            uniqueId: `snapshot.${resourceProject.config.name}.${name}`,
            resourceType: "snapshot",
            packageName: resourceProject.config.name,
            path: relativePath,
            originalFilePath: path.relative(resourceProject.root, filePath).split(path.sep).join("/"),
            rootPath: resourceProject.root,
            fqn,
            database: typeof database === "string" ? database : null,
            schema: typeof schema === "string" ? schema : (options.schema ?? "main"),
            alias: typeof alias === "string" ? alias : name,
            rawCode,
            config: { ...inherited, materialized: "snapshot" },
            unrenderedConfig,
            ...(property?.unrenderedTests ? { unrenderedTests: property.unrenderedTests } : {}),
            dependsOn: [],
            refs: [],
            sources: [],
            description: property?.description ?? "",
            columns: property?.columns ?? [],
            ...(property?.tests ? { tests: property.tests } : {}),
            tags: [...new Set([...(inherited.tags ?? []), ...(property?.tags ?? [])])],
            checksum: { name: "sha256", checksum: createHash("sha256").update(rawCode).digest("hex") },
            language: "sql",
          };
          if (node.config.enabled === false) {
            disabledNodes.push(node);
            continue;
          }
          const duplicateKey = `${node.packageName}.${node.name}`;
          const prior = snapshotsByPackageAndName.get(duplicateKey);
          if (prior)
            throw new DbtError(`Snapshot ${JSON.stringify(name)} is defined by both ${prior.originalFilePath} and ${node.originalFilePath}`, {
              code: "DUPLICATE_SNAPSHOT",
            });
          snapshotsByPackageAndName.set(duplicateKey, node);
          nodes.push(node);
        }
      }
    }

    timing.record(
      resourceProject.config.name,
      "snapshot",
      snapshotsStartedAt,
      snapshotFileEntries.flatMap(({ files }) => files),
    );
    const testsStartedAt = performance.now();
    const packageTestEntries = await Promise.all(
      resourceProject.config.testPaths.map(async (resourcePath) => ({
        resourcePath,
        files: await walkProjectFiles(resolveProjectPath(resourceProject, resourcePath), resourceFileExtensions(".sql", allowJinjaExtensions)),
      })),
    );
    for (const { resourcePath, files } of packageTestEntries) {
      const testRoot = resolveProjectPath(resourceProject, resourcePath);
      for (const absolutePath of files)
        testFiles.push({
          name: resourceFileBaseName(absolutePath, allowJinjaExtensions),
          absolutePath,
          relativePath: stripJinjaFileSuffix(path.relative(testRoot, absolutePath).split(path.sep).join("/"), allowJinjaExtensions),
          projectRoot: resourceProject.root,
          packageName: resourceProject.config.name,
          rawCode: await readFile(absolutePath, "utf8"),
        });
    }
    timing.record(
      resourceProject.config.name,
      "test",
      testsStartedAt,
      packageTestEntries.flatMap(({ files }) => files),
    );
  }

  const unitTestIds = new Set<string>();
  for (const unitTest of unitTests) {
    if (unitTestIds.has(unitTest.uniqueId))
      throw new DbtError(`Unit test ${JSON.stringify(unitTest.name)} is defined more than once`, {
        code: "DUPLICATE_UNIT_TEST",
        filePath: unitTest.originalFilePath,
      });
    unitTestIds.add(unitTest.uniqueId);
  }
  const expandedUnitTests: UnitTestDefinition[] = [];
  const expandedUnitTestIds = new Set(unitTestIds);
  for (const unitTest of unitTests) {
    const models = nodes.filter((node) => node.resourceType === "model" && node.packageName === project.config.name && node.name === unitTest.modelName);
    if (models.length === 0)
      throw new DbtError(`Unit test ${unitTest.name} references unknown model ${unitTest.modelName}`, {
        code: "UNIT_TEST_MODEL_NOT_FOUND",
        filePath: unitTest.originalFilePath,
      });
    const versionFilters = unitTest.versions;
    const hasVersionFilters = versionFilters?.include !== undefined || versionFilters?.exclude !== undefined;
    const versionedModels = models.filter((model) => model.version !== undefined);
    if (versionedModels.length === 0 && hasVersionFilters) {
      throw new DbtError(`Unit test ${unitTest.name} specifies versions, but model ${unitTest.modelName} is not versioned`, {
        code: "INVALID_UNIT_TEST",
        filePath: unitTest.originalFilePath,
      });
    }
    const candidates = versionedModels.length > 0 ? versionedModels : models;
    const selectedModels = candidates.filter((model) => {
      if (model.version === undefined) return true;
      if (versionFilters?.include !== undefined && !versionFilters.include.some((version) => versionMatches(version, model.version))) return false;
      return !versionFilters?.exclude?.some((version) => versionMatches(version, model.version));
    });
    if (selectedModels.length === 0) {
      throw new DbtError(`Unit test ${unitTest.name} versions do not match an enabled version of model ${unitTest.modelName}`, {
        code: "INVALID_UNIT_TEST",
        filePath: unitTest.originalFilePath,
      });
    }
    for (const model of selectedModels) {
      const versionSuffix = model.version === undefined ? "" : `.v${model.version}`;
      const uniqueId = `${unitTest.uniqueId}${versionSuffix}`;
      if (versionSuffix && expandedUnitTestIds.has(uniqueId)) {
        throw new DbtError(`Unit test ${unitTest.name} generates a duplicate versioned id ${JSON.stringify(uniqueId)}`, {
          code: "DUPLICATE_UNIT_TEST",
          filePath: unitTest.originalFilePath,
        });
      }
      expandedUnitTestIds.add(uniqueId);
      expandedUnitTests.push({
        ...unitTest,
        uniqueId,
        modelUniqueId: model.uniqueId,
        ...(model.version === undefined ? {} : { version: model.version }),
        dependsOn: [model.uniqueId],
      });
    }
  }
  unitTests.splice(0, unitTests.length, ...expandedUnitTests);

  const rootModelNodes = [...nodes, ...disabledNodes].filter((node) => node.resourceType === "model" && node.rootPath === project.root);
  const osiResources = await discoverOsiResources(project, rootModelNodes);
  semanticModels.push(...osiResources.semanticModels);
  metrics.push(...osiResources.metrics);
  const allModelNodes = [...nodes, ...disabledNodes].filter((node) => node.resourceType === "model");
  const allSemanticModels = [...semanticModels, ...disabledSemanticModels];
  const semanticModelIds = new Set<string>();
  const resolveSemanticModelNode = (semanticModel: SemanticModelDefinition): DbtNode => {
    const candidates = allModelNodes.filter((node) => node.name === semanticModel.modelName && node.packageName === semanticModel.modelPackageName);
    const selected =
      semanticModel.modelVersion === undefined
        ? candidates.filter((node) => node.version === undefined).length > 0
          ? candidates.filter((node) => node.version === undefined)
          : candidates.filter((node) => node.version !== undefined && versionMatches(node.version, node.latestVersion))
        : candidates.filter((node) => node.version !== undefined && versionMatches(node.version, semanticModel.modelVersion));
    if (selected.length === 0)
      throw new DbtError(`Semantic model ${semanticModel.name} references unknown model ${semanticModel.modelPackageName}.${semanticModel.modelName}`, {
        code: "SEMANTIC_MODEL_MODEL_NOT_FOUND",
        filePath: semanticModel.originalFilePath,
      });
    if (selected.length > 1)
      throw new DbtError(`Semantic model ${semanticModel.name} references an ambiguous model ${semanticModel.modelPackageName}.${semanticModel.modelName}`, {
        code: "SEMANTIC_MODEL_MODEL_AMBIGUOUS",
        filePath: semanticModel.originalFilePath,
      });
    return selected[0]!;
  };
  for (const semanticModel of allSemanticModels) {
    if (semanticModelIds.has(semanticModel.uniqueId))
      throw new DbtError(`Semantic model ${JSON.stringify(semanticModel.name)} is defined more than once`, {
        code: "DUPLICATE_SEMANTIC_MODEL",
        filePath: semanticModel.originalFilePath,
      });
    semanticModelIds.add(semanticModel.uniqueId);
    const model = resolveSemanticModelNode(semanticModel);
    semanticModel.modelUniqueId = model.uniqueId;
    semanticModel.dependsOn = [model.uniqueId];
    if (model.config.enabled === false) semanticModel.enabled = false;
  }
  semanticModels.length = 0;
  disabledSemanticModels.length = 0;
  for (const semanticModel of allSemanticModels) (semanticModel.enabled ? semanticModels : disabledSemanticModels).push(semanticModel);

  const allMetrics = [...metrics, ...disabledMetrics];
  const metricById = new Map<string, MetricDefinition>();
  for (const metric of allMetrics) {
    if (metricById.has(metric.uniqueId))
      throw new DbtError(`Metric ${JSON.stringify(metric.name)} is defined more than once`, { code: "DUPLICATE_METRIC", filePath: metric.originalFilePath });
    metricById.set(metric.uniqueId, metric);
  }
  const semanticModelForMeasure = (measureName: string, metric: MetricDefinition): SemanticModelDefinition => {
    const candidates = allSemanticModels.filter((semanticModel) => semanticModel.measures.some((measure) => string(measure.name) === measureName));
    const samePackage = candidates.filter((semanticModel) => semanticModel.packageName === metric.packageName);
    const selected = samePackage.length > 0 ? samePackage : candidates;
    if (selected.length === 0)
      throw new DbtError(`Metric ${metric.name} references unknown measure ${measureName}`, {
        code: "METRIC_MEASURE_NOT_FOUND",
        filePath: metric.originalFilePath,
      });
    if (selected.length > 1)
      throw new DbtError(`Metric ${metric.name} measure ${measureName} is ambiguous across semantic models`, {
        code: "METRIC_MEASURE_AMBIGUOUS",
        filePath: metric.originalFilePath,
      });
    return selected[0]!;
  };
  for (const metric of allMetrics) {
    if (metric.type === "derived") {
      const inferredDependencies = inferredDerivedMetricDependencyNames(metric.definition, allMetrics);
      const dependencyKeys = new Set(metric.dependencyNames.map((dependency) => `${dependency.kind}:${dependency.name}`));
      metric.dependencyNames.push(...inferredDependencies.filter((dependency) => !dependencyKeys.has(`${dependency.kind}:${dependency.name}`)));
    }
    const dependencies: string[] = [];
    if (metric.semanticModelName) {
      const candidates = allSemanticModels.filter(
        (semanticModel) =>
          semanticModel.name === metric.semanticModelName && semanticModel.packageName === (metric.semanticModelPackageName ?? metric.packageName),
      );
      if (candidates.length !== 1)
        throw new DbtError(`Metric ${metric.name} references ${candidates.length === 0 ? "unknown" : "ambiguous"} semantic model ${metric.semanticModelName}`, {
          code: candidates.length === 0 ? "METRIC_SEMANTIC_MODEL_NOT_FOUND" : "METRIC_SEMANTIC_MODEL_AMBIGUOUS",
          filePath: metric.originalFilePath,
        });
      dependencies.push(candidates[0]!.uniqueId);
      if (!candidates[0]!.enabled) metric.enabled = false;
    }
    for (const dependency of metric.dependencyNames) {
      if (dependency.kind === "measure") {
        const semanticModel = semanticModelForMeasure(dependency.name, metric);
        dependencies.push(semanticModel.uniqueId);
        if (!semanticModel.enabled) metric.enabled = false;
      } else {
        const separator = dependency.name.indexOf(".");
        const requestedPackage = separator > 0 ? dependency.name.slice(0, separator) : undefined;
        const requestedName = requestedPackage ? dependency.name.slice(separator + 1) : dependency.name;
        const candidates = allMetrics.filter(
          (candidate) => candidate.name === requestedName && (requestedPackage === undefined || candidate.packageName === requestedPackage),
        );
        const samePackage = requestedPackage === undefined ? candidates.filter((candidate) => candidate.packageName === metric.packageName) : [];
        const selected = samePackage.length > 0 ? samePackage : candidates;
        if (selected.length === 0)
          throw new DbtError(`Metric ${metric.name} references unknown metric ${dependency.name}`, {
            code: "METRIC_DEPENDENCY_NOT_FOUND",
            filePath: metric.originalFilePath,
          });
        if (selected.length > 1)
          throw new DbtError(`Metric ${metric.name} dependency ${dependency.name} is ambiguous across packages`, {
            code: "METRIC_DEPENDENCY_AMBIGUOUS",
            filePath: metric.originalFilePath,
          });
        dependencies.push(selected[0]!.uniqueId);
      }
    }
    metric.dependsOn = [...new Set(dependencies)];
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const metric of allMetrics) {
      if (
        metric.enabled &&
        metric.dependsOn.some(
          (dependencyId) =>
            metricById.get(dependencyId)?.enabled === false ||
            allSemanticModels.find((semanticModel) => semanticModel.uniqueId === dependencyId)?.enabled === false,
        )
      ) {
        metric.enabled = false;
        changed = true;
      }
    }
  }
  metrics.length = 0;
  disabledMetrics.length = 0;
  for (const metric of allMetrics) (metric.enabled ? metrics : disabledMetrics).push(metric);

  const allSavedQueries = [...savedQueries, ...disabledSavedQueries];
  const savedQueryIds = new Set<string>();
  for (const savedQuery of allSavedQueries) {
    if (savedQueryIds.has(savedQuery.uniqueId))
      throw new DbtError(`Saved query ${JSON.stringify(savedQuery.name)} is defined more than once`, {
        code: "DUPLICATE_SAVED_QUERY",
        filePath: savedQuery.originalFilePath,
      });
    savedQueryIds.add(savedQuery.uniqueId);
    const dependencies = savedQuery.metricNames.map((metricReference) => {
      const separator = metricReference.indexOf(".");
      const requestedPackage = separator > 0 ? metricReference.slice(0, separator) : undefined;
      const name = requestedPackage ? metricReference.slice(separator + 1) : metricReference;
      const candidates = allMetrics.filter((metric) => metric.name === name && (!requestedPackage || metric.packageName === requestedPackage));
      const samePackage = candidates.filter((metric) => metric.packageName === savedQuery.packageName);
      const selected = samePackage.length > 0 ? samePackage : candidates;
      if (selected.length === 0) {
        const disabled = disabledMetrics.some((metric) => metric.name === name && (!requestedPackage || metric.packageName === requestedPackage));
        throw new DbtError(`Saved query ${savedQuery.name} references ${disabled ? "disabled" : "unknown"} metric ${metricReference}`, {
          code: disabled ? "SAVED_QUERY_METRIC_DISABLED" : "SAVED_QUERY_METRIC_NOT_FOUND",
          filePath: savedQuery.originalFilePath,
        });
      }
      if (selected.length > 1)
        throw new DbtError(`Saved query ${savedQuery.name} metric ${metricReference} is ambiguous across packages`, {
          code: "SAVED_QUERY_METRIC_AMBIGUOUS",
          filePath: savedQuery.originalFilePath,
        });
      const metric = selected[0]!;
      if (!metric.enabled) savedQuery.enabled = false;
      return metric.uniqueId;
    });
    savedQuery.dependsOn = [...new Set(dependencies)];
  }
  savedQueries.length = 0;
  disabledSavedQueries.length = 0;
  for (const savedQuery of allSavedQueries) (savedQuery.enabled ? savedQueries : disabledSavedQueries).push(savedQuery);

  const exposureIds = new Set<string>();
  for (const exposure of [...exposures, ...disabledExposures]) {
    if (exposureIds.has(exposure.uniqueId))
      throw new DbtError(`Exposure ${JSON.stringify(exposure.name)} is defined more than once`, {
        code: "DUPLICATE_EXPOSURE",
        filePath: exposure.originalFilePath,
      });
    exposureIds.add(exposure.uniqueId);
  }
  const refableNodes = nodes.filter((node) => ["model", "seed", "snapshot", "analysis"].includes(node.resourceType));
  const resolveRef = (exposure: ExposureDefinition, ref: ExposureDefinition["refs"][number]): DbtNode => {
    const candidates = refableNodes.filter((node) => node.name === ref.name);
    const packageSelected = selectRefCandidates(candidates, project, exposure.packageName, ref.packageName || undefined);
    if (!ref.packageName && new Set(packageSelected.map((node) => node.packageName)).size > 1) {
      throw new DbtError(`Exposure ${exposure.name} reference ${ref.name} is ambiguous; specify its package`, {
        code: "EXPOSURE_REF_AMBIGUOUS",
        filePath: exposure.originalFilePath,
      });
    }
    const selected =
      ref.version !== undefined
        ? packageSelected.filter((node) => node.resourceType === "model" && node.version !== undefined && versionMatches(node.version, ref.version))
        : packageSelected.filter((node) => node.version === undefined).length > 0
          ? packageSelected.filter((node) => node.version === undefined)
          : packageSelected.filter((node) => node.resourceType === "model" && versionMatches(node.version, node.latestVersion));
    if (selected.length === 1) return selected[0]!;
    if (selected.length === 0)
      throw new DbtError(
        `Exposure ${exposure.name} references unknown${ref.version === undefined ? "" : ` version ${JSON.stringify(ref.version)} of`} resource ${ref.packageName ? `${ref.packageName}.` : ""}${ref.name}`,
        { code: "EXPOSURE_REF_NOT_FOUND", filePath: exposure.originalFilePath },
      );
    throw new DbtError(`Exposure ${exposure.name} reference ${ref.name} is ambiguous; specify its package`, {
      code: "EXPOSURE_REF_AMBIGUOUS",
      filePath: exposure.originalFilePath,
    });
  };
  const resolveSource = (exposure: ExposureDefinition, sourceReference: [string, string]): DbtSourceNode => {
    const [sourceName, tableName] = sourceReference;
    const candidates = sources.filter((source) => source.sourceName === sourceName && source.name === tableName);
    const samePackage = candidates.filter((source) => source.packageName === exposure.packageName);
    const selected = samePackage.length > 0 ? samePackage : candidates;
    if (selected.length === 1) return selected[0]!;
    if (selected.length === 0)
      throw new DbtError(`Exposure ${exposure.name} references unknown source ${sourceName}.${tableName}`, {
        code: "EXPOSURE_SOURCE_NOT_FOUND",
        filePath: exposure.originalFilePath,
      });
    throw new DbtError(`Exposure ${exposure.name} source ${sourceName}.${tableName} is ambiguous across packages`, {
      code: "EXPOSURE_SOURCE_AMBIGUOUS",
      filePath: exposure.originalFilePath,
    });
  };
  const resolveMetric = (exposure: ExposureDefinition, reference: [string, string?]): MetricDefinition => {
    const [name, requestedPackage] = reference;
    const candidates = metrics.filter((metric) => metric.name === name && (!requestedPackage || metric.packageName === requestedPackage));
    const samePackage = candidates.filter((metric) => metric.packageName === exposure.packageName);
    const selected = samePackage.length > 0 ? samePackage : candidates;
    if (selected.length === 1) return selected[0]!;
    if (selected.length === 0) {
      const disabled = disabledMetrics.some((metric) => metric.name === name && (!requestedPackage || metric.packageName === requestedPackage));
      throw new DbtError(`Exposure ${exposure.name} references ${disabled ? "disabled" : "unknown"} metric ${name}`, {
        code: disabled ? "EXPOSURE_METRIC_DISABLED" : "EXPOSURE_METRIC_NOT_FOUND",
        filePath: exposure.originalFilePath,
      });
    }
    throw new DbtError(`Exposure ${exposure.name} metric ${name} is ambiguous across packages`, {
      code: "EXPOSURE_METRIC_AMBIGUOUS",
      filePath: exposure.originalFilePath,
    });
  };
  for (const exposure of exposures) {
    exposure.dependsOn = [
      ...new Set([
        ...exposure.refs.map((ref) => resolveRef(exposure, ref).uniqueId),
        ...exposure.sources.map((source) => resolveSource(exposure, source).uniqueId),
        ...exposure.metrics.map((metric) => resolveMetric(exposure, metric).uniqueId),
      ]),
    ];
  }

  const genericTests = [
    ...macroFiles.flatMap(genericTestsInFile),
    ...testFiles.flatMap((test) =>
      genericTestsInFile({
        absolutePath: test.absolutePath,
        relativePath: test.relativePath,
        projectRoot: test.projectRoot,
        packageName: test.packageName,
        source: test.rawCode,
      }),
    ),
  ];
  applyMacroProjectConfig(macroProperties, macroFiles, genericTests, resourceProjects, project);
  if (validateMacroArgs !== false) validateMacroProperties(macroProperties, macroFiles, genericTests);

  for (const test of testFiles) {
    if (genericTests.some((definition) => definition.absolutePath === test.absolutePath)) continue;
    const relativeDirectory = path.dirname(test.relativePath);
    const fqn = [test.packageName, ...relativeDirectory.split("/").filter((segment) => segment && segment !== "."), test.name];
    const testProject = resourceProjects.find((resourceProject) => resourceProject.config.name === test.packageName);
    const inheritedTestConfig = findInheritedConfig(testProject ? projectDataTestsRoot(testProject) : {}, test.packageName, fqn);
    const renderedTestConfig = { enabled: true, materialized: "test", ...inheritedTestConfig };
    const unrenderedTestConfig = {
      ...renderedTestConfig,
      ...findInheritedUnrenderedConfig(testProject ? projectDataTestsRoot(testProject, true) : {}, test.packageName, fqn),
    };
    nodes.push({
      name: test.name,
      uniqueId: `test.${test.packageName}.${test.name}`,
      resourceType: "test",
      testType: "singular",
      packageName: test.packageName,
      path: test.relativePath,
      originalFilePath: path.relative(test.projectRoot, test.absolutePath).split(path.sep).join("/"),
      rootPath: test.projectRoot,
      fqn,
      database: options.database ?? null,
      schema: options.schema ?? "main",
      alias: test.name,
      rawCode: test.rawCode,
      config: renderedTestConfig,
      unrenderedConfig: unrenderedTestConfig,
      dependsOn: [],
      refs: [],
      sources: [],
      description: "",
      columns: [],
      tags: [],
      checksum: { name: "sha256", checksum: createHash("sha256").update(test.rawCode).digest("hex") },
      language: "sql",
    });
  }

  const testOwners: Array<DbtNode | DbtSourceNode> = [
    ...nodes.filter((node) => node.resourceType === "model" || node.resourceType === "seed" || node.resourceType === "snapshot"),
    ...sources,
  ];
  for (const owner of testOwners) {
    const ownerProject = resourceProjects.find((resourceProject) => resourceProject.config.name === owner.packageName);
    const dataTestConfigRoot = ownerProject ? projectDataTestsRoot(ownerProject) : {};
    const unrenderedDataTestConfigRoot = ownerProject ? projectDataTestsRoot(ownerProject, true) : {};
    for (const node of genericTestNodes(
      owner,
      project.config.name,
      genericTests,
      dataTestConfigRoot,
      unrenderedDataTestConfigRoot,
      projectFlags.require_generic_test_arguments_property === true,
    )) {
      if (node.config.enabled === false) disabledNodes.push(node);
      else nodes.push(node);
    }
  }

  const macroConfigResources = [
    ...macroFiles.flatMap((file) =>
      macroSignaturesInSource(file.source).map((signature) => ({
        packageName: file.packageName,
        resourceType: "macro",
        fqn: [
          file.packageName,
          ...path
            .dirname(file.relativePath)
            .split("/")
            .filter((segment) => segment && segment !== "."),
          signature.name,
        ],
      })),
    ),
    ...genericTests.map((test) => ({
      packageName: test.packageName,
      resourceType: "macro",
      fqn: [
        test.packageName,
        ...path
          .dirname(test.relativePath)
          .split("/")
          .filter((segment) => segment && segment !== "."),
        `test_${test.name}`,
      ],
    })),
  ];
  validateUnusedResourceConfigPaths(
    [...nodes, ...disabledNodes, ...checks, ...disabledChecks, ...savedQueries, ...disabledSavedQueries, ...unitTests, ...macroConfigResources],
    project,
    resourceProjects,
  );

  validateResourceNamesWithoutPlusPrefix(nodes, disabledNodes, project, resourceProjects, projectFlags.require_resource_names_without_plus_prefix === true);

  const groupIds = new Set<string>();
  for (const group of groups) {
    if (groupIds.has(group.uniqueId))
      throw new DbtError(`Group ${JSON.stringify(group.name)} is defined more than once`, { code: "DUPLICATE_GROUP", filePath: group.originalFilePath });
    groupIds.add(group.uniqueId);
  }
  const nodeById = new Map(nodes.map((node) => [node.uniqueId, node]));
  for (const node of nodes) {
    if (node.resourceType === "test" && node.config.group === undefined) {
      const attachedNode = node.testMetadata ? nodeById.get(node.testMetadata.attachedNode) : undefined;
      if (typeof attachedNode?.config.group === "string") node.config.group = attachedNode.config.group;
    }
    const access = node.config.access;
    if (node.resourceType === "model" && access !== undefined && !["private", "protected", "public"].includes(String(access))) {
      throw new DbtError(`Model ${node.uniqueId} access must be private, protected, or public`, {
        code: "INVALID_MODEL_ACCESS",
        filePath: node.originalFilePath,
      });
    }
    const groupName = node.config.group;
    if (groupName === undefined || groupName === null) {
      if (node.resourceType === "model" && access === "private")
        throw new DbtError(`Private model ${node.uniqueId} must belong to a group`, { code: "PRIVATE_MODEL_WITHOUT_GROUP", filePath: node.originalFilePath });
      continue;
    }
    if (typeof groupName !== "string" || groupName.length === 0)
      throw new DbtError(`Resource ${node.uniqueId} must use a group name`, { code: "INVALID_GROUP_REFERENCE", filePath: node.originalFilePath });
    const candidates = groups.filter((group) => group.name === groupName);
    const samePackage = candidates.filter((group) => group.packageName === node.packageName);
    const rootPackage = candidates.filter((group) => group.packageName === project.config.name);
    const selected = samePackage.length > 0 ? samePackage : rootPackage;
    if (selected.length === 0)
      throw new DbtError(`Resource ${node.uniqueId} references unknown group ${groupName}`, { code: "GROUP_NOT_FOUND", filePath: node.originalFilePath });
    if (selected.length > 1)
      throw new DbtError(`Resource ${node.uniqueId} group ${groupName} is ambiguous across packages`, {
        code: "GROUP_AMBIGUOUS",
        filePath: node.originalFilePath,
      });
    node.groupUniqueId = selected[0]!.uniqueId;
  }
  for (const resource of [...semanticModels, ...metrics, ...savedQueries]) {
    const groupName = resource.config.group;
    if (groupName === undefined || groupName === null) continue;
    if (typeof groupName !== "string" || groupName.length === 0)
      throw new DbtError(`Resource ${resource.uniqueId} must use a group name`, { code: "INVALID_GROUP_REFERENCE", filePath: resource.originalFilePath });
    const candidates = groups.filter((group) => group.name === groupName);
    const samePackage = candidates.filter((group) => group.packageName === resource.packageName);
    const rootPackage = candidates.filter((group) => group.packageName === project.config.name);
    const selected = samePackage.length > 0 ? samePackage : rootPackage;
    if (selected.length === 0)
      throw new DbtError(`Resource ${resource.uniqueId} references unknown group ${groupName}`, {
        code: "GROUP_NOT_FOUND",
        filePath: resource.originalFilePath,
      });
    if (selected.length > 1)
      throw new DbtError(`Resource ${resource.uniqueId} group ${groupName} is ambiguous across packages`, {
        code: "GROUP_AMBIGUOUS",
        filePath: resource.originalFilePath,
      });
  }

  validateUniqueProjectResourceNames(nodes, projectFlags.require_unique_project_resource_names === true);
  for (const node of [...nodes, ...disabledNodes]) {
    validateNameWithoutSpaces(node.name, node.uniqueId, node.originalFilePath, true);
  }
  const requireSourceAndSemanticModelNamesWithoutSpaces = projectFlags.require_source_and_semantic_model_names_without_spaces === true;
  for (const source of sources) {
    validateNameWithoutSpaces(source.sourceName, source.uniqueId, source.originalFilePath, requireSourceAndSemanticModelNamesWithoutSpaces);
    validateNameWithoutSpaces(source.name, source.uniqueId, source.originalFilePath, requireSourceAndSemanticModelNamesWithoutSpaces);
  }
  for (const semanticModel of [...semanticModels, ...disabledSemanticModels]) {
    validateNameWithoutSpaces(semanticModel.name, semanticModel.uniqueId, semanticModel.originalFilePath, requireSourceAndSemanticModelNamesWithoutSpaces);
  }

  const schemaOriginResources = [
    ...nodes,
    ...disabledNodes,
    ...sources,
    ...unitTests,
    ...exposures,
    ...disabledExposures,
    ...semanticModels,
    ...disabledSemanticModels,
    ...metrics,
    ...disabledMetrics,
    ...savedQueries,
    ...disabledSavedQueries,
    ...checks,
    ...disabledChecks,
  ];
  for (const resource of schemaOriginResources) {
    validateSchemaOriginForResource(resource.config, resource.resourceType, resource.originalFilePath);
  }

  const discovered: DiscoveredProject = {
    project,
    resourceProjects,
    projectEnvVars,
    catalogs,
    selectors,
    nodes,
    disabledNodes,
    sources,
    sourceDefinitions,
    macroFiles,
    macroProperties,
    schemaFiles: [...new Set(schemaFiles)].sort(),
    analysisFiles: [...new Set(analysisFiles)].sort(),
    seedFiles: seedFiles.sort(),
    testFiles,
    genericTests,
    docs,
    unitTests,
    exposures,
    disabledExposures,
    groups,
    semanticModels,
    disabledSemanticModels,
    metrics,
    disabledMetrics,
    savedQueries,
    disabledSavedQueries,
    checks,
    disabledChecks,
    warnings: [],
  };
  projectParsePerformance.set(discovered, timing.snapshot(0, false));
  return discovered;
}

export async function discoverProject(project: DbtProject, options: DiscoverProjectOptions = {}): Promise<DiscoveredProject> {
  const startedAt = performance.now();
  warnDeprecatedProjectConfig(project);
  const projectFlags = asMapping(project.config.raw.flags);
  const partialParseEnabled =
    options.partialParse ?? partialParseFromEnvironment() ?? (typeof projectFlags.partial_parse === "boolean" ? projectFlags.partial_parse : true);
  const resourceProjects = [project, ...(await installedProjects(project, options))];
  for (const resourceProject of resourceProjects) warnDeprecatedProjectConfig(resourceProject);
  const cachePath = partialParseCachePath(project);
  const targetPaths = resourceProjects.map((resourceProject) => path.resolve(resourceProject.root, resourceProject.config.targetPath));
  const projectContext = { project, options };
  const contextKey = partialParseProjectContextKey(resourceProjects, projectContext);
  const inputKey = await projectInputKey(resourceProjects, projectContext, targetPaths);
  const previous = await readPartialParseCache(cachePath);
  if (partialParseEnabled && previous?.inputKey === inputKey && previous.discovered) {
    const elapsed = (performance.now() - startedAt) / 1_000;
    const pathsByProject = discoveredFilePathsByProject(previous.discovered);
    const projects = resourceProjects.map((resourceProject) => {
      const projectPaths = pathsByProject.get(resourceProject.config.name) ?? new Set<string>();
      const isRootProject = path.resolve(resourceProject.root) === path.resolve(project.root);
      return {
        project_name: resourceProject.config.name,
        elapsed: isRootProject ? elapsed : 0,
        parsers: isRootProject ? [{ parser: "partial_parse_cache", elapsed, path_count: projectPaths.size }] : [],
        path_count: projectPaths.size,
      };
    });
    projectParsePerformance.set(previous.discovered, {
      is_partial_parse_enabled: true,
      parse_project_elapsed: elapsed,
      patch_sources_elapsed: 0,
      path_count: projects.reduce((count, entry) => count + entry.path_count, 0),
      projects,
    });
    registerPartialParseContext(previous.discovered, { cachePath, inputKey, contextKey, enabled: true });
    return previous.discovered;
  }

  const discovered = await discoverProjectInternal(project, options, resourceProjects);
  const elapsed = (performance.now() - startedAt) / 1_000;
  const parsePerformance = projectParsePerformance.get(discovered);
  if (parsePerformance) {
    projectParsePerformance.set(discovered, {
      ...parsePerformance,
      is_partial_parse_enabled: partialParseEnabled,
      parse_project_elapsed: elapsed,
    });
  }
  await writePartialParseCache(cachePath, {
    version: PARTIAL_PARSE_CACHE_VERSION,
    inputKey,
    discovered,
    ...(previous?.nodeContextKey === undefined ? {} : { nodeContextKey: previous.nodeContextKey }),
    ...(previous?.nodes === undefined ? {} : { nodes: previous.nodes }),
  });
  registerPartialParseContext(discovered, { cachePath, inputKey, contextKey, enabled: partialParseEnabled });
  return discovered;
}

export function getProjectConfiguration(config: DbtProjectConfig): Record<string, unknown> {
  return config.raw;
}
