import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { DbtError } from "../core/errors.js";
import { endCliTelemetrySpan, startCliTelemetrySpan } from "../core/logging.js";
import { emitDbtWarning } from "../core/warnings.js";
import type {
  DbtAdapter,
  DbtAdapterColumn,
  DbtConstraint,
  DbtNode,
  DbtProfile,
  DbtProject,
  DbtRef,
  DbtRelationCache,
  DbtSourceNode,
  DeferredRelation,
  StaticAnalysisMode,
} from "../core/types.js";
import { relationCacheKey } from "../core/relation-cache.js";
import { DependencyGraph } from "../graph/dependency-graph.js";
import type { NamedSelectorMap, StateSelectorMap } from "../graph/dependency-graph.js";
import { buildManifest, buildSemanticManifest, setProjectHookReferences } from "../project/manifest.js";
import { buildOsiDocument } from "../project/osi.js";
import type { DiscoveredProject } from "../project/discover.js";
import { selectRefCandidates } from "../project/ref-resolution.js";
import { pythonModelReferenceTemplate } from "../project/python-model.js";
import { validateModelContractConfiguration } from "../core/model-contract.js";
import { validateFreshnessMeasurementMethod } from "../core/freshness.js";
import { parseSchemaRefreshInterval } from "../core/schema-refresh-interval.js";
import { preparePartialParseNodeCache, saveParsedNodeCache, type PartialParseNodeCacheSession } from "../project/partial-parse.js";
import { loadSchemaCache, saveSchemaCache } from "../project/schema-cache.js";
import { loadUserSettingsFlags } from "../config/user-settings.js";
import { resolveWriteJsonFlag } from "../config/flags.js";
import { adapterTypeForNode, profileForAdapterType, resolvePropagationTarget } from "../config/profile.js";
import { projectQuotingPolicyForAdapter } from "../config/project.js";
import { createAdapterForProfile } from "../adapter/registry.js";
import { TemplateRenderer, type RenderedProjectHook } from "./renderer.js";
import { extractStaticModelTemplate } from "./static-parser.js";
import { analyzeRenderedModels } from "./static-analysis.js";
import { resolveDialect, tokenize } from "sqllens";
import { DEFAULT_SQL_PARSE_SETTINGS, normalizeSqlParseSettings, type SqlParseSettings } from "../config/sql-parse.js";

const udfSqlSourcesByDiscovery = new WeakMap<DiscoveredProject, ReadonlyMap<string, readonly string[]>>();

export interface CompileResult {
  selected: DbtNode[];
  compiled: DbtNode[];
  graph: DependencyGraph<DbtNode | DbtSourceNode>;
  manifestPath: string;
  errors: Array<{ node: DbtNode; error: unknown }>;
  skippedIds: ReadonlySet<string>;
}

export interface CompileFailure {
  node: DbtNode;
  error: unknown;
}

export interface ParseResult {
  graph: DependencyGraph<DbtNode | DbtSourceNode>;
  manifestPath: string;
  resourceCount: number;
  errors: CompileFailure[];
  skippedIds: ReadonlySet<string>;
}

function compiledModelPath(project: DbtProject, node: DbtNode): string {
  const resourceDirectory =
    node.resourceType === "test"
      ? "tests"
      : node.resourceType === "analysis"
        ? "analyses"
        : node.resourceType === "snapshot"
          ? "snapshots"
          : node.resourceType === "function"
            ? "functions"
            : "models";
  const extension = node.language === "python" ? ".py" : ".sql";
  return path.resolve(project.root, project.config.targetPath, "compiled", node.packageName, resourceDirectory, node.path.replace(/\.(?:sql|py)$/i, extension));
}

function constraintsFor(node: DbtNode): DbtConstraint[] {
  return [...(node.constraints ?? []), ...node.columns.flatMap((column) => column.constraints ?? [])];
}

function mergeReferences<T>(left: T[], right: T[]): T[] {
  const seen = new Set(left.map((entry) => JSON.stringify(entry)));
  const merged = [...left];
  for (const entry of right) {
    const key = JSON.stringify(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(entry);
  }
  return merged;
}

async function withCompilerTelemetry<T>(phase: "parse" | "compile", command: string, work: () => Promise<T>): Promise<T> {
  const startedAt = new Date();
  const span = startCliTelemetrySpan(phase, { phase, command }, { startTime: startedAt });
  let failed = true;
  try {
    const result = await work();
    failed = false;
    return result;
  } finally {
    endCliTelemetrySpan(span, {
      endTime: new Date(),
      attributes: { phase_outcome: failed ? "error" : "success" },
      outcome: failed ? "error" : "success",
    });
  }
}

async function runtimeFlagsWithUserSettings(flags?: Readonly<Record<string, unknown>>): Promise<Readonly<Record<string, unknown>>> {
  const existing = flags?.USER_SETTINGS_FLAGS;
  if (typeof existing === "object" && existing !== null && !Array.isArray(existing)) return flags ?? {};
  return { ...flags, USER_SETTINGS_FLAGS: await loadUserSettingsFlags() };
}

function runtimeBooleanFlag(
  options: {
    runtimeFlags: Readonly<Record<string, unknown>> | undefined;
    projectFlags: Record<string, unknown>;
    userSettingsFlags: Record<string, unknown>;
    profile: DbtProfile | undefined;
  },
  runtimeName: string,
  projectName: string,
  defaultValue: boolean,
): boolean {
  const values = [
    options.runtimeFlags?.[runtimeName],
    options.projectFlags[projectName],
    options.userSettingsFlags[projectName],
    options.profile?.globalConfig?.[projectName],
  ];
  return values.find((value): value is boolean => typeof value === "boolean") ?? defaultValue;
}

export function propagationTargetForNode(node: DbtNode, profile: DbtProfile | undefined, discovered: DiscoveredProject): string | undefined {
  if (node.resourceType !== "model" && node.resourceType !== "seed") return undefined;
  const catalogName = node.config.catalog_name ?? node.config.catalogName;
  const catalogRequiresSnowflake =
    typeof catalogName === "string" && discovered.catalogs.some((catalog) => catalog.name === catalogName && catalog.type.toLowerCase() === "iceberg_rest");
  return resolvePropagationTarget(profile, node.adapter ?? adapterTypeForNode(node, profile), node.config, catalogRequiresSnowflake);
}

function constraintTargetTemplate(value: string): string {
  const target = value.trim();
  return target.includes("{{") || target.includes("{%") ? target : `{{ ${target} }}`;
}

function resolveConstraintRelation(
  node: DbtNode,
  constraint: DbtConstraint,
  discovered: DiscoveredProject,
  renderer: TemplateRenderer,
): { refs: DbtRef[]; sources: Array<[string, string]> } {
  if (constraint.type !== "foreign_key") return { refs: [], sources: [] };
  if (typeof constraint.to !== "string" || !constraint.to.trim()) {
    throw new DbtError(`Foreign key constraint on ${node.uniqueId} requires a to reference`, {
      code: "INVALID_CONSTRAINT_REFERENCE",
      filePath: node.originalFilePath,
    });
  }
  const rendered = renderer.render(node, constraintTargetTemplate(constraint.to));
  if (rendered.refs.length + rendered.sources.length !== 1) {
    throw new DbtError(`Foreign key constraint on ${node.uniqueId} must reference exactly one model or source`, {
      code: "INVALID_CONSTRAINT_REFERENCE",
      filePath: node.originalFilePath,
    });
  }
  if (rendered.refs.length === 1) {
    const [name, packageName, version] = rendered.refs[0]!;
    const candidates = discovered.nodes.filter((candidate) => ["model", "seed", "snapshot"].includes(candidate.resourceType) && candidate.name === name);
    const matchingCandidates = selectRefCandidates(candidates, discovered.project, node.packageName, packageName);
    const hasVersionedModel = matchingCandidates.some((candidate) => candidate.resourceType === "model" && candidate.version !== undefined);
    const target =
      version !== undefined
        ? matchingCandidates.find(
            (candidate) => candidate.resourceType === "model" && candidate.version !== undefined && String(candidate.version) === String(version),
          )
        : (matchingCandidates.find((candidate) => candidate.version === undefined) ??
          matchingCandidates.find((candidate) => candidate.version !== undefined && String(candidate.version) === String(candidate.latestVersion)) ??
          (hasVersionedModel ? undefined : matchingCandidates[0]));
    if (!target)
      throw new DbtError(`Foreign key on ${node.uniqueId} references unknown model ${name}`, { code: "REF_NOT_FOUND", filePath: node.originalFilePath });
    if (target.config.materialized === "ephemeral")
      throw new DbtError(`Foreign key on ${node.uniqueId} cannot reference ephemeral model ${target.uniqueId}`, {
        code: "INVALID_CONSTRAINT_REFERENCE",
        filePath: node.originalFilePath,
      });
    constraint.toUniqueId = target.uniqueId;
    constraint.toRelation = { database: target.database, schema: target.schema, identifier: target.alias };
    return { refs: rendered.refs, sources: [] };
  }
  const [sourceName, tableName] = rendered.sources[0]!;
  const target = discovered.sources.find(
    (candidate) => candidate.packageName === node.packageName && candidate.sourceName === sourceName && candidate.name === tableName,
  );
  if (!target)
    throw new DbtError(`Foreign key on ${node.uniqueId} references unknown source ${sourceName}.${tableName}`, {
      code: "SOURCE_NOT_FOUND",
      filePath: node.originalFilePath,
    });
  constraint.toUniqueId = target.uniqueId;
  constraint.toRelation = { database: target.database, schema: target.schema, identifier: target.identifier };
  return { refs: [], sources: rendered.sources };
}

export function runArtifactPath(project: DbtProject, node: DbtNode): string {
  const compiledRoot = path.resolve(project.root, project.config.targetPath, "compiled");
  const compiledPath = path.resolve(project.root, node.buildPath ?? compiledModelPath(project, node));
  const relativePath = path.relative(compiledRoot, compiledPath);
  if (relativePath === ".." || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {
    throw new DbtError(`Compiled path for ${node.uniqueId} is outside the project target directory`, {
      code: "INVALID_BUILD_PATH",
      filePath: node.originalFilePath,
    });
  }
  return path.resolve(project.root, project.config.targetPath, "run", relativePath);
}

function skipSqlTrivia(sql: string, offset: number): number {
  let cursor = offset;
  while (cursor < sql.length) {
    if (/\s/u.test(sql[cursor]!)) {
      cursor += 1;
      continue;
    }
    if (sql[cursor] === "-" && sql[cursor + 1] === "-") {
      cursor += 2;
      while (cursor < sql.length && sql[cursor] !== "\n" && sql[cursor] !== "\r") cursor += 1;
      continue;
    }
    if ((sql[cursor] === "/" && sql[cursor + 1] === "*") || sql[cursor] === "#") {
      if (sql[cursor] === "#") {
        cursor += 1;
        while (cursor < sql.length && sql[cursor] !== "\n" && sql[cursor] !== "\r") cursor += 1;
        continue;
      }
      cursor += 2;
      let depth = 1;
      while (cursor < sql.length && depth > 0) {
        if (sql[cursor] === "/" && sql[cursor + 1] === "*") {
          depth += 1;
          cursor += 2;
        } else if (sql[cursor] === "*" && sql[cursor + 1] === "/") {
          depth -= 1;
          cursor += 2;
        } else {
          cursor += 1;
        }
      }
      continue;
    }
    break;
  }
  return cursor;
}

function sqlKeywordEnd(sql: string, offset: number, keyword: string): number | undefined {
  const previous = sql[offset - 1];
  if (previous !== undefined && /[\p{L}\p{N}_$]/u.test(previous)) return undefined;
  const end = offset + keyword.length;
  if (sql.slice(offset, end).toLowerCase() !== keyword) return undefined;
  const following = sql[end];
  if (following !== undefined && /[\p{L}\p{N}_$]/u.test(following)) return undefined;
  return end;
}

function skipQuotedSqlToken(sql: string, offset: number, closing: string): number {
  let cursor = offset + 1;
  while (cursor < sql.length) {
    if (sql[cursor] !== closing) {
      cursor += 1;
      continue;
    }
    if (sql[cursor + 1] === closing) {
      cursor += 2;
      continue;
    }
    return cursor + 1;
  }
  return cursor;
}

function skipDollarQuotedSqlToken(sql: string, offset: number): number | undefined {
  const tag = /^\$(?:[\p{L}_][\p{L}\p{N}_]*)?\$/u.exec(sql.slice(offset))?.[0];
  if (!tag) return undefined;
  const closing = sql.indexOf(tag, offset + tag.length);
  return closing < 0 ? sql.length : closing + tag.length;
}

function validateSqlParseSettings(sql: string, node: DbtNode, settings: SqlParseSettings): void {
  if (settings.MAX_GROUPING_DEPTH === null && settings.MAX_GROUPING_TOKENS === null) return;
  const adapterType = node.adapter === "starburst" ? "trino" : node.adapter === "lakecompute" ? "duckdb" : (node.adapter ?? "duckdb");
  let dialect: ReturnType<typeof resolveDialect>;
  try {
    dialect = resolveDialect(adapterType);
  } catch {
    dialect = undefined;
  }
  dialect ??= resolveDialect("duckdb");
  if (!dialect)
    throw new DbtError("Could not resolve a SQL dialect for the configured SQL parse limits", {
      code: "SQLPARSE_DIALECT_UNAVAILABLE",
      filePath: node.originalFilePath,
    });
  const tokenCounts = [0];
  const groupStack: Array<"parentheses" | "brackets" | "case"> = [];
  const countToken = (): void => {
    const index = tokenCounts.length - 1;
    const count = (tokenCounts[index] ?? 0) + 1;
    tokenCounts[index] = count;
    if (settings.MAX_GROUPING_TOKENS !== null && count > settings.MAX_GROUPING_TOKENS) {
      throw new DbtError(`SQL for ${node.name} exceeds MAX_GROUPING_TOKENS (${settings.MAX_GROUPING_TOKENS}); adjust --sqlparse or DBT_ENGINE_SQLPARSE`, {
        code: "SQLPARSE_LIMIT_EXCEEDED",
        filePath: node.originalFilePath,
      });
    }
  };
  const openGroup = (group: "parentheses" | "brackets" | "case"): void => {
    countToken();
    groupStack.push(group);
    tokenCounts.push(0);
    if (settings.MAX_GROUPING_DEPTH !== null && groupStack.length > settings.MAX_GROUPING_DEPTH) {
      throw new DbtError(`SQL for ${node.name} exceeds MAX_GROUPING_DEPTH (${settings.MAX_GROUPING_DEPTH}); adjust --sqlparse or DBT_ENGINE_SQLPARSE`, {
        code: "SQLPARSE_LIMIT_EXCEEDED",
        filePath: node.originalFilePath,
      });
    }
  };
  const closeGroup = (group: "parentheses" | "brackets" | "case"): void => {
    if (groupStack.at(-1) === group) {
      groupStack.pop();
      tokenCounts.pop();
    } else {
      countToken();
    }
  };
  for (const token of tokenize(sql, dialect)) {
    if (token.role === "whitespace") continue;
    if (token.text === "(") {
      openGroup("parentheses");
      continue;
    }
    if (token.text === "[") {
      openGroup("brackets");
      continue;
    }
    if (token.text === ")") {
      closeGroup("parentheses");
      continue;
    }
    if (token.text === "]") {
      closeGroup("brackets");
      continue;
    }
    if (token.role === "keyword" && token.text.toUpperCase() === "CASE") {
      openGroup("case");
      continue;
    }
    if (token.role === "keyword" && token.text.toUpperCase() === "END" && groupStack.at(-1) === "case") {
      closeGroup("case");
      continue;
    }
    countToken();
  }
}

function topLevelWithKeywordEnd(sql: string): number | undefined {
  let cursor = 0;
  let depth = 0;
  while (cursor < sql.length) {
    const triviaEnd = skipSqlTrivia(sql, cursor);
    if (triviaEnd > cursor) {
      cursor = triviaEnd;
      continue;
    }
    const current = sql[cursor]!;
    if (current === "'" || current === '"' || current === "`") {
      cursor = skipQuotedSqlToken(sql, cursor, current);
      continue;
    }
    if (current === "[") {
      cursor = skipQuotedSqlToken(sql, cursor, "]");
      continue;
    }
    if (current === "$") {
      const dollarQuotedEnd = skipDollarQuotedSqlToken(sql, cursor);
      if (dollarQuotedEnd !== undefined) {
        cursor = dollarQuotedEnd;
        continue;
      }
    }
    if (current === "(") {
      depth += 1;
      cursor += 1;
      continue;
    }
    if (current === ")") {
      if (depth > 0) depth -= 1;
      cursor += 1;
      continue;
    }
    if (depth === 0) {
      if (current === ";") return undefined;
      const withEnd = sqlKeywordEnd(sql, cursor, "with");
      if (withEnd !== undefined) return withEnd;
    }
    cursor += 1;
  }
  return undefined;
}

export function injectEphemeralCtes(
  node: DbtNode,
  discovered: DiscoveredProject,
  ephemeralSqlById?: ReadonlyMap<string, string>,
  adapter?: Pick<DbtAdapter, "quote">,
  sqlParseSettings?: SqlParseSettings,
): string {
  if (node.language === "python") return node.compiledCode ?? node.rawCode;
  const ephemeral = node.dependsOn
    .map((id) => discovered.nodes.find((candidate) => candidate.uniqueId === id))
    .filter(
      (candidate): candidate is DbtNode =>
        candidate?.config.materialized === "ephemeral" && (ephemeralSqlById?.has(candidate.uniqueId) || candidate.compiledCode !== undefined),
    );
  if (ephemeral.length === 0 || node.compiledCode === undefined) return node.compiledCode ?? node.rawCode;
  const ctes = ephemeral
    .map((parent) => {
      const identifier = `__dbt__cte__${parent.alias}`;
      const quotedIdentifier = adapter?.quote(identifier) ?? `"${identifier.replaceAll('"', '""')}"`;
      return `${quotedIdentifier} as (\n${ephemeralSqlById?.get(parent.uniqueId) ?? parent.compiledCode}\n)`;
    })
    .join(",\n");
  const sql = node.compiledCode;
  if (sqlParseSettings) validateSqlParseSettings(sql, node, sqlParseSettings);
  const statementStart = skipSqlTrivia(sql, 0);
  const withEnd = topLevelWithKeywordEnd(sql);
  if (withEnd !== undefined) {
    const recursiveStart = skipSqlTrivia(sql, withEnd);
    const recursiveEnd = sqlKeywordEnd(sql, recursiveStart, "recursive");
    const insertionPoint = recursiveEnd ?? withEnd;
    return `${sql.slice(0, insertionPoint)} ${ctes}, ${sql.slice(insertionPoint)}`;
  }
  if (statementStart === sql.length) return `with ${ctes}\n${sql}`;
  return `${sql.slice(0, statementStart)}with ${ctes} ${sql.slice(statementStart)}`;
}

async function renderProject(options: {
  discovered: DiscoveredProject;
  project: DbtProject;
  profile?: DbtProfile;
  adapter?: DbtAdapter;
  adapters?: ReadonlyMap<string, DbtAdapter>;
  variables?: Record<string, unknown>;
  incrementalModels?: ReadonlySet<string>;
  deferredRelations?: ReadonlyMap<string, DeferredRelation>;
  defer?: boolean;
  favorState?: boolean;
  deferSelectedIds?: ReadonlySet<string>;
  selectedResources?: ReadonlySet<string>;
  selectedIds?: ReadonlySet<string>;
  invocationId?: string;
  invocationStartedAt?: Date;
  fullRefresh?: boolean;
  failFast?: boolean;
  empty?: boolean;
  storeFailures?: boolean;
  which?: string;
  runtimeFlags?: Readonly<Record<string, unknown>>;
  execute?: boolean;
  executeIds?: ReadonlySet<string>;
  preparsedGraph?: DependencyGraph<DbtNode | DbtSourceNode>;
  continueOnError?: boolean;
  compileErrors?: CompileFailure[];
  compileSkippedIds?: Set<string>;
  staticAnalysis?: StaticAnalysisMode;
  skipStaticAnalysis?: boolean;
  partialParseNodeCache?: PartialParseNodeCacheSession;
  compile: boolean;
}): Promise<DependencyGraph<DbtNode | DbtSourceNode>> {
  setProjectHookReferences(options.discovered, new Map());
  const relationCaches = new Map<string, DbtRelationCache>();
  const relationCacheForAdapter = (adapterType: string): DbtRelationCache => {
    const cached = relationCaches.get(adapterType);
    if (cached) return cached;
    const relationCache: DbtRelationCache = {
      metadata: new Map(),
      columns: new Map(),
      metadataCachedAt: new Map(),
      columnsCachedAt: new Map(),
    };
    relationCaches.set(adapterType, relationCache);
    return relationCache;
  };
  const relationAdapters = new Map(options.adapters ?? []);
  if (options.adapter && !relationAdapters.has(options.adapter.type)) relationAdapters.set(options.adapter.type, options.adapter);
  const rendererOptions = {
    discovered: options.discovered,
    ...(options.profile ? { profile: options.profile } : {}),
    ...(options.adapter ? { adapter: options.adapter } : {}),
    adapters: relationAdapters,
    ...(options.variables ? { variables: options.variables } : {}),
    ...(options.incrementalModels ? { incrementalModels: options.incrementalModels } : {}),
    ...(options.deferredRelations ? { deferredRelations: options.deferredRelations } : {}),
    ...(options.defer ? { defer: true } : {}),
    ...(options.favorState ? { favorState: true } : {}),
    ...((options.deferSelectedIds ?? options.selectedIds) ? { deferSelectedIds: options.deferSelectedIds ?? options.selectedIds } : {}),
    ...(options.selectedResources ? { selectedResources: options.selectedResources } : {}),
    ...(options.invocationId ? { invocationId: options.invocationId } : {}),
    ...(options.invocationStartedAt ? { invocationStartedAt: options.invocationStartedAt } : {}),
    ...(options.fullRefresh ? { fullRefresh: true } : {}),
    ...(options.failFast === undefined ? {} : { failFast: options.failFast }),
    ...(options.empty ? { empty: true } : {}),
    ...(options.storeFailures === undefined ? {} : { storeFailures: options.storeFailures }),
    ...(options.which ? { which: options.which } : {}),
    ...(options.runtimeFlags ? { runtimeFlags: options.runtimeFlags } : {}),
  };
  const rendererBaseOptions = { ...rendererOptions };
  delete rendererBaseOptions.profile;
  delete rendererBaseOptions.adapter;
  const rendererCache = new Map<string, TemplateRenderer>();
  const rendererForNode = (node: DbtNode, execute: boolean): TemplateRenderer => {
    const adapterType = adapterTypeForNode(node, options.profile);
    const cacheKey = `${execute ? "execute" : "parse"}:${adapterType}`;
    const cached = rendererCache.get(cacheKey);
    if (cached) return cached;
    const profile = options.profile
      ? adapterType === options.profile.adapterType
        ? options.profile
        : profileForAdapterType(options.profile, adapterType)
      : undefined;
    const adapter = options.adapters?.get(adapterType) ?? (options.adapter?.type === adapterType ? options.adapter : undefined);
    const renderer = new TemplateRenderer({
      ...rendererBaseOptions,
      ...(profile ? { profile } : {}),
      ...(adapter ? { adapter } : {}),
      relationCache: relationCacheForAdapter(adapterType),
      execute,
    });
    rendererCache.set(cacheKey, renderer);
    return renderer;
  };
  const hookPhases = ["on-run-start", "on-run-end"] as const;
  const hasProjectHooks = options.discovered.resourceProjects.some((project) =>
    hookPhases.some((phase) => project.config.raw[phase] !== undefined || project.config.raw[phase.replaceAll("-", "_")] !== undefined),
  );
  let renderedProjectHooks: ReadonlyMap<string, RenderedProjectHook> = new Map();
  if (hasProjectHooks) {
    const hookDependencyRenderer = new TemplateRenderer({ ...rendererOptions, execute: false });
    renderedProjectHooks = hookDependencyRenderer.resolveProjectHookDependencies();
  }
  const projectFlagsValue = options.project.config.raw.flags;
  const projectFlags =
    typeof projectFlagsValue === "object" && projectFlagsValue !== null && !Array.isArray(projectFlagsValue)
      ? (projectFlagsValue as Record<string, unknown>)
      : {};
  const userSettingsValue = options.runtimeFlags?.USER_SETTINGS_FLAGS;
  const userSettingsFlags =
    typeof userSettingsValue === "object" && userSettingsValue !== null && !Array.isArray(userSettingsValue)
      ? (userSettingsValue as Record<string, unknown>)
      : {};
  const populateRelationCache = runtimeBooleanFlag(
    { runtimeFlags: options.runtimeFlags, projectFlags, userSettingsFlags, profile: options.profile },
    "POPULATE_CACHE",
    "populate_cache",
    true,
  );
  const cacheSelectedOnly = runtimeBooleanFlag(
    { runtimeFlags: options.runtimeFlags, projectFlags, userSettingsFlags, profile: options.profile },
    "CACHE_SELECTED_ONLY",
    "cache_selected_only",
    false,
  );
  const introspectEnabled = runtimeBooleanFlag(
    { runtimeFlags: options.runtimeFlags, projectFlags, userSettingsFlags, profile: options.profile },
    "INTROSPECT",
    "introspect",
    true,
  );
  const staticParserEnabled =
    typeof options.runtimeFlags?.STATIC_PARSER === "boolean"
      ? options.runtimeFlags.STATIC_PARSER
      : typeof projectFlags.static_parser === "boolean"
        ? projectFlags.static_parser
        : typeof userSettingsFlags.static_parser === "boolean"
          ? userSettingsFlags.static_parser
          : typeof options.profile?.globalConfig?.static_parser === "boolean"
            ? options.profile.globalConfig.static_parser
            : true;
  const staticParseResults = new Map<string, { rendered: ReturnType<TemplateRenderer["render"]>; dependsOn: string[] }>();
  const projectNodes = [...options.discovered.nodes, ...options.discovered.disabledNodes];
  const defaultAdapterType = options.profile?.adapterType ?? options.adapter?.type ?? "duckdb";
  const projectResources: Array<DbtNode | DbtSourceNode> = [...projectNodes, ...options.discovered.sources];
  for (const node of projectResources) {
    if (node.adapter === undefined && node.config.adapter === undefined) node.adapter = defaultAdapterType;
  }
  const cachedNodeIds = new Set<string>();
  if (options.partialParseNodeCache && options.compile === false && !options.continueOnError) {
    const currentResources = new Map([...projectNodes, ...options.discovered.sources].map((node) => [node.uniqueId, node]));
    for (const [uniqueId, cached] of Object.entries(options.partialParseNodeCache.entries)) {
      const current = currentResources.get(uniqueId);
      if (!current) continue;
      Object.assign(current, cached.node);
      cachedNodeIds.add(uniqueId);
    }
  }
  for (const source of options.discovered.sources) {
    const sourceAdapterType = adapterTypeForNode(source, options.profile);
    if (options.profile && sourceAdapterType !== options.profile.adapterType) profileForAdapterType(options.profile, sourceAdapterType);
    if (sourceAdapterType === "lakecompute" && options.profile?.adapterType !== "lakecompute") {
      throw new DbtError(
        "A source cannot select adapter: lakecompute; Lake Compute reads tables through a catalog. Set catalog_name on the source or select a warehouse adapter.",
        { code: "INVALID_ADAPTER_TYPE", filePath: source.originalFilePath },
      );
    }
    source.adapter = sourceAdapterType;
    const sourceProfile = options.profile
      ? sourceAdapterType === options.profile.adapterType
        ? options.profile
        : profileForAdapterType(options.profile, sourceAdapterType)
      : undefined;
    const definition = options.discovered.sourceDefinitions.get(`${source.packageName}.${source.sourceName}.${source.name}`);
    if (!source.databaseExplicit) source.database = sourceProfile?.database ?? null;
    if (!source.schemaExplicit) source.schema = sourceProfile?.schema ?? "main";
    if (definition) {
      definition.database = source.database;
      definition.schema = source.schema;
    }
  }
  const priorFailureIds = new Set(options.compileErrors?.map(({ node }) => node.uniqueId) ?? []);
  const firstPassFailureIds = new Set(priorFailureIds);
  const canContinueAfterRenderError = options.continueOnError === true && options.compileErrors !== undefined && options.compileSkippedIds !== undefined;
  const recordRenderFailure = (node: DbtNode, error: unknown): void => {
    if (!canContinueAfterRenderError || !options.compileErrors) throw error;
    firstPassFailureIds.add(node.uniqueId);
    if (!options.compileErrors.some((failure) => failure.node.uniqueId === node.uniqueId)) {
      options.compileErrors.push({ node, error });
    }
  };

  for (const node of projectNodes) {
    if (cachedNodeIds.has(node.uniqueId)) continue;
    if (priorFailureIds.has(node.uniqueId) || options.compileSkippedIds?.has(node.uniqueId)) continue;
    if (node.resourceType === "seed") {
      try {
        node.adapter = adapterTypeForNode(node, options.profile);
      } catch (error) {
        recordRenderFailure(node, error);
      }
      continue;
    }
    node.unrenderedConfig ??= { ...node.config };
    const staticTemplate =
      staticParserEnabled && node.resourceType === "model" && node.language === "sql" ? extractStaticModelTemplate(node.rawCode) : undefined;
    const initialDependencies = staticTemplate === undefined ? undefined : [...node.dependsOn];
    if (staticTemplate !== undefined) node.dependsOn = [];
    try {
      const initialAdapterType = adapterTypeForNode(node, options.profile);
      node.adapter = initialAdapterType;
      let renderedConfig: ReturnType<TemplateRenderer["render"]> =
        node.resourceType === "model" && node.language === "python"
          ? { sql: node.rawCode, runQueries: [], refs: [], sources: [], functionRefs: [], config: node.config }
          : rendererForNode(node, false).render(node, staticTemplate ?? node.rawCode);
      node.config = renderedConfig.config;
      const renderedAdapterType = adapterTypeForNode(node, options.profile);
      node.adapter = renderedAdapterType;
      if (renderedAdapterType !== initialAdapterType && !(node.resourceType === "model" && node.language === "python")) {
        node.dependsOn = [];
        renderedConfig = rendererForNode(node, false).render(node, staticTemplate ?? node.rawCode);
        node.config = renderedConfig.config;
        node.adapter = adapterTypeForNode(node, options.profile);
      }
      if (staticTemplate !== undefined && options.compile === false) {
        staticParseResults.set(node.uniqueId, { rendered: renderedConfig, dependsOn: [...node.dependsOn] });
      }
      node.tags = [...new Set([...node.tags, ...(renderedConfig.config.tags ?? [])])];
      node.alias = typeof renderedConfig.config.alias === "string" ? renderedConfig.config.alias : node.alias;
      node.database =
        renderedConfig.config.database === null || typeof renderedConfig.config.database === "string" ? renderedConfig.config.database : node.database;
    } catch (error) {
      if (initialDependencies) node.dependsOn = initialDependencies;
      recordRenderFailure(node, error);
    }
  }

  for (const node of projectNodes) {
    if (node.resourceType !== "model" && node.resourceType !== "seed") continue;
    if (firstPassFailureIds.has(node.uniqueId) || options.compileSkippedIds?.has(node.uniqueId)) continue;
    const selectedForExecution =
      options.selectedResources?.has(node.uniqueId) === true ||
      options.selectedIds?.has(node.uniqueId) === true ||
      options.executeIds?.has(node.uniqueId) === true;
    try {
      const target = propagationTargetForNode(node, options.profile, options.discovered);
      if (target === undefined) delete node.effectivePropagationTarget;
      else node.effectivePropagationTarget = target;
      if (target === "bigquery" || target === "databricks") node.canonicalRelationAdapter = target;
      else delete node.canonicalRelationAdapter;
    } catch (error) {
      delete node.effectivePropagationTarget;
      delete node.canonicalRelationAdapter;
      if (selectedForExecution) recordRenderFailure(node, error);
    }
  }

  const defaultSchema = options.profile?.schema ?? "main";
  for (const node of projectNodes) {
    if (cachedNodeIds.has(node.uniqueId)) continue;
    if (firstPassFailureIds.has(node.uniqueId) || options.compileSkippedIds?.has(node.uniqueId)) continue;
    if (node.resourceType !== "model" && node.resourceType !== "seed" && node.resourceType !== "snapshot" && node.resourceType !== "function") continue;
    try {
      const targetSchema = node.resourceType === "snapshot" ? (node.config.target_schema ?? node.config.targetSchema) : undefined;
      if (typeof targetSchema === "string") {
        node.schema = targetSchema;
        continue;
      }
      const nodeProfile = options.profile
        ? adapterTypeForNode(node, options.profile) === options.profile.adapterType
          ? options.profile
          : profileForAdapterType(options.profile, adapterTypeForNode(node, options.profile))
        : undefined;
      const nodeDefaultSchema = nodeProfile?.schema ?? defaultSchema;
      node.schema = nodeDefaultSchema;
      const customSchema = typeof node.config.schema === "string" ? node.config.schema : undefined;
      node.schema = rendererForNode(node, false).renderSchemaName(node, customSchema, nodeDefaultSchema);
    } catch (error) {
      recordRenderFailure(node, error);
    }
  }

  const shouldPopulateRelationCache = options.execute && populateRelationCache && (options.which !== "compile" || introspectEnabled);
  if (shouldPopulateRelationCache) {
    const cacheableNodes = [
      ...options.discovered.nodes.filter((node) => ["model", "seed", "snapshot", "test"].includes(node.resourceType)),
      ...options.discovered.sources.filter((node) => node.config.enabled !== false),
    ].filter((node) => !cacheSelectedOnly || options.selectedResources === undefined || options.selectedResources.has(node.uniqueId));
    const refreshIntervalsByAdapter = new Map<string, Map<string, number>>();
    for (const node of [...options.discovered.nodes, ...options.discovered.sources]) {
      if (node.resourceType !== "model" && node.resourceType !== "snapshot" && node.resourceType !== "source") continue;
      const adapterType = adapterTypeForNode(node, options.profile);
      const profile = options.profile
        ? adapterType === options.profile.adapterType
          ? options.profile
          : profileForAdapterType(options.profile, adapterType)
        : undefined;
      const identifier = node.resourceType === "source" ? node.identifier : node.alias;
      const key = relationCacheKey({
        database: node.database ?? profile?.database ?? null,
        schema: node.schema ?? profile?.schema ?? "main",
        identifier,
      });
      const interval = parseSchemaRefreshInterval(node.config.sync?.schema_refresh_interval, `${node.uniqueId}.sync.schema_refresh_interval`);
      if (interval === undefined) continue;
      const intervals = refreshIntervalsByAdapter.get(adapterType) ?? new Map<string, number>();
      const current = intervals.get(key);
      intervals.set(key, current === undefined ? interval : Math.min(current, interval));
      refreshIntervalsByAdapter.set(adapterType, intervals);
    }
    await Promise.all(
      [...relationAdapters].map(([adapterType]) =>
        loadSchemaCache(
          options.project,
          options.profile,
          adapterType,
          relationCacheForAdapter(adapterType),
          refreshIntervalsByAdapter.get(adapterType) ?? new Map(),
        ),
      ),
    );
    const schemas = new Map<string, { adapter: DbtAdapter; database: string | null; schema: string }>();
    for (const node of cacheableNodes) {
      const adapterType = adapterTypeForNode(node, options.profile);
      const nodeAdapter = options.adapters?.get(adapterType) ?? (options.adapter?.type === adapterType ? options.adapter : undefined);
      if (!nodeAdapter?.listRelationsInSchema) continue;
      const nodeProfile = options.profile
        ? adapterType === options.profile.adapterType
          ? options.profile
          : profileForAdapterType(options.profile, adapterType)
        : undefined;
      const schema = node.schema ?? nodeProfile?.schema ?? "main";
      const database = node.database ?? nodeProfile?.database ?? null;
      schemas.set(JSON.stringify([adapterType, database, schema]), { adapter: nodeAdapter, database, schema });
    }
    for (const { adapter, database, schema } of schemas.values()) {
      const listRelationsInSchema = adapter.listRelationsInSchema;
      if (!listRelationsInSchema) continue;
      const relationCache = relationCacheForAdapter(adapter.type);
      for (const key of relationCache.metadata.keys()) {
        try {
          const parts = JSON.parse(key) as unknown[];
          if (parts[1] === schema && (database === null || parts[0] === database)) {
            relationCache.metadata.delete(key);
            relationCache.metadataCachedAt?.delete(key);
          }
        } catch {}
      }
      const relations = await listRelationsInSchema.call(adapter, { database, schema });
      for (const relation of relations) {
        const key = relationCacheKey(relation);
        relationCache.metadata.set(key, { type: relation.type });
        relationCache.metadataCachedAt?.set(key, Date.now());
      }
    }
  }

  const compileOrder =
    options.continueOnError && options.preparsedGraph
      ? options.preparsedGraph.topologicalSort().filter((node): node is DbtNode => "rawCode" in node)
      : options.executeIds
        ? [
            ...options.discovered.nodes.filter((node) => !options.executeIds?.has(node.uniqueId)),
            ...new DependencyGraph<DbtNode | DbtSourceNode>([...options.discovered.nodes, ...options.discovered.sources])
              .topologicalSort(options.executeIds)
              .filter((node): node is DbtNode => "rawCode" in node),
          ]
        : options.discovered.nodes;
  for (const node of compileOrder) {
    if (cachedNodeIds.has(node.uniqueId)) continue;
    if (firstPassFailureIds.has(node.uniqueId) || options.compileSkippedIds?.has(node.uniqueId)) continue;
    const previousDependencies = [...node.dependsOn];
    try {
      if (node.resourceType === "seed") continue;
      const staticResult = options.compile ? undefined : staticParseResults.get(node.uniqueId);
      const executeNode = options.execute === true && (options.executeIds === undefined || options.executeIds.has(node.uniqueId));
      const nodeRenderer = rendererForNode(node, false);
      const nodeExecutionRenderer = executeNode ? rendererForNode(node, true) : undefined;
      const pythonModel = node.resourceType === "model" && node.language === "python";
      let rendered: ReturnType<TemplateRenderer["render"]>;
      if (staticResult) {
        node.dependsOn = [...staticResult.dependsOn];
        rendered = staticResult.rendered;
      } else {
        node.dependsOn = [];
        rendered = await (pythonModel
          ? executeNode
            ? nodeExecutionRenderer!.render(node, pythonModelReferenceTemplate(node.rawCode))
            : nodeRenderer.render(node, pythonModelReferenceTemplate(node.rawCode))
          : executeNode
            ? nodeExecutionRenderer!.renderExecuting(node)
            : nodeRenderer.render(node));
      }
      let refs = rendered.refs;
      let sources = rendered.sources;
      let functionRefs = rendered.functionRefs;
      if (node.resourceType === "function") {
        for (const overload of node.functionOverloads ?? []) {
          const overloadRendered = executeNode
            ? await nodeExecutionRenderer!.renderExecuting(node, overload.rawCode)
            : nodeRenderer.render(node, overload.rawCode);
          refs = mergeReferences(refs, overloadRendered.refs);
          sources = mergeReferences(sources, overloadRendered.sources);
          functionRefs = mergeReferences(functionRefs, overloadRendered.functionRefs);
          if (options.compile) overload.compiledCode = overloadRendered.sql;
        }
      }
      const constraintRefs: DbtRef[] = [];
      const constraintSources: Array<[string, string]> = [];
      for (const constraint of constraintsFor(node)) {
        const references = resolveConstraintRelation(node, constraint, options.discovered, nodeRenderer);
        constraintRefs.push(...references.refs);
        constraintSources.push(...references.sources);
      }
      node.config = rendered.config;
      if (node.resourceType === "model") {
        validateFreshnessMeasurementMethod({
          resourceName: `model ${node.name}`,
          freshness: rendered.config.freshness,
          loadedAtField: rendered.config.loaded_at_field,
          loadedAtQuery: rendered.config.loaded_at_query,
          filePath: node.originalFilePath,
        });
      }
      node.tags = [...new Set([...node.tags, ...(rendered.config.tags ?? [])])];
      node.refs = mergeReferences(refs, constraintRefs);
      node.sources = mergeReferences(sources, constraintSources);
      node.functionRefs = functionRefs;
      if (options.compile) node.compiledCode = pythonModel ? node.rawCode : rendered.sql;
      node.alias = typeof rendered.config.alias === "string" ? rendered.config.alias : node.alias;
      node.database = rendered.config.database === null || typeof rendered.config.database === "string" ? rendered.config.database : node.database;
      node.buildPath = path.relative(options.project.root, compiledModelPath(options.project, node)).split(path.sep).join("/");
    } catch (error) {
      if (!canContinueAfterRenderError || !options.compileErrors || !options.compileSkippedIds) throw error;
      node.dependsOn = previousDependencies;
      recordRenderFailure(node, error);
      for (const descendantId of options.preparsedGraph?.descendants([node.uniqueId]) ?? []) options.compileSkippedIds.add(descendantId);
    }
  }

  const resourceById = new Map([...options.discovered.nodes, ...options.discovered.sources].map((resource) => [resource.uniqueId, resource]));
  for (const node of options.discovered.nodes) {
    for (const constraint of constraintsFor(node)) {
      if (!constraint.toUniqueId) continue;
      const target = resourceById.get(constraint.toUniqueId);
      if (!target) continue;
      constraint.toRelation = {
        database: target.database,
        schema: target.schema,
        identifier: target.resourceType === "source" ? target.identifier : target.alias,
      };
    }
    if (node.resourceType === "model")
      validateModelContractConfiguration(node, String(node.config.materialized ?? "view"), options.profile?.adapterType ?? options.adapter?.type);
  }

  const nodeById = new Map(options.discovered.nodes.map((node) => [node.uniqueId, node]));
  for (const node of options.discovered.nodes) {
    const groupName = node.config.group;
    if (groupName === undefined || groupName === null) {
      delete node.groupUniqueId;
    } else {
      if (typeof groupName !== "string" || groupName.length === 0)
        throw new DbtError(`Resource ${node.uniqueId} must use a group name`, { code: "INVALID_GROUP_REFERENCE", filePath: node.originalFilePath });
      const candidates = options.discovered.groups.filter((group) => group.name === groupName);
      const samePackage = candidates.filter((group) => group.packageName === node.packageName);
      const rootPackage = candidates.filter((group) => group.packageName === options.project.config.name);
      const selected = samePackage.length > 0 ? samePackage : rootPackage;
      if (selected.length !== 1)
        throw new DbtError(`Resource ${node.uniqueId} references ${selected.length === 0 ? "unknown" : "ambiguous"} group ${groupName}`, {
          code: selected.length === 0 ? "GROUP_NOT_FOUND" : "GROUP_AMBIGUOUS",
          filePath: node.originalFilePath,
        });
      node.groupUniqueId = selected[0]!.uniqueId;
    }

    const access = node.config.access;
    if (node.resourceType === "model" && access !== undefined && !["private", "protected", "public"].includes(String(access))) {
      throw new DbtError(`Model ${node.uniqueId} access must be private, protected, or public`, {
        code: "INVALID_MODEL_ACCESS",
        filePath: node.originalFilePath,
      });
    }
    if (node.resourceType === "model" && access === "public" && node.config.materialized === "ephemeral") {
      throw new DbtError(`Ephemeral model ${node.uniqueId} cannot have public access`, { code: "INVALID_MODEL_ACCESS", filePath: node.originalFilePath });
    }
    if (node.resourceType === "model" && access === "private" && !node.groupUniqueId) {
      throw new DbtError(`Private model ${node.uniqueId} must belong to a group`, { code: "PRIVATE_MODEL_WITHOUT_GROUP", filePath: node.originalFilePath });
    }
  }
  const resourceProjectsByPackageName = new Map(options.discovered.resourceProjects.map((resourceProject) => [resourceProject.config.name, resourceProject]));
  for (const node of options.discovered.nodes) {
    for (const dependencyId of node.dependsOn) {
      const target = nodeById.get(dependencyId);
      if (target?.resourceType !== "model") continue;
      if (target.config.access === "private" && target.groupUniqueId !== node.groupUniqueId) {
        throw new DbtError(`Model ${node.uniqueId} cannot reference private model ${target.uniqueId} outside its group`, {
          code: "REF_ACCESS_DENIED",
          filePath: node.originalFilePath,
        });
      }
      const targetProject = resourceProjectsByPackageName.get(target.packageName);
      if (node.packageName !== target.packageName && targetProject?.config.raw["restrict-access"] === true && target.config.access !== "public") {
        const access = typeof target.config.access === "string" ? target.config.access : "protected";
        throw new DbtError(
          `Model ${node.uniqueId} cannot reference ${access} model ${target.uniqueId} from package ${target.packageName} because the package restricts access to public models`,
          { code: "REF_ACCESS_DENIED", filePath: node.originalFilePath },
        );
      }
    }
  }

  const graph = new DependencyGraph<DbtNode | DbtSourceNode>([...options.discovered.nodes, ...options.discovered.sources]);
  const staticAnalysisNodes = new Set(options.selectedIds ?? options.selectedResources ?? graph.topologicalSort().map((node) => node.uniqueId));
  for (const ancestorId of graph.ancestors(staticAnalysisNodes)) staticAnalysisNodes.add(ancestorId);
  const nodesForStaticAnalysis = graph.topologicalSort(staticAnalysisNodes);
  const staticAnalysisRank: Record<StaticAnalysisMode, number> = { strict: 0, baseline: 1, off: 2 };
  const staticAnalysisModes = new Map<string, StaticAnalysisMode>();
  const staticAnalysisNodesById = new Map(nodesForStaticAnalysis.map((node) => [node.uniqueId, node]));
  for (const node of nodesForStaticAnalysis) {
    if (!("rawCode" in node)) continue;
    const configuredMode = options.staticAnalysis ?? node.config.staticAnalysis ?? "baseline";
    const parentModes = node.dependsOn
      .map((dependency) => staticAnalysisNodesById.get(dependency))
      .filter((parent): parent is DbtNode => parent !== undefined && (parent.resourceType === "model" || parent.resourceType === "snapshot"))
      .map((parent) => staticAnalysisModes.get(parent.uniqueId))
      .filter((mode): mode is StaticAnalysisMode => mode !== undefined);
    const parentLimit =
      parentModes.length === 0
        ? "strict"
        : parentModes.reduce<StaticAnalysisMode>(
            (leastStrict, parentMode) => (staticAnalysisRank[parentMode] > staticAnalysisRank[leastStrict] ? parentMode : leastStrict),
            "strict",
          );
    const mode = staticAnalysisRank[configuredMode] < staticAnalysisRank[parentLimit] ? parentLimit : configuredMode;
    staticAnalysisModes.set(node.uniqueId, mode);
  }
  const strictAnalysisRequested = [...staticAnalysisModes.values()].includes("strict");
  const udfSqlSourcesByAdapter = new Map<string, string[]>();
  const appendUdfSqlSource = (adapterType: string, sql: string): void => {
    udfSqlSourcesByAdapter.set(adapterType, [...(udfSqlSourcesByAdapter.get(adapterType) ?? []), sql]);
  };
  if (options.compile && !options.skipStaticAnalysis && options.which !== "run-operation" && strictAnalysisRequested) {
    for (const hook of renderedProjectHooks.values()) {
      if (hook.phase === "on-run-start") appendUdfSqlSource(hook.adapterType, hook.sql);
    }
    for (const node of nodesForStaticAnalysis) {
      if (node.resourceType !== "model") continue;
      const sqlHeader = node.config.sql_header ?? node.config.sqlHeader;
      if (typeof sqlHeader !== "string" || sqlHeader.trim().length === 0) continue;
      const headerNode = {
        ...node,
        unrenderedConfig: node.config,
        dependsOn: [...node.dependsOn],
        refs: [...node.refs],
        sources: [...node.sources],
        functionRefs: [...(node.functionRefs ?? [])],
      };
      const renderedHeader = rendererForNode(node, false).render(headerNode, sqlHeader).sql;
      appendUdfSqlSource(node.adapter ?? adapterTypeForNode(node, options.profile), renderedHeader);
    }
  }
  udfSqlSourcesByDiscovery.set(options.discovered, udfSqlSourcesByAdapter);
  if (canContinueAfterRenderError && options.compileErrors && options.compileSkippedIds) {
    for (const { node } of options.compileErrors) {
      for (const descendantId of graph.descendants([node.uniqueId])) options.compileSkippedIds.add(descendantId);
    }
  }
  graph.topologicalSort();
  if (shouldPopulateRelationCache) {
    await Promise.all(
      [...relationAdapters].map(([adapterType]) => saveSchemaCache(options.project, options.profile, adapterType, relationCacheForAdapter(adapterType))),
    );
  }
  return graph;
}

async function remoteSchemaColumnsForAnalysis(options: {
  project: DbtProject;
  profile?: DbtProfile;
  adapter?: DbtAdapter;
  adapters?: ReadonlyMap<string, DbtAdapter>;
  allNodes: DbtNode[];
  sources: DbtSourceNode[];
  analysisIds: ReadonlySet<string>;
  execute: boolean;
}): Promise<Map<string, DbtAdapterColumn[]>> {
  const resources: Array<DbtNode | DbtSourceNode> = [...options.allNodes, ...options.sources];
  const targets = resources.filter((node) => {
    if (!options.analysisIds.has(node.uniqueId)) return false;
    if (node.resourceType === "source") return node.config.enabled !== false && node.config.schemaOrigin !== "local";
    return (
      (node.resourceType === "snapshot" && node.config.schemaOrigin !== "local") ||
      (node.resourceType === "model" &&
        (node.config.materialized === "incremental" || node.config.materialized === "distributed_incremental") &&
        node.config.schemaOrigin !== "local")
    );
  });
  const caches = new Map<string, DbtRelationCache>();
  const intervalsByAdapter = new Map<string, Map<string, number>>();
  const targetRelations = new Map<
    string,
    { adapterType: string; key: string; relation: { database: string | null; schema: string; identifier: string }; resources: Array<DbtNode | DbtSourceNode> }
  >();
  const profileFor = (adapterType: string): DbtProfile | undefined =>
    options.profile ? (adapterType === options.profile.adapterType ? options.profile : profileForAdapterType(options.profile, adapterType)) : undefined;
  for (const node of resources) {
    if (node.resourceType !== "model" && node.resourceType !== "snapshot" && node.resourceType !== "source") continue;
    const adapterType = adapterTypeForNode(node, options.profile);
    const nodeProfile = profileFor(adapterType);
    const relation = {
      database: node.database ?? nodeProfile?.database ?? null,
      schema: node.schema ?? nodeProfile?.schema ?? "main",
      identifier: node.resourceType === "source" ? node.identifier : node.alias,
    };
    const key = relationCacheKey(relation);
    const interval = parseSchemaRefreshInterval(node.config.sync?.schema_refresh_interval, `${node.uniqueId}.sync.schema_refresh_interval`);
    if (interval !== undefined) {
      const intervals = intervalsByAdapter.get(adapterType) ?? new Map<string, number>();
      const current = intervals.get(key);
      intervals.set(key, current === undefined ? interval : Math.min(current, interval));
      intervalsByAdapter.set(adapterType, intervals);
    }
    if (!targets.includes(node)) continue;
    const targetKey = `${adapterType}:${key}`;
    const target = targetRelations.get(targetKey);
    if (target) target.resources.push(node);
    else targetRelations.set(targetKey, { adapterType, key, relation, resources: [node] });
  }

  for (const { adapterType } of targetRelations.values()) {
    if (caches.has(adapterType)) continue;
    const cache: DbtRelationCache = {
      metadata: new Map(),
      columns: new Map(),
      metadataCachedAt: new Map(),
      columnsCachedAt: new Map(),
    };
    await loadSchemaCache(options.project, options.profile, adapterType, cache, intervalsByAdapter.get(adapterType) ?? new Map());
    caches.set(adapterType, cache);
  }

  const columnsByResource = new Map<string, DbtAdapterColumn[]>();
  const changedAdapters = new Set<string>();
  for (const target of targetRelations.values()) {
    const cache = caches.get(target.adapterType)!;
    let columns = cache.columns.get(target.key);
    if (columns === undefined && options.execute) {
      const adapter = options.adapters?.get(target.adapterType) ?? (options.adapter?.type === target.adapterType ? options.adapter : undefined);
      if (adapter) {
        const relationResource = target.resources[0]!;
        try {
          if (relationResource.resourceType !== "source" && !(await adapter.relationExists(target.relation))) continue;
          columns = await adapter.getColumnsInRelation(target.relation);
        } catch (error) {
          throw new DbtError(
            `Could not read the warehouse schema for ${relationResource.uniqueId}: ${error instanceof Error ? error.message : String(error)}`,
            {
              code: "SCHEMA_INTROSPECTION_FAILED",
              filePath: relationResource.originalFilePath,
              cause: error,
            },
          );
        }
        cache.columns.set(target.key, columns);
        cache.columnsCachedAt?.set(target.key, Date.now());
        changedAdapters.add(target.adapterType);
      }
    }
    if (columns !== undefined) {
      for (const resource of target.resources) columnsByResource.set(resource.uniqueId, columns);
    }
  }
  await Promise.all([...changedAdapters].map((adapterType) => saveSchemaCache(options.project, options.profile, adapterType, caches.get(adapterType)!)));
  return columnsByResource;
}

async function writeManifest(
  discovered: DiscoveredProject,
  project: DbtProject,
  options: {
    adapter?: DbtAdapter;
    adapters?: ReadonlyMap<string, DbtAdapter>;
    profile?: DbtProfile;
    adapterType?: string;
    invocationId?: string;
    invocationStartedAt?: Date;
    runtimeFlags?: Readonly<Record<string, unknown>>;
  } = {},
): Promise<string> {
  const { adapter, profile, runtimeFlags, ...manifestOptions } = options;
  const manifest = buildManifest(discovered, {
    ...manifestOptions,
    ...(adapter ? { adapter } : {}),
    ...(profile ? { targetDatabase: profile.database, targetSchema: profile.schema } : {}),
  });
  const manifestPath = path.resolve(project.root, project.config.targetPath, "manifest.json");
  await mkdir(path.dirname(manifestPath), { recursive: true });
  const writeJson = resolveWriteJsonFlag({
    runtimeValue: runtimeFlags?.WRITE_JSON,
    projectFlags: project.config.raw.flags,
    userSettingsFlags: runtimeFlags?.USER_SETTINGS_FLAGS,
    profileConfig: profile?.globalConfig,
  });
  if (writeJson) await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  const semanticManifest = buildSemanticManifest(discovered, manifest, adapter, options.adapters);
  await writeFile(path.join(path.dirname(manifestPath), "semantic_manifest.json"), `${JSON.stringify(semanticManifest, null, 2)}\n`, "utf8");
  const osi = buildOsiDocument(semanticManifest);
  await writeFile(path.join(path.dirname(manifestPath), "osi_document.json"), `${JSON.stringify(osi.document, null, 2)}\n`, "utf8");
  for (const issue of osi.issues) {
    const message = `I078 ${issue.code} ${issue.elementName}`;
    emitDbtWarning("OsiConversionIssue", message, `WARN ${message}`);
  }
  return manifestPath;
}

async function parseProjectInternal(options: {
  discovered: DiscoveredProject;
  project: DbtProject;
  profile?: DbtProfile;
  adapter?: DbtAdapter;
  variables?: Record<string, unknown>;
  invocationId?: string;
  invocationStartedAt?: Date;
  fullRefresh?: boolean;
  failFast?: boolean;
  empty?: boolean;
  storeFailures?: boolean;
  which?: string;
  runtimeFlags?: Readonly<Record<string, unknown>>;
  continueOnError?: boolean;
}): Promise<ParseResult> {
  const runtimeFlags = await runtimeFlagsWithUserSettings(options.runtimeFlags);
  const errors: CompileFailure[] = [];
  const skippedIds = new Set<string>();
  const adapterType = options.profile?.adapterType ?? options.adapter?.type;
  const defaultAdapterType = options.profile?.defaultAdapterType ?? options.profile?.adapterType ?? options.adapter?.type ?? "duckdb";
  const relationAdapters = new Map<string, DbtAdapter>();
  if (options.adapter) {
    options.adapter.setProjectQuotingPolicy?.(projectQuotingPolicyForAdapter(options.project.config, options.adapter.type, defaultAdapterType));
    relationAdapters.set(options.adapter.type, options.adapter);
  }
  const ownedAdapters: DbtAdapter[] = [];
  try {
    if (options.profile) {
      const adapterTypes = new Set<string>([
        options.profile.defaultAdapterType ?? options.profile.adapterType,
        ...Object.keys(options.profile.adapters ?? {}).map((type) => type.trim().toLowerCase()),
      ]);
      for (const type of adapterTypes) {
        if (relationAdapters.has(type)) continue;
        const adapterProfile = type === options.profile.adapterType ? options.profile : profileForAdapterType(options.profile, type);
        const relationAdapter = await createAdapterForProfile(adapterProfile, { baseDirectory: options.project.root });
        if (!relationAdapter) continue;
        relationAdapter.setProjectQuotingPolicy?.(
          projectQuotingPolicyForAdapter(options.project.config, type, options.profile.defaultAdapterType ?? options.profile.adapterType),
        );
        relationAdapters.set(type, relationAdapter);
        ownedAdapters.push(relationAdapter);
      }
    }
  } catch (error) {
    await Promise.allSettled(ownedAdapters.map((relationAdapter) => relationAdapter.close()));
    throw error;
  }
  try {
    const partialParseNodeCache = options.continueOnError
      ? undefined
      : await preparePartialParseNodeCache(options.discovered, {
          project: options.project,
          ...(options.profile ? { profile: options.profile } : {}),
          ...(adapterType === undefined ? {} : { adapterType }),
          ...(options.variables ? { variables: options.variables } : {}),
          ...(options.fullRefresh === undefined ? {} : { fullRefresh: options.fullRefresh }),
          ...(options.failFast === undefined ? {} : { failFast: options.failFast }),
          ...(options.empty === undefined ? {} : { empty: options.empty }),
          ...(options.storeFailures === undefined ? {} : { storeFailures: options.storeFailures }),
          ...(options.which ? { which: options.which } : {}),
          runtimeFlags,
          ...(options.invocationId ? { invocationId: options.invocationId } : {}),
          ...(options.invocationStartedAt ? { invocationStartedAt: options.invocationStartedAt } : {}),
        });
    const graph = await renderProject({
      ...options,
      ...(relationAdapters.size > 0 ? { adapters: relationAdapters } : {}),
      runtimeFlags,
      ...(partialParseNodeCache ? { partialParseNodeCache } : {}),
      ...(options.continueOnError ? { continueOnError: true, compileErrors: errors, compileSkippedIds: skippedIds } : {}),
      compile: false,
    });
    const manifestPath = await writeManifest(options.discovered, options.project, {
      ...(options.adapter ? { adapter: options.adapter } : {}),
      adapters: relationAdapters,
      ...(options.profile ? { profile: options.profile } : {}),
      ...(options.profile ? { adapterType: options.profile.adapterType } : {}),
      ...(options.invocationId ? { invocationId: options.invocationId } : {}),
      ...(options.invocationStartedAt ? { invocationStartedAt: options.invocationStartedAt } : {}),
      runtimeFlags,
    });
    if (partialParseNodeCache && errors.length === 0 && skippedIds.size === 0) {
      await saveParsedNodeCache(options.discovered, partialParseNodeCache, [
        ...options.discovered.nodes,
        ...options.discovered.disabledNodes,
        ...options.discovered.sources,
      ]);
    }
    return {
      graph,
      manifestPath,
      resourceCount:
        options.discovered.nodes.length +
        options.discovered.sources.length +
        options.discovered.unitTests.length +
        options.discovered.exposures.length +
        options.discovered.semanticModels.length +
        options.discovered.metrics.length +
        options.discovered.savedQueries.length +
        options.discovered.checks.length,
      errors,
      skippedIds,
    };
  } finally {
    await Promise.allSettled(ownedAdapters.map((relationAdapter) => relationAdapter.close()));
  }
}

export async function parseProject(options: Parameters<typeof parseProjectInternal>[0]): Promise<ParseResult> {
  return withCompilerTelemetry("parse", options.which ?? "parse", () => parseProjectInternal(options));
}

async function compileProjectInternal(options: {
  discovered: DiscoveredProject;
  project: DbtProject;
  profile?: DbtProfile;
  adapter?: DbtAdapter;
  adapters?: ReadonlyMap<string, DbtAdapter>;
  stateSelectors?: StateSelectorMap;
  namedSelectors?: NamedSelectorMap;
  select?: string;
  exclude?: string;
  resourceTypes?: string[];
  selectedIds?: ReadonlySet<string>;
  selectedResources?: ReadonlySet<string>;
  variables?: Record<string, unknown>;
  incrementalModels?: ReadonlySet<string>;
  deferredRelations?: ReadonlyMap<string, DeferredRelation>;
  defer?: boolean;
  favorState?: boolean;
  invocationId?: string;
  invocationStartedAt?: Date;
  fullRefresh?: boolean;
  failFast?: boolean;
  empty?: boolean;
  storeFailures?: boolean;
  which?: string;
  runtimeFlags?: Readonly<Record<string, unknown>>;
  execute?: boolean;
  preparsedGraph?: DependencyGraph<DbtNode | DbtSourceNode>;
  continueOnError?: boolean;
  preparseErrors?: readonly CompileFailure[];
  preparseSkippedIds?: ReadonlySet<string>;
  staticAnalysis?: StaticAnalysisMode;
  skipStaticAnalysis?: boolean;
}): Promise<CompileResult> {
  options = { ...options, runtimeFlags: await runtimeFlagsWithUserSettings(options.runtimeFlags) };
  const { discovered, project } = options;
  const projectFlagsValue = project.config.raw.flags;
  const projectFlags =
    typeof projectFlagsValue === "object" && projectFlagsValue !== null && !Array.isArray(projectFlagsValue)
      ? (projectFlagsValue as Record<string, unknown>)
      : {};
  const userSettingsValue = options.runtimeFlags?.USER_SETTINGS_FLAGS;
  const userSettingsFlags =
    typeof userSettingsValue === "object" && userSettingsValue !== null && !Array.isArray(userSettingsValue)
      ? (userSettingsValue as Record<string, unknown>)
      : {};
  const introspectEnabled = runtimeBooleanFlag(
    { runtimeFlags: options.runtimeFlags, projectFlags, userSettingsFlags, profile: options.profile },
    "INTROSPECT",
    "introspect",
    true,
  );
  let graph: DependencyGraph<DbtNode | DbtSourceNode>;
  const compileErrors: CompileFailure[] = [...(options.preparseErrors ?? [])];
  const compileSkippedIds = new Set(options.preparseSkippedIds ?? []);
  if (options.execute) {
    const parsedGraph =
      options.preparsedGraph ??
      (await renderProject({ ...options, defer: false, favorState: false, selectedResources: new Set(), execute: false, compile: false }));
    const selectedBeforeExecution =
      options.selectedIds ?? parsedGraph.select(options.select ?? "", options.exclude, options.resourceTypes, options.stateSelectors, options.namedSelectors);
    const executeIds = new Set(selectedBeforeExecution);
    const nodeById = new Map(discovered.nodes.map((node) => [node.uniqueId, node]));
    for (const ancestorId of parsedGraph.ancestors(selectedBeforeExecution)) {
      const ancestor = nodeById.get(ancestorId);
      if (ancestor?.resourceType === "model" && ancestor.config.materialized === "ephemeral") executeIds.add(ancestorId);
    }
    graph = await renderProject({
      ...options,
      ...(options.continueOnError ? { preparsedGraph: parsedGraph, continueOnError: true, compileErrors, compileSkippedIds } : {}),
      deferSelectedIds: selectedBeforeExecution,
      selectedResources: options.selectedResources ?? selectedBeforeExecution,
      executeIds,
      compile: true,
    });
  } else if (options.continueOnError) {
    const parsedGraph = options.preparsedGraph ?? (await renderProject({ ...options, selectedResources: new Set(), compile: false }));
    const selectedResources =
      options.selectedResources ??
      options.selectedIds ??
      parsedGraph.select(options.select ?? "", options.exclude, options.resourceTypes, options.stateSelectors, options.namedSelectors);
    graph = await renderProject({
      ...options,
      preparsedGraph: parsedGraph,
      selectedResources,
      continueOnError: true,
      compileErrors,
      compileSkippedIds,
      compile: true,
    });
  } else {
    const parsedGraph = options.preparsedGraph ?? (await renderProject({ ...options, selectedResources: new Set(), compile: false }));
    const selectedResources =
      options.selectedResources ??
      options.selectedIds ??
      parsedGraph.select(options.select ?? "", options.exclude, options.resourceTypes, options.stateSelectors, options.namedSelectors);
    graph = await renderProject({ ...options, preparsedGraph: parsedGraph, selectedResources, compile: true });
    if (options.defer && options.favorState && options.selectedIds === undefined) {
      const selectedForDeferral = graph.select(options.select ?? "", options.exclude, options.resourceTypes, options.stateSelectors, options.namedSelectors);
      graph = await renderProject({ ...options, deferSelectedIds: selectedForDeferral, selectedResources, compile: true });
    }
  }
  const selectedIds =
    options.selectedIds ?? graph.select(options.select ?? "", options.exclude, options.resourceTypes, options.stateSelectors, options.namedSelectors);
  const ordered = graph.topologicalSort(selectedIds);
  const topologicalNodes = graph.topologicalSort();
  const sqlParseSettings = normalizeSqlParseSettings(options.runtimeFlags?.SQLPARSE ?? DEFAULT_SQL_PARSE_SETTINGS);
  const failedIds = new Set(compileErrors.map(({ node }) => node.uniqueId));
  for (const node of topologicalNodes) {
    if (node.resourceType === "seed" || node.resourceType === "source" || failedIds.has(node.uniqueId) || compileSkippedIds.has(node.uniqueId)) continue;
    const adapterType = node.adapter ?? options.profile?.adapterType;
    const cteAdapter =
      (adapterType ? options.adapters?.get(adapterType) : undefined) ??
      (adapterType === undefined || adapterType === options.adapter?.type ? options.adapter : undefined);
    node.compiledCode = injectEphemeralCtes(node, discovered, undefined, cteAdapter, sqlParseSettings);
  }

  if (!options.skipStaticAnalysis && options.which !== "run-operation") {
    const analysisIds = new Set(selectedIds);
    for (const ancestorId of graph.ancestors(selectedIds)) analysisIds.add(ancestorId);
    const analysisNodes = graph.topologicalSort(analysisIds).filter((node) => !failedIds.has(node.uniqueId) && !compileSkippedIds.has(node.uniqueId));
    const analysisNodesByAdapter = new Map<string, DbtNode[]>();
    for (const node of analysisNodes) {
      if (!("rawCode" in node)) continue;
      const adapterType = node.adapter ?? adapterTypeForNode(node, options.profile);
      analysisNodesByAdapter.set(adapterType, [...(analysisNodesByAdapter.get(adapterType) ?? []), node]);
    }
    const strictSchemaAnalysis =
      options.staticAnalysis === "strict" ||
      (options.staticAnalysis === undefined && analysisNodes.some((node) => "rawCode" in node && node.config.staticAnalysis === "strict"));
    const udfSqlSourcesByAdapter = udfSqlSourcesByDiscovery.get(discovered) ?? new Map<string, readonly string[]>();
    const remoteColumns = strictSchemaAnalysis
      ? await remoteSchemaColumnsForAnalysis({
          project,
          ...(options.profile ? { profile: options.profile } : {}),
          ...(options.adapter ? { adapter: options.adapter } : {}),
          ...(options.adapters ? { adapters: options.adapters } : {}),
          allNodes: discovered.nodes,
          sources: discovered.sources,
          analysisIds,
          execute: (options.execute ?? false) && introspectEnabled,
        })
      : new Map<string, DbtAdapterColumn[]>();
    for (const [adapterType, nodes] of analysisNodesByAdapter) {
      const analysisProfile = options.profile
        ? adapterType === options.profile.adapterType
          ? options.profile
          : profileForAdapterType(options.profile, adapterType)
        : undefined;
      const analysisQuoting = projectQuotingPolicyForAdapter(
        options.project.config,
        adapterType,
        options.profile?.defaultAdapterType ?? options.profile?.adapterType ?? adapterType,
      );
      analyzeRenderedModels({
        nodes,
        allNodes: discovered.nodes,
        sources: discovered.sources,
        adapterType,
        ...(analysisProfile?.database === undefined ? {} : { defaultDatabase: analysisProfile.database }),
        ...(analysisProfile?.schema === undefined ? {} : { defaultSchema: analysisProfile.schema }),
        snowflakeIgnoreCase: analysisQuoting.snowflake_ignore_case === true,
        remoteColumns,
        udfSqlSources: udfSqlSourcesByAdapter.get(adapterType) ?? [],
        ...(options.staticAnalysis === undefined ? {} : { modeOverride: options.staticAnalysis }),
      });
    }
  }

  for (const node of topologicalNodes) {
    if (node.resourceType === "seed" || node.resourceType === "source" || failedIds.has(node.uniqueId) || compileSkippedIds.has(node.uniqueId)) continue;
    if (!selectedIds.has(node.uniqueId) || node.config.materialized === "ephemeral") continue;
    const outputPath = compiledModelPath(project, node);
    await mkdir(path.dirname(outputPath), { recursive: true });
    await writeFile(outputPath, `${node.compiledCode}\n`, "utf8");
    for (const overload of node.functionOverloads ?? []) {
      if (overload.compiledCode === undefined) continue;
      const overloadOutputPath = path.resolve(project.root, project.config.targetPath, "compiled", node.packageName, "functions", overload.path);
      await mkdir(path.dirname(overloadOutputPath), { recursive: true });
      await writeFile(overloadOutputPath, `${overload.compiledCode}\n`, "utf8");
    }
  }

  const manifestPath = await writeManifest(discovered, project, {
    ...(options.adapter ? { adapter: options.adapter } : {}),
    ...(options.adapters ? { adapters: options.adapters } : {}),
    ...(options.profile ? { profile: options.profile } : {}),
    ...(options.profile ? { adapterType: options.profile.adapterType } : {}),
    ...(options.invocationId ? { invocationId: options.invocationId } : {}),
    ...(options.invocationStartedAt ? { invocationStartedAt: options.invocationStartedAt } : {}),
    ...(options.runtimeFlags === undefined ? {} : { runtimeFlags: options.runtimeFlags }),
  });
  const selected = ordered.filter((node): node is DbtNode => node.resourceType !== "source");
  return {
    selected,
    compiled: selected.filter(
      (node) =>
        node.resourceType !== "seed" && node.config.materialized !== "ephemeral" && !failedIds.has(node.uniqueId) && !compileSkippedIds.has(node.uniqueId),
    ),
    graph,
    manifestPath,
    errors: compileErrors,
    skippedIds: compileSkippedIds,
  };
}

export async function compileProject(options: Parameters<typeof compileProjectInternal>[0]): Promise<CompileResult> {
  const defaultAdapterType = options.profile?.defaultAdapterType ?? options.profile?.adapterType ?? options.adapter?.type ?? "duckdb";
  options.adapter?.setProjectQuotingPolicy?.(projectQuotingPolicyForAdapter(options.project.config, options.adapter.type, defaultAdapterType));
  for (const [adapterType, adapter] of options.adapters ?? []) {
    adapter.setProjectQuotingPolicy?.(projectQuotingPolicyForAdapter(options.project.config, adapterType, defaultAdapterType));
  }
  return withCompilerTelemetry("compile", options.which ?? "compile", () => compileProjectInternal(options));
}
