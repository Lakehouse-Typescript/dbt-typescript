import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { DbtError } from "../core/errors.js";
import { escapeRegExp, JINJA_IDENTIFIER_PATTERN } from "../core/jinja-identifiers.js";
import { parsePythonLiteral, pythonBooleanValue, pythonNumberValue } from "../core/python-literal.js";
import { installJinjaExtensions } from "../core/jinja-extensions.js";
import { emitDbtWarning, emitDbtWarningOnce } from "../core/warnings.js";
import { writeJinjaLog } from "../core/jinja-logging.js";
import { writeCliOutput } from "../core/logging.js";
import { jinjaTojsonFilter } from "../core/jinja-serialization.js";
import { DbtDateTime, dbtDateTimeArithmetic, dbtFormatDateFilter, dbtJinjaModules, type DbtDateFormatKind } from "./jinja-modules.js";
import { dbtLoremIpsum, dbtRandomChoice, dbtRandomRange, extractDbtRandomCall } from "./jinja-random.js";
import { DbtColumn, DbtEventTimeRelation, DbtRelation, relationTypeForMaterialization } from "../core/relation.js";
import type { DbtRelationOptions, RelationQuotePolicy } from "../core/relation.js";
import type {
  DbtAdapter,
  DbtAdapterColumn,
  DbtCatalogDefinition,
  DbtMicrobatchExecution,
  DbtNode,
  DbtProfile,
  DbtProject,
  DbtRef,
  DbtRelationCache,
  DbtRelationMetadata,
  DbtSampleWindow,
  DbtSourceNode,
  DeferredRelation,
  ModelConfig,
  QueryResult,
  RelationParts,
  SourceDefinition,
} from "../core/types.js";
import { relationCacheKey } from "../core/relation-cache.js";
import { DBT_VERSION } from "../core/version.js";
import { dbtMetadataEnvs, isDbtSecretEnvironmentVariable, redactDbtSecretData } from "../config/environment.js";
import { projectQuotingPolicyForAdapter } from "../config/project.js";
import { DEFAULT_SQL_PARSE_SETTINGS } from "../config/sql-parse.js";
import { decodeHTML } from "entities/decode";
import slugifyText from "@sindresorhus/slugify";
import {
  findDocsBlock,
  genericTestMacroBlock,
  type DiscoveredProject,
  type DocsBlockDefinition,
  type GenericTestDefinition,
  type MacroFile,
} from "../project/discover.js";
import { buildManifest, serializeCheck, setProjectHookReferences, type ProjectHookReferenceData } from "../project/manifest.js";
import { mergeGrantsConfig } from "../project/grants-config.js";
import { selectRefCandidates } from "../project/ref-resolution.js";
import { resolveCatalogModelConfig } from "../project/catalogs.js";
import { adapterDispatchPrefixes } from "../project/macro-dependencies.js";
import { adapterTypeForNode, profileForAdapterType } from "../config/profile.js";
import { instrumentTemplateSource, type TemplateSourceSegment, type TemplateSourceTracking } from "./source-map.js";
import nunjucks from "nunjucks";
import { isPair, isScalar, parse as parseYaml, parseDocument, stringify as stringifyYaml, visit as visitYaml } from "yaml";

export interface RenderedModel {
  sql: string;
  runQueries: string[];
  refs: DbtRef[];
  sources: Array<[string, string]>;
  functionRefs: Array<[string, string?]>;
  config: ModelConfig;
  nativeReturnValue?: unknown;
}

export interface RenderedProjectHook {
  phase: "on-run-start" | "on-run-end";
  adapterType: string;
  sql: string;
}

interface RendererOptions {
  discovered: DiscoveredProject;
  adapter?: DbtAdapter;
  adapters?: ReadonlyMap<string, DbtAdapter>;
  profile?: DbtProfile;
  variables?: Record<string, unknown>;
  environmentVariables?: Record<string, string>;
  macroOverrides?: Record<string, unknown>;
  execute?: boolean;
  fullRefresh?: boolean;
  failFast?: boolean;
  empty?: boolean;
  disableEmptyRelationRewrite?: boolean;
  storeFailures?: boolean;
  which?: string;
  runtimeFlags?: Readonly<Record<string, unknown>>;
  relationCache?: DbtRelationCache;
  incrementalModels?: ReadonlySet<string>;
  deferredRelations?: ReadonlyMap<string, DeferredRelation>;
  defer?: boolean;
  favorState?: boolean;
  deferSelectedIds?: ReadonlySet<string>;
  selectedResources?: ReadonlySet<string>;
  threadId?: string;
  relationOverrides?: ReadonlyMap<string, string>;
  infoSchemaTables?: ReadonlyMap<string, string>;
  thisOverride?: string;
  invocationId?: string;
  invocationStartedAt?: Date;
  microbatch?: DbtMicrobatchExecution;
  sample?: DbtSampleWindow;
  captureMacroReturn?: boolean;
  symbolicIntrospection?: boolean;
  emptyIntrospection?: boolean;
  sourceTracking?: TemplateSourceTracking;
  contextOverrides?: Record<string, unknown>;
  queryCommentMode?: boolean;
}

function failFastFlag(options: RendererOptions): boolean {
  if (options.failFast !== undefined) return options.failFast;
  const invocationValue = options.runtimeFlags?.FAIL_FAST;
  if (invocationValue !== undefined) return Boolean(invocationValue);
  const environmentValue = process.env.DBT_ENGINE_FAIL_FAST;
  if (environmentValue !== undefined) return ["1", "true", "yes"].includes(environmentValue.trim().toLowerCase());
  const authoredFlags = options.discovered.project.config.raw.flags;
  const projectFlags =
    typeof authoredFlags === "object" && authoredFlags !== null && !Array.isArray(authoredFlags) ? (authoredFlags as Record<string, unknown>) : {};
  if (typeof projectFlags.fail_fast === "boolean") return projectFlags.fail_fast;
  const userSettings = options.runtimeFlags?.USER_SETTINGS_FLAGS;
  return (
    typeof userSettings === "object" && userSettings !== null && !Array.isArray(userSettings) && (userSettings as Record<string, unknown>).fail_fast === true
  );
}

function flagsContext(options: RendererOptions): Record<string, unknown> {
  const authoredFlags = options.discovered.project.config.raw.flags;
  const projectFlags =
    typeof authoredFlags === "object" && authoredFlags !== null && !Array.isArray(authoredFlags) ? (authoredFlags as Record<string, unknown>) : {};
  const userSettingsValue = options.runtimeFlags?.USER_SETTINGS_FLAGS;
  const userSettingsFlags =
    typeof userSettingsValue === "object" && userSettingsValue !== null && !Array.isArray(userSettingsValue)
      ? (userSettingsValue as Record<string, unknown>)
      : {};
  const profileConfig = options.profile?.globalConfig ?? {};
  const configuredGlobal = (key: string): unknown => projectFlags[key] ?? userSettingsFlags[key] ?? profileConfig[key];
  const defaults: Record<string, unknown> = {
    INDIRECT_SELECTION: configuredGlobal("indirect_selection") ?? "eager",
    PARTIAL_PARSE: configuredGlobal("partial_parse") ?? true,
    STATIC_PARSER: configuredGlobal("static_parser") ?? true,
    BATCH_TESTS: configuredGlobal("batch_tests") ?? false,
    TARGET_PATH: options.discovered.project.config.targetPath,
    DEFER_STATE: undefined,
    WARN_ERROR: configuredGlobal("warn_error") ?? false,
    FULL_REFRESH: false,
    FAIL_FAST: false,
    DEBUG: configuredGlobal("debug") === true,
    QUIET: configuredGlobal("quiet") === true,
    LOG_PATH: configuredGlobal("log_path") ?? "logs",
    LOG_FORMAT: configuredGlobal("log_format") ?? "text",
    LOG_LEVEL: configuredGlobal("log_level") ?? "info",
    LOG_FORMAT_FILE: configuredGlobal("log_format_file") ?? "text",
    LOG_LEVEL_FILE: configuredGlobal("log_level_file") ?? "debug",
    PRINT: configuredGlobal("print") ?? true,
    WRITE_JSON: configuredGlobal("write_json") ?? true,
    STRICT_MODE: false,
    STORE_FAILURES: false,
    FAVOR_STATE: false,
    INTROSPECT: userSettingsFlags.introspect ?? true,
    EMPTY: false,
    STATE_MODIFIED_COMPARE_VARS: false,
    PRINTER_WIDTH: configuredGlobal("printer_width") ?? 80,
    SQLPARSE: DEFAULT_SQL_PARSE_SETTINGS,
  };
  const runtimeFlags: Record<string, unknown> = {
    ...options.runtimeFlags,
    FULL_REFRESH: options.fullRefresh ?? options.runtimeFlags?.FULL_REFRESH ?? false,
    FAIL_FAST: failFastFlag(options),
    EMPTY: options.empty ?? options.runtimeFlags?.EMPTY ?? false,
    STORE_FAILURES: options.storeFailures ?? options.runtimeFlags?.STORE_FAILURES ?? false,
    FAVOR_STATE: options.favorState ?? options.runtimeFlags?.FAVOR_STATE ?? false,
    DEFER: options.defer ?? options.runtimeFlags?.DEFER ?? false,
    WHICH: options.which ?? options.runtimeFlags?.WHICH ?? "compile",
  };
  delete runtimeFlags.USER_SETTINGS_FLAGS;
  if (options.profile?.profileName !== undefined && runtimeFlags.PROFILE === undefined) {
    runtimeFlags.PROFILE = options.profile.profileName;
  }
  if (runtimeFlags.PROFILES_DIR === undefined && options.profile?.profilesPath) {
    runtimeFlags.PROFILES_DIR = path.dirname(options.profile.profilesPath);
  }
  if (runtimeFlags.PROJECT_DIR === undefined) runtimeFlags.PROJECT_DIR = options.discovered.project.root;
  const values = Object.assign(Object.create(null) as Record<string, unknown>, userSettingsFlags, projectFlags, defaults, runtimeFlags);
  const resolvedValues = new Map<string, unknown>();
  for (const layer of [defaults, userSettingsFlags, projectFlags, runtimeFlags]) {
    for (const [key, value] of Object.entries(layer)) resolvedValues.set(key.toLowerCase(), value);
  }
  for (const key of Object.keys(values)) values[key] = resolvedValues.get(key.toLowerCase());
  const keys = Object.keys(values).sort();
  const keyFor = (key: string): string | undefined => {
    if (Object.hasOwn(values, key)) return key;
    return keys.find((candidate) => candidate.toLowerCase() === key.toLowerCase());
  };
  return new Proxy(values, {
    get(target, key, receiver) {
      if (typeof key !== "string") return Reflect.get(target, key, receiver);
      const match = keyFor(key);
      return match === undefined ? undefined : target[match];
    },
    has(target, key) {
      return typeof key === "string" ? keyFor(key) !== undefined : Reflect.has(target, key);
    },
  });
}

interface RuntimeJinjaContext {
  ctx?: Record<string, unknown>;
  getVariables?: () => Record<string, unknown>;
}

interface RuntimeJinjaFrame {
  variables?: Record<string, unknown>;
  parent?: RuntimeJinjaFrame | null;
}

interface NunjucksDebugRuntime {
  contextOrFrameLookup: (context: unknown, frame: unknown, name: string) => unknown;
  dbtDebugFrameArguments?: (context: unknown, frame: unknown, args: unknown[]) => unknown[];
}

interface NunjucksCompileNode {
  name?: { typename?: string; value?: unknown };
  args?: { children?: unknown[] };
}

interface NunjucksCompiler {
  _compileAggregate?: (node: unknown, frame: unknown, startChar?: string, endChar?: string) => void;
  _emit?: (code: string) => void;
}

const dbtDebugCallbacks = new WeakSet<object>();
const dbtDebugFrameMarker = "__dbt_debug_frame";

function installNunjucksDebugFrameSupport(): void {
  const nunjucksRuntime = (nunjucks as unknown as { runtime?: NunjucksDebugRuntime }).runtime;
  const compilerModule = (
    nunjucks as unknown as {
      compiler?: { Compiler?: { prototype?: Record<string, unknown> } };
    }
  ).compiler;
  const compilerPrototype = compilerModule?.Compiler?.prototype;
  const compileFunCall = compilerPrototype?.compileFunCall;

  if (!nunjucksRuntime || typeof nunjucksRuntime.contextOrFrameLookup !== "function" || !compilerPrototype || typeof compileFunCall !== "function") {
    throw new DbtError("The installed Jinja runtime does not expose the APIs required to capture debug() scope", {
      code: "UNSUPPORTED_JINJA_RUNTIME",
    });
  }

  if (!nunjucksRuntime.dbtDebugFrameArguments) {
    Object.defineProperty(nunjucksRuntime, "dbtDebugFrameArguments", {
      configurable: false,
      enumerable: false,
      value: (context: unknown, frame: unknown, args: unknown[]): unknown[] => {
        const debug = nunjucksRuntime.contextOrFrameLookup(context, frame, "debug");
        if (typeof debug !== "function" || !dbtDebugCallbacks.has(debug)) return args;
        return [...args, { [dbtDebugFrameMarker]: frame }];
      },
    });
  }

  const installed = compileFunCall as ((this: NunjucksCompiler, node: NunjucksCompileNode, frame: unknown) => void) & { dbtDebugFrameSupport?: boolean };
  if (installed.dbtDebugFrameSupport) return;

  const originalCompileFunCall = installed;
  const patchedCompileFunCall = function (this: NunjucksCompiler, node: NunjucksCompileNode, frame: unknown): void {
    if (
      node.name?.typename !== "Symbol" ||
      node.name.value !== "debug" ||
      !node.args ||
      typeof this._compileAggregate !== "function" ||
      typeof this._emit !== "function"
    ) {
      originalCompileFunCall.call(this, node, frame);
      return;
    }

    const argsNode = node.args;
    const originalCompileAggregate = this._compileAggregate;
    this._compileAggregate = function (aggregateNode: unknown, aggregateFrame: unknown, startChar?: string, endChar?: string): void {
      if (aggregateNode !== argsNode || startChar !== "[" || endChar !== "])") {
        originalCompileAggregate.call(this, aggregateNode, aggregateFrame, startChar, endChar);
        return;
      }

      this._emit?.("runtime.dbtDebugFrameArguments(context, frame, [");
      originalCompileAggregate.call(this, aggregateNode, aggregateFrame);
      this._emit?.("], frame))");
    };
    try {
      originalCompileFunCall.call(this, node, frame);
    } finally {
      this._compileAggregate = originalCompileAggregate;
    }
  } as typeof originalCompileFunCall;
  patchedCompileFunCall.dbtDebugFrameSupport = true;
  compilerPrototype.compileFunCall = patchedCompileFunCall;
}

function jinjaDebugSnapshot(context: unknown, frame?: unknown): string {
  const runtimeContext = typeof context === "object" && context !== null ? (context as RuntimeJinjaContext) : {};
  const values: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const copyValues = (source: unknown): void => {
    if (typeof source !== "object" || source === null || Array.isArray(source)) return;
    let keys: string[];
    try {
      keys = Object.keys(source);
    } catch {
      return;
    }
    for (const key of keys) {
      try {
        values[key] = (source as Record<string, unknown>)[key];
      } catch {
        values[key] = "[unavailable]";
      }
    }
  };
  copyValues(runtimeContext.ctx ?? runtimeContext.getVariables?.() ?? {});

  const frames: RuntimeJinjaFrame[] = [];
  const seenFrames = new WeakSet<object>();
  let currentFrame = typeof frame === "object" && frame !== null ? (frame as RuntimeJinjaFrame) : undefined;
  while (currentFrame && !seenFrames.has(currentFrame)) {
    seenFrames.add(currentFrame);
    frames.push(currentFrame);
    currentFrame = typeof currentFrame.parent === "object" && currentFrame.parent !== null ? currentFrame.parent : undefined;
  }
  for (const scope of frames.reverse()) copyValues(scope.variables);

  const seen = new WeakSet<object>();
  let remainingValues = 5_000;
  const sensitiveKey = /(?:password|passwd|secret|token|credential|private.?key|access.?key)/i;

  const serialize = (value: unknown, depth: number): unknown => {
    remainingValues -= 1;
    if (remainingValues < 0) return "[truncated]";
    if (value === null || typeof value === "boolean") return value;
    if (typeof value === "string") return value.length > 2_000 ? `${value.slice(0, 2_000)}… [truncated]` : value;
    if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
    if (typeof value === "undefined") return "[undefined]";
    if (typeof value === "bigint") return `${value}n`;
    if (typeof value === "symbol") return value.toString();
    if (typeof value === "function") return `[Function${value.name ? ` ${value.name}` : ""}]`;
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? "[Invalid Date]" : value.toISOString();
    if (typeof value !== "object") return String(value);
    if (seen.has(value)) return "[Circular]";
    if (depth >= 3) return `[${Array.isArray(value) ? "Array" : "Object"}]`;

    seen.add(value);
    if (Array.isArray(value)) return value.slice(0, 100).map((entry) => serialize(entry, depth + 1));
    const output: Record<string, unknown> = {};
    let keys: string[];
    try {
      keys = Object.keys(value);
    } catch {
      return "[unavailable]";
    }
    for (const key of keys.slice(0, 100)) {
      if (sensitiveKey.test(key)) {
        output[key] = "*****";
        continue;
      }
      try {
        output[key] = serialize((value as Record<string, unknown>)[key], depth + 1);
      } catch {
        output[key] = "[unavailable]";
      }
    }
    if (keys.length > 100) output.__truncated_keys__ = keys.length - 100;
    return output;
  };

  const snapshot = serialize(values, 0);
  const json = JSON.stringify(redactDbtSecretData(snapshot), null, 2) ?? "{}";
  return `/* dbt debug context:\n${json.replace(/\*\//g, "*\\/")}\n*/`;
}

interface MacroDefinition {
  name: string;
  packageName: string;
  block: string;
  filePath: string;
  sourceSegments?: TemplateSourceSegment[];
}

interface MaterializationDefinition extends MacroDefinition {
  materializationName: string;
  adapter: string;
}

interface PendingRenderOperation {
  kind: "query" | "adapter";
  run: () => Promise<void>;
}

interface MacroCatalog {
  definitions: MacroDefinition[];
  byName: Map<string, MacroDefinition[]>;
  byPackage: Map<string, Map<string, MacroDefinition>>;
  materializations: MaterializationDefinition[];
}

function macroCatalog(files: DiscoveredProject["macroFiles"], genericTests: GenericTestDefinition[], rootPackageName: string): MacroCatalog {
  const definitions: MacroDefinition[] = [];
  const byName = new Map<string, MacroDefinition[]>();
  const byPackage = new Map<string, Map<string, MacroDefinition>>();
  const materializations: MaterializationDefinition[] = [];
  const expression = new RegExp(
    String.raw`\{%[-+]?\s*macro\s+(${JINJA_IDENTIFIER_PATTERN})\s*\([^%]*?\)\s*[-+]?%\}[\s\S]*?\{%[-+]?\s*endmacro\s*[-+]?%\}`,
    "gu",
  );
  for (const file of files) {
    for (const match of file.source.matchAll(expression)) {
      const name = match[1] ?? "";
      if (!name) continue;
      const packageMacros = byPackage.get(file.packageName) ?? new Map<string, MacroDefinition>();
      if (packageMacros.has(name))
        throw new DbtError(`Macro ${JSON.stringify(name)} is defined more than once in ${file.packageName}`, {
          code: "DUPLICATE_MACRO",
          filePath: file.absolutePath,
        });
      const block = match[0] ?? "";
      const opening = new RegExp(String.raw`^\{%[-+]?\s*macro\s+${JINJA_IDENTIFIER_PATTERN}\s*\([^%]*?\)\s*[-+]?%\}`, "u").exec(block)?.[0] ?? "";
      const closing = /\{%[-+]?\s*endmacro\s*[-+]?%\}\s*$/.exec(block)?.[0] ?? "";
      const bodyStart = (match.index ?? 0) + opening.length;
      const bodyEnd = (match.index ?? 0) + block.length - closing.length;
      const definition: MacroDefinition = {
        name,
        packageName: file.packageName,
        block,
        filePath: file.absolutePath,
        sourceSegments: [{ start: 0, end: bodyEnd - bodyStart, filePath: file.absolutePath, sourceStart: bodyStart, sourceText: file.source }],
      };
      packageMacros.set(name, definition);
      byPackage.set(file.packageName, packageMacros);
      definitions.push(definition);
      byName.set(name, [...(byName.get(name) ?? []), definition]);
    }
    const materializationOpen = /\{%[-+]?\s*materialization\s+([A-Za-z_][A-Za-z0-9_]*)\s*,\s*([^%]+?)\s*[-+]?%\}/g;
    for (const match of file.source.matchAll(materializationOpen)) {
      const materializationName = match[1] ?? "";
      const adapterSelector = (match[2] ?? "")
        .trim()
        .replace(/^adapter\s*=\s*/i, "")
        .replace(/^['"]|['"]$/g, "");
      if (!materializationName || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(adapterSelector)) continue;
      const openingStart = match.index ?? 0;
      const bodyStart = openingStart + (match[0]?.length ?? 0);
      const closingPattern = /\{%[-+]?\s*endmaterialization\s*[-+]?%\}/g;
      closingPattern.lastIndex = bodyStart;
      const closing = closingPattern.exec(file.source);
      if (!closing) continue;
      const macroName = `materialization_${materializationName}_${adapterSelector}`;
      const block = `${(match[0] ?? "").replace(/(\{%[-+]?\s*)materialization\s+[A-Za-z_][A-Za-z0-9_]*\s*,\s*[^%]+?(\s*[-+]?%\})/, `$1macro ${macroName}()$2`)}${file.source.slice(bodyStart, closing.index)}${closing[0].replace("endmaterialization", "endmacro")}`;
      const packageMacros = byPackage.get(file.packageName) ?? new Map<string, MacroDefinition>();
      if (packageMacros.has(macroName))
        throw new DbtError(`Materialization ${JSON.stringify(materializationName)} for ${adapterSelector} is defined more than once in ${file.packageName}`, {
          code: "DUPLICATE_MATERIALIZATION",
          filePath: file.absolutePath,
        });
      const definition: MaterializationDefinition = {
        name: macroName,
        packageName: file.packageName,
        block,
        filePath: file.absolutePath,
        sourceSegments: [{ start: 0, end: closing.index - bodyStart, filePath: file.absolutePath, sourceStart: bodyStart, sourceText: file.source }],
        materializationName,
        adapter: adapterSelector,
      };
      packageMacros.set(macroName, definition);
      byPackage.set(file.packageName, packageMacros);
      definitions.push(definition);
      byName.set(macroName, [...(byName.get(macroName) ?? []), definition]);
      materializations.push(definition);
    }
  }
  for (const test of genericTests) {
    const name = `test_${test.name}`;
    const packageMacros = byPackage.get(test.packageName) ?? new Map<string, MacroDefinition>();
    if (packageMacros.has(name))
      throw new DbtError(`Macro ${JSON.stringify(name)} is defined more than once in ${test.packageName}`, {
        code: "DUPLICATE_MACRO",
        filePath: test.absolutePath,
      });
    const block = genericTestMacroBlock(test);
    const originalOpening = /^\{%[-+]?\s*test\s+[A-Za-z_][A-Za-z0-9_]*[^%]*?%\}/.exec(test.block)?.[0] ?? "";
    const generatedOpening = /^\{%[-+]?\s*macro\s+[A-Za-z_][A-Za-z0-9_]*[^%]*?%\}/.exec(block)?.[0] ?? "";
    const generatedClosing = /\{%[-+]?\s*endmacro\s*[-+]?%\}\s*$/.exec(block)?.[0] ?? "";
    const sourceStart = test.source.indexOf(test.block) + originalOpening.length;
    const bodyLength = block.length - generatedOpening.length - generatedClosing.length;
    const definition: MacroDefinition = {
      name,
      packageName: test.packageName,
      block,
      filePath: test.absolutePath,
      sourceSegments: [{ start: 0, end: bodyLength, filePath: test.absolutePath, sourceStart, sourceText: test.source }],
    };
    packageMacros.set(name, definition);
    byPackage.set(test.packageName, packageMacros);
    definitions.push(definition);
    byName.set(name, [...(byName.get(name) ?? []), definition]);
  }
  const importedMaterializations = new Map<string, MaterializationDefinition>();
  for (const definition of materializations) {
    if (definition.packageName === rootPackageName) continue;
    const existing = importedMaterializations.get(definition.materializationName);
    if (existing && existing.packageName !== definition.packageName) {
      throw new DbtError(
        `Materialization ${JSON.stringify(definition.materializationName)} is provided by both ${existing.packageName} and ${definition.packageName}`,
        { code: "DUPLICATE_MATERIALIZATION", filePath: definition.filePath },
      );
    }
    importedMaterializations.set(definition.materializationName, definition);
  }
  definitions.sort((left, right) => {
    if (left.packageName === rootPackageName) return -1;
    if (right.packageName === rootPackageName) return 1;
    return left.packageName.localeCompare(right.packageName) || left.name.localeCompare(right.name);
  });
  return { definitions, byName, byPackage, materializations };
}

function targetMacroName(name: string, packageName: string, catalog: MacroCatalog, rootPackageName: string): string {
  const own = catalog.byPackage.get(packageName)?.get(name);
  if (own) return packageName === rootPackageName ? name : `${packageName}__${name}`;
  const root = catalog.byPackage.get(rootPackageName)?.get(name);
  if (root) return name;
  const fallback = catalog.byName.get(name)?.[0];
  return fallback && fallback.packageName !== rootPackageName ? `${fallback.packageName}__${name}` : name;
}

function rewriteMacroCalls(source: string, packageName: string, catalog: MacroCatalog, rootPackageName: string): string {
  const qualifiedCalls = new RegExp(String.raw`(?<![\p{XID_Continue}_])(${JINJA_IDENTIFIER_PATTERN})\.(${JINJA_IDENTIFIER_PATTERN})\s*\(`, "gu");
  let rewritten = source.replace(qualifiedCalls, (match, namespace: string, name: string) => {
    if (!catalog.byPackage.get(namespace)?.has(name)) return match;
    return `${namespace}__${name}(`;
  });
  for (const name of catalog.byName.keys()) {
    const target = targetMacroName(name, packageName, catalog, rootPackageName);
    if (target === name) continue;
    const call = new RegExp(String.raw`(?<![\p{XID_Continue}_])${escapeRegExp(name)}(?![\p{XID_Continue}_])\s*\(`, "gu");
    rewritten = rewritten.replace(call, `${target}(`);
  }
  return rewritten;
}

function splitJinjaValues(source: string, delimiter: string): string[] {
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

function jinjaDictionary(body: string): string {
  const pairs = splitJinjaValues(body, ",").map((item) => {
    const [key, value] = splitJinjaValues(item, ":");
    return key && value !== undefined ? { key, value } : undefined;
  });
  if (pairs.length === 0 || pairs.some((pair) => pair === undefined)) return `{${body}}`;
  const entries = pairs as Array<{ key: string; value: string }>;
  const dynamic = entries.some(({ key }) => !/^(?:[A-Za-z_][A-Za-z0-9_]*|(['"]).*\1)$/.test(key));
  return dynamic ? `dbt_dict(${entries.flatMap(({ key, value }) => [key, value]).join(", ")})` : `{${body}}`;
}

function escapeMultilineStrings(source: string): string {
  let output = "";
  let quote = "";
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index] ?? "";
    if (!quote) {
      const literal = [
        ["False", "false"],
        ["True", "true"],
        ["None", "none"],
      ].find(([sourceWord]) => {
        if (!source.startsWith(sourceWord ?? "", index)) return false;
        const before = source[index - 1] ?? "";
        const after = source[index + (sourceWord?.length ?? 0)] ?? "";
        return !/[A-Za-z0-9_]/.test(before) && !/[A-Za-z0-9_]/.test(after);
      });
      if (literal) {
        const sourceWord = literal[0] ?? "";
        output += literal[1] ?? sourceWord;
        index += sourceWord.length - 1;
        continue;
      }
      if (character === "'" || character === '"') quote = character;
      output += character;
      continue;
    }
    if (character === "\\" && source[index + 1] === "\n") {
      index += 1;
      continue;
    }
    if (character === "\\" && source[index + 1] === "\r" && source[index + 2] === "\n") {
      index += 2;
      continue;
    }
    if (character === "\\" && index + 1 < source.length) {
      output += character + source[index + 1];
      index += 1;
      continue;
    }
    if ((character === "'" || character === '"') && character === quote) {
      quote = "";
      output += character;
      continue;
    }
    if (character === "\n") output += "\\n";
    else if (character === "\r") output += "\\r";
    else output += character;
  }
  return output;
}

function rewriteDateTimeArithmetic(source: string): string {
  const expression = /^([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*(?:\([^()]*\))?)\s*([+-])\s*(modules\.datetime\.timedelta\([^()]*\))/;
  let output = "";
  let quote = "";
  let escaped = false;
  for (let index = 0; index < source.length; ) {
    const character = source[index] ?? "";
    if (quote) {
      output += character;
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === quote) quote = "";
      index += 1;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      output += character;
      index += 1;
      continue;
    }
    const match = expression.exec(source.slice(index));
    if (match) {
      output += `dbt_datetime_arithmetic(${match[1]}, ${JSON.stringify(match[2])}, ${match[3]})`;
      index += match[0].length;
    } else {
      output += character;
      index += 1;
    }
  }
  return output;
}

function replaceJinjaCode(source: string, pattern: RegExp, replace: (match: RegExpExecArray) => string): string {
  const expression = new RegExp(pattern.source, "y");
  let output = "";
  let quote = "";
  let escaped = false;
  for (let index = 0; index < source.length; ) {
    if (!quote) {
      expression.lastIndex = index;
      const match = expression.exec(source);
      if (match?.[0]) {
        output += replace(match);
        index += match[0].length;
        continue;
      }
    }
    const character = source[index] ?? "";
    output += character;
    if (quote) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === quote) quote = "";
    } else if (character === "'" || character === '"') quote = character;
    index += 1;
  }
  return output;
}

function translateJinjaTag(tag: string, tagOffset: number): string {
  let prepared = replaceJinjaCode(escapeMultilineStrings(tag), /(['"])([\s\S]*?)\1\.format\(([^()]*)\)/, (match) => {
    const [, quote = "", value = "", args = ""] = match;
    return `dbt_format(${quote}${value}${quote}${args.trim() ? `, ${args}` : ""})`;
  });
  prepared = rewriteDateTimeArithmetic(prepared);
  prepared = replaceJinjaCode(
    prepared,
    /\b([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)\.update\(\s*\{([^{}]*)\}\s*\)/,
    (match) => `dbt_update(${match[1]}, ${jinjaDictionary(match[2] ?? "")})`,
  );
  prepared = replaceJinjaCode(prepared, /\b([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)\.append\s*\(/, (match) => `dbt_append(${match[1]}, `);
  prepared = replaceJinjaCode(prepared, /\{([^{}]*)\}/, (match) => jinjaDictionary(match[1] ?? ""));
  prepared = prepared.replace(
    /^(\{%[-+]?\s*set\s+)([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([\s\S]*?)(\s*[-+]?%\})$/,
    (_match, opening: string, namespaceName: string, attributeName: string, value: string, closing: string) =>
      `${opening}__dbt_namespace_assignment_${tagOffset} = dbt_namespace_set(${namespaceName}, ${JSON.stringify(attributeName)}, ${value.trim()})${closing}`,
  );
  return prepared.replace(/([,(]\s*)\*\*([A-Za-z_][A-Za-z0-9_]*)/g, "$1$2").replace(/([,(]\s*)\*([A-Za-z_][A-Za-z0-9_]*)/g, "$1$2");
}

function translateJinjaTags(source: string): string {
  let output = "";
  let index = 0;
  while (index < source.length) {
    const opener = source.startsWith("{{", index) ? "{{" : source.startsWith("{%", index) ? "{%" : undefined;
    if (!opener) {
      output += source[index] ?? "";
      index += 1;
      continue;
    }
    const closer = opener === "{{" ? "}}" : "%}";
    let quote = "";
    let escaped = false;
    let end = index + opener.length;
    for (; end < source.length; end += 1) {
      const character = source[end] ?? "";
      if (quote) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === quote) quote = "";
        continue;
      }
      if (character === "'" || character === '"') quote = character;
      else if (source.startsWith(closer, end)) break;
    }
    if (end >= source.length) {
      output += source.slice(index);
      break;
    }
    const tag = source.slice(index, end + closer.length);
    output += translateJinjaTag(tag, index);
    index = end + closer.length;
  }
  return output;
}

function renamedMacroBlock(
  definition: MacroDefinition,
  name: string,
  catalog: MacroCatalog,
  rootPackageName: string,
  sourceTracking?: TemplateSourceTracking,
): string {
  const opening = new RegExp(String.raw`^\{%[-+]?\s*macro\s+${JINJA_IDENTIFIER_PATTERN}\s*\([^%]*?\)\s*[-+]?%\}`, "u").exec(definition.block)?.[0] ?? "";
  const closing = /\{%[-+]?\s*endmacro\s*[-+]?%\}\s*$/.exec(definition.block)?.[0] ?? "";
  const body = definition.block.slice(opening.length, definition.block.length - closing.length);
  const newOpening = opening.replace(new RegExp(String.raw`(\{%[-+]?\s*macro\s+)${JINJA_IDENTIFIER_PATTERN}(\s*\()`, "u"), `$1${name}$2`);
  const instrumentedBody = sourceTracking && definition.sourceSegments ? instrumentTemplateSource(body, definition.sourceSegments, sourceTracking) : body;
  return `${newOpening}${rewriteMacroCalls(instrumentedBody, definition.packageName, catalog, rootPackageName)}${closing}`;
}

function namedMacroBlocks(catalog: MacroCatalog, rootPackageName: string, sourceTracking?: TemplateSourceTracking): string {
  const macros = catalog.definitions.map((definition) =>
    renamedMacroBlock(
      definition,
      definition.packageName === rootPackageName ? definition.name : `${definition.packageName}__${definition.name}`,
      catalog,
      rootPackageName,
      sourceTracking,
    ),
  );
  for (const [name, candidates] of catalog.byName) {
    const selected = candidates.find((entry) => entry.packageName === rootPackageName) ?? candidates[0];
    if (selected && selected.packageName !== rootPackageName) macros.push(renamedMacroBlock(selected, name, catalog, rootPackageName, sourceTracking));
    if (selected && selected.packageName === rootPackageName)
      macros.push(renamedMacroBlock(selected, `${rootPackageName}__${name}`, catalog, rootPackageName, sourceTracking));
  }
  return macros.join("\n");
}

const builtinMaterializationNames = new Set(["view", "table", "incremental", "materialized_view", "test", "unit", "snapshot", "seed", "clone"]);

function resolveMaterializationMacro(name: string, adapterType: string, catalog: MacroCatalog, rootPackageName: string): string | undefined {
  const adapterPrefixes = adapterDispatchPrefixes(adapterType);
  const projectCandidates = adapterPrefixes.map((adapter) => ({ packageName: rootPackageName, adapter }));
  for (const candidate of projectCandidates) {
    const definition = catalog.materializations.find(
      (entry) => entry.packageName === candidate.packageName && entry.materializationName === name && entry.adapter === candidate.adapter,
    );
    if (definition) return definition.name;
  }
  const importedPackages = [...new Set(catalog.materializations.map((definition) => definition.packageName))].filter(
    (packageName) => packageName !== rootPackageName && !builtinMaterializationNames.has(name),
  );
  const candidates = [...importedPackages].reverse().flatMap((packageName) => adapterPrefixes.map((adapter) => ({ packageName, adapter })));
  for (const candidate of candidates) {
    const definition = catalog.materializations.find(
      (entry) => entry.packageName === candidate.packageName && entry.materializationName === name && entry.adapter === candidate.adapter,
    );
    if (definition) return `${candidate.packageName}__${definition.name}`;
  }
  return undefined;
}

function dispatchCandidateName(
  name: string,
  namespace: string | undefined,
  adapterType: string,
  rootPackageName: string,
  macroNames: ReadonlySet<string>,
  projectDispatch: Array<{ macroNamespace: string; searchOrder: string[] }>,
): string {
  if (!namespace) {
    const candidates = [...adapterDispatchPrefixes(adapterType).map((prefix) => `${prefix}__${name}`), name];
    return candidates.find((candidate) => macroNames.has(candidate)) ?? name;
  }
  const configured = projectDispatch.find((entry) => entry.macroNamespace === namespace);
  const searchOrder = configured?.searchOrder ?? (namespace === "dbt" ? [rootPackageName, "dbt"] : [namespace]);
  for (const packageName of searchOrder) {
    for (const prefix of adapterDispatchPrefixes(adapterType)) {
      const candidate = packageName === rootPackageName ? prefix + "__" + name : packageName + "__" + prefix + "__" + name;
      if (macroNames.has(candidate)) return candidate;
    }
  }
  if (namespace === "dbt" && name === "generate_schema_name" && !macroNames.has(name)) return name;
  throw new DbtError("No " + adapterType + " or default implementation of " + name + " was found in dispatch namespace " + namespace, {
    code: "MACRO_DISPATCH_NOT_FOUND",
  });
}

function hasDispatchedMacro(
  name: string,
  namespace: string,
  adapterType: string,
  rootPackageName: string,
  catalog: MacroCatalog,
  projectDispatch: Array<{ macroNamespace: string; searchOrder: string[] }>,
): boolean {
  const configured = projectDispatch.find((entry) => entry.macroNamespace === namespace);
  const searchOrder = configured?.searchOrder ?? (namespace === "dbt" ? [rootPackageName, "dbt"] : [namespace]);
  return searchOrder.some((packageName) => {
    const packageMacros = catalog.byPackage.get(packageName);
    return adapterDispatchPrefixes(adapterType).some((prefix) => packageMacros?.has(prefix + "__" + name) === true);
  });
}

function prepareTemplate(
  source: string,
  adapterType: string,
  macros: string,
  rootPackageName: string,
  projectDispatch: Array<{ macroNamespace: string; searchOrder: string[] }>,
): string {
  const macroNames = new Set<string>();
  const macroDefinition = new RegExp(String.raw`\{%[-+]?\s*macro\s+(${JINJA_IDENTIFIER_PATTERN})\s*\(`, "gu");
  for (const match of macros.matchAll(macroDefinition)) macroNames.add(match[1] ?? "");
  let prepared = source.replace(
    /\{%[-+]?\s*do\s+([\s\S]*?)\s*[-+]?%\}/g,
    (_match, expression: string, index: number) => `{% set __dbt_do_${index} = ${expression} %}`,
  );
  prepared = prepared.replace(
    /([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)\[\s*([^:[\]]*)\s*:\s*([^\]]*)\]/g,
    (_match, value: string, start: string, end: string) => {
      return `${value} | slice_range(${start.trim() || "none"}, ${end.trim() || "none"})`;
    },
  );
  prepared = translateJinjaTags(prepared);
  const dispatchCalls = new RegExp(
    String.raw`\badapter\s*\.\s*dispatch\(\s*(['"])(${JINJA_IDENTIFIER_PATTERN})\1\s*(?:,\s*(?:(['"])(${JINJA_IDENTIFIER_PATTERN})\3|macro_namespace\s*=\s*(['"])(${JINJA_IDENTIFIER_PATTERN})\5)\s*)?\)`,
    "gu",
  );
  prepared = prepared.replace(
    dispatchCalls,
    (
      _match,
      _quote: string,
      name: string,
      _namespaceQuote: string | undefined,
      positionalNamespace: string | undefined,
      _keywordNamespaceQuote: string | undefined,
      keywordNamespace: string | undefined,
    ) => {
      return dispatchCandidateName(name, positionalNamespace ?? keywordNamespace, adapterType, rootPackageName, macroNames, projectDispatch);
    },
  );
  return prepared;
}

function positionalOrKeyword(args: unknown[], index: number, name: string): unknown {
  const positional = args[index];
  const keywords = args.at(-1);
  if (index === args.length - 1 && typeof keywords === "object" && keywords !== null && !Array.isArray(keywords) && Object.hasOwn(keywords, name)) {
    return (keywords as Record<string, unknown>)[name];
  }
  if (positional !== undefined) return positional;
  if (typeof keywords === "object" && keywords !== null && !Array.isArray(keywords)) return (keywords as Record<string, unknown>)[name];
  return undefined;
}

const jinjaNamespaceObjects = new WeakSet<object>();

function createJinjaNamespace(args: unknown[]): Record<string, unknown> {
  const values = [...args];
  const keywordCandidate = values.at(-1);
  let keywordValues: Record<string, unknown> = {};
  if (
    typeof keywordCandidate === "object" &&
    keywordCandidate !== null &&
    !Array.isArray(keywordCandidate) &&
    (keywordCandidate as Record<string, unknown>).__keywords === true
  ) {
    keywordValues = { ...(keywordCandidate as Record<string, unknown>) };
    delete keywordValues.__keywords;
    values.pop();
  }
  if (values.length > 1) {
    throw new DbtError("namespace() accepts one mapping and keyword values", { code: "INVALID_JINJA_NAMESPACE" });
  }
  const initialValue = values[0];
  if (initialValue !== undefined && (typeof initialValue !== "object" || initialValue === null || Array.isArray(initialValue))) {
    throw new DbtError("namespace() positional input must be a mapping", { code: "INVALID_JINJA_NAMESPACE" });
  }
  const namespace = { ...(initialValue as Record<string, unknown> | undefined), ...keywordValues };
  jinjaNamespaceObjects.add(namespace);
  return namespace;
}

function createJinjaDict(args: unknown[]): Record<string, unknown> {
  const values = [...args];
  const keywordCandidate = values.at(-1);
  let keywordValues: Record<string, unknown> = {};
  if (typeof keywordCandidate === "object" && keywordCandidate !== null && !Array.isArray(keywordCandidate) && Object.hasOwn(keywordCandidate, "__keywords")) {
    keywordValues = { ...(keywordCandidate as Record<string, unknown>) };
    delete keywordValues.__keywords;
    values.pop();
  }
  if (values.length > 1) throw new DbtError("dict() accepts at most one positional argument", { code: "INVALID_JINJA_ARGUMENT" });

  const entries: Array<[string, unknown]> = [];
  const source = values[0];
  if (source instanceof Map) {
    for (const [key, value] of source) entries.push([String(key), value]);
  } else if (plainMapping(source)) {
    entries.push(...Object.entries(source));
  } else if (source !== undefined) {
    const pairs =
      typeof source === "string"
        ? [...source]
        : Array.isArray(source) || source instanceof Set
          ? [...source]
          : typeof source === "object" && source !== null && Symbol.iterator in source
            ? [...(source as Iterable<unknown>)]
            : undefined;
    if (!pairs) throw new DbtError("dict() positional argument must be a mapping or iterable of key/value pairs", { code: "INVALID_JINJA_ARGUMENT" });
    for (const pair of pairs) {
      const pairValues =
        typeof pair === "string"
          ? [...pair]
          : Array.isArray(pair) || pair instanceof Set
            ? [...pair]
            : typeof pair === "object" && pair !== null && Symbol.iterator in pair
              ? [...(pair as Iterable<unknown>)]
              : undefined;
      if (pairValues?.length !== 2) {
        throw new DbtError("dict() sequence elements must contain exactly two values", { code: "INVALID_JINJA_ARGUMENT" });
      }
      entries.push([String(pairValues[0]), pairValues[1]]);
    }
  }
  entries.push(...Object.entries(keywordValues));
  return Object.fromEntries(entries);
}

function createJinjaDictFromKeys(args: unknown[]): Record<string, unknown> {
  const { positional, keywords } = filterCallArguments(args);
  if (positional.length > 2) throw new DbtError("dict.fromkeys() accepts an iterable and a value", { code: "INVALID_JINJA_ARGUMENT" });
  const unexpectedOption = Object.keys(keywords).find((key) => key !== "__keywords" && key !== "iterable" && key !== "value");
  if (unexpectedOption) throw new DbtError(`dict.fromkeys() does not accept ${JSON.stringify(unexpectedOption)}`, { code: "INVALID_JINJA_ARGUMENT" });
  if ((positional.length > 0 && Object.hasOwn(keywords, "iterable")) || (positional.length > 1 && Object.hasOwn(keywords, "value"))) {
    throw new DbtError("dict.fromkeys() received an argument more than once", { code: "INVALID_JINJA_ARGUMENT" });
  }
  const source = positional.length > 0 ? positional[0] : keywords.iterable;
  if (source === undefined) throw new DbtError("dict.fromkeys() requires an iterable", { code: "INVALID_JINJA_ARGUMENT" });
  const value = positional.length > 1 ? positional[1] : Object.hasOwn(keywords, "value") ? keywords.value : null;
  const entries = iterableValues(source, "dict.fromkeys").map((key) => [String(key), value] as const);
  return Object.fromEntries(entries);
}

type JinjaDictFunction = ((...args: unknown[]) => Record<string, unknown>) & {
  fromkeys: (...args: unknown[]) => Record<string, unknown>;
};

function createJinjaDictFunction(): JinjaDictFunction {
  const dictionary = (...args: unknown[]) => createJinjaDict(args);
  Object.defineProperty(dictionary, "fromkeys", {
    configurable: false,
    enumerable: false,
    value: (...args: unknown[]) => createJinjaDictFromKeys(args),
  });
  return dictionary as JinjaDictFunction;
}

interface JinjaCycler {
  readonly items: readonly unknown[];
  pos: number;
  readonly current: unknown;
  reset(): void;
  next(): unknown;
  __next__(): unknown;
}

function createJinjaCycler(items: unknown[]): JinjaCycler {
  if (items.length === 0) throw new DbtError("cycler requires at least one item", { code: "INVALID_JINJA_ARGUMENT" });
  const cycleItems = Object.freeze([...items]);
  const cycler: JinjaCycler = {
    items: cycleItems,
    pos: 0,
    get current() {
      return cycleItems[this.pos];
    },
    reset() {
      this.pos = 0;
    },
    next() {
      const current = this.current;
      this.pos = (this.pos + 1) % cycleItems.length;
      return current;
    },
    __next__() {
      return this.next();
    },
  };
  return cycler;
}

type JinjaJoiner = (() => unknown) & { sep: unknown; used: boolean };

function createJinjaJoiner(separator: unknown = ", "): JinjaJoiner {
  const state = { separator, used: false };
  const joiner = (() => {
    if (!state.used) {
      state.used = true;
      return "";
    }
    return state.separator;
  }) as JinjaJoiner;
  Object.defineProperties(joiner, {
    sep: {
      configurable: false,
      enumerable: true,
      get: () => state.separator,
      set: (value: unknown) => {
        state.separator = value;
      },
    },
    used: {
      configurable: false,
      enumerable: true,
      get: () => state.used,
      set: (value: boolean) => {
        state.used = Boolean(value);
      },
    },
  });
  return joiner;
}

function jinjaRange(arguments_: unknown[]): number[] {
  if (arguments_.length < 1 || arguments_.length > 3) {
    throw new DbtError(`range() expected 1 to 3 arguments, got ${arguments_.length}`, { code: "INVALID_JINJA_ARGUMENT" });
  }
  const toInteger = (value: unknown, index: number): number => {
    const normalized = typeof value === "boolean" ? Number(value) : value;
    if (typeof normalized !== "number" || !Number.isSafeInteger(normalized)) {
      throw new DbtError(`range() argument ${index + 1} must be an integer`, { code: "INVALID_JINJA_ARGUMENT" });
    }
    return normalized;
  };
  const start = arguments_.length === 1 ? 0 : toInteger(arguments_[0], 0);
  const stop = toInteger(arguments_[arguments_.length === 1 ? 0 : 1], arguments_.length === 1 ? 0 : 1);
  const step = arguments_.length === 3 ? toInteger(arguments_[2], 2) : 1;
  if (step === 0) throw new DbtError("range() arg 3 must not be zero", { code: "INVALID_JINJA_ARGUMENT" });

  const result: number[] = [];
  if (step > 0) {
    for (let value = start; value < stop; value += step) result.push(value);
  } else {
    for (let value = start; value > stop; value += step) result.push(value);
  }
  return result;
}

function projectVariable(values: Record<string, unknown>, packageName: string, name: string): { found: boolean; value: unknown } {
  const scoped = values[packageName];
  if (typeof scoped === "object" && scoped !== null && !Array.isArray(scoped) && Object.hasOwn(scoped, name)) {
    return { found: true, value: (scoped as Record<string, unknown>)[name] };
  }
  return Object.hasOwn(values, name) ? { found: true, value: values[name] } : { found: false, value: undefined };
}

function microbatchJinjaDateTime(value: string): DbtDateTime {
  const normalized = value.trim().replace(" ", "T");
  const withTimeZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(normalized) ? normalized : `${normalized}Z`;
  return dbtJinjaModules.datetime.datetime.fromisoformat(withTimeZone);
}

function iterableValues(value: unknown, name: string): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") return [...value];
  if (value instanceof Set) return [...value];
  if (value instanceof Map) return [...value.keys()];
  if (typeof value === "object" && value !== null) {
    const iterator = (value as { [Symbol.iterator]?: unknown })[Symbol.iterator];
    if (typeof iterator === "function") return [...(value as Iterable<unknown>)];
    return Object.keys(value);
  }
  throw new DbtError(`${name} requires an iterable value`, { code: "INVALID_JINJA_ARGUMENT" });
}

function filterCallArguments(arguments_: unknown[]): { positional: unknown[]; keywords: Record<string, unknown> } {
  const lastArgument = arguments_.at(-1);
  if (typeof lastArgument === "object" && lastArgument !== null && !Array.isArray(lastArgument) && Object.hasOwn(lastArgument, "__keywords")) {
    return { positional: arguments_.slice(0, -1), keywords: lastArgument as Record<string, unknown> };
  }
  return { positional: arguments_, keywords: {} };
}

function jinjaLength(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value === "string") return [...value].length;
  if (Array.isArray(value)) return value.length;
  if (value instanceof Map || value instanceof Set) return value.size;
  if (ArrayBuffer.isView(value)) return (value as { length?: number }).length ?? 0;
  if (plainMapping(value)) return Object.keys(value).length;
  if (typeof value === "object") {
    const length = (value as { length?: unknown }).length;
    if (typeof length === "number" && Number.isInteger(length) && length >= 0) return length;
    if (typeof (value as { [Symbol.iterator]?: unknown })[Symbol.iterator] === "function") return iterableValues(value, "length").length;
    return Object.keys(value).length;
  }
  return 0;
}

function jinjaDefault(value: unknown, arguments_: unknown[]): unknown {
  const { positional, keywords } = filterCallArguments(arguments_);
  if (positional.length > 2) throw new DbtError("default filter accepts default_value and boolean", { code: "INVALID_JINJA_ARGUMENT" });
  const unexpectedOption = Object.keys(keywords).find((key) => key !== "__keywords" && !["default_value", "boolean", "other", "use_default"].includes(key));
  if (unexpectedOption) throw new DbtError(`default filter does not accept ${JSON.stringify(unexpectedOption)}`, { code: "INVALID_JINJA_ARGUMENT" });
  if (Object.hasOwn(keywords, "default_value") && Object.hasOwn(keywords, "other")) {
    throw new DbtError("default filter received default_value more than once", { code: "INVALID_JINJA_ARGUMENT" });
  }
  if (Object.hasOwn(keywords, "boolean") && Object.hasOwn(keywords, "use_default")) {
    throw new DbtError("default filter received boolean more than once", { code: "INVALID_JINJA_ARGUMENT" });
  }
  if (positional.length > 0 && (Object.hasOwn(keywords, "default_value") || Object.hasOwn(keywords, "other"))) {
    throw new DbtError("default filter received default_value more than once", { code: "INVALID_JINJA_ARGUMENT" });
  }
  if (positional.length > 1 && (Object.hasOwn(keywords, "boolean") || Object.hasOwn(keywords, "use_default"))) {
    throw new DbtError("default filter received boolean more than once", { code: "INVALID_JINJA_ARGUMENT" });
  }
  const fallback =
    positional.length > 0
      ? positional[0]
      : Object.hasOwn(keywords, "default_value")
        ? keywords.default_value
        : Object.hasOwn(keywords, "other")
          ? keywords.other
          : "";
  const useDefault = positional.length > 1 ? positional[1] : Object.hasOwn(keywords, "boolean") ? keywords.boolean : keywords.use_default;
  return value === undefined || (jinjaTruthy(useDefault) && !jinjaTruthy(value)) ? fallback : value;
}

function whitespaceSplit(value: string, maxParts?: number): string[] {
  if (maxParts === undefined) return value.match(/\S+/gu) ?? [];
  if (maxParts <= 0) return [];
  const parts: string[] = [];
  for (const match of value.matchAll(/\S+/gu)) {
    if (parts.length === maxParts - 1) {
      parts.push(value.slice(match.index));
      break;
    }
    parts.push(match[0]);
  }
  return parts;
}

function jinjaSplit(value: unknown, arguments_: unknown[]): string[] {
  const { positional, keywords } = filterCallArguments(arguments_);
  if (positional.length > 2) throw new DbtError("split filter accepts a separator and maxsplits", { code: "INVALID_JINJA_ARGUMENT" });
  const unexpectedOption = Object.keys(keywords).find((key) => key !== "__keywords" && key !== "split" && key !== "maxsplits");
  if (unexpectedOption) throw new DbtError(`split filter does not accept ${JSON.stringify(unexpectedOption)}`, { code: "INVALID_JINJA_ARGUMENT" });
  if ((positional.length > 0 && Object.hasOwn(keywords, "split")) || (positional.length > 1 && Object.hasOwn(keywords, "maxsplits"))) {
    throw new DbtError("split filter received the same option more than once", { code: "INVALID_JINJA_ARGUMENT" });
  }

  const separatorValue = positional.length > 0 ? positional[0] : keywords.split;
  if (separatorValue !== undefined && separatorValue !== null && typeof separatorValue !== "string") {
    throw new DbtError("split filter separator must be a string or none", { code: "INVALID_JINJA_ARGUMENT" });
  }
  const maxSplitsValue = positional.length > 1 ? positional[1] : keywords.maxsplits;
  let maxParts: number | undefined;
  if (maxSplitsValue !== undefined && maxSplitsValue !== null) {
    if (typeof maxSplitsValue === "bigint") {
      if (maxSplitsValue >= 0n) maxParts = Number(maxSplitsValue + 1n);
    } else if (typeof maxSplitsValue === "number" && Number.isSafeInteger(maxSplitsValue)) {
      if (maxSplitsValue >= 0) maxParts = maxSplitsValue + 1;
    } else {
      throw new DbtError("split filter maxsplits must be an integer", { code: "INVALID_JINJA_ARGUMENT" });
    }
  }

  const text = String(value);
  if (separatorValue === undefined || separatorValue === null) return whitespaceSplit(text, maxParts);
  if (maxParts === undefined) return text.split(separatorValue);
  if (maxParts <= 1) return [text];
  if (separatorValue.length === 0) return text.split(separatorValue).slice(0, maxParts);
  const parts: string[] = [];
  let start = 0;
  while (parts.length < maxParts - 1) {
    const separatorIndex = text.indexOf(separatorValue, start);
    if (separatorIndex < 0) break;
    parts.push(text.slice(start, separatorIndex));
    start = separatorIndex + separatorValue.length;
  }
  parts.push(text.slice(start));
  return parts;
}

function jinjaLines(value: unknown): string[] {
  const text = String(value);
  if (text.length === 0) return [];
  const lines = text.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  if (text.endsWith("\n")) lines.pop();
  return lines;
}

function jinjaIsList(value: unknown): boolean {
  if (Array.isArray(value) || ArrayBuffer.isView(value)) return true;
  if (typeof value === "string" || value === null || value === undefined || value instanceof Map) return false;
  return typeof value === "object" && typeof (value as { [Symbol.iterator]?: unknown })[Symbol.iterator] === "function";
}

function jinjaAttributeValue(value: unknown, attribute: string | number): unknown {
  const path = typeof attribute === "number" ? [attribute] : attribute.split(".");
  let current = value;
  for (const segment of path) {
    if (typeof segment === "number") {
      if (!Array.isArray(current) && typeof current !== "string") return undefined;
      const sequence = typeof current === "string" ? [...current] : current;
      current = sequence[segment < 0 ? sequence.length + segment : segment];
    } else if (current instanceof Map) {
      current = current.get(segment);
    } else if ((Array.isArray(current) || typeof current === "string") && /^\d+$/.test(segment)) {
      const sequence = typeof current === "string" ? [...current] : current;
      current = sequence[Number(segment)];
    } else if (typeof current === "object" && current !== null) {
      current = (current as Record<string, unknown>)[segment];
    } else if (segment === "length" && typeof current === "string") {
      current = [...current].length;
    } else {
      return undefined;
    }
  }
  return current;
}

function compareJinjaValues(left: unknown, right: unknown, caseSensitive: boolean): number {
  if (left === right) return 0;
  if (typeof left === "string" && typeof right === "string") {
    const leftValue = caseSensitive ? left : left.toLowerCase();
    const rightValue = caseSensitive ? right : right.toLowerCase();
    return leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0;
  }
  if (Array.isArray(left) && Array.isArray(right)) {
    const length = Math.min(left.length, right.length);
    for (let index = 0; index < length; index += 1) {
      const comparison = compareJinjaValues(left[index], right[index], caseSensitive);
      if (comparison !== 0) return comparison;
    }
    return left.length < right.length ? -1 : left.length > right.length ? 1 : 0;
  }
  const numeric = (value: unknown): value is number | bigint | boolean => typeof value === "number" || typeof value === "bigint" || typeof value === "boolean";
  const compareBigintAndNumber = (integer: bigint, decimal: number): number => {
    if (Number.isNaN(decimal)) throw new DbtError("Jinja value comparison does not support NaN", { code: "INVALID_JINJA_ARGUMENT" });
    if (decimal === Number.POSITIVE_INFINITY) return -1;
    if (decimal === Number.NEGATIVE_INFINITY) return 1;
    const truncated = Math.trunc(decimal);
    const wholeComparison = integer < BigInt(truncated) ? -1 : integer > BigInt(truncated) ? 1 : 0;
    if (wholeComparison !== 0) return wholeComparison;
    return decimal > truncated ? -1 : decimal < truncated ? 1 : 0;
  };
  if (numeric(left) && numeric(right)) {
    if (typeof left === "bigint" && typeof right === "bigint") return left < right ? -1 : left > right ? 1 : 0;
    if (typeof left === "bigint" && typeof right === "number") return compareBigintAndNumber(left, right);
    if (typeof left === "number" && typeof right === "bigint") return -compareBigintAndNumber(right, left);
    const leftNumber = Number(left);
    const rightNumber = Number(right);
    return leftNumber < rightNumber ? -1 : leftNumber > rightNumber ? 1 : 0;
  }
  if (left instanceof Date && right instanceof Date) return left.getTime() < right.getTime() ? -1 : left.getTime() > right.getTime() ? 1 : 0;
  throw new DbtError("Jinja value comparison requires matching comparable types", { code: "INVALID_JINJA_ARGUMENT" });
}

function jinjaTruthy(value: unknown): boolean {
  if (value === undefined || value === null || value === false || value === 0 || value === 0n || value === "") return false;
  if (typeof value === "string") return value.length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (value instanceof Map || value instanceof Set) return value.size > 0;
  if (plainMapping(value)) return Object.keys(value).length > 0;
  return true;
}

function plainMapping(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as object | null;
  return prototype === Object.prototype || prototype === null;
}

function pythonStringRepresentation(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  let result = quote;
  for (const character of value) {
    if (character === "\\") result += "\\\\";
    else if (character === quote) result += `\\${character}`;
    else if (character === "\n") result += "\\n";
    else if (character === "\r") result += "\\r";
    else if (character === "\t") result += "\\t";
    else if (character !== " " && /[\p{C}\p{Z}]/u.test(character)) {
      const point = character.codePointAt(0)!;
      const [prefix, width] = point <= 0xff ? ["x", 2] : point <= 0xffff ? ["u", 4] : ["U", 8];
      result += `\\${prefix}${point.toString(16).padStart(width, "0")}`;
    } else result += character;
  }
  return result + quote;
}

function pythonNumberRepresentation(value: number): string {
  if (Number.isNaN(value)) return "nan";
  if (value === Number.POSITIVE_INFINITY) return "inf";
  if (value === Number.NEGATIVE_INFINITY) return "-inf";
  if (Object.is(value, -0)) return "-0.0";
  if (value !== 0 && Math.abs(value) < 0.0001) {
    return value.toExponential().replace(/e([+-])(\d+)$/, (_match, sign: string, exponent: string) => `e${sign}${exponent.padStart(2, "0")}`);
  }
  return String(value);
}

function jinjaPprint(value: unknown): string {
  const active = new WeakSet<object>();
  const format = (current: unknown, indent = 0): string => {
    if (current === undefined) return "Undefined";
    if (current === null) return "None";
    if (current === true) return "True";
    if (current === false) return "False";
    if (typeof current === "string") return pythonStringRepresentation(current);
    if (current instanceof String) return pythonStringRepresentation(current.valueOf());
    if (typeof current === "bigint") return current.toString();
    if (typeof current === "number") return pythonNumberRepresentation(current);
    if (typeof current === "symbol") return pythonStringRepresentation(String(current));
    if (typeof current === "function") return `<function ${current.name || "anonymous"}>`;
    if (typeof current !== "object") return String(current);
    if (current instanceof Date) return `datetime.datetime.fromisoformat(${pythonStringRepresentation(current.toISOString())})`;

    if (active.has(current)) return "...";
    active.add(current);
    try {
      const collection = (open: string, close: string, entries: string[]): string => {
        if (entries.length === 0) return `${open}${close}`;
        const inline = `${open}${entries.join(", ")}${close}`;
        if (!inline.includes("\n") && inline.length + indent <= 80) return inline;
        const childIndent = " ".repeat(indent + 1);
        return `${open}\n${entries.map((entry) => `${childIndent}${entry}`).join(",\n")}\n${" ".repeat(indent)}${close}`;
      };
      if (Array.isArray(current)) {
        return collection(
          "[",
          "]",
          current.map((entry) => format(entry, indent + 1)),
        );
      }
      if (current instanceof Map) {
        const entries = [...current.entries()]
          .sort(([left], [right]) => {
            const leftKey = format(left);
            const rightKey = format(right);
            return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
          })
          .map(([key, entry]) => `${format(key, indent + 1)}: ${format(entry, indent + 1)}`);
        return collection("{", "}", entries);
      }
      if (current instanceof Set) {
        const entries = [...current].map((entry) => format(entry, indent + 1)).sort();
        if (entries.length === 0) return "set()";
        return collection("{", "}", entries);
      }
      if (current instanceof Uint8Array) {
        return `bytes.fromhex(${pythonStringRepresentation([...current].map((byte) => byte.toString(16).padStart(2, "0")).join(" "))})`;
      }
      const entries = Object.entries(current as Record<string, unknown>)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([key, entry]) => `${pythonStringRepresentation(key)}: ${format(entry, indent + 1)}`);
      return collection("{", "}", entries);
    } finally {
      active.delete(current);
    }
  };
  return format(value);
}

function jinjaEqual(left: unknown, right: unknown, seen = new WeakMap<object, WeakSet<object>>()): boolean {
  if (left === right) return true;
  if ((typeof left === "boolean" || typeof left === "number") && (typeof right === "boolean" || typeof right === "number")) {
    return Number(left) === Number(right);
  }
  if (typeof left === "boolean" && typeof right === "bigint") return BigInt(left) === right;
  if (typeof right === "boolean" && typeof left === "bigint") return left === BigInt(right);
  if (typeof left === "bigint" && typeof right === "number" && Number.isInteger(right)) return BigInt(right) === left;
  if (typeof right === "bigint" && typeof left === "number" && Number.isInteger(left)) return BigInt(left) === right;
  if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime();
  if (typeof left !== "object" || left === null || typeof right !== "object" || right === null) return false;
  const pairedValues = seen.get(left) ?? new WeakSet<object>();
  if (pairedValues.has(right)) return true;
  pairedValues.add(right);
  seen.set(left, pairedValues);
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((value, index) => jinjaEqual(value, right[index], seen));
  }
  if (left instanceof Map || right instanceof Map) {
    if (!(left instanceof Map) || !(right instanceof Map) || left.size !== right.size) return false;
    return [...left.entries()].every(([leftKey, leftValue]) => {
      const matchingEntry = [...right.entries()].find(([rightKey]) => jinjaEqual(leftKey, rightKey, seen));
      return matchingEntry !== undefined && jinjaEqual(leftValue, matchingEntry[1], seen);
    });
  }
  if (left instanceof Set || right instanceof Set) {
    if (!(left instanceof Set) || !(right instanceof Set) || left.size !== right.size) return false;
    return [...left].every((leftValue) => [...right].some((rightValue) => jinjaEqual(leftValue, rightValue, seen)));
  }
  if (!plainMapping(left) || !plainMapping(right)) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return leftKeys.length === rightKeys.length && leftKeys.every((key) => Object.hasOwn(right, key) && jinjaEqual(left[key], right[key], seen));
}

type ValidationKeyLookup = (key: unknown) => unknown;

const validationKeyLookups = new WeakMap<object, ValidationKeyLookup>();
let validationMemberLookupInstalled = false;

function installValidationMemberLookup(): void {
  if (validationMemberLookupInstalled) return;
  const runtime = (
    nunjucks as unknown as {
      runtime?: { memberLookup?: (...args: unknown[]) => unknown };
    }
  ).runtime;
  const originalMemberLookup = runtime?.memberLookup;
  if (!runtime || typeof originalMemberLookup !== "function") return;

  runtime.memberLookup = function (this: unknown, object: unknown, key: unknown, ...rest: unknown[]): unknown {
    if (typeof object === "object" && object !== null) {
      const lookup = validationKeyLookups.get(object);
      if (lookup) return lookup(key);
    }
    return Reflect.apply(originalMemberLookup, this, [object, key, ...rest]);
  };
  validationMemberLookupInstalled = true;
}

function createDbtValidationModule(): { any: object } {
  const any: Record<string, never> = Object.create(null) as Record<string, never>;
  validationKeyLookups.set(any, (key) => {
    let allowedValues: unknown[];
    if (key === undefined) return () => true;
    if (typeof key === "string") {
      allowedValues = [key];
    } else {
      try {
        allowedValues = iterableValues(key, "validation.any");
      } catch {
        return () => true;
      }
    }
    if (allowedValues.some((value) => value === undefined)) return () => true;

    return (value: unknown) => {
      if (allowedValues.some((allowedValue) => jinjaEqual(value, allowedValue))) return true;
      const display = (entry: unknown): string => (entry === undefined ? "undefined" : String(entry));
      const listedValues = allowedValues.map((entry) => `"${display(entry)}"`).join(", ");
      throw new DbtError(`Expected value "${display(value)}" to be one of [${listedValues}]`, { code: "INVALID_JINJA_ARGUMENT" });
    };
  });
  installValidationMemberLookup();
  return { any };
}

const dbtValidationModule = createDbtValidationModule();

interface JinjaTestEnvironment extends nunjucks.Environment {
  addTest(name: string, test: (...arguments_: unknown[]) => unknown): this;
  getTest(name: string): (...arguments_: unknown[]) => unknown;
}

function installJinjaTests(environment: nunjucks.Environment): void {
  const target = environment as JinjaTestEnvironment;
  const register = (name: string, implementation: (...arguments_: unknown[]) => unknown, ...aliases: string[]): void => {
    for (const alias of [name, ...aliases]) target.addTest(alias, implementation);
  };
  const isIterable = (value: unknown): boolean =>
    value !== null && value !== undefined && (plainMapping(value) || typeof (value as { [Symbol.iterator]?: unknown })[Symbol.iterator] === "function");
  const hasFilter = (name: unknown): boolean => {
    if (typeof name !== "string") return false;
    try {
      environment.getFilter(name);
      return true;
    } catch {
      return false;
    }
  };
  const hasTest = (name: unknown): boolean => {
    if (typeof name !== "string") return false;
    try {
      target.getTest(name);
      return true;
    } catch {
      return false;
    }
  };
  const contains = (value: unknown, container: unknown): boolean => {
    if (typeof container === "string") return typeof value === "string" && container.includes(value);
    if (Array.isArray(container)) return container.some((entry) => jinjaEqual(value, entry));
    if (container instanceof Set) return [...container].some((entry) => jinjaEqual(value, entry));
    if (container instanceof Map) return [...container.keys()].some((entry) => jinjaEqual(value, entry));
    return plainMapping(container) && Object.hasOwn(container, String(value));
  };
  const safeString = (nunjucks as unknown as { runtime?: { SafeString?: new (value: string) => { toString: () => string } } }).runtime?.SafeString;

  register("boolean", (value) => typeof value === "boolean");
  register("true", (value) => value === true);
  register("false", (value) => value === false);
  register("defined", (value) => value !== undefined);
  register("undefined", (value) => value === undefined);
  register("none", (value) => value === null);
  register("callable", (value) => typeof value === "function");
  register("integer", (value) => typeof value === "bigint" || (typeof value === "number" && Number.isInteger(value)));
  register("float", (value) => typeof value === "number" && !Number.isInteger(value));
  register("number", (value) => typeof value === "number" || typeof value === "bigint" || typeof value === "boolean");
  register("string", (value) => typeof value === "string");
  register("mapping", (value) => value instanceof Map || plainMapping(value));
  register("sequence", (value) => typeof value === "string" || Array.isArray(value) || ArrayBuffer.isView(value));
  register("iterable", isIterable);
  register(
    "even",
    (value) => value === false || (typeof value === "number" && Number.isInteger(value) && value % 2 === 0) || (typeof value === "bigint" && value % 2n === 0n),
  );
  register(
    "odd",
    (value) =>
      value === true || (typeof value === "number" && Number.isInteger(value) && Math.abs(value % 2) === 1) || (typeof value === "bigint" && value % 2n !== 0n),
  );
  register("divisibleby", (value, divisor) => {
    if (typeof value === "bigint" && typeof divisor === "bigint") return divisor !== 0n && value % divisor === 0n;
    const dividendNumber = Number(value);
    const divisorNumber = Number(divisor);
    return Number.isFinite(dividendNumber) && Number.isFinite(divisorNumber) && divisorNumber !== 0 && dividendNumber % divisorNumber === 0;
  });
  register("eq", (value, other) => jinjaEqual(value, other), "equalto", "==");
  register("ne", (value, other) => !jinjaEqual(value, other), "!=");
  register("gt", (value, other) => compareJinjaValues(value, other, true) > 0, "greaterthan", ">");
  register("ge", (value, other) => compareJinjaValues(value, other, true) >= 0, ">=");
  register("lt", (value, other) => compareJinjaValues(value, other, true) < 0, "lessthan", "<");
  register("le", (value, other) => compareJinjaValues(value, other, true) <= 0, "<=");
  register("sameas", (value, other) => value === other);
  register("in", (value, container) => contains(value, container));
  register("lower", (value) => typeof value === "string" && /\p{Ll}/u.test(value) && !/\p{Lu}/u.test(value));
  register("upper", (value) => typeof value === "string" && /\p{Lu}/u.test(value) && !/\p{Ll}/u.test(value));
  register("escaped", (value) => safeString !== undefined && value instanceof safeString);
  register("filter", hasFilter);
  register("test", hasTest);
  register("truthy", jinjaTruthy);
  register("falsy", (value) => !jinjaTruthy(value));
}

function jinjaSelectValues(
  value: unknown,
  arguments_: unknown[],
  mode: "select" | "reject" | "selectattr" | "rejectattr",
  environment: nunjucks.Environment,
): unknown[] {
  const { positional, keywords } = filterCallArguments(arguments_);
  const attributeMode = mode === "selectattr" || mode === "rejectattr";
  const attributeValue = attributeMode ? (positional.shift() ?? keywords.attribute) : undefined;
  if (attributeMode && typeof attributeValue !== "string" && !(typeof attributeValue === "number" && Number.isInteger(attributeValue))) {
    throw new DbtError(`${mode} filter requires an attribute name`, { code: "INVALID_JINJA_ARGUMENT" });
  }
  const testNameValue = positional.shift() ?? keywords.test;
  if (testNameValue !== undefined && typeof testNameValue !== "string") {
    throw new DbtError(`${mode} filter test name must be a string`, { code: "INVALID_JINJA_ARGUMENT" });
  }
  const testName = (testNameValue as string | undefined) ?? "truthy";
  const extraArguments = [
    ...positional,
    ...Object.entries(keywords)
      .filter(([key]) => key !== "__keywords" && key !== "attribute" && key !== "test")
      .map(([, argument]) => argument),
  ];
  const target = environment as JinjaTestEnvironment;
  let test: (...arguments_: unknown[]) => unknown;
  try {
    test = target.getTest(testName);
  } catch {
    throw new DbtError(`${mode} filter references unknown test ${JSON.stringify(testName)}`, { code: "INVALID_JINJA_TEST" });
  }
  const expected = mode === "select" || mode === "selectattr";
  return iterableValues(value, mode).filter((entry) => {
    const testedValue = attributeMode ? jinjaAttributeValue(entry, attributeValue as string | number) : entry;
    return Boolean(test(testedValue, ...extraArguments)) === expected;
  });
}

function compareJinjaSortValues(left: unknown, right: unknown, caseSensitive: boolean, filterName: string): number {
  if (left === undefined || right === undefined) {
    throw new DbtError(`${filterName} could not compare an undefined value`, { code: "INVALID_JINJA_ARGUMENT" });
  }
  return compareJinjaValues(left, right, caseSensitive);
}

function jinjaSort(value: unknown, arguments_: unknown[]): unknown[] {
  const { positional, keywords } = filterOptions("sort", arguments_, ["reverse", "case_sensitive", "attribute"]);
  const reverse = Boolean(positional[0] ?? keywords.reverse ?? false);
  const caseSensitive = Boolean(positional[1] ?? keywords.case_sensitive ?? false);
  const attribute = positional.length > 2 ? positional[2] : keywords.attribute;
  if (attribute !== undefined && typeof attribute !== "string" && !(typeof attribute === "number" && Number.isInteger(attribute))) {
    throw new DbtError("sort filter attribute must be a string or integer", { code: "INVALID_JINJA_ARGUMENT" });
  }
  const attributes =
    typeof attribute === "string" && attribute.includes(",") ? attribute.split(",").map((entry) => entry.trim()) : attribute === undefined ? [] : [attribute];
  const values = iterableValues(value, "sort");
  return values
    .map((entry, index) => ({ entry, index }))
    .sort((left, right) => {
      for (const key of attributes) {
        const leftValue = jinjaAttributeValue(left.entry, key);
        const rightValue = jinjaAttributeValue(right.entry, key);
        if (leftValue === undefined && rightValue === undefined) continue;
        const comparison = compareJinjaSortValues(leftValue, rightValue, caseSensitive, "sort");
        if (comparison !== 0) return reverse ? -comparison : comparison;
      }
      if (attributes.length === 0) {
        const comparison = compareJinjaSortValues(left.entry, right.entry, caseSensitive, "sort");
        if (comparison !== 0) return reverse ? -comparison : comparison;
      }
      return left.index - right.index;
    })
    .map(({ entry }) => entry);
}

function jinjaGroupby(value: unknown, arguments_: unknown[]): Array<[unknown, unknown[]] & { grouper: unknown; list: unknown[] }> {
  const { positional, keywords } = filterOptions("groupby", arguments_, ["attribute", "default", "case_sensitive"]);
  const attribute = positional.length > 0 ? positional[0] : keywords.attribute;
  if (typeof attribute !== "string" && !(typeof attribute === "number" && Number.isInteger(attribute))) {
    throw new DbtError("groupby filter requires a string or integer attribute", { code: "INVALID_JINJA_ARGUMENT" });
  }
  const defaultValue = positional.length > 1 ? positional[1] : (keywords.default ?? null);
  const caseSensitive = Boolean(positional[2] ?? keywords.case_sensitive ?? false);
  const groups = iterableValues(value, "groupby")
    .map((entry, index) => {
      const attributeValue = jinjaAttributeValue(entry, attribute);
      const key = attributeValue === undefined ? defaultValue : attributeValue;
      if (key === undefined) throw new DbtError("groupby filter resolved an undefined group key", { code: "INVALID_JINJA_ARGUMENT" });
      return { entry, index, key };
    })
    .sort((left, right) => compareJinjaSortValues(left.key, right.key, caseSensitive, "groupby") || left.index - right.index);
  const result: Array<[unknown, unknown[]] & { grouper: unknown; list: unknown[] }> = [];
  for (const { entry, key } of groups) {
    const current = result.at(-1);
    if (current && compareJinjaSortValues(current[0], key, caseSensitive, "groupby") === 0) {
      current[1].push(entry);
      continue;
    }
    const groupValues: unknown[] = [entry];
    const group = [key, groupValues] as [unknown, unknown[]] & { grouper: unknown; list: unknown[] };
    Object.defineProperties(group, {
      grouper: { configurable: false, enumerable: false, value: key },
      list: { configurable: false, enumerable: false, value: groupValues },
    });
    result.push(group);
  }
  return result;
}

function jinjaDictsort(value: unknown, arguments_: unknown[]): Array<[unknown, unknown]> {
  const { positional, keywords } = filterOptions("dictsort", arguments_, ["case_sensitive", "by", "reverse"]);
  const caseSensitive = Boolean(positional[0] ?? keywords.case_sensitive ?? false);
  const by = positional.length > 1 ? positional[1] : (keywords.by ?? "key");
  const reverse = Boolean(positional[2] ?? keywords.reverse ?? false);
  if (by !== "key" && by !== "value") throw new DbtError("dictsort filter by must be key or value", { code: "INVALID_JINJA_ARGUMENT" });
  const entries = value instanceof Map ? [...value.entries()] : plainMapping(value) ? Object.entries(value) : undefined;
  if (!entries) throw new DbtError("dictsort filter requires a mapping", { code: "INVALID_JINJA_ARGUMENT" });
  const index = by === "key" ? 0 : 1;
  return entries.sort((left, right) => {
    const comparison = compareJinjaSortValues(left[index], right[index], caseSensitive, "dictsort");
    return reverse ? -comparison : comparison;
  });
}

function jinjaSum(value: unknown, arguments_: unknown[]): number | bigint {
  const { positional, keywords } = filterOptions("sum", arguments_, ["attribute", "start"]);
  const attribute = positional.length > 0 ? positional[0] : keywords.attribute;
  const start = positional.length > 1 ? positional[1] : (keywords.start ?? 0);
  if (attribute !== undefined && attribute !== null && typeof attribute !== "string" && !(typeof attribute === "number" && Number.isInteger(attribute))) {
    throw new DbtError("sum filter attribute must be a string or integer", { code: "INVALID_JINJA_ARGUMENT" });
  }
  if (typeof start !== "number" && typeof start !== "bigint" && typeof start !== "boolean") {
    throw new DbtError("sum filter start must be numeric", { code: "INVALID_JINJA_ARGUMENT" });
  }
  let total: number | bigint = typeof start === "bigint" ? start : Number(start);
  for (const entry of iterableValues(value, "sum")) {
    const term = attribute === undefined || attribute === null ? entry : jinjaAttributeValue(entry, attribute);
    if (typeof term !== "number" && typeof term !== "bigint" && typeof term !== "boolean") {
      throw new DbtError("sum filter values must be numeric", { code: "INVALID_JINJA_ARGUMENT" });
    }
    if (typeof total === "bigint" && typeof term === "bigint") total += term;
    else if (typeof total === "bigint" && typeof term === "number" && Number.isInteger(term)) total += BigInt(term);
    else if (typeof total === "number" && typeof term === "bigint" && Number.isInteger(total)) total = BigInt(total) + term;
    else total = Number(total) + Number(term);
  }
  return total;
}

function jinjaBatch(value: unknown, arguments_: unknown[]): unknown[][] {
  const { positional, keywords } = filterCallArguments(arguments_);
  if (positional.length > 2) throw new DbtError("batch filter accepts linecount and fill_with", { code: "INVALID_JINJA_ARGUMENT" });
  const unexpectedOption = Object.keys(keywords).find((key) => key !== "__keywords" && key !== "linecount" && key !== "fill_with");
  if (unexpectedOption) throw new DbtError(`batch filter does not accept ${JSON.stringify(unexpectedOption)}`, { code: "INVALID_JINJA_ARGUMENT" });
  const linecountValue = positional.length > 0 ? positional[0] : keywords.linecount;
  const linecount = Number(linecountValue);
  if (!Number.isInteger(linecount) || linecount < 1)
    throw new DbtError("batch filter linecount must be a positive integer", { code: "INVALID_JINJA_ARGUMENT" });
  const fillWith = positional.length > 1 ? positional[1] : keywords.fill_with;
  const values = iterableValues(value, "batch");
  const result: unknown[][] = [];
  for (let start = 0; start < values.length; start += linecount) {
    const batch = values.slice(start, start + linecount);
    if (start + linecount >= values.length && fillWith !== undefined && fillWith !== null) {
      while (batch.length < linecount) batch.push(fillWith);
    }
    result.push(batch);
  }
  return result;
}

function jinjaSlice(value: unknown, arguments_: unknown[]): unknown[][] {
  const { positional, keywords } = filterCallArguments(arguments_);
  if (positional.length > 2) throw new DbtError("slice filter accepts slices and fill_with", { code: "INVALID_JINJA_ARGUMENT" });
  const unexpectedOption = Object.keys(keywords).find((key) => key !== "__keywords" && key !== "slices" && key !== "fill_with");
  if (unexpectedOption) throw new DbtError(`slice filter does not accept ${JSON.stringify(unexpectedOption)}`, { code: "INVALID_JINJA_ARGUMENT" });
  const slicesValue = positional.length > 0 ? positional[0] : keywords.slices;
  const slices = Number(slicesValue);
  if (!Number.isInteger(slices) || slices < 1) throw new DbtError("slice filter slices must be a positive integer", { code: "INVALID_JINJA_ARGUMENT" });
  const fillWith = positional.length > 1 ? positional[1] : keywords.fill_with;
  const values = iterableValues(value, "slice");
  const sliceLength = Math.floor(values.length / slices);
  const slicesWithExtra = values.length % slices;
  const result: unknown[][] = [];
  let offset = 0;
  for (let sliceIndex = 0; sliceIndex < slices; sliceIndex += 1) {
    const start = offset + sliceIndex * sliceLength;
    if (sliceIndex < slicesWithExtra) offset += 1;
    const end = offset + (sliceIndex + 1) * sliceLength;
    const slice = values.slice(start, end);
    if (fillWith !== undefined && fillWith !== null && sliceIndex >= slicesWithExtra) slice.push(fillWith);
    result.push(slice);
  }
  return result;
}

function jinjaTruncate(value: unknown, arguments_: unknown[]): string {
  const { positional, keywords } = filterCallArguments(arguments_);
  if (positional.length > 4) throw new DbtError("truncate filter accepts length, killwords, end, and leeway", { code: "INVALID_JINJA_ARGUMENT" });
  const unexpectedOption = Object.keys(keywords).find((key) => key !== "__keywords" && !["length", "killwords", "end", "leeway"].includes(key));
  if (unexpectedOption) throw new DbtError(`truncate filter does not accept ${JSON.stringify(unexpectedOption)}`, { code: "INVALID_JINJA_ARGUMENT" });
  const lengthValue = positional.length > 0 ? positional[0] : (keywords.length ?? 255);
  const length = Number(lengthValue);
  const killwords = Boolean(positional[1] ?? keywords.killwords ?? false);
  const endValue = positional.length > 2 ? positional[2] : (keywords.end ?? "...");
  const leewayValue = positional.length > 3 ? positional[3] : (keywords.leeway ?? 5);
  const leeway = Number(leewayValue);
  if (!Number.isInteger(length) || length < 0) throw new DbtError("truncate filter length must be a non-negative integer", { code: "INVALID_JINJA_ARGUMENT" });
  if (typeof endValue !== "string") throw new DbtError("truncate filter end must be a string", { code: "INVALID_JINJA_ARGUMENT" });
  if (!Number.isInteger(leeway) || leeway < 0) throw new DbtError("truncate filter leeway must be a non-negative integer", { code: "INVALID_JINJA_ARGUMENT" });
  const text = value === undefined || value === null || value === false ? "" : String(value);
  const characters = [...text];
  if (characters.length <= length + leeway) return text;
  const suffixLength = [...endValue].length;
  const body = characters.slice(0, Math.max(0, length - suffixLength)).join("");
  if (killwords) return body + endValue;
  const finalSpace = body.lastIndexOf(" ");
  return (finalSpace < 0 ? body : body.slice(0, finalSpace)) + endValue;
}

function jinjaCenter(value: unknown, arguments_: unknown[]): string | nunjucks.runtime.SafeString {
  const { positional, keywords } = filterOptions("center", arguments_, ["width"]);
  const widthValue = optionValue(positional, keywords, 0, "width", 80);
  const width = typeof widthValue === "bigint" ? Number(widthValue) : widthValue;
  if (typeof width !== "number" || !Number.isInteger(width) || !Number.isSafeInteger(width)) {
    throw new DbtError("center filter width must be an integer", { code: "INVALID_JINJA_ARGUMENT" });
  }
  const text = value === undefined ? "" : jinjaTextValue(value);
  const characters = [...text];
  const padding = Math.max(0, width - characters.length);
  const left = Math.floor(padding / 2) + (padding % 2 === 1 && width % 2 === 1 ? 1 : 0);
  const centered = `${" ".repeat(left)}${text}${" ".repeat(padding - left)}`;
  return value instanceof nunjucks.runtime.SafeString ? new nunjucks.runtime.SafeString(centered) : centered;
}

function jinjaReplace(value: unknown, arguments_: unknown[]): string | nunjucks.runtime.SafeString {
  const { positional, keywords } = filterOptions("replace", arguments_, ["old", "new", "count"]);
  if (positional.length < 2 && !(Object.hasOwn(keywords, "old") && Object.hasOwn(keywords, "new"))) {
    throw new DbtError("replace filter requires old and new values", { code: "INVALID_JINJA_ARGUMENT" });
  }
  const oldValue = optionValue(positional, keywords, 0, "old", undefined);
  const newValue = optionValue(positional, keywords, 1, "new", undefined);
  if (oldValue === undefined || newValue === undefined) {
    throw new DbtError("replace filter requires old and new values", { code: "INVALID_JINJA_ARGUMENT" });
  }
  const countValue = optionValue(positional, keywords, 2, "count", undefined);
  const count = countValue === undefined || countValue === null ? Number.POSITIVE_INFINITY : Number(countValue);
  if (count !== Number.POSITIVE_INFINITY && !Number.isInteger(count)) {
    throw new DbtError("replace filter count must be an integer or none", { code: "INVALID_JINJA_ARGUMENT" });
  }

  const text = value === undefined ? "" : jinjaTextValue(value);
  const oldText = jinjaTextValue(oldValue);
  const newText = jinjaTextValue(newValue);
  const limit = count < 0 ? Number.POSITIVE_INFINITY : count;
  let replaced: string;
  if (oldText.length === 0) {
    const characters = [...text];
    const insertions = Math.min(limit, characters.length + 1);
    let remainingInsertions = insertions;
    let output = "";
    for (let index = 0; index <= characters.length; index += 1) {
      if (remainingInsertions > 0) {
        output += newText;
        remainingInsertions -= 1;
      }
      if (index < characters.length) output += characters[index];
    }
    replaced = output;
  } else {
    let output = "";
    let offset = 0;
    let replacements = 0;
    while (replacements < limit) {
      const match = text.indexOf(oldText, offset);
      if (match < 0) break;
      output += text.slice(offset, match) + newText;
      offset = match + oldText.length;
      replacements += 1;
    }
    replaced = output + text.slice(offset);
  }
  return value instanceof nunjucks.runtime.SafeString ? new nunjucks.runtime.SafeString(replaced) : replaced;
}

function jinjaUrlize(value: unknown, arguments_: unknown[]): string {
  const { positional, keywords } = filterOptions("urlize", arguments_, ["trim_url_limit", "nofollow", "target", "rel", "extra_schemes"]);
  const trimValue = optionValue(positional, keywords, 0, "trim_url_limit", undefined);
  const trimLimit = trimValue === undefined || trimValue === null ? undefined : Number(trimValue);
  if (trimLimit !== undefined && !Number.isInteger(trimLimit)) {
    throw new DbtError("urlize filter trim_url_limit must be an integer or none", { code: "INVALID_JINJA_ARGUMENT" });
  }
  const nofollow = jinjaTruthy(optionValue(positional, keywords, 1, "nofollow", false));
  const targetValue = optionValue(positional, keywords, 2, "target", undefined);
  const relValue = optionValue(positional, keywords, 3, "rel", undefined);
  const target = targetValue === undefined || targetValue === null ? undefined : jinjaTextValue(targetValue);
  const rel = relValue === undefined || relValue === null ? "" : jinjaTextValue(relValue);
  const extraSchemesValue = optionValue(positional, keywords, 4, "extra_schemes", undefined);
  const extraSchemes =
    extraSchemesValue === undefined || extraSchemesValue === null ? [] : iterableValues(extraSchemesValue, "urlize").map((scheme) => String(scheme));
  const schemePattern = /^[\w.+-]{2,}:\/{0,2}$/u;
  for (const scheme of extraSchemes) {
    if (!schemePattern.test(scheme)) throw new DbtError(`urlize filter scheme ${JSON.stringify(scheme)} is invalid`, { code: "INVALID_JINJA_ARGUMENT" });
  }

  const escapeHtml = (text: string): string =>
    text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&#34;").replaceAll("'", "&#39;");
  const safeInput = value instanceof nunjucks.runtime.SafeString;
  const input = safeInput ? jinjaTextValue(value) : escapeHtml(jinjaTextValue(value));
  const relParts = new Set(rel.split(/\s+/u).filter(Boolean));
  if (nofollow) relParts.add("nofollow");
  relParts.add("noopener");
  const relAttribute = ` rel="${escapeHtml([...relParts].sort().join(" "))}"`;
  const targetAttribute = target ? ` target="${escapeHtml(target)}"` : "";
  const emailPattern = /^\S+@[\p{L}\p{N}_][\p{L}\p{N}_.-]*\.[\p{L}\p{N}_]+$/u;
  const urlPattern =
    /^(?:(?:https?:\/\/|www\.)(?:[\p{L}\p{N}_%-]+\.)*(?:[a-z]{2,63}|xn--[\p{L}\p{N}_%]{2,59})|(?:[\p{L}\p{N}_%-]{2,63}\.)+(?:com|net|int|edu|gov|org|info|mil)|https?:\/\/(?:\d{1,3}(?:\.\d{1,3}){3}|\[(?:[\da-f]{0,4}:){2}(?:[\da-f]{0,4}:?){1,6}\]))(?::\d{1,5})?(?:[/?#]\S*)?$/iu;
  const trimUrl = (text: string): string => {
    const characters = [...text];
    if (trimLimit === undefined || characters.length <= trimLimit) return text;
    const end = trimLimit < 0 ? Math.max(0, characters.length + trimLimit) : trimLimit;
    return `${characters.slice(0, end).join("")}...`;
  };
  const link = (href: string, text: string, includeAttributes: boolean): string =>
    `<a href="${href}"${includeAttributes ? `${relAttribute}${targetAttribute}` : ""}>${includeAttributes ? trimUrl(text) : text}</a>`;

  return input
    .split(/(\s+)/u)
    .map((word) => {
      if (!word || /^\s+$/u.test(word)) return word;
      let head = "";
      let middle = word;
      let tail = "";
      const leading = middle.match(/^(?:\(|&lt;)+/u);
      if (leading) {
        head = leading[0];
        middle = middle.slice(leading[0].length);
      }
      if ([")", ">", ".", ",", "\n", "&gt;"].some((suffix) => middle.endsWith(suffix))) {
        const trailing = middle.match(/(?:[)>.,\n]|&gt;)+$/u);
        if (trailing) {
          tail = trailing[0];
          middle = middle.slice(0, -tail.length);
        }
      }
      for (const [opening, closing] of [
        ["(", ")"],
        ["<", ">"],
        ["&lt;", "&gt;"],
      ] as const) {
        const starts = middle.split(opening).length - 1;
        if (starts <= middle.split(closing).length - 1) continue;
        const closings = Math.min(starts, tail.split(closing).length - 1);
        for (let count = 0; count < closings; count += 1) {
          const closingEnd = tail.indexOf(closing) + closing.length;
          middle += tail.slice(0, closingEnd);
          tail = tail.slice(closingEnd);
        }
      }

      if (urlPattern.test(middle)) {
        const href = /^https?:\/\//iu.test(middle) ? middle : `https://${middle}`;
        middle = link(href, middle, true);
      } else if (middle.startsWith("mailto:") && emailPattern.test(middle.slice(7))) {
        middle = link(middle, middle.slice(7), false);
      } else if (middle.includes("@") && !middle.startsWith("www.") && !middle.startsWith("@") && !middle.includes(":") && emailPattern.test(middle)) {
        middle = link(`mailto:${middle}`, middle, false);
      } else {
        const extraScheme = extraSchemes.find((scheme) => middle !== scheme && middle.startsWith(scheme));
        if (extraScheme) middle = link(middle, middle, true);
      }
      return `${head}${middle}${tail}`;
    })
    .join("");
}

function jinjaIndent(value: unknown, arguments_: unknown[]): string {
  const { positional, keywords } = filterCallArguments(arguments_);
  if (positional.length > 3) throw new DbtError("indent filter accepts width, first, and blank", { code: "INVALID_JINJA_ARGUMENT" });
  const unexpectedOption = Object.keys(keywords).find((key) => key !== "__keywords" && !["width", "first", "indentfirst", "blank"].includes(key));
  if (unexpectedOption) throw new DbtError(`indent filter does not accept ${JSON.stringify(unexpectedOption)}`, { code: "INVALID_JINJA_ARGUMENT" });
  const width = positional.length > 0 ? positional[0] : (keywords.width ?? 4);
  let prefix: string;
  if (typeof width === "string") prefix = width;
  else {
    const count = Number(width);
    if (!Number.isInteger(count) || count < 0)
      throw new DbtError("indent filter width must be a non-negative integer or string", { code: "INVALID_JINJA_ARGUMENT" });
    prefix = " ".repeat(count);
  }
  const first = Boolean(positional[1] ?? keywords.first ?? keywords.indentfirst ?? false);
  const blank = Boolean(positional[2] ?? keywords.blank ?? false);
  const lines = jinjaSplitlines(`${value === undefined || value === null ? "" : String(value)}\n`);
  const indented = lines.map((line, index) => (index === 0 || (line.length === 0 && !blank) ? line : prefix + line)).join("\n");
  return first ? prefix + indented : indented;
}

function jinjaSplitlines(value: string): string[] {
  if (value.length === 0) return [];
  const lines = value.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/u);
  if (/(?:\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029])$/u.test(value)) lines.pop();
  return lines;
}

function jinjaExtremum(value: unknown, arguments_: unknown[], direction: "min" | "max"): unknown {
  const { positional, keywords } = filterCallArguments(arguments_);
  if (positional.length > 2) throw new DbtError(`${direction} filter accepts case_sensitive and attribute`, { code: "INVALID_JINJA_ARGUMENT" });
  const unexpectedOption = Object.keys(keywords).find((key) => key !== "__keywords" && key !== "case_sensitive" && key !== "attribute");
  if (unexpectedOption) throw new DbtError(`${direction} filter does not accept ${JSON.stringify(unexpectedOption)}`, { code: "INVALID_JINJA_ARGUMENT" });
  const caseSensitive = Boolean(positional[0] ?? keywords.case_sensitive ?? false);
  const attribute = positional[1] ?? keywords.attribute;
  if (attribute !== undefined && typeof attribute !== "string" && !(typeof attribute === "number" && Number.isInteger(attribute))) {
    throw new DbtError(`${direction} filter attribute must be a string or integer`, { code: "INVALID_JINJA_ARGUMENT" });
  }
  const values = iterableValues(value, direction);
  if (values.length === 0) return undefined;
  let selected = values[0];
  let selectedKey = attribute === undefined ? selected : jinjaAttributeValue(selected, attribute as string | number);
  for (const candidate of values.slice(1)) {
    const candidateKey = attribute === undefined ? candidate : jinjaAttributeValue(candidate, attribute as string | number);
    const comparison = compareJinjaValues(candidateKey, selectedKey, caseSensitive);
    if (direction === "max" ? comparison > 0 : comparison < 0) {
      selected = candidate;
      selectedKey = candidateKey;
    }
  }
  return selected;
}

function jinjaFormat(value: unknown, arguments_: unknown[]): string {
  if (typeof value !== "string") throw new DbtError("format filter requires a string format value", { code: "INVALID_JINJA_ARGUMENT" });
  const { positional, keywords } = filterCallArguments(arguments_);
  const namedValues = Object.keys(keywords).some((key) => key !== "__keywords")
    ? keywords
    : positional.length === 1 && typeof positional[0] === "object" && positional[0] !== null && !Array.isArray(positional[0])
      ? (positional[0] as Record<string, unknown>)
      : {};
  let argumentIndex = 0;
  return value.replace(
    /%(%|(?:\(([^)]+)\))?([#0 +\-]*)(\d+)?(?:\.(\d+))?([diouxXeEfFgGcrsa]))/g,
    (_match, kind: string, key: string | undefined, flags: string, widthValue: string | undefined, precisionValue: string | undefined, conversion: string) => {
      if (kind === "%") return "%";
      const formatValue = key === undefined ? positional[argumentIndex++] : namedValues[key];
      if (formatValue === undefined)
        throw new DbtError(`format filter has no value for ${key === undefined ? "a positional placeholder" : JSON.stringify(key)}`, {
          code: "INVALID_JINJA_ARGUMENT",
        });
      const precision = precisionValue === undefined ? undefined : Number(precisionValue);
      let formatted: string;
      if (conversion === "s" || conversion === "a") formatted = String(formatValue);
      else if (conversion === "r") formatted = typeof formatValue === "string" ? JSON.stringify(formatValue) : String(formatValue);
      else if (conversion === "c")
        formatted = typeof formatValue === "number" ? String.fromCodePoint(Math.trunc(formatValue)) : String(formatValue).slice(0, 1);
      else if ("diuoxX".includes(conversion)) {
        const integer = Math.trunc(Number(formatValue));
        formatted = conversion === "o" ? integer.toString(8) : conversion.toLowerCase() === "x" ? integer.toString(16) : String(integer);
        if (conversion === "X") formatted = formatted.toUpperCase();
        if (flags.includes("#") && conversion === "o") formatted = `0o${formatted}`;
        if (flags.includes("#") && conversion.toLowerCase() === "x") formatted = `${conversion === "X" ? "0X" : "0x"}${formatted}`;
      } else {
        const number = Number(formatValue);
        if ("eE".includes(conversion)) formatted = number.toExponential(precision ?? 6);
        else if ("gG".includes(conversion)) formatted = precision === undefined ? String(number) : number.toPrecision(precision);
        else formatted = number.toFixed(precision ?? 6);
        if (conversion === conversion.toUpperCase()) formatted = formatted.toUpperCase();
      }
      const width = widthValue === undefined ? 0 : Number(widthValue);
      if (formatted.length >= width) return formatted;
      const padding = (flags.includes("0") ? "0" : " ").repeat(width - formatted.length);
      return flags.includes("-") ? formatted + padding : padding + formatted;
    },
  );
}

function jinjaWordwrap(value: unknown, arguments_: unknown[]): string {
  const { positional, keywords } = filterCallArguments(arguments_);
  if (positional.length > 4)
    throw new DbtError("wordwrap filter accepts width, break_long_words, wrapstring, and break_on_hyphens", { code: "INVALID_JINJA_ARGUMENT" });
  const unexpectedOption = Object.keys(keywords).find(
    (key) => key !== "__keywords" && !["width", "break_long_words", "wrapstring", "break_on_hyphens"].includes(key),
  );
  if (unexpectedOption) throw new DbtError(`wordwrap filter does not accept ${JSON.stringify(unexpectedOption)}`, { code: "INVALID_JINJA_ARGUMENT" });
  const width = Number(positional[0] ?? keywords.width ?? 79);
  if (!Number.isInteger(width) || width < 1) throw new DbtError("wordwrap filter width must be a positive integer", { code: "INVALID_JINJA_ARGUMENT" });
  const breakLongWords = Boolean(positional[1] ?? keywords.break_long_words ?? true);
  const wrapString = String(positional[2] ?? keywords.wrapstring ?? "\n");
  const breakOnHyphens = Boolean(positional[3] ?? keywords.break_on_hyphens ?? true);
  const wordCharacter = String.raw`[\p{L}\p{N}_]`;
  const nonDigitWord = String.raw`[\p{L}\p{Nl}\p{No}_]`;
  const wordEnd = String.raw`[\p{L}\p{N}_!"'&.,?]`;
  const chunksPattern = breakOnHyphens
    ? new RegExp(
        String.raw`[ \t\n\v\f\r]+|(?<=${wordEnd})-{2,}(?=${wordCharacter})|[^ \t\n\v\f\r]+?(?:-(?:(?<=${nonDigitWord}{2}-)|(?<=${nonDigitWord}-${nonDigitWord}-))(?=${nonDigitWord}-?${nonDigitWord})|(?=[ \t\n\v\f\r]|$)|(?<=${wordEnd})(?=-{2,}${wordCharacter}))`,
        "gu",
      )
    : /[ \t\n\v\f\r]+|[^ \t\n\v\f\r]+/gu;
  const lines = jinjaSplitlines(String(value)).flatMap((paragraph) => {
    const chunks = (paragraph.match(chunksPattern) ?? []).reverse();
    const paragraphLines: string[] = [];
    while (chunks.length > 0) {
      const line: string[] = [];
      let length = 0;
      if (paragraphLines.length > 0 && !chunks.at(-1)?.trim()) chunks.pop();
      while (chunks.length > 0) {
        const chunk = chunks.at(-1)!;
        const size = Array.from(chunk).length;
        if (length + size > width) break;
        line.push(chunks.pop()!);
        length += size;
      }
      const next = chunks.at(-1);
      if (next !== undefined && Array.from(next).length > width) {
        if (breakLongWords && length < width) {
          const characters = Array.from(next);
          let end = width - length;
          if (breakOnHyphens) {
            const hyphen = characters.slice(0, end).lastIndexOf("-");
            if (hyphen > 0 && characters.slice(0, hyphen).some((character) => character !== "-")) end = hyphen + 1;
          }
          line.push(characters.slice(0, end).join(""));
          chunks[chunks.length - 1] = characters.slice(end).join("");
        } else if (line.length === 0) line.push(chunks.pop()!);
      }
      if (line.length > 0 && !line.at(-1)?.trim()) line.pop();
      if (line.length > 0) paragraphLines.push(line.join(""));
    }
    return paragraphLines.length > 0 ? paragraphLines : [""];
  });
  return lines.join(wrapString);
}

function jinjaWordcount(value: unknown): number {
  const text = String(jinjaString(value));
  let count = 0;
  let inWord = false;
  for (const character of text) {
    const isWordCharacter = /[\p{L}\p{N}_]/u.test(character);
    if (isWordCharacter && !inWord) count += 1;
    inWord = isWordCharacter;
  }
  return count;
}

function jinjaXmlattr(value: unknown, arguments_: unknown[]): string {
  const { positional, keywords } = filterCallArguments(arguments_);
  if (positional.length > 1) throw new DbtError("xmlattr filter accepts an autospace option", { code: "INVALID_JINJA_ARGUMENT" });
  const unexpectedOption = Object.keys(keywords).find((key) => key !== "__keywords" && key !== "autospace");
  if (unexpectedOption) throw new DbtError(`xmlattr filter does not accept ${JSON.stringify(unexpectedOption)}`, { code: "INVALID_JINJA_ARGUMENT" });
  const autospace = Boolean(positional[0] ?? keywords.autospace ?? true);
  const entries =
    value instanceof Map ? [...value.entries()] : typeof value === "object" && value !== null && !Array.isArray(value) ? Object.entries(value) : [];
  const attributes = entries
    .flatMap(([keyValue, attributeValue]) => {
      if (attributeValue === undefined || attributeValue === null) return [];
      const key = String(keyValue);
      if (/[\x09-\x0D\x20/>=]/.test(key))
        throw new DbtError(`xmlattr filter key ${JSON.stringify(key)} contains a forbidden character`, { code: "INVALID_JINJA_ARGUMENT" });
      const escapeAttribute = (text: string): string =>
        text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&#34;").replaceAll("'", "&#39;");
      return [`${escapeAttribute(key)}="${jinjaEscape(jinjaString(attributeValue)).toString()}"`];
    })
    .join(" ");
  return attributes && autospace ? ` ${attributes}` : attributes;
}

function filterOptions(
  name: string,
  arguments_: unknown[],
  positionalNames: string[],
  keywordNames: string[] = positionalNames,
): { positional: unknown[]; keywords: Record<string, unknown> } {
  const parsed = filterCallArguments(arguments_);
  if (parsed.positional.length > positionalNames.length) {
    throw new DbtError(`${name} filter received too many arguments`, { code: "INVALID_JINJA_ARGUMENT" });
  }
  const unexpectedOption = Object.keys(parsed.keywords).find((key) => key !== "__keywords" && !keywordNames.includes(key));
  if (unexpectedOption) throw new DbtError(`${name} filter does not accept ${JSON.stringify(unexpectedOption)}`, { code: "INVALID_JINJA_ARGUMENT" });
  for (let index = 0; index < parsed.positional.length; index += 1) {
    const optionName = positionalNames[index];
    if (optionName && Object.hasOwn(parsed.keywords, optionName)) {
      throw new DbtError(`${name} filter received ${JSON.stringify(optionName)} more than once`, { code: "INVALID_JINJA_ARGUMENT" });
    }
  }
  return parsed;
}

function optionValue(positional: unknown[], keywords: Record<string, unknown>, index: number, name: string, fallback: unknown): unknown {
  if (index < positional.length) return positional[index];
  return Object.hasOwn(keywords, name) ? keywords[name] : fallback;
}

function bigintFromBase(text: string, base: number): bigint | undefined {
  let digits = text.trim();
  let sign = 1n;
  if (digits.startsWith("+") || digits.startsWith("-")) {
    if (digits.startsWith("-")) sign = -1n;
    digits = digits.slice(1);
  }
  if (!/^[0-9a-z](?:_?[0-9a-z])*$/i.test(digits)) return undefined;
  digits = digits.replaceAll("_", "");
  let value = 0n;
  for (const character of digits.toLowerCase()) {
    const code = character.codePointAt(0)!;
    const digit = code >= 48 && code <= 57 ? code - 48 : code >= 97 && code <= 122 ? code - 87 : base;
    if (digit >= base) return undefined;
    value = value * BigInt(base) + BigInt(digit);
  }
  return sign * value;
}

function normalizeDecimalDigits(value: string): string {
  const decimalDigit = /\p{Decimal_Number}/u;
  return value.replace(/\p{Decimal_Number}/gu, (digit) => {
    const code = digit.codePointAt(0)!;
    if (code >= 48 && code <= 57) return digit;
    let start = code;
    while (start > 0 && decimalDigit.test(String.fromCodePoint(start - 1))) start -= 1;
    return String((code - start) % 10);
  });
}

function integerValue(value: bigint): number | bigint {
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) ? numeric : value;
}

function jinjaInt(value: unknown, arguments_: unknown[]): unknown {
  const { positional, keywords } = filterOptions("int", arguments_, ["default", "base"]);
  const fallback = optionValue(positional, keywords, 0, "default", 0);
  const baseValue = optionValue(positional, keywords, 1, "base", 10);
  if (value === undefined) throw new DbtError("int filter cannot convert an undefined value", { code: "INVALID_JINJA_ARGUMENT" });
  if (value === null) return fallback;
  if (typeof value === "boolean") return Number(value);
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (Number.isNaN(value)) return fallback;
    if (!Number.isFinite(value)) throw new RangeError("Cannot convert infinity to an integer");
    return Math.trunc(value);
  }
  if (typeof value !== "string") return fallback;

  const trimmed = normalizeDecimalDigits(value.trim());
  const base = typeof baseValue === "number" || typeof baseValue === "bigint" || typeof baseValue === "boolean" ? Number(baseValue) : Number.NaN;
  if (!Number.isInteger(base) || (base !== 0 && (base < 2 || base > 36))) {
    const decimal = jinjaFloat(trimmed, Number.NaN);
    return typeof decimal === "number" && Number.isFinite(decimal) ? Math.trunc(decimal) : fallback;
  }
  const sign = trimmed.startsWith("-") || trimmed.startsWith("+") ? trimmed[0]! : "";
  const unsigned = trimmed.slice(sign.length);
  const prefix = /^0([box])/i.exec(unsigned)?.[1]?.toLowerCase();
  const prefixBase = prefix === "b" ? 2 : prefix === "o" ? 8 : prefix === "x" ? 16 : undefined;
  const usePrefix = prefixBase !== undefined && (base === 0 || base === prefixBase);
  const digits = usePrefix ? unsigned.slice(2).replace(/^_/, "") : unsigned;
  const parsed = bigintFromBase(sign + digits, usePrefix ? prefixBase : base === 0 ? 10 : base);
  if (parsed !== undefined) return integerValue(parsed);
  const decimal = jinjaFloat(trimmed, Number.NaN);
  if (typeof decimal === "number" && Number.isFinite(decimal)) return Math.trunc(decimal);
  return fallback;
}

function jinjaFloat(value: unknown, fallback: unknown = 0): unknown {
  if (typeof value === "boolean") return Number(value);
  if (typeof value === "number") return value;
  if (typeof value === "bigint") {
    const converted = Number(value);
    if (!Number.isFinite(converted)) throw new RangeError("Integer is too large to convert to float");
    return converted;
  }
  if (typeof value !== "string") return fallback;
  const normalized = normalizeDecimalDigits(value.trim());
  if (/^[+-]?(?:inf(?:inity)?)$/i.test(normalized)) return normalized.startsWith("-") ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
  if (/^[+-]?nan$/i.test(normalized)) return Number.NaN;
  const digits = String.raw`\d(?:_?\d)*`;
  const decimal = new RegExp(String.raw`^[+-]?(?:(?:${digits}(?:\.(?:${digits})?)?|\.${digits})(?:e[+-]?${digits})?)$`, "i");
  if (!decimal.test(normalized)) return fallback;
  return Number(normalized.replaceAll("_", ""));
}

function roundJinjaNumber(value: number, precision: number): number {
  if (!Number.isFinite(value) || value === 0 || precision > 324) return value;
  const sign = value < 0 ? -1 : 1;
  if (precision < -309) return sign * 0;
  const bits = new DataView(new ArrayBuffer(8));
  bits.setFloat64(0, Math.abs(value));
  const encoded = bits.getBigUint64(0);
  const exponent = Number((encoded >> 52n) & 0x7ffn);
  const fraction = encoded & ((1n << 52n) - 1n);
  const mantissa = exponent === 0 ? fraction : fraction + (1n << 52n);
  const power = exponent === 0 ? -1074 : exponent - 1075;
  let numerator = power >= 0 ? mantissa << BigInt(power) : mantissa;
  let denominator = power < 0 ? 1n << BigInt(-power) : 1n;
  if (precision >= 0) numerator *= 10n ** BigInt(precision);
  else denominator *= 10n ** BigInt(-precision);
  let rounded = numerator / denominator;
  const remainder = numerator % denominator;
  if (remainder * 2n > denominator || (remainder * 2n === denominator && rounded % 2n !== 0n)) rounded += 1n;
  const result = Number(`${rounded}e${-precision}`);
  if (!Number.isFinite(result)) throw new RangeError("rounded value too large to represent");
  return sign * result;
}

function jinjaRound(value: unknown, arguments_: unknown[]): number | bigint {
  const { positional, keywords } = filterOptions("round", arguments_, ["precision", "method"]);
  const precisionValue = optionValue(positional, keywords, 0, "precision", 0);
  const methodValue = optionValue(positional, keywords, 1, "method", "common");
  const precision = Number(precisionValue);
  if (!Number.isInteger(precision)) throw new DbtError("round filter precision must be an integer", { code: "INVALID_JINJA_ARGUMENT" });
  if (typeof value === "bigint") return value;
  if (typeof value === "boolean") value = Number(value);
  if (typeof value !== "number") throw new DbtError("round filter requires a number", { code: "INVALID_JINJA_ARGUMENT" });
  if (methodValue === "common" || methodValue === undefined || methodValue === null) return roundJinjaNumber(value, precision);
  const multiplier = 10 ** precision;
  const scaled = value * multiplier;
  let rounded: number;
  if (methodValue === "ceil") rounded = Math.ceil(scaled);
  else if (methodValue === "floor") rounded = Math.floor(scaled);
  else {
    throw new DbtError(`round filter method must be common, ceil, or floor`, { code: "INVALID_JINJA_ARGUMENT" });
  }
  return rounded / multiplier;
}

function jinjaAbs(value: unknown): number | bigint {
  if (typeof value === "bigint") return value < 0n ? -value : value;
  if (typeof value === "boolean") return Number(value);
  if (typeof value === "number") return Math.abs(value);
  throw new DbtError("abs filter requires a number", { code: "INVALID_JINJA_ARGUMENT" });
}

function jinjaFirst(value: unknown): unknown {
  if (value === undefined) return undefined;
  if (value === null || typeof value === "number" || typeof value === "boolean") {
    throw new DbtError("first filter requires an iterable value", { code: "INVALID_JINJA_ARGUMENT" });
  }
  if (typeof value === "string") return [...value][0];
  if (value instanceof Map) return value.keys().next().value;
  if (plainMapping(value)) return Object.keys(value)[0];
  return iterableValues(value, "first")[0];
}

function jinjaLast(value: unknown): unknown {
  if (value === undefined) return undefined;
  if (value === null || typeof value === "number" || typeof value === "boolean") {
    throw new DbtError("last filter requires a reversible iterable value", { code: "INVALID_JINJA_ARGUMENT" });
  }
  if (typeof value === "string") return [...value].at(-1);
  if (value instanceof Map) return [...value.keys()].at(-1);
  if (plainMapping(value)) return Object.keys(value).at(-1);
  return iterableValues(value, "last").at(-1);
}

function jinjaJoin(value: unknown, arguments_: unknown[]): string {
  if (value === undefined || value === null) return "";
  const { positional, keywords } = filterOptions("join", arguments_, ["d", "attribute"], ["d", "delimiter", "attribute"]);
  if (Object.hasOwn(keywords, "d") && Object.hasOwn(keywords, "delimiter")) {
    throw new DbtError("join filter received delimiter more than once", { code: "INVALID_JINJA_ARGUMENT" });
  }
  if (positional.length > 0 && (Object.hasOwn(keywords, "d") || Object.hasOwn(keywords, "delimiter"))) {
    throw new DbtError("join filter received delimiter more than once", { code: "INVALID_JINJA_ARGUMENT" });
  }
  const delimiterValue =
    positional.length > 0 ? positional[0] : Object.hasOwn(keywords, "d") ? keywords.d : Object.hasOwn(keywords, "delimiter") ? keywords.delimiter : "";
  const delimiter = jinjaTextValue(delimiterValue);
  const attribute = positional.length > 1 ? positional[1] : keywords.attribute;
  if (attribute !== undefined && attribute !== null && typeof attribute !== "string" && !(typeof attribute === "number" && Number.isInteger(attribute))) {
    throw new DbtError("join filter attribute must be a string or integer", { code: "INVALID_JINJA_ARGUMENT" });
  }
  const values = iterableValues(value, "join");
  return values
    .map((entry) => {
      const item = attribute === undefined || attribute === null ? entry : jinjaAttributeValue(entry, attribute as string | number);
      return String(jinjaString(item));
    })
    .join(delimiter);
}

function jinjaTrim(value: unknown, arguments_: unknown[]): string {
  const { positional, keywords } = filterOptions("trim", arguments_, ["chars"]);
  const characters = optionValue(positional, keywords, 0, "chars", undefined);
  const text = String(jinjaString(value));
  if (characters === undefined || characters === null) return text.trim();
  if (typeof characters !== "string") throw new DbtError("trim filter characters must be a string", { code: "INVALID_JINJA_ARGUMENT" });
  const trimSet = new Set([...characters]);
  const points = [...text];
  let start = 0;
  let end = points.length;
  while (start < end && trimSet.has(points[start]!)) start += 1;
  while (end > start && trimSet.has(points[end - 1]!)) end -= 1;
  return points.slice(start, end).join("");
}

function jinjaUrlencode(value: unknown): string {
  const encode = (input: unknown, queryString = false): string => {
    const text = input === undefined ? "" : input === null ? "None" : typeof input === "boolean" ? (input ? "True" : "False") : String(input);
    const encoded = [...new TextEncoder().encode(text)]
      .map((byte) => {
        const unreserved =
          (byte >= 65 && byte <= 90) || (byte >= 97 && byte <= 122) || (byte >= 48 && byte <= 57) || byte === 45 || byte === 46 || byte === 95 || byte === 126;
        if (unreserved || (!queryString && byte === 47)) return String.fromCharCode(byte);
        return `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
      })
      .join("");
    return queryString ? encoded.replaceAll("%20", "+") : encoded;
  };
  const entries = value instanceof Map ? [...value.entries()] : plainMapping(value) ? Object.entries(value) : undefined;
  if (entries) {
    return entries.map(([key, entry]) => `${encode(key, true)}=${encode(entry, true)}`).join("&");
  }
  return encode(value);
}

function jinjaCaseResult(value: unknown, text: string): string | nunjucks.runtime.SafeString {
  return value instanceof nunjucks.runtime.SafeString ? new nunjucks.runtime.SafeString(text) : text;
}

function jinjaLower(value: unknown): string | nunjucks.runtime.SafeString {
  return jinjaCaseResult(value, jinjaTextValue(value).toLowerCase());
}

function jinjaUpper(value: unknown): string | nunjucks.runtime.SafeString {
  return jinjaCaseResult(value, jinjaTextValue(value).toUpperCase());
}

function jinjaSafe(value: unknown): nunjucks.runtime.SafeString {
  return new nunjucks.runtime.SafeString(jinjaTextValue(value));
}

function jinjaEscape(value: unknown, force = false): nunjucks.runtime.SafeString {
  if (!force && value instanceof nunjucks.runtime.SafeString) return value;
  const escaped = jinjaTextValue(value)
    .replaceAll("&", "&amp;")
    .replaceAll(">", "&gt;")
    .replaceAll("<", "&lt;")
    .replaceAll("'", "&#39;")
    .replaceAll('"', "&#34;");
  return new nunjucks.runtime.SafeString(escaped);
}

function jinjaCapitalize(value: unknown): string | nunjucks.runtime.SafeString {
  const characters = Array.from(jinjaTextValue(value));
  const first = characters[0];
  const result = first === undefined ? "" : first.toUpperCase() + characters.slice(1).join("").toLowerCase();
  return jinjaCaseResult(value, result);
}

function jinjaTitle(value: unknown): string | nunjucks.runtime.SafeString {
  const parts = jinjaTextValue(value).split(/([-\p{White_Space}\u001c-\u001f({\[<]+)/gu);
  const result = parts
    .filter((part) => part.length > 0)
    .map((part) => {
      const characters = Array.from(part);
      const first = characters[0];
      return first === undefined ? "" : first.toUpperCase() + characters.slice(1).join("").toLowerCase();
    })
    .join("");
  return jinjaCaseResult(value, result);
}

function jinjaReverse(value: unknown): unknown {
  if (typeof value === "string" || value instanceof nunjucks.runtime.SafeString) {
    const reversed = Array.from(jinjaTextValue(value)).reverse().join("");
    return jinjaCaseResult(value, reversed);
  }
  return iterableValues(value, "reverse").reverse();
}

function jinjaStripTags(value: unknown): string {
  let text = jinjaTextValue(value);
  let start = text.indexOf("<!--");
  while (start !== -1) {
    const end = text.indexOf("-->", start);
    if (end === -1) break;
    text = `${text.slice(0, start)}${text.slice(end + 3)}`;
    start = text.indexOf("<!--");
  }

  start = text.indexOf("<");
  while (start !== -1) {
    const end = text.indexOf(">", start);
    if (end === -1) break;
    text = `${text.slice(0, start)}${text.slice(end + 1)}`;
    start = text.indexOf("<");
  }

  const normalized = text
    .split(/[\p{White_Space}\u001c-\u001f]+/u)
    .filter(Boolean)
    .join(" ");
  return decodeHTML(normalized);
}

function jinjaString(value: unknown): unknown {
  if (value instanceof nunjucks.runtime.SafeString) return value;
  if (Array.isArray(value) || plainMapping(value) || value instanceof Map || value instanceof Set) {
    const active = new Set<object>();
    const representation = (entry: unknown): string => {
      if (typeof entry === "string" || entry instanceof String) return pythonStringRepresentation(String(entry));
      if (entry === undefined) return "Undefined";
      if (typeof entry === "number") return pythonNumberRepresentation(entry);
      if (entry === null || typeof entry !== "object") return jinjaTextValue(entry);
      if (active.has(entry)) return "...";
      active.add(entry);
      try {
        if (Array.isArray(entry)) return `[${entry.map(representation).join(", ")}]`;
        if (entry instanceof Set) return entry.size ? `{${[...entry].map(representation).join(", ")}}` : "set()";
        if (entry instanceof Map) return `{${[...entry].map(([key, item]) => `${representation(key)}: ${representation(item)}`).join(", ")}}`;
        if (plainMapping(entry))
          return `{${Object.entries(entry)
            .map(([key, item]) => `${pythonStringRepresentation(key)}: ${representation(item)}`)
            .join(", ")}}`;
        return jinjaTextValue(entry);
      } finally {
        active.delete(entry);
      }
    };
    return representation(value);
  }
  return typeof value === "number" ? pythonNumberRepresentation(value) : jinjaTextValue(value);
}

function jinjaPluralize(value: unknown, arguments_: unknown[]): unknown {
  const { positional, keywords } = filterOptions("pluralize", arguments_, ["singular", "plural"]);
  const singular = optionValue(positional, keywords, 0, "singular", undefined);
  const plural = optionValue(positional, keywords, 1, "plural", undefined);
  const normalized = value instanceof String ? value.toString() : value;
  let isSingular: boolean;
  if (typeof normalized === "number" || typeof normalized === "bigint") {
    if (typeof normalized === "number" && !Number.isInteger(normalized)) {
      throw new DbtError("pluralize requires an integer, sequence, or mapping", { code: "INVALID_JINJA_ARGUMENT" });
    }
    isSingular = normalized === 1 || normalized === 1n;
  } else if (
    typeof normalized === "string" ||
    Array.isArray(normalized) ||
    normalized instanceof Map ||
    normalized instanceof Set ||
    plainMapping(normalized)
  ) {
    isSingular = jinjaLength(normalized) === 1;
  } else {
    throw new DbtError("pluralize requires an integer, sequence, or mapping", { code: "INVALID_JINJA_ARGUMENT" });
  }
  const selected = isSingular ? singular : plural;
  if (selected === undefined || selected === null) return isSingular ? "" : "s";
  return selected;
}

function serializeWithDefault<T>(fallback: unknown, serialize: () => T, method: string): T | unknown {
  try {
    return serialize();
  } catch (error) {
    if (fallback !== undefined) return fallback;
    throw new DbtError(`${method} could not process its input: ${error instanceof Error ? error.message : String(error)}`, {
      code: "JINJA_SERIALIZATION_ERROR",
      cause: error,
    });
  }
}

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function relationSql(parts: RelationParts, adapter?: DbtAdapter): string {
  return (
    adapter?.renderRelation(parts) ??
    [parts.database, parts.schema, parts.identifier]
      .filter((part): part is string => typeof part === "string" && part.length > 0)
      .map(quoteIdentifier)
      .join(".")
  );
}

function sourceCatalogReferenceName(source: DbtSourceNode): string | undefined {
  const config = source.config;
  const warehouseConfigValue = config.__warehouse_specific_config__ ?? config.warehouseSpecificConfig;
  const warehouseConfig =
    typeof warehouseConfigValue === "object" && warehouseConfigValue !== null && !Array.isArray(warehouseConfigValue)
      ? (warehouseConfigValue as Record<string, unknown>)
      : {};
  const value = config.catalog_name ?? config.catalogName ?? warehouseConfig.catalog_name;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function sourceCatalogName(source: DbtSourceNode, catalogs?: readonly DbtCatalogDefinition[], adapterType?: string): string | undefined {
  const catalogName = sourceCatalogReferenceName(source);
  if (catalogName === undefined) return undefined;
  if (adapterType !== "duckdb") return catalogName;
  const catalog = catalogs?.find((entry) => entry.name.toLowerCase() === catalogName.toLowerCase());
  const adapterConfig = catalog?.config.duckdb ?? catalog?.config.default;
  const attachAs = adapterConfig?.attach_as;
  return typeof attachAs === "string" && attachAs.trim().length > 0 ? attachAs.trim() : catalogName;
}

function sourceExternalConfigValue(source: DbtSourceNode, definition: SourceDefinition, key: "external_location" | "formatter"): string | undefined {
  const configValue = source.config[key] ?? (key === "external_location" ? source.config.externalLocation : undefined);
  if (typeof configValue === "string") return configValue;
  const configMetaValue = source.config.meta;
  const configMeta =
    typeof configMetaValue === "object" && configMetaValue !== null && !Array.isArray(configMetaValue) ? (configMetaValue as Record<string, unknown>) : {};
  for (const metadata of [definition.meta, configMeta, source.sourceMeta, definition.sourceMeta]) {
    const value = metadata?.[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

function looksLikeDuckDbFunction(value: string): boolean {
  const openIndex = value.indexOf("(");
  return openIndex >= 0 && value.endsWith(")") && /^[A-Za-z0-9_]*$/.test(value.slice(0, openIndex));
}

function duckdbExternalSourceLocation(source: DbtSourceNode, definition: SourceDefinition, catalogs: readonly DbtCatalogDefinition[]): string | undefined {
  const locationTemplate = sourceExternalConfigValue(source, definition, "external_location");
  if (locationTemplate === undefined) return undefined;
  const formatter = sourceExternalConfigValue(source, definition, "formatter") ?? "newstyle";
  const context: Record<string, string> = {
    name: source.name,
    identifier: source.identifier,
    schema: source.schema,
    database: source.database ?? "",
    source_name: source.sourceName,
  };
  const contextEntries = Object.entries(context).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  let formatted = locationTemplate;
  if (formatter === "newstyle") {
    for (const [key, value] of contextEntries) formatted = formatted.replaceAll(`{${key}}`, () => value);
  } else if (formatter === "oldstyle") {
    for (const [key, value] of contextEntries) formatted = formatted.replaceAll(`%(${key})s`, () => value);
  } else if (formatter === "template") {
    for (const [key, value] of contextEntries) {
      formatted = formatted.replaceAll("${" + key + "}", () => value).replaceAll("$" + key, () => value);
    }
  } else {
    throw new DbtError(`Formatter ${formatter} not recognized. Must be one of 'newstyle', 'oldstyle', or 'template'.`, {
      code: "INVALID_SOURCE_CONFIG",
      filePath: source.originalFilePath,
    });
  }

  const catalogName = sourceCatalogName(source);
  const catalog = catalogName
    ? catalogs.find((entry) => entry.name.toLowerCase() === catalogName.toLowerCase() && entry.type === "local_filesystem")
    : undefined;
  const duckdbConfig = catalog?.config.duckdb;
  const rootPathValue = duckdbConfig?.root_path ?? duckdbConfig?.rootPath;
  const rootPath = typeof rootPathValue === "string" && rootPathValue.trim().length > 0 ? rootPathValue.trim() : undefined;
  if (rootPath !== undefined) {
    const trimmed = formatted.trim();
    if (!trimmed.startsWith("'") && !trimmed.startsWith("/") && !trimmed.includes("://") && !looksLikeDuckDbFunction(trimmed)) {
      formatted = `${rootPath.replace(/\/+$/, "")}/${trimmed.replace(/^\/+/, "")}`;
    }
  }

  const trimmed = formatted.trim();
  return trimmed.startsWith("'") || looksLikeDuckDbFunction(trimmed) ? trimmed : `'${trimmed.replaceAll("'", "''")}'`;
}

interface EmptyRelationAliasMarker {
  alias: string;
  identifier: string;
  adapterType: string;
}

interface EmptyRelationToken {
  emptySql: string;
  fullSql: string;
}

const SUPPORTED_EMPTY_REWRITE_ADAPTERS = new Set(["bigquery", "databricks", "duckdb", "redshift", "snowflake", "spark"]);

const SQL_RELATION_TERMINATORS = new Set([
  "AT",
  "BEFORE",
  "CHANGES",
  "CROSS",
  "EXCEPT",
  "FETCH",
  "FOR",
  "FULL",
  "GROUP",
  "HAVING",
  "INNER",
  "INTERSECT",
  "JOIN",
  "LEFT",
  "LIMIT",
  "MATCH_RECOGNIZE",
  "NATURAL",
  "OFFSET",
  "ON",
  "ORDER",
  "OUTER",
  "PIVOT",
  "QUALIFY",
  "RIGHT",
  "SAMPLE",
  "TABLESAMPLE",
  "UNION",
  "UNPIVOT",
  "ORDINALITY",
  "OPTIONS",
  "RETURNING",
  "USING",
  "WHERE",
  "WINDOW",
  "WITH",
]);

function skipSqlTrivia(sql: string, position: number): number {
  let index = position;
  while (index < sql.length) {
    if (/\s/.test(sql[index] ?? "")) {
      index += 1;
      continue;
    }
    if (sql.startsWith("--", index)) {
      const lineEnd = sql.indexOf("\n", index + 2);
      index = lineEnd < 0 ? sql.length : lineEnd + 1;
      continue;
    }
    if (sql.startsWith("/*", index)) {
      const commentEnd = sql.indexOf("*/", index + 2);
      index = commentEnd < 0 ? sql.length : commentEnd + 2;
      continue;
    }
    break;
  }
  return index;
}

function sqlIdentifierAt(sql: string, position: number): { value: string; end: number; quoted: boolean } | undefined {
  const opening = sql[position];
  if (opening === '"' || opening === "`" || opening === "[") {
    const closing = opening === "[" ? "]" : opening;
    let index = position + 1;
    let value = "";
    while (index < sql.length) {
      if (sql[index] === closing) {
        if (sql[index + 1] === closing) {
          value += closing;
          index += 2;
          continue;
        }
        return { value, end: index + 1, quoted: true };
      }
      value += sql[index] ?? "";
      index += 1;
    }
    return undefined;
  }
  const match = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(sql.slice(position));
  return match?.[0] ? { value: match[0], end: position + match[0].length, quoted: false } : undefined;
}

function hasExplicitSqlAlias(sql: string, position: number): boolean {
  const firstPosition = skipSqlTrivia(sql, position);
  const first = sqlIdentifierAt(sql, firstPosition);
  if (!first) return false;
  if (!first.quoted && first.value.toUpperCase() === "AS") {
    const aliasPosition = skipSqlTrivia(sql, first.end);
    const alias = sqlIdentifierAt(sql, aliasPosition);
    return alias !== undefined && (alias.quoted || !SQL_RELATION_TERMINATORS.has(alias.value.toUpperCase()));
  }
  return first.quoted || !SQL_RELATION_TERMINATORS.has(first.value.toUpperCase());
}

function finalizeEmptyRelationAliasMarkers(sql: string, markers: ReadonlyMap<string, EmptyRelationAliasMarker>, filePath: string): string {
  let result = sql;
  for (const [marker, details] of markers) {
    let searchFrom = 0;
    while (true) {
      const index = result.indexOf(marker, searchFrom);
      if (index < 0) break;
      if (!SUPPORTED_EMPTY_REWRITE_ADAPTERS.has(details.adapterType)) {
        throw new DbtError(`The empty SQL rewrite is not supported by the ${details.adapterType} adapter`, { code: "EMPTY_SQL_REWRITE_UNSUPPORTED", filePath });
      }
      const generatedAlias = /(\s+AS\s+)$/i.exec(result.slice(0, index));
      const aliasStart = generatedAlias ? index - generatedAlias[0].length : index;
      const nextTokenPosition = skipSqlTrivia(result, index + marker.length);
      const nextToken = sqlIdentifierAt(result, nextTokenPosition);
      const nextKeyword = nextToken && !nextToken.quoted ? nextToken.value.toUpperCase() : undefined;
      if (details.adapterType === "snowflake" && (nextKeyword === "AT" || nextKeyword === "BEFORE" || nextKeyword === "CHANGES")) {
        throw new DbtError("The empty SQL rewrite cannot replace a Snowflake relation followed by AT, BEFORE, or CHANGES", {
          code: "EMPTY_SQL_REWRITE_UNSUPPORTED",
          filePath,
        });
      }
      const explicitAlias = hasExplicitSqlAlias(result, index + marker.length);
      if (details.adapterType === "bigquery" && details.identifier.includes("*") && !explicitAlias) {
        throw new DbtError("The empty SQL rewrite requires an explicit alias for BigQuery wildcard tables", {
          code: "EMPTY_SQL_REWRITE_UNSUPPORTED",
          filePath,
        });
      }
      const replacement = explicitAlias ? "" : generatedAlias ? `${generatedAlias[0]}${details.alias}` : details.alias;
      result = result.slice(0, aliasStart) + replacement + result.slice(index + marker.length);
      searchFrom = aliasStart + replacement.length;
    }
  }
  return result;
}

function relationPartsFrom(value: unknown): RelationParts | undefined {
  if (value instanceof DbtRelation) return value.path;
  if (typeof value !== "object" || value === null) return undefined;
  const candidate = value as Record<string, unknown>;
  const identifier = candidate.identifier ?? candidate.name ?? candidate.table;
  if (typeof identifier !== "string") return undefined;
  const parts: RelationParts = { identifier };
  if (typeof candidate.database === "string" || candidate.database === null) parts.database = candidate.database;
  if (typeof candidate.schema === "string") parts.schema = candidate.schema;
  return parts;
}

function relationKey(parts: RelationParts): string {
  return relationCacheKey(parts);
}

function queryChangesRelationMetadata(sql: string): boolean {
  return /^\s*(?:CREATE|DROP|ALTER|RENAME|TRUNCATE)\b/i.test(sql);
}

function jinjaMapping<T>(values: Record<string, T>): Record<string, T> & {
  keys(): string[];
  values(): T[];
  items(): Array<[string, T]>;
} {
  const mapping = { ...values } as Record<string, T> & {
    keys(): string[];
    values(): T[];
    items(): Array<[string, T]>;
  };
  Object.defineProperties(mapping, {
    keys: { enumerable: false, value: () => Object.keys(values) },
    values: { enumerable: false, value: () => Object.values(values) },
    items: { enumerable: false, value: () => Object.entries(values) },
  });
  return mapping;
}

function mergeModelConfig(base: ModelConfig, extra: Record<string, unknown>): ModelConfig {
  const normalized = { ...extra };
  const hookValues = (value: unknown): unknown[] => (value === undefined || value === null ? [] : Array.isArray(value) ? value : [value]);
  for (const [canonical, aliases] of [
    ["preHook", ["preHook", "pre_hook", "pre-hook"]],
    ["postHook", ["postHook", "post_hook", "post-hook"]],
  ] as const) {
    const additions = aliases.flatMap((key) => hookValues(normalized[key]));
    for (const key of aliases) delete normalized[key];
    if (additions.length > 0) normalized[canonical] = [...hookValues(base[canonical]), ...additions];
  }
  delete normalized.__keywords;
  const hasGrantsOverride = Object.hasOwn(normalized, "grants");
  const grants = hasGrantsOverride ? mergeGrantsConfig(base.grants, normalized.grants) : base.grants;
  delete normalized.grants;
  if (normalized.incremental_strategy !== undefined) {
    normalized.incrementalStrategy = normalized.incremental_strategy;
    delete normalized.incremental_strategy;
  }
  if (normalized.unique_key !== undefined) {
    normalized.uniqueKey = normalized.unique_key;
    delete normalized.unique_key;
  }
  if (normalized.on_schema_change !== undefined) {
    normalized.onSchemaChange = normalized.on_schema_change;
    delete normalized.on_schema_change;
  }
  if (normalized.persist_docs !== undefined) {
    normalized.persistDocs = normalized.persist_docs;
    delete normalized.persist_docs;
  }
  if (normalized.full_refresh !== undefined) {
    normalized.fullRefresh = normalized.full_refresh;
    delete normalized.full_refresh;
  }
  if (normalized.event_time !== undefined) {
    normalized.eventTime = normalized.event_time;
    delete normalized.event_time;
  }
  if (normalized.static_analysis !== undefined) {
    normalized.staticAnalysis = normalized.static_analysis;
    delete normalized.static_analysis;
  }
  if (normalized.batch_size !== undefined) {
    normalized.batchSize = normalized.batch_size;
    delete normalized.batch_size;
  }
  if (normalized.concurrent_batches !== undefined) {
    normalized.concurrentBatches = normalized.concurrent_batches;
    delete normalized.concurrent_batches;
  }
  const hasPointerOverride = Object.hasOwn(normalized, "latest_version_pointer") || Object.hasOwn(normalized, "latestVersionPointer");
  const pointerOverride = Object.hasOwn(normalized, "latest_version_pointer") ? normalized.latest_version_pointer : normalized.latestVersionPointer;
  if (hasPointerOverride) {
    delete normalized.latest_version_pointer;
    const basePointer = base.latestVersionPointer;
    normalized.latestVersionPointer =
      typeof pointerOverride === "object" &&
      pointerOverride !== null &&
      !Array.isArray(pointerOverride) &&
      typeof basePointer === "object" &&
      basePointer !== null &&
      !Array.isArray(basePointer)
        ? { ...basePointer, ...(pointerOverride as Record<string, unknown>) }
        : pointerOverride;
  }
  if (typeof normalized.eventTime === "string") normalized.eventTime = normalized.eventTime.trim();
  return { ...base, ...normalized, ...(grants === undefined ? {} : { grants }) };
}

function mergeDataTestConfig(base: ModelConfig, macroConfig: ModelConfig, overrides: ModelConfig): ModelConfig {
  const merged = mergeModelConfig(macroConfig, overrides);
  const tags = [...new Set([...(base.tags ?? []), ...(macroConfig.tags ?? []), ...(overrides.tags ?? [])])];
  if (tags.length > 0) merged.tags = tags;
  const meta = { ...(base.meta ?? {}), ...(macroConfig.meta ?? {}), ...(overrides.meta ?? {}) };
  if (Object.keys(meta).length > 0) merged.meta = meta;
  return merged;
}

interface QueryResultColumn {
  name: string;
  index: number;
  data_type: string;
  values(): unknown[];
  values_without_nulls(): unknown[];
}

type QueryResultTableData = QueryResult & { rowNames?: Array<string | null> };

const queryResultTableData = new WeakMap<object, QueryResultTableData>();

function queryResultMethodArguments(args: unknown[]): { positional: unknown[]; keywords: Record<string, unknown> } {
  const parsed = filterCallArguments(args);
  const keywords = { ...parsed.keywords };
  delete keywords.__keywords;
  return { positional: parsed.positional, keywords };
}

function queryResultMethodArgument(
  args: { positional: unknown[]; keywords: Record<string, unknown> },
  index: number,
  name: string,
  fallback?: unknown,
): unknown {
  if (Object.hasOwn(args.keywords, name)) return args.keywords[name];
  return args.positional[index] ?? fallback;
}

function queryResultColumnNames(value: unknown, method: string): string[] {
  const names =
    typeof value === "string"
      ? [value]
      : Array.isArray(value)
        ? value
        : value instanceof Set
          ? [...value]
          : value instanceof Map
            ? [...value.keys()]
            : undefined;
  if (!names || names.some((name) => typeof name !== "string")) {
    throw new DbtError(`${method} requires a column name or a list of column names`, { code: "INVALID_QUERY_RESULT_COLUMNS" });
  }
  return names as string[];
}

function queryResultColumnIndex(value: unknown, columns: string[], method: string): number {
  let index: number;
  if (typeof value === "string") index = columns.indexOf(value);
  else if (typeof value === "number" && Number.isSafeInteger(value)) {
    index = value < 0 ? columns.length + value : value;
    if (index >= 0 && index < columns.length) return index;
  } else {
    throw new DbtError(`${method} column references must be names or integer indexes`, { code: "INVALID_QUERY_RESULT_COLUMNS" });
  }
  if (index < 0 || index >= columns.length) {
    throw new DbtError(`${method} references unknown column ${JSON.stringify(value)}`, { code: "INVALID_QUERY_RESULT_COLUMNS" });
  }
  return index;
}

function queryResultColumnIndexes(value: unknown, columns: string[], method: string): number[] {
  const values = Array.isArray(value) ? value : value instanceof Set ? [...value] : value instanceof Map ? [...value.keys()] : [value];
  return values.map((entry) => queryResultColumnIndex(entry, columns, method));
}

function queryResultString(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  return value instanceof Date ? value.toISOString() : String(value);
}

interface QueryResultSlugOptions {
  separator: string;
  lowercase: boolean;
  allowUnicode: boolean;
  entities: boolean;
  decimal: boolean;
  hexadecimal: boolean;
  maxLength: number;
  wordBoundary: boolean;
  saveOrder: boolean;
  stopwords: string[];
  replacements: Array<[string, string]>;
  regexPattern?: string | RegExp;
}

function queryResultSlugOptions(keywords: Record<string, unknown>): QueryResultSlugOptions {
  const options: QueryResultSlugOptions = {
    separator: "_",
    lowercase: true,
    allowUnicode: false,
    entities: true,
    decimal: true,
    hexadecimal: true,
    maxLength: 0,
    wordBoundary: false,
    saveOrder: false,
    stopwords: [],
    replacements: [],
  };
  const invalid = (name: string, expected: string): never => {
    throw new DbtError(`Table.rename ${name} must be ${expected}`, { code: "INVALID_QUERY_RESULT_RENAME" });
  };
  const requireString = (name: string, value: unknown): string => (typeof value === "string" ? value : invalid(name, "a string"));
  const requireBoolean = (name: string, value: unknown): boolean => (typeof value === "boolean" ? value : invalid(name, "a boolean"));
  for (const [name, value] of Object.entries(keywords)) {
    switch (name) {
      case "separator":
        options.separator = requireString(name, value);
        break;
      case "lowercase":
        options.lowercase = requireBoolean(name, value);
        break;
      case "allow_unicode":
        options.allowUnicode = requireBoolean(name, value);
        break;
      case "entities":
        options.entities = requireBoolean(name, value);
        break;
      case "decimal":
        options.decimal = requireBoolean(name, value);
        break;
      case "hexadecimal":
        options.hexadecimal = requireBoolean(name, value);
        break;
      case "max_length":
        options.maxLength = typeof value === "number" && Number.isSafeInteger(value) ? value : invalid(name, "an integer");
        break;
      case "word_boundary":
        options.wordBoundary = requireBoolean(name, value);
        break;
      case "save_order":
        options.saveOrder = requireBoolean(name, value);
        break;
      case "stopwords": {
        const stopwords = typeof value === "string" ? [...value] : value;
        if (!Array.isArray(stopwords) || stopwords.some((word) => typeof word !== "string")) invalid(name, "a string or a list of strings");
        options.stopwords = stopwords as string[];
        break;
      }
      case "replacements":
        if (!Array.isArray(value) || value.some((entry) => !Array.isArray(entry) || entry.length !== 2 || entry.some((part) => typeof part !== "string"))) {
          invalid(name, "a list of two-string lists");
        }
        options.replacements = value as Array<[string, string]>;
        break;
      case "regex_pattern":
        options.regexPattern = typeof value === "string" || value instanceof RegExp ? value : invalid(name, "a regular expression string");
        break;
      default:
        throw new DbtError(`Table.rename does not accept slug option ${JSON.stringify(name)}`, { code: "INVALID_QUERY_RESULT_RENAME" });
    }
  }
  return options;
}

function queryResultDecodeSlugEntities(value: string, options: QueryResultSlugOptions): string {
  if (options.entities && options.decimal && options.hexadecimal) return decodeHTML(value);
  const preserved: string[] = [];
  const tokenPrefix = `\uE000dbt-slug-${randomUUID()}-`;
  const preserve = (pattern: RegExp): void => {
    value = value.replace(pattern, (match) => {
      const token = `${tokenPrefix}${preserved.length}\uE001`;
      preserved.push(match);
      return token;
    });
  };
  if (!options.entities) preserve(/&[A-Za-z][A-Za-z\d]+;/g);
  if (!options.decimal) preserve(/&#\d+;/g);
  if (!options.hexadecimal) preserve(/&#[xX][\da-fA-F]+;/g);
  const decoded = decodeHTML(value);
  const escapedPrefix = escapeRegExp(tokenPrefix);
  return decoded.replace(new RegExp(`${escapedPrefix}(\\d+)\\uE001`, "g"), (_match, index: string) => preserved[Number(index)] ?? "");
}

function queryResultSlugLength(value: string): number {
  return Array.from(value).length;
}

function queryResultTruncateSlug(value: string, options: QueryResultSlugOptions): string {
  if (options.maxLength <= 0) return value.replaceAll("-", options.separator);
  const tokens = value.split("-");
  const outputLength = queryResultSlugLength(value) + (tokens.length - 1) * (queryResultSlugLength(options.separator) - 1);
  if (outputLength <= options.maxLength) return value.replaceAll("-", options.separator);

  if (options.wordBoundary) {
    const words: string[] = [];
    let length = 0;
    for (const word of tokens) {
      if (!word) continue;
      const nextLength = length + (words.length > 0 ? queryResultSlugLength(options.separator) : 0) + queryResultSlugLength(word);
      if (nextLength <= options.maxLength) {
        words.push(word);
        length = nextLength;
      } else if (options.saveOrder) {
        break;
      }
    }
    if (words.length > 0) return words.join(options.separator);
  }

  const parts: string[] = [];
  let length = 0;
  let previousIndex = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const word = tokens[index]!;
    if (!word) continue;
    const delimiter = options.separator.repeat(index - previousIndex);
    const remaining = options.maxLength - length - queryResultSlugLength(delimiter);
    if (remaining <= 0) break;
    const characters = Array.from(word);
    const part = characters.slice(0, remaining).join("");
    parts.push(delimiter + part);
    length += queryResultSlugLength(delimiter) + Math.min(characters.length, remaining);
    previousIndex = index;
    if (characters.length > remaining) break;
  }
  return parts.join("");
}

function queryResultSlug(value: string, options: QueryResultSlugOptions): string {
  let prepared = value;
  for (const [oldValue, newValue] of options.replacements) prepared = prepared.split(oldValue).join(newValue);
  prepared = queryResultDecodeSlugEntities(prepared, options);
  if (options.allowUnicode) prepared = prepared.normalize("NFKC");
  if (options.regexPattern !== undefined && options.regexPattern !== "") {
    try {
      const pattern =
        typeof options.regexPattern === "string"
          ? new RegExp(options.regexPattern, "gu")
          : new RegExp(options.regexPattern.source, `${options.regexPattern.flags.replaceAll("g", "")}g`);
      prepared = prepared.replace(pattern, "-");
    } catch (error) {
      throw new DbtError("Table.rename regex_pattern is invalid", { code: "INVALID_QUERY_RESULT_RENAME", cause: error });
    }
  }
  let slug = slugifyText(prepared, {
    separator: "-",
    lowercase: options.lowercase,
    decamelize: false,
    transliterate: !options.allowUnicode,
    customReplacements: [
      ["&", " "],
      ["🦄", " "],
      ["♥", " "],
    ],
  });
  for (const [oldValue, newValue] of options.replacements) slug = slug.split(oldValue).join(newValue);
  if (options.stopwords.length > 0) {
    const stopwords = new Set(options.stopwords.map((word) => (options.lowercase ? word.toLowerCase() : word)));
    slug = slug
      .split("-")
      .filter((word) => !stopwords.has(word))
      .join("-");
  }
  return queryResultTruncateSlug(slug, options);
}

function queryResultSlugNames(values: string[], options: QueryResultSlugOptions, ensureUnique: boolean): string[] {
  const slugs = values.map((value) => queryResultSlug(value, options));
  if (!ensureUnique) return slugs;
  const unique: string[] = [];
  for (const slug of slugs) {
    let candidate = slug;
    let duplicate = 0;
    while (unique.includes(candidate)) {
      duplicate += 1;
      candidate = `${slug}${options.separator}${duplicate + 1}`;
    }
    unique.push(candidate);
  }
  return unique;
}

function queryResultWithRows(
  result: QueryResultTableData,
  rowIndexes: number[],
  columnIndexes: number[] = result.columns.map((_name, index) => index),
  columns = columnIndexes.map((index) => result.columns[index]!),
): Record<string, unknown> {
  const columnTypes = result.columnTypes === undefined ? undefined : columnIndexes.map((index) => result.columnTypes?.[index] ?? "unknown");
  return queryResultTable({
    columns,
    ...(columnTypes === undefined ? {} : { columnTypes }),
    rows: rowIndexes.map((rowIndex) => columnIndexes.map((columnIndex) => result.rows[rowIndex]?.[columnIndex])),
    rowCount: rowIndexes.length,
    ...(result.rowNames === undefined ? {} : { rowNames: rowIndexes.map((rowIndex) => result.rowNames?.[rowIndex] ?? null) }),
  });
}

function queryResultDisplayValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  return value instanceof Date ? value.toISOString() : String(value);
}

function formatQueryResultTable(result: QueryResult, maxRows: number, maxColumns: number, maxColumnWidth: number): string {
  const truncate = (value: string): string => (value.length > maxColumnWidth ? `${value.slice(0, Math.max(0, maxColumnWidth - 3))}...` : value);
  const visibleColumns = Math.min(maxColumns, result.columns.length);
  const columnsTruncated = maxColumns < result.columns.length;
  const headers = result.columns.slice(0, visibleColumns).map(truncate);
  if (columnsTruncated) headers.push("...");
  const widths = headers.map((header) => header.length);
  const rowCount = Math.min(maxRows, result.rows.length);
  const rows = result.rows.slice(0, rowCount).map((row) => {
    const values = Array.from({ length: visibleColumns }, (_value, index) => truncate(queryResultDisplayValue(row[index])));
    if (columnsTruncated) values.push("...");
    values.forEach((value, index) => {
      widths[index] = Math.max(widths[index] ?? 0, value.length);
    });
    return values;
  });
  const writeRow = (values: string[], header: boolean): string =>
    `|${values
      .map((value, index) => {
        const width = widths[index] ?? 0;
        const numeric = value !== "" && value !== "..." && !Number.isNaN(Number(value));
        const padded = value.padStart(width, " ").padEnd(width, " ");
        return ` ${header || numeric ? padded : value.padEnd(width, " ")} `;
      })
      .join("|")}|`;
  const divider = `|${widths.map((width) => ` ${"-".repeat(width)} `).join("|")}|`;
  const lines = [writeRow(headers, true), divider, ...rows.map((row) => writeRow(row, false))];
  if (maxRows < result.rows.length)
    lines.push(
      writeRow(
        Array.from({ length: headers.length }, () => "..."),
        false,
      ),
    );
  return lines.join("\n");
}

function queryResultTable(result: QueryResultTableData): Record<string, unknown> {
  const columns: QueryResultColumn[] = result.columns.map((name, index) => ({
    name,
    index,
    data_type: result.columnTypes?.[index] ?? "unknown",
    values: () => result.rows.map((row) => row[index]),
    values_without_nulls: () => result.rows.map((row) => row[index]).filter((value) => value !== null && value !== undefined),
  }));
  const columnByName = new Map(columns.map((column) => [column.name, column]));
  type QueryResultColumnSet = QueryResultColumn[] & { items(): Array<[string, QueryResultColumn]> };
  Object.defineProperty(columns, "items", {
    value: () => columns.map((column) => [column.name, column] as [string, QueryResultColumn]),
    enumerable: false,
  });
  const emptyColumn: QueryResultColumn = {
    name: "",
    index: 0,
    data_type: "unknown",
    values: () => [],
    values_without_nulls: () => [],
  };
  const columnSet = new Proxy(columns as QueryResultColumnSet, {
    get(target, property, receiver) {
      if (typeof property === "string" && !Reflect.has(target, property)) return columnByName.get(property) ?? emptyColumn;
      return Reflect.get(target, property, receiver);
    },
  });
  const columnIndex = (value: unknown): number | undefined => {
    if (typeof value !== "number" || !Number.isSafeInteger(value)) return undefined;
    const index = value < 0 ? columns.length + value : value;
    return index >= 0 && index < columns.length ? index : undefined;
  };
  const rows = result.rows.map((values) => {
    const row = [...values] as unknown[] & Record<string, unknown>;
    for (const column of columns) {
      Object.defineProperty(row, column.name, { configurable: true, enumerable: false, value: values[column.index] });
    }
    return row;
  });
  const table: Record<string, unknown> = {
    columns: columnSet,
    column_names: [...result.columns],
    column_types: () => columns.map((column) => column.data_type),
    row_names: result.rowNames,
    rows,
    length: rows.length,
    num_columns: () => columns.length,
    num_rows: () => rows.length,
    select: (...args: unknown[]) => {
      const parsed = queryResultMethodArguments(args);
      if (parsed.positional.length > 1) throw new DbtError("Table.select accepts one column selection", { code: "INVALID_QUERY_RESULT_SELECT" });
      const requestedColumns = queryResultMethodArgument(parsed, 0, "key");
      const names = queryResultColumnNames(requestedColumns, "Table.select");
      const indexes = names.flatMap((name) => {
        const index = result.columns.indexOf(name);
        return index < 0 ? [] : [index];
      });
      return queryResultWithRows(
        result,
        result.rows.map((_row, index) => index),
        indexes,
      );
    },
    limit: (...args: unknown[]) => {
      const parsed = queryResultMethodArguments(args);
      if (parsed.positional.length > 1) throw new DbtError("Table.limit accepts one row count", { code: "INVALID_QUERY_RESULT_LIMIT" });
      const count = queryResultMethodArgument(parsed, 0, "n");
      if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
        throw new DbtError("Table.limit requires a non-negative integer", { code: "INVALID_QUERY_RESULT_LIMIT" });
      }
      return queryResultWithRows(
        result,
        result.rows.slice(0, count).map((_row, index) => index),
      );
    },
    distinct: (...args: unknown[]) => {
      const parsed = queryResultMethodArguments(args);
      if (parsed.positional.length > 1) throw new DbtError("Table.distinct accepts only the optional key argument", { code: "INVALID_QUERY_RESULT_DISTINCT" });
      const unexpectedOption = Object.keys(parsed.keywords).find((name) => name !== "key");
      if (unexpectedOption) throw new DbtError(`Table.distinct does not accept ${JSON.stringify(unexpectedOption)}`, { code: "INVALID_QUERY_RESULT_DISTINCT" });
      const key = queryResultMethodArgument(parsed, 0, "key");
      const indexes =
        key === undefined || key === null
          ? result.columns.map((_name, index) => index)
          : queryResultColumnNames(key, "Table.distinct").map((name) => queryResultColumnIndex(name, result.columns, "Table.distinct"));
      const uniqueRows: number[] = [];
      for (let rowIndex = 0; rowIndex < result.rows.length; rowIndex += 1) {
        const row = result.rows[rowIndex] ?? [];
        const duplicate = uniqueRows.some((candidateIndex) => {
          const candidate = result.rows[candidateIndex] ?? [];
          return indexes.every((columnIndex) => jinjaEqual(candidate[columnIndex], row[columnIndex]));
        });
        if (!duplicate) uniqueRows.push(rowIndex);
      }
      return queryResultWithRows(result, uniqueRows);
    },
    rename: (...args: unknown[]) => {
      const parsed = queryResultMethodArguments(args);
      const argumentNames = ["column_names", "row_names", "slug_columns", "slug_rows"];
      if (parsed.positional.length > argumentNames.length) {
        throw new DbtError("Table.rename accepts at most four positional arguments", { code: "INVALID_QUERY_RESULT_RENAME" });
      }
      for (let index = 0; index < parsed.positional.length; index += 1) {
        const name = argumentNames[index]!;
        if (Object.hasOwn(parsed.keywords, name)) {
          throw new DbtError(`Table.rename received ${JSON.stringify(name)} more than once`, { code: "INVALID_QUERY_RESULT_RENAME" });
        }
      }
      const argument = (name: string, index: number): unknown => (Object.hasOwn(parsed.keywords, name) ? parsed.keywords[name] : parsed.positional[index]);
      const columnNames = argument("column_names", 0);
      const rowNames = argument("row_names", 1);
      const slugColumns = argument("slug_columns", 2) ?? false;
      const slugRows = argument("slug_rows", 3) ?? false;
      if (typeof slugColumns !== "boolean" || typeof slugRows !== "boolean") {
        throw new DbtError("Table.rename slug_columns and slug_rows must be booleans", { code: "INVALID_QUERY_RESULT_RENAME" });
      }
      const slugKeywords = Object.fromEntries(Object.entries(parsed.keywords).filter(([name]) => !argumentNames.includes(name)));
      const slugOptions = slugColumns || slugRows ? queryResultSlugOptions(slugKeywords) : undefined;
      let renamedColumns = [...result.columns];
      if (columnNames !== undefined && columnNames !== null) {
        if (columnNames instanceof Map || plainMapping(columnNames)) {
          const entries = columnNames instanceof Map ? [...columnNames.entries()] : Object.entries(columnNames);
          for (const [oldName, newName] of entries) {
            const index = result.columns.indexOf(String(oldName));
            if (index >= 0) renamedColumns[index] = queryResultString(newName);
          }
        } else {
          const names = queryResultColumnNames(columnNames, "Table.rename");
          renamedColumns = renamedColumns.map((name, index) => names[index] ?? name);
        }
      }
      if (slugColumns && slugOptions) {
        const namesUnchanged = renamedColumns.length === result.columns.length && renamedColumns.every((name, index) => name === result.columns[index]);
        renamedColumns = queryResultSlugNames(renamedColumns, slugOptions, !namesUnchanged);
      }
      let renamedRows = result.rowNames === undefined ? undefined : [...result.rowNames];
      if (rowNames !== undefined && rowNames !== null) {
        if (rowNames instanceof Map || plainMapping(rowNames)) {
          const entries = rowNames instanceof Map ? rowNames : new Map(Object.entries(rowNames));
          renamedRows =
            result.rowNames === undefined
              ? undefined
              : result.rows.map((_row, index) => {
                  const oldName = result.rowNames?.[index] ?? null;
                  const renamed = oldName === null ? undefined : entries.get(oldName);
                  return typeof renamed === "string" ? renamed : oldName;
                });
        } else {
          const names = queryResultColumnNames(rowNames, "Table.rename");
          renamedRows = result.rows.map((_row, index) => names[index] ?? result.rowNames?.[index] ?? null);
        }
      }
      if (slugRows && slugOptions && renamedRows !== undefined) {
        if (renamedRows.some((name) => name === null)) {
          throw new DbtError("Table.rename cannot slug unnamed rows", { code: "INVALID_QUERY_RESULT_RENAME" });
        }
        renamedRows = queryResultSlugNames(renamedRows as string[], slugOptions, true);
      }
      return queryResultTable({ ...result, columns: renamedColumns, ...(renamedRows === undefined ? {} : { rowNames: renamedRows }) });
    },
    group_by: (...args: unknown[]) => {
      const parsed = queryResultMethodArguments(args);
      const unexpectedOption = Object.keys(parsed.keywords).find((name) => !["key", "key_name", "key_type"].includes(name));
      if (unexpectedOption) throw new DbtError(`Table.group_by does not accept ${JSON.stringify(unexpectedOption)}`, { code: "INVALID_QUERY_RESULT_GROUP" });
      if (parsed.positional.length > 1) throw new DbtError("Table.group_by accepts one column name", { code: "INVALID_QUERY_RESULT_GROUP" });
      const key = queryResultMethodArgument(parsed, 0, "key");
      if (typeof key !== "string") throw new DbtError("Table.group_by key must be a column name", { code: "INVALID_QUERY_RESULT_GROUP" });
      const keyIndex = queryResultColumnIndex(key, result.columns, "Table.group_by");
      const configuredKeyName = queryResultMethodArgument(parsed, 1, "key_name");
      if (configuredKeyName !== undefined && configuredKeyName !== null && typeof configuredKeyName !== "string") {
        throw new DbtError("Table.group_by key_name must be a string", { code: "INVALID_QUERY_RESULT_GROUP" });
      }
      const keyName = typeof configuredKeyName === "string" ? configuredKeyName : "group";
      const configuredKeyType = queryResultMethodArgument(parsed, 2, "key_type");
      const groups: Array<{ name: string; key: unknown; rows: number[] }> = [];
      for (let rowIndex = 0; rowIndex < result.rows.length; rowIndex += 1) {
        const value = result.rows[rowIndex]?.[keyIndex];
        const name = queryResultString(value);
        let group = groups.find((candidate) => candidate.name === name);
        if (!group) {
          group = { name, key: value, rows: [] };
          groups.push(group);
        }
        group.rows.push(rowIndex);
      }
      const grouped: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      const groupTables = groups.map((group) => queryResultWithRows(result, group.rows));
      groups.forEach((group, index) => {
        Object.defineProperty(grouped, group.name, { configurable: true, enumerable: true, value: groupTables[index] });
      });
      Object.defineProperties(grouped, {
        key_name: { value: keyName },
        key_type: { value: configuredKeyType ?? result.columnTypes?.[keyIndex] ?? "text" },
        column_names: { value: [...result.columns] },
        column_types: { value: result.columnTypes === undefined ? undefined : [...result.columnTypes] },
        length: { value: groups.length },
        is_empty: { value: () => groups.length === 0 },
        keys: { value: () => groups.map((group) => group.key) },
        values: { value: () => [...groupTables] },
        items: { value: () => groups.map((group, index) => [group.key, groupTables[index]]) },
      });
      return grouped;
    },
    join: (...args: unknown[]) => {
      const parsed = queryResultMethodArguments(args);
      if (parsed.positional.length > 1) throw new DbtError("Table.join accepts a right table and join options", { code: "INVALID_QUERY_RESULT_JOIN" });
      const rightTable = queryResultMethodArgument(parsed, 0, "right_table");
      if (typeof rightTable !== "object" || rightTable === null) {
        throw new DbtError("Table.join right_table must be a query result table", { code: "INVALID_QUERY_RESULT_JOIN" });
      }
      const rightResult = queryResultTableData.get(rightTable);
      if (!rightResult) throw new DbtError("Table.join right_table must be a query result table", { code: "INVALID_QUERY_RESULT_JOIN" });
      const leftKey = queryResultMethodArgument(parsed, 1, "left_key");
      const rightKey = queryResultMethodArgument(parsed, 2, "right_key", leftKey);
      const inner = queryResultMethodArgument(parsed, 3, "inner", false);
      const fullOuter = queryResultMethodArgument(parsed, 4, "full_outer", false);
      const requireMatch = queryResultMethodArgument(parsed, 5, "require_match", false);
      const requestedRightColumns = queryResultMethodArgument(parsed, 6, "columns");
      if (typeof inner !== "boolean" || typeof fullOuter !== "boolean" || typeof requireMatch !== "boolean") {
        throw new DbtError("Table.join inner, full_outer, and require_match must be booleans", { code: "INVALID_QUERY_RESULT_JOIN" });
      }
      if (inner && fullOuter) throw new DbtError('A join can not be both "inner" and "full_outer".', { code: "INVALID_QUERY_RESULT_JOIN" });
      const knownOptions = new Set(["right_table", "left_key", "right_key", "inner", "full_outer", "require_match", "columns"]);
      const unexpectedOption = Object.keys(parsed.keywords).find((name) => !knownOptions.has(name));
      if (unexpectedOption) throw new DbtError(`Table.join does not accept ${JSON.stringify(unexpectedOption)}`, { code: "INVALID_QUERY_RESULT_JOIN" });
      const leftIndexes = leftKey === undefined || leftKey === null ? undefined : queryResultColumnIndexes(leftKey, result.columns, "Table.join");
      const rightIndexes = leftIndexes === undefined ? undefined : queryResultColumnIndexes(rightKey ?? leftKey, rightResult.columns, "Table.join");
      if (leftIndexes && rightIndexes && leftIndexes.length !== rightIndexes.length) {
        throw new DbtError("Table.join left_key and right_key must contain the same number of columns", { code: "INVALID_QUERY_RESULT_JOIN" });
      }
      let rightColumnIndexes = rightResult.columns.map((_name, index) => index);
      if (!fullOuter && requestedRightColumns !== undefined && requestedRightColumns !== null) {
        rightColumnIndexes = queryResultColumnNames(requestedRightColumns, "Table.join columns").map((name) =>
          queryResultColumnIndex(name, rightResult.columns, "Table.join columns"),
        );
      } else if (!fullOuter && rightKey !== undefined && rightKey !== null) {
        const keyNames = (Array.isArray(rightKey) ? rightKey : [rightKey]).filter((value): value is string => typeof value === "string");
        rightColumnIndexes = rightColumnIndexes.filter((index) => !keyNames.includes(rightResult.columns[index]!));
      }
      const outputColumns = [...result.columns];
      rightColumnIndexes.forEach((index) => {
        const name = rightResult.columns[index]!;
        let candidate = name;
        while (outputColumns.includes(candidate)) candidate += "2";
        outputColumns.push(candidate);
      });
      const outputRows: unknown[][] = [];
      const matchedRightRows = new Set<number>();
      const combine = (leftRow: unknown[] | undefined, rightRow: unknown[] | undefined): unknown[] => [
        ...result.columns.map((_name, index) => leftRow?.[index] ?? null),
        ...rightColumnIndexes.map((index) => rightRow?.[index] ?? null),
      ];
      if (leftIndexes === undefined || rightIndexes === undefined) {
        if (requireMatch && result.rows.length !== rightResult.rows.length) {
          throw new DbtError("Table.join could not match every row", { code: "QUERY_RESULT_JOIN_MATCH_REQUIRED" });
        }
        const count = inner
          ? Math.min(result.rows.length, rightResult.rows.length)
          : fullOuter
            ? Math.max(result.rows.length, rightResult.rows.length)
            : result.rows.length;
        for (let index = 0; index < count; index += 1) {
          outputRows.push(combine(result.rows[index], rightResult.rows[index]));
          if (rightResult.rows[index]) matchedRightRows.add(index);
        }
      } else {
        for (const leftRow of result.rows) {
          const matches: number[] = [];
          for (let rightRowIndex = 0; rightRowIndex < rightResult.rows.length; rightRowIndex += 1) {
            const rightRow = rightResult.rows[rightRowIndex] ?? [];
            if (leftIndexes.every((leftIndex, keyIndex) => jinjaEqual(leftRow[leftIndex], rightRow[rightIndexes[keyIndex]!]))) {
              matches.push(rightRowIndex);
            }
          }
          if (matches.length === 0) {
            if (requireMatch) throw new DbtError("Table.join could not match every left row", { code: "QUERY_RESULT_JOIN_MATCH_REQUIRED" });
            if (!inner) outputRows.push(combine(leftRow, undefined));
          } else {
            for (const rightRowIndex of matches) {
              matchedRightRows.add(rightRowIndex);
              outputRows.push(combine(leftRow, rightResult.rows[rightRowIndex]));
            }
          }
        }
        if (fullOuter) {
          for (let rightRowIndex = 0; rightRowIndex < rightResult.rows.length; rightRowIndex += 1) {
            if (!matchedRightRows.has(rightRowIndex)) outputRows.push(combine(undefined, rightResult.rows[rightRowIndex]));
          }
        }
      }
      const outputTypes = [
        ...(result.columnTypes ?? result.columns.map(() => "unknown")),
        ...rightColumnIndexes.map((index) => rightResult.columnTypes?.[index] ?? "unknown"),
      ];
      return queryResultTable({ columns: outputColumns, columnTypes: outputTypes, rows: outputRows, rowCount: outputRows.length });
    },
    get_column: (name: string) => columnByName.get(name),
    index_of_value_in_column: (needle: unknown, index: unknown) => {
      const resolvedIndex = columnIndex(index);
      if (resolvedIndex === undefined) return null;
      const rowIndex = result.rows.findIndex((row) => jinjaEqual(row[resolvedIndex], needle));
      return rowIndex < 0 ? null : rowIndex;
    },
    count_occurrences_of_value_in_column: (needle: unknown, index: unknown) => {
      const resolvedIndex = columnIndex(index);
      if (resolvedIndex === undefined) return 0;
      return result.rows.reduce((count, row) => count + (jinjaEqual(row[resolvedIndex], needle) ? 1 : 0), 0);
    },
    print_table: (...args: unknown[]) => {
      const parsed = queryResultMethodArguments(args);
      if (parsed.positional.length > 6)
        throw new DbtError("Table.print_table accepts at most six positional arguments", { code: "INVALID_QUERY_RESULT_PRINT" });
      const supportedOptions = new Set(["max_rows", "max_columns", "output", "max_column_width", "locale", "max_precision"]);
      const unexpectedOption = Object.keys(parsed.keywords).find((name) => !supportedOptions.has(name));
      if (unexpectedOption) throw new DbtError(`Table.print_table does not accept ${JSON.stringify(unexpectedOption)}`, { code: "INVALID_QUERY_RESULT_PRINT" });
      const maxRowsValue = queryResultMethodArgument(parsed, 0, "max_rows", 20);
      const maxColumnsValue = queryResultMethodArgument(parsed, 1, "max_columns", 6);
      const legacyWidthPosition =
        parsed.positional.length === 3 && typeof parsed.positional[2] === "number" && !Object.hasOwn(parsed.keywords, "max_column_width");
      const maxColumnWidthValue = Object.hasOwn(parsed.keywords, "max_column_width")
        ? parsed.keywords.max_column_width
        : legacyWidthPosition
          ? parsed.positional[2]
          : parsed.positional[3];
      const limit = (value: unknown, fallback: number, name: string): number => {
        if (value === undefined || value === null) return fallback;
        if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
          throw new DbtError(`Table.print_table ${name} must be a non-negative integer`, { code: "INVALID_QUERY_RESULT_PRINT" });
        }
        return value;
      };
      const maxRows = limit(maxRowsValue, 20, "max_rows");
      const maxColumns = limit(maxColumnsValue, 6, "max_columns");
      const width = Math.max(3, limit(maxColumnWidthValue, 20, "max_column_width"));
      writeCliOutput(formatQueryResultTable(result, maxRows, maxColumns, width));
      return "";
    },
  };
  queryResultTableData.set(table, result);
  return table;
}

class MacroReturnSignal extends Error {
  constructor(readonly value: unknown) {
    super("Macro returned a native value");
  }
}

interface JinjaAstNode {
  typename: string;
  value?: unknown;
  name?: unknown;
  body?: unknown;
  children?: unknown;
  iterFields?: (visit: (value: unknown) => void) => void;
}

type JinjaMacroAstNode = JinjaAstNode & { typename: "Macro" | "Caller" };

function isJinjaAstNode(value: unknown): value is JinjaAstNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as JinjaAstNode).typename === "string" &&
    typeof (value as JinjaAstNode).iterFields === "function"
  );
}

function isJinjaMacroNode(value: unknown): value is JinjaMacroAstNode {
  return isJinjaAstNode(value) && (value.typename === "Macro" || value.typename === "Caller");
}

function isJinjaReturnCall(value: unknown): boolean {
  if (!isJinjaAstNode(value) || value.typename !== "FunCall" || !isJinjaAstNode(value.name)) return false;
  return value.name.typename === "Symbol" && value.name.value === "return";
}

function warnForNestedJinjaReturns(template: string, extensions: nunjucks.Extension[]): void {
  if (!/\breturn\s*\(/.test(template)) return;
  const root = nunjucks.parser.parse(template, extensions);
  const warning =
    "return is not at the top level of the block. Its value is final and cannot be modified by surrounding expressions. Example: return(0) + 1. The + 1 is ignored and the macro returns 0.";
  let emitted = false;
  const emitWarning = (): void => {
    if (emitted) return;
    emitted = true;
    emitDbtWarningOnce("JinjaTopLevelReturn", warning, `[warning] [JinjaTopLevelReturn (dbt1508)]: ${warning}`);
  };

  const visitMacro = (macro: JinjaAstNode): void => {
    if (!isJinjaAstNode(macro.body) || !Array.isArray(macro.body.children)) return;
    for (const statement of macro.body.children) {
      if (
        isJinjaAstNode(statement) &&
        statement.typename === "Output" &&
        Array.isArray(statement.children) &&
        statement.children.length === 1 &&
        isJinjaReturnCall(statement.children[0])
      )
        continue;
      visit(statement);
    }
  };

  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const child of value) visit(child);
      return;
    }
    if (!isJinjaAstNode(value)) return;
    if (isJinjaMacroNode(value)) {
      visitMacro(value);
      return;
    }
    if (isJinjaReturnCall(value)) {
      emitWarning();
      return;
    }
    value.iterFields?.(visit);
  };

  visit(root);
}

let macroCallDepth = 0;

function renderWithNativeMacroReturns<T>(render: () => T, capture?: (value: unknown) => void): T {
  const nunjucksModule = nunjucks as unknown as { default?: typeof nunjucks };
  const runtime = (nunjucksModule.default ?? nunjucks).runtime as unknown as {
    makeMacro: (...definition: unknown[]) => (...args: unknown[]) => unknown;
  };
  const originalMakeMacro = runtime.makeMacro;
  runtime.makeMacro = (...definition: unknown[]) => {
    const macro = originalMakeMacro(...definition);
    return function (this: unknown, ...args: unknown[]): unknown {
      macroCallDepth += 1;
      try {
        return macro.apply(this, args);
      } catch (error) {
        if (error instanceof MacroReturnSignal) {
          if (capture && macroCallDepth === 1) {
            capture(error.value);
            return "";
          }
          return error.value;
        }
        throw error;
      } finally {
        macroCallDepth -= 1;
      }
    };
  };
  try {
    return render();
  } finally {
    runtime.makeMacro = originalMakeMacro;
  }
}

function dbtNativeYamlValue(value: unknown): unknown {
  if (value instanceof NativeYamlTextValue) return value.toString();
  const stringValue = typeof value === "string" ? value : value instanceof nunjucks.runtime.SafeString ? value.toString() : undefined;
  if (stringValue === undefined) return value;
  const parsed = parsePythonLiteral(stringValue);
  return parsed.parsed ? parsed.value : stringValue;
}

class NativeYamlTextValue extends String {}

class NativeJinjaFilterValue extends String {
  constructor(
    readonly conversion: "text" | "bool" | "number",
    readonly input: unknown,
  ) {
    super(jinjaTextValue(input));
  }
}

function jinjaTextValue(value: unknown): string {
  const normalized = value instanceof nunjucks.runtime.SafeString ? value.toString() : value;
  if (normalized === undefined) return "";
  if (normalized === null) return "None";
  if (typeof normalized === "boolean") return normalized ? "True" : "False";
  if (Array.isArray(normalized) || plainMapping(normalized) || normalized instanceof Map || normalized instanceof Set) return String(jinjaString(normalized));
  return String(normalized);
}

function convertNativeJinjaFilterValue(value: unknown, conversion: "text" | "bool" | "number"): string | boolean | number | bigint {
  if (conversion === "text") return jinjaTextValue(value);
  const converted = conversion === "bool" ? pythonBooleanValue(value) : pythonNumberValue(value);
  if (converted !== undefined) return converted;
  const input = value instanceof nunjucks.runtime.SafeString ? value.toString() : value;
  const expected = conversion === "bool" ? "a boolean" : "a finite number";
  throw new DbtError(`Cannot convert ${JSON.stringify(input)} to ${expected}`, { code: "INVALID_JINJA_ARGUMENT" });
}

function resolveNativeJinjaFilterValue(value: unknown): unknown {
  if (!(value instanceof NativeJinjaFilterValue)) return value;
  const converted = convertNativeJinjaFilterValue(value.input, value.conversion);
  return value.conversion === "text" ? new NativeYamlTextValue(converted) : converted;
}

function macroOverrideValue(value: unknown): string {
  if (value === null) return "none";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  return JSON.stringify(value);
}

function overrideMacroCalls(source: string, overrides: Record<string, unknown>): string {
  const names = Object.keys(overrides).sort((left, right) => right.length - left.length);
  if (names.length === 0) return source;
  let output = "";
  let index = 0;
  while (index < source.length) {
    const character = source[index] ?? "";
    if (character === "'" || character === '"') {
      const quote = character;
      output += character;
      index += 1;
      let escaped = false;
      while (index < source.length) {
        const inner = source[index] ?? "";
        output += inner;
        index += 1;
        if (escaped) escaped = false;
        else if (inner === "\\") escaped = true;
        else if (inner === quote) break;
      }
      continue;
    }
    if (!/[A-Za-z_]/.test(character)) {
      output += character;
      index += 1;
      continue;
    }
    const start = index;
    while (index < source.length && /[A-Za-z0-9_.]/.test(source[index] ?? "")) index += 1;
    const name = source.slice(start, index);
    const overridden = names.includes(name);
    let opening = index;
    while (/\s/.test(source[opening] ?? "")) opening += 1;
    if (!overridden || source[opening] !== "(") {
      output += source.slice(start, index);
      continue;
    }
    let depth = 0;
    let quote = "";
    let escaped = false;
    let end = opening;
    for (; end < source.length; end += 1) {
      const inner = source[end] ?? "";
      if (quote) {
        if (escaped) escaped = false;
        else if (inner === "\\") escaped = true;
        else if (inner === quote) quote = "";
        continue;
      }
      if (inner === "'" || inner === '"') quote = inner;
      else if (inner === "(") depth += 1;
      else if (inner === ")") {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    if (end >= source.length) {
      output += source.slice(start, index);
      continue;
    }
    output += macroOverrideValue(overrides[name]);
    index = end + 1;
  }
  return output;
}

function installFilters(environment: nunjucks.Environment): void {
  installJinjaTests(environment);
  environment.addGlobal("cycler", (...items: unknown[]) => createJinjaCycler(items));
  environment.addGlobal("joiner", (separator: unknown = ", ") => createJinjaJoiner(separator));
  environment.addGlobal("range", (...arguments_: unknown[]) => jinjaRange(arguments_));
  for (const name of ["select", "reject", "selectattr", "rejectattr"] as const) {
    environment.addFilter(name, (value: unknown, ...arguments_: unknown[]) => jinjaSelectValues(value, arguments_, name, environment));
  }
  environment.addFilter("sort", (value: unknown, ...arguments_: unknown[]) => jinjaSort(value, arguments_));
  environment.addFilter("groupby", (value: unknown, ...arguments_: unknown[]) => jinjaGroupby(value, arguments_));
  environment.addFilter("dictsort", (value: unknown, ...arguments_: unknown[]) => jinjaDictsort(value, arguments_));
  environment.addFilter("sum", (value: unknown, ...arguments_: unknown[]) => jinjaSum(value, arguments_));
  environment.addFilter("batch", (value: unknown, ...arguments_: unknown[]) => jinjaBatch(value, arguments_));
  environment.addFilter("slice", (value: unknown, ...arguments_: unknown[]) => jinjaSlice(value, arguments_));
  environment.addFilter("truncate", (value: unknown, ...arguments_: unknown[]) => jinjaTruncate(value, arguments_));
  environment.addFilter("indent", (value: unknown, ...arguments_: unknown[]) => jinjaIndent(value, arguments_));
  environment.addFilter("map", function (this: unknown, value: unknown, ...arguments_: unknown[]) {
    const lastArgument = arguments_.at(-1);
    const keywordArguments =
      typeof lastArgument === "object" && lastArgument !== null && !Array.isArray(lastArgument) && Object.hasOwn(lastArgument, "__keywords")
        ? (lastArgument as Record<string, unknown>)
        : undefined;
    const positionalArguments = keywordArguments ? arguments_.slice(0, -1) : arguments_;
    const attributeArgument = positionalArguments[0];
    const values = iterableValues(value, "map");
    const mapAttribute = (name: string | number): unknown[] =>
      values.map((entry) => {
        const attributeValue = jinjaAttributeValue(entry, name);
        return attributeValue === undefined ? keywordArguments?.default : attributeValue;
      });
    if (keywordArguments && Object.hasOwn(keywordArguments, "attribute")) {
      const attribute = keywordArguments.attribute;
      if (typeof attribute !== "string" && !(typeof attribute === "number" && Number.isInteger(attribute))) {
        throw new DbtError("map filter attribute must be a string or integer", { code: "INVALID_JINJA_ARGUMENT" });
      }
      return mapAttribute(attribute);
    }

    const filterName = typeof attributeArgument === "string" ? attributeArgument : undefined;
    if (filterName) {
      let filter: ReturnType<typeof environment.getFilter>;
      try {
        filter = environment.getFilter(filterName);
      } catch {
        return mapAttribute(filterName);
      }
      const filterArguments = positionalArguments.slice(1);
      return values.map((entry) => filter.call(this, entry, ...filterArguments, ...(keywordArguments ? [keywordArguments] : [])));
    }
    return values;
  });
  environment.addFilter("unique", (value: unknown, ...arguments_: unknown[]) => {
    const lastArgument = arguments_.at(-1);
    const keywordArguments =
      typeof lastArgument === "object" && lastArgument !== null && !Array.isArray(lastArgument) && Object.hasOwn(lastArgument, "__keywords")
        ? (lastArgument as Record<string, unknown>)
        : undefined;
    const positionalArguments = keywordArguments ? arguments_.slice(0, -1) : arguments_;
    const options = keywordArguments ?? {};
    if (positionalArguments.length > 2) throw new DbtError("unique filter accepts case_sensitive and attribute", { code: "INVALID_JINJA_ARGUMENT" });
    const unexpectedOption = Object.keys(options).find((key) => key !== "__keywords" && key !== "case_sensitive" && key !== "attribute");
    if (unexpectedOption) throw new DbtError(`unique filter does not accept ${JSON.stringify(unexpectedOption)}`, { code: "INVALID_JINJA_ARGUMENT" });
    const caseSensitive = Boolean(positionalArguments[0] ?? options.case_sensitive ?? false);
    const attributeValue = positionalArguments[1] ?? options.attribute;
    if (attributeValue !== undefined && typeof attributeValue !== "string" && !(typeof attributeValue === "number" && Number.isInteger(attributeValue))) {
      throw new DbtError("unique filter attribute must be a string or integer", { code: "INVALID_JINJA_ARGUMENT" });
    }
    const seen = new Set<unknown>();
    return iterableValues(value, "unique").filter((entry) => {
      const key = attributeValue === undefined ? entry : jinjaAttributeValue(entry, attributeValue as string | number);
      const normalized = typeof key === "boolean" ? Number(key) : key;
      const comparable =
        typeof normalized === "string" && !caseSensitive
          ? normalized.toLowerCase()
          : typeof normalized === "number" && Number.isInteger(normalized)
            ? BigInt(normalized)
            : normalized;
      if (seen.has(comparable)) return false;
      seen.add(comparable);
      return true;
    });
  });
  environment.addFilter("items", (value: unknown, ...arguments_: unknown[]) => {
    filterOptions("items", arguments_, []);
    if (value === undefined) return [];
    if (value instanceof Map) return [...value.entries()];
    if (plainMapping(value)) return Object.entries(value);
    throw new DbtError("Can only get item pairs from a mapping", { code: "INVALID_JINJA_ARGUMENT" });
  });
  environment.addFilter("length", (value: unknown) => jinjaLength(value));
  environment.addFilter("count", (value: unknown) => jinjaLength(value));
  environment.addFilter("list", (value: unknown) => (value === undefined ? [] : iterableValues(value, "list")));
  environment.addFilter("first", (value: unknown, ...arguments_: unknown[]) => {
    filterOptions("first", arguments_, []);
    return jinjaFirst(value);
  });
  environment.addFilter("last", (value: unknown, ...arguments_: unknown[]) => {
    filterOptions("last", arguments_, []);
    return jinjaLast(value);
  });
  environment.addFilter("default", (value: unknown, ...arguments_: unknown[]) => jinjaDefault(value, arguments_));
  environment.addFilter("d", (value: unknown, ...arguments_: unknown[]) => jinjaDefault(value, arguments_));
  environment.addFilter("bool", (value: unknown) => jinjaTruthy(value));
  environment.addFilter("is_list", (value: unknown) => jinjaIsList(value));
  environment.addFilter("split", (value: unknown, ...arguments_: unknown[]) => jinjaSplit(value, arguments_));
  environment.addFilter("lines", (value: unknown) => jinjaLines(value));
  environment.addFilter("int", (value: unknown, ...arguments_: unknown[]) => jinjaInt(value, arguments_));
  environment.addFilter("float", (value: unknown, ...arguments_: unknown[]) => {
    const { positional, keywords } = filterOptions("float", arguments_, ["default"]);
    return jinjaFloat(value, optionValue(positional, keywords, 0, "default", 0));
  });
  environment.addFilter("round", (value: unknown, ...arguments_: unknown[]) => jinjaRound(value, arguments_));
  environment.addFilter("abs", (value: unknown, ...arguments_: unknown[]) => {
    filterOptions("abs", arguments_, []);
    return jinjaAbs(value);
  });
  environment.addFilter("join", (value: unknown, ...arguments_: unknown[]) => jinjaJoin(value, arguments_));
  environment.addFilter("center", (value: unknown, ...arguments_: unknown[]) => jinjaCenter(value, arguments_));
  environment.addFilter("replace", (value: unknown, ...arguments_: unknown[]) => jinjaReplace(value, arguments_));
  environment.addFilter("urlize", (value: unknown, ...arguments_: unknown[]) => jinjaUrlize(value, arguments_));
  environment.addFilter("trim", (value: unknown, ...arguments_: unknown[]) => jinjaTrim(value, arguments_));
  environment.addFilter("urlencode", (value: unknown, ...arguments_: unknown[]) => {
    filterOptions("urlencode", arguments_, []);
    return jinjaUrlencode(value);
  });
  environment.addFilter("capitalize", (value: unknown, ...arguments_: unknown[]) => {
    filterOptions("capitalize", arguments_, []);
    return jinjaCapitalize(value);
  });
  environment.addFilter("lower", (value: unknown, ...arguments_: unknown[]) => {
    filterOptions("lower", arguments_, []);
    return jinjaLower(value);
  });
  environment.addFilter("upper", (value: unknown, ...arguments_: unknown[]) => {
    filterOptions("upper", arguments_, []);
    return jinjaUpper(value);
  });
  environment.addFilter("title", (value: unknown, ...arguments_: unknown[]) => {
    filterOptions("title", arguments_, []);
    return jinjaTitle(value);
  });
  environment.addFilter("safe", (value: unknown, ...arguments_: unknown[]) => {
    filterOptions("safe", arguments_, []);
    return jinjaSafe(value);
  });
  for (const name of ["escape", "e"] as const) {
    environment.addFilter(name, (value: unknown, ...arguments_: unknown[]) => {
      filterOptions(name, arguments_, []);
      return jinjaEscape(value);
    });
  }
  environment.addFilter("forceescape", (value: unknown, ...arguments_: unknown[]) => {
    filterOptions("forceescape", arguments_, []);
    return jinjaEscape(value, true);
  });
  environment.addFilter("reverse", (value: unknown, ...arguments_: unknown[]) => {
    filterOptions("reverse", arguments_, []);
    return jinjaReverse(value);
  });
  environment.addFilter("striptags", (value: unknown, ...arguments_: unknown[]) => {
    filterOptions("striptags", arguments_, []);
    return jinjaStripTags(value);
  });
  environment.addFilter("string", (value: unknown) => jinjaString(value));
  environment.addFilter("pluralize", (value: unknown, ...arguments_: unknown[]) => jinjaPluralize(value, arguments_));
  environment.addFilter("random", function (this: unknown, value: unknown, ...arguments_: unknown[]) {
    const { seed } = extractDbtRandomCall(arguments_, this);
    return dbtRandomChoice(value, seed);
  });
  environment.addGlobal("randrange", function (this: unknown, ...arguments_: unknown[]) {
    const call = extractDbtRandomCall(arguments_, this);
    return dbtRandomRange(call.arguments, call.seed);
  });
  environment.addGlobal("lipsum", function (this: unknown, ...arguments_: unknown[]) {
    const call = extractDbtRandomCall(arguments_, this);
    const result = dbtLoremIpsum(call.arguments, call.seed);
    return result.html ? new nunjucks.runtime.SafeString(result.text) : result.text;
  });
  for (const name of ["datetimeformat", "timeformat", "dateformat"] as const) {
    environment.addFilter(name, function (this: unknown, value: unknown, ...arguments_: unknown[]) {
      const { keywords } = filterOptions(name, arguments_, [], ["format", "tz"]);
      const contextLookup = (key: string): unknown => {
        if (typeof this !== "object" || this === null) return undefined;
        const lookup = (this as { lookup?: unknown }).lookup;
        return typeof lookup === "function" ? (lookup as (name: string) => unknown).call(this, key) : undefined;
      };
      const formatKey = name === "datetimeformat" ? "DATETIME_FORMAT" : name === "timeformat" ? "TIME_FORMAT" : "DATE_FORMAT";
      const configuredFormat = contextLookup(formatKey);
      const formatValue = keywords.format === undefined || keywords.format === null ? (configuredFormat ?? "medium") : keywords.format;
      if (typeof formatValue !== "string") throw new DbtError(`${name} format must be a string`, { code: "INVALID_JINJA_ARGUMENT" });
      const configuredTimeZone = contextLookup("TIMEZONE");
      const timeZoneValue = keywords.tz === undefined || keywords.tz === null ? (configuredTimeZone ?? "original") : keywords.tz;
      if (typeof timeZoneValue !== "string") throw new DbtError(`${name} timezone must be a string`, { code: "INVALID_JINJA_ARGUMENT" });
      return dbtFormatDateFilter(value, name as DbtDateFormatKind, formatValue, timeZoneValue);
    });
  }
  environment.addFilter("attr", (value: unknown, ...arguments_: unknown[]) => {
    const { positional, keywords } = filterOptions("attr", arguments_, ["name"]);
    const attribute = optionValue(positional, keywords, 0, "name", undefined);
    if (value === undefined || value === null || typeof attribute !== "string") return undefined;
    if (plainMapping(value) && !jinjaNamespaceObjects.has(value)) return undefined;
    return (Object(value) as Record<string, unknown>)[attribute];
  });
  environment.addFilter("min", (value: unknown, ...arguments_: unknown[]) => jinjaExtremum(value, arguments_, "min"));
  environment.addFilter("max", (value: unknown, ...arguments_: unknown[]) => jinjaExtremum(value, arguments_, "max"));
  environment.addFilter("filesizeformat", (value: unknown, ...arguments_: unknown[]) => {
    const { positional, keywords } = filterCallArguments(arguments_);
    if (positional.length > 1) throw new DbtError("filesizeformat filter accepts a binary option", { code: "INVALID_JINJA_ARGUMENT" });
    const unexpectedOption = Object.keys(keywords).find((key) => key !== "__keywords" && key !== "binary");
    if (unexpectedOption) throw new DbtError(`filesizeformat filter does not accept ${JSON.stringify(unexpectedOption)}`, { code: "INVALID_JINJA_ARGUMENT" });
    const binary = Boolean(positional[0] ?? keywords.binary ?? false);
    const invalidSize = Symbol("invalid file size");
    const parsedSize = jinjaFloat(value, invalidSize);
    if (typeof parsedSize !== "number") throw new DbtError("filesizeformat filter requires a number", { code: "INVALID_JINJA_ARGUMENT" });
    const size = parsedSize;
    const base = binary ? 1024 : 1000;
    if (size === 1) return "1 Byte";
    if (size < base) {
      if (!Number.isFinite(size)) throw new DbtError("filesizeformat filter cannot format negative infinity", { code: "INVALID_JINJA_ARGUMENT" });
      return `${Math.trunc(size)} Bytes`;
    }
    const units = binary ? ["KiB", "MiB", "GiB", "TiB", "PiB", "EiB", "ZiB", "YiB"] : ["kB", "MB", "GB", "TB", "PB", "EB", "ZB", "YB"];
    const formatSize = (number: number): string =>
      Number.isNaN(number) ? "nan" : number === Number.POSITIVE_INFINITY ? "inf" : number === Number.NEGATIVE_INFINITY ? "-inf" : number.toFixed(1);
    let unit = base ** 2;
    for (const [index, name] of units.entries()) {
      if (size < unit) return `${formatSize((base * size) / unit)} ${name}`;
      unit *= base;
      if (index === units.length - 1) return `${formatSize((base * size) / (unit / base))} ${name}`;
    }
    return `${size} Bytes`;
  });
  environment.addFilter("format", (value: unknown, ...arguments_: unknown[]) => jinjaFormat(value, arguments_));
  environment.addFilter("wordwrap", (value: unknown, ...arguments_: unknown[]) => jinjaWordwrap(value, arguments_));
  environment.addFilter("wordcount", (value: unknown) => jinjaWordcount(value));
  environment.addFilter("xmlattr", (value: unknown, ...arguments_: unknown[]) => jinjaXmlattr(value, arguments_));
  environment.addFilter("pprint", (value: unknown) => jinjaPprint(value));
  environment.addFilter("as_text", (value: unknown) => convertNativeJinjaFilterValue(value, "text"));
  environment.addFilter("as_native", (value: unknown) => dbtNativeYamlValue(value));
  environment.addFilter("as_bool", (value: unknown) => convertNativeJinjaFilterValue(value, "bool"));
  environment.addFilter("as_number", (value: unknown) => convertNativeJinjaFilterValue(value, "number"));
  environment.addFilter("as_datetime", (value: unknown) => new Date(String(value)));
  environment.addFilter(
    "tojson",
    (value: unknown, ...arguments_: unknown[]) => new nunjucks.runtime.SafeString(jinjaTojsonFilter(value, arguments_, { code: "INVALID_JINJA_ARGUMENT" })),
  );
  environment.addFilter("fromjson", (value: unknown) => JSON.parse(String(value)) as unknown);
  environment.addFilter("regex_search", (value: unknown, pattern: string, flags = "") => new RegExp(pattern, flags).test(String(value)));
  environment.addFilter("regex_replace", (value: unknown, pattern: string, replacement: string, flags = "g") =>
    String(value).replace(new RegExp(pattern, flags), replacement),
  );
  environment.addFilter("hash", (value: unknown) => value);
  environment.addFilter("slice_range", (value: unknown, startValue: unknown, endValue: unknown) => {
    const index = (entry: unknown): number | undefined => {
      if (entry === undefined || entry === null) return undefined;
      const parsed = Number(entry);
      return Number.isFinite(parsed) ? parsed : undefined;
    };
    const start = index(startValue);
    const end = index(endValue);
    if (typeof value === "string") return value.slice(start, end);
    if (Array.isArray(value)) return value.slice(start, end);
    return value;
  });
}

export class TemplateRenderer {
  private readonly environment: nunjucks.Environment;
  private readonly options: RendererOptions;
  private readonly macros: string;
  private readonly macroCatalog: MacroCatalog;
  private readonly graph: Record<string, unknown>;
  private readonly graphNodes: Record<string, Record<string, unknown>>;
  private readonly queryResults = new Map<string, QueryResult>();
  private readonly statementResults = new Map<string, { response: Record<string, unknown>; table: Record<string, unknown> | null }>();
  private readonly statementCallResults = new Map<string, QueryResult>();
  private readonly relationMetadataResults = new Map<string, DbtRelationMetadata | null>();
  private readonly relationColumnResults = new Map<string, DbtAdapterColumn[]>();
  private readonly pendingOperations = new Map<string, PendingRenderOperation>();
  private readonly completedAdapterActions = new Set<string>();
  private transactionOpen = false;
  private yamlNativeCaptures: Map<string, unknown> | undefined;

  constructor(options: RendererOptions) {
    this.options = options;
    const defaultAdapterType = options.profile?.defaultAdapterType ?? options.profile?.adapterType ?? options.adapter?.type ?? "duckdb";
    options.adapter?.setProjectQuotingPolicy?.(projectQuotingPolicyForAdapter(options.discovered.project.config, options.adapter.type, defaultAdapterType));
    for (const [adapterType, adapter] of options.adapters ?? []) {
      adapter.setProjectQuotingPolicy?.(projectQuotingPolicyForAdapter(options.discovered.project.config, adapterType, defaultAdapterType));
    }
    installNunjucksDebugFrameSupport();
    this.environment = new nunjucks.Environment(null, {
      autoescape: false,
      throwOnUndefined: false,
      trimBlocks: false,
      lstripBlocks: false,
      noCache: true,
    });
    installJinjaExtensions(this.environment);
    installFilters(this.environment);
    this.environment.addFilter("as_text", (value: unknown) =>
      this.yamlNativeCaptures ? new NativeJinjaFilterValue("text", value) : convertNativeJinjaFilterValue(value, "text"),
    );
    this.environment.addFilter("as_bool", (value: unknown) =>
      this.yamlNativeCaptures ? new NativeJinjaFilterValue("bool", value) : convertNativeJinjaFilterValue(value, "bool"),
    );
    this.environment.addFilter("as_number", (value: unknown) =>
      this.yamlNativeCaptures ? new NativeJinjaFilterValue("number", value) : convertNativeJinjaFilterValue(value, "number"),
    );
    this.environment.addFilter("__dbt_native_yaml_capture", (value: unknown, marker: unknown) => {
      if (typeof marker !== "string") return value;
      this.yamlNativeCaptures?.set(marker, resolveNativeJinjaFilterValue(value));
      return marker;
    });
    this.macroCatalog = macroCatalog(options.discovered.macroFiles, options.discovered.genericTests, options.discovered.project.config.name);
    this.macros = namedMacroBlocks(this.macroCatalog, options.discovered.project.config.name, options.sourceTracking);
    const manifest = buildManifest(options.discovered, {
      ...(options.adapter ? { adapter: options.adapter } : {}),
      ...(options.adapters ? { adapters: options.adapters } : {}),
      adapterType: defaultAdapterType,
      ...(options.profile ? { targetDatabase: options.profile.database, targetSchema: options.profile.schema } : {}),
      ...(options.invocationId ? { invocationId: options.invocationId } : {}),
      ...(options.invocationStartedAt ? { invocationStartedAt: options.invocationStartedAt } : {}),
    });
    if (options.defer) {
      for (const [uniqueId, deferred] of options.deferredRelations ?? []) {
        const node = manifest.nodes[uniqueId];
        if (!node || !["model", "seed", "snapshot"].includes(String(node.resource_type))) continue;
        node.defer_relation = {
          database: Object.hasOwn(deferred.relation, "database") ? deferred.relation.database : (node.database ?? null),
          schema: Object.hasOwn(deferred.relation, "schema") ? deferred.relation.schema : (node.schema ?? null),
          alias: deferred.relation.identifier,
          relation_name: deferred.relationName ?? null,
          type: deferred.type ?? relationTypeForMaterialization((node.config as Record<string, unknown> | undefined)?.materialized),
          description: deferred.description ?? (typeof node.description === "string" ? node.description : ""),
          compiled_code: deferred.compiledCode !== undefined ? deferred.compiledCode : (node.compiled_code ?? null),
          meta: deferred.meta ?? node.meta ?? {},
          tags: deferred.tags ?? node.tags ?? [],
          config: deferred.config ?? node.config ?? {},
        };
      }
    }
    const checks = Object.fromEntries(
      [...options.discovered.checks, ...options.discovered.disabledChecks].map((check) => [check.uniqueId, serializeCheck(check)]),
    );
    this.graphNodes = jinjaMapping(manifest.nodes);
    this.graph = {
      nodes: this.graphNodes,
      sources: jinjaMapping(manifest.sources),
      macros: jinjaMapping(manifest.macros),
      docs: jinjaMapping(manifest.docs),
      exposures: jinjaMapping(manifest.exposures),
      metrics: jinjaMapping(manifest.metrics),
      functions: jinjaMapping(manifest.functions ?? {}),
      groups: jinjaMapping(manifest.groups),
      unit_tests: jinjaMapping(manifest.unit_tests),
      checks: jinjaMapping(checks),
      semantic_models: jinjaMapping(manifest.semantic_models),
      parent_map: jinjaMapping(manifest.parent_map),
      child_map: jinjaMapping(manifest.child_map),
      group_map: jinjaMapping(manifest.group_map),
    };
  }

  resolveProjectHookDependencies(): ReadonlyMap<string, RenderedProjectHook> {
    const references = new Map<string, ProjectHookReferenceData>();
    const renderedHooks = new Map<string, RenderedProjectHook>();
    const parentMap = this.graph.parent_map as Record<string, string[]>;
    const childMap = this.graph.child_map as Record<string, string[]>;
    for (const [uniqueId, operation] of Object.entries(this.graphNodes)) {
      if (operation.resource_type !== "operation") continue;
      const packageName = typeof operation.package_name === "string" ? operation.package_name : "";
      const project = this.options.discovered.resourceProjects.find((entry) => entry.config.name === packageName);
      const rawCode = typeof operation.raw_code === "string" ? operation.raw_code : "";
      if (!project || rawCode.trim().length === 0) continue;
      const operationNode: DbtNode = {
        name: typeof operation.name === "string" ? operation.name : uniqueId,
        uniqueId,
        resourceType: "operation",
        packageName,
        path: typeof operation.path === "string" ? operation.path : "",
        originalFilePath: typeof operation.original_file_path === "string" ? operation.original_file_path : "./dbt_project.yml",
        rootPath: project.root,
        fqn: Array.isArray(operation.fqn) ? operation.fqn.filter((part): part is string => typeof part === "string") : [packageName, "hooks", uniqueId],
        database: typeof operation.database === "string" ? operation.database : null,
        schema: typeof operation.schema === "string" ? operation.schema : (this.options.profile?.schema ?? "main"),
        alias: typeof operation.alias === "string" ? operation.alias : uniqueId,
        rawCode,
        config: {},
        dependsOn: [],
        refs: [],
        sources: [],
        description: "",
        columns: [],
        tags: Array.isArray(operation.tags) ? operation.tags.filter((tag): tag is string => typeof tag === "string") : [],
        checksum: { name: "sha256", checksum: "" },
        language: "sql",
      };
      try {
        const rendered = this.render(operationNode, rawCode);
        const operationTags = Array.isArray(operation.tags) ? operation.tags : [];
        const phase = operationTags.find((tag): tag is "on-run-start" | "on-run-end" => tag === "on-run-start" || tag === "on-run-end");
        if (phase) {
          renderedHooks.set(uniqueId, {
            phase,
            adapterType: typeof operation.adapter === "string" ? operation.adapter : (this.options.profile?.adapterType ?? "duckdb"),
            sql: rendered.sql,
          });
        }
        const dependencyData: ProjectHookReferenceData = {
          refs: rendered.refs,
          sources: rendered.sources,
          dependsOn: operationNode.dependsOn.filter((dependency) => !dependency.startsWith("function.")),
        };
        references.set(uniqueId, dependencyData);
        const serializedRefs = rendered.refs.map((ref) => ({
          name: ref[0],
          ...(ref[1] ? { package: ref[1] } : {}),
          version: ref[2] ?? null,
        }));
        const serializedDependencies =
          operation.depends_on && typeof operation.depends_on === "object" ? (operation.depends_on as Record<string, unknown>) : {};
        Object.assign(operation, {
          refs: serializedRefs,
          sources: rendered.sources.map((source) => [...source]),
          depends_on: { ...serializedDependencies, nodes: dependencyData.dependsOn },
        });
        parentMap[uniqueId] = dependencyData.dependsOn;
        childMap[uniqueId] ??= [];
        for (const dependency of dependencyData.dependsOn) {
          const children = childMap[dependency] ?? [];
          if (!children.includes(uniqueId)) childMap[dependency] = [...children, uniqueId];
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        emitDbtWarning("ProjectHookDependencyResolution", `Could not resolve references for ${uniqueId}: ${message}`);
        const dependencyData = { refs: [], sources: [], dependsOn: [] } satisfies ProjectHookReferenceData;
        references.set(uniqueId, dependencyData);
        parentMap[uniqueId] = [];
      }
    }
    setProjectHookReferences(this.options.discovered, references);
    return renderedHooks;
  }

  renderSchemaName(node: DbtNode, customSchemaName: string | null | undefined, defaultSchema: string): string {
    const projectName = this.options.discovered.project.config.name;
    const packageMacros = this.macroCatalog.byPackage.get(node.packageName);
    const projectMacros = this.macroCatalog.byPackage.get(projectName);
    const hasNamedOverride = packageMacros?.has("generate_schema_name") === true || projectMacros?.has("generate_schema_name") === true;
    const adapterType = this.options.profile?.adapterType ?? "duckdb";
    const hasDispatchedOverride = hasDispatchedMacro(
      "generate_schema_name",
      "dbt",
      adapterType,
      projectName,
      this.macroCatalog,
      this.options.discovered.project.config.dispatch,
    );
    const qualifySchema = (schema: string): string => {
      const lakehouseCatalog = node.config.lakehouse_catalog ?? node.config.lakehouseCatalog;
      return adapterType === "bigquery" && typeof lakehouseCatalog === "string" && lakehouseCatalog.trim().length > 0
        ? lakehouseCatalog.trim() + "." + schema
        : schema;
    };
    if (!hasNamedOverride && !hasDispatchedOverride) {
      return qualifySchema(
        customSchemaName === undefined || customSchemaName === null || customSchemaName.trim().length === 0
          ? defaultSchema
          : `${defaultSchema}_${customSchemaName.trim()}`,
      );
    }
    const customSchema = customSchemaName === undefined || customSchemaName === null ? "none" : JSON.stringify(customSchemaName);
    const expression = hasNamedOverride
      ? `{{ generate_schema_name(${customSchema}, model) }}`
      : `{{ adapter.dispatch('generate_schema_name', 'dbt')(${customSchema}, model) }}`;
    const originalUnrenderedConfig = node.unrenderedConfig;
    node.unrenderedConfig = { ...node.config };
    let rendered: RenderedModel;
    try {
      rendered = this.render(node, expression, undefined, false, false, true);
    } finally {
      if (originalUnrenderedConfig === undefined) delete node.unrenderedConfig;
      else node.unrenderedConfig = originalUnrenderedConfig;
    }
    if (rendered.nativeReturnValue === null) {
      const message = `generate_schema_name returned null for ${node.uniqueId}`;
      const rawFlags = this.options.discovered.project.config.raw.flags;
      const projectFlags = typeof rawFlags === "object" && rawFlags !== null && !Array.isArray(rawFlags) ? (rawFlags as Record<string, unknown>) : {};
      if (projectFlags.require_valid_schema_from_generate_schema_name === true) {
        throw new DbtError(message, { code: "GENERATE_SCHEMA_NAME_NULL", filePath: node.originalFilePath });
      }
      emitDbtWarning(
        "GenerateSchemaNameNullValueDeprecation",
        message,
        `[WARNING][GenerateSchemaNameNullValueDeprecation]: Deprecated functionality\n${message}`,
      );
      return qualifySchema(defaultSchema);
    }
    const generated = (typeof rendered.nativeReturnValue === "string" ? rendered.nativeReturnValue : rendered.sql).trim();
    if (!generated) {
      throw new DbtError(`generate_schema_name returned an empty schema for ${node.uniqueId}`, {
        code: "INVALID_GENERATED_SCHEMA",
        filePath: node.originalFilePath,
      });
    }
    return qualifySchema(generated);
  }

  renderLatestVersionPointerAlias(node: DbtNode, customAliasName?: string): string {
    const projectName = this.options.discovered.project.config.name;
    const hasProjectOverride = this.macroCatalog.byPackage.get(projectName)?.has("generate_latest_version_pointer_alias") === true;
    if (!hasProjectOverride) return customAliasName?.trim() || node.name;
    const customAlias = customAliasName === undefined ? "none" : JSON.stringify(customAliasName);
    return this.render(node, `{{ generate_latest_version_pointer_alias(${customAlias}, model) }}`).sql.trim();
  }

  materializationMacroName(node: DbtNode): string | undefined {
    const adapterType = this.options.profile?.adapterType ?? "duckdb";
    return resolveMaterializationMacro(node.config.materialized ?? "view", adapterType, this.macroCatalog, this.options.discovered.project.config.name);
  }

  incrementalStrategyMacroName(node: DbtNode, strategy: string): string | undefined {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(strategy)) return undefined;
    const name = `get_incremental_${strategy}_sql`;
    const projectName = this.options.discovered.project.config.name;
    const packageMacros = this.macroCatalog.byPackage.get(node.packageName);
    const projectMacros = this.macroCatalog.byPackage.get(projectName);
    return packageMacros?.has(name) || projectMacros?.has(name) || this.macroCatalog.byName.has(name) ? name : undefined;
  }

  async commitOpenTransaction(): Promise<void> {
    if (!this.transactionOpen) return;
    const adapter = this.options.adapter;
    if (!adapter) return;
    if (adapter.commitTransaction) await adapter.commitTransaction();
    else await adapter.execute("COMMIT");
    this.transactionOpen = false;
  }

  registerMaterializationRelations(value: unknown, fallback: unknown): void {
    const result = typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
    const returnedRelations = Array.isArray(result.relations) ? result.relations : [];
    const relations = returnedRelations.length > 0 ? returnedRelations : [fallback];
    for (const relation of relations) {
      const parts = relationPartsFrom(relation);
      if (!parts) continue;
      const relationType =
        typeof relation === "object" && relation !== null && typeof (relation as Record<string, unknown>).type === "string"
          ? String((relation as Record<string, unknown>).type)
          : "table";
      this.relationMetadataResults.set(relationKey(parts), { type: relationType });
    }
  }

  render(
    node: DbtNode,
    source = node.rawCode,
    contextOverrides?: Record<string, unknown>,
    preservePending = false,
    preserveWhitespace = false,
    captureMacroReturn = this.options.captureMacroReturn === true,
    disableEmptyRelationRewrite = false,
  ): RenderedModel {
    if (!preservePending) this.pendingOperations.clear();
    const refs: DbtRef[] = [];
    const sources: Array<[string, string]> = [];
    const functionRefs: Array<[string, string?]> = [];
    const runQueries: string[] = [];
    let config: ModelConfig = {
      ...(node.resourceType === "test" && node.testType === "generic" && node.testConfigBase ? node.testConfigBase : (node.unrenderedConfig ?? node.config)),
    };
    const profile = this.options.profile;
    const adapter = this.options.adapter;
    const projectFlagsValue = this.options.discovered.project.config.raw.flags;
    const projectFlags =
      typeof projectFlagsValue === "object" && projectFlagsValue !== null && !Array.isArray(projectFlagsValue)
        ? (projectFlagsValue as Record<string, unknown>)
        : {};
    const emptyMode =
      !disableEmptyRelationRewrite && this.options.disableEmptyRelationRewrite !== true && (this.options.empty ?? this.options.runtimeFlags?.EMPTY === true);
    const useV2EmptySqlRewrite = projectFlags.use_v2_empty_sql_rewrite === true;
    const emptyAliasMarkers = new Map<string, EmptyRelationAliasMarker>();
    const emptyRelationTokens = new Map<string, EmptyRelationToken>();
    let nextEmptyAliasMarker = 0;
    const registerEmptyRelationToken = (emptySql: string, fullSql: string): string => {
      const token = `__dbt_empty_relation_${randomUUID().replaceAll("-", "")}__`;
      emptyRelationTokens.set(token, { emptySql, fullSql });
      return token;
    };
    const emptyRelationRendering = (parts: RelationParts, enabled = true): Pick<DbtRelationOptions, "limit" | "emptyAliasMarker"> => {
      if (!enabled || !emptyMode) return {};
      if (!useV2EmptySqlRewrite) return { limit: 0 };
      const adapterType = profile?.adapterType ?? adapter?.type ?? "duckdb";
      const marker = `__dbt_empty_alias_${randomUUID().replaceAll("-", "")}_${nextEmptyAliasMarker}__`;
      nextEmptyAliasMarker += 1;
      emptyAliasMarkers.set(marker, {
        alias: adapter?.quote(parts.identifier) ?? quoteIdentifier(parts.identifier),
        identifier: parts.identifier,
        adapterType,
      });
      return { limit: 0, emptyAliasMarker: marker };
    };
    const finalizeEmptyAliases = (sql: string, applyEmptyRewrite = true): string => {
      let expanded = sql;
      for (const [token, relation] of emptyRelationTokens) {
        const replacement = applyEmptyRewrite ? relation.emptySql : relation.fullSql;
        expanded = expanded.split(token).join(replacement);
      }
      return finalizeEmptyRelationAliasMarkers(expanded, emptyAliasMarkers, node.originalFilePath);
    };
    const assertCompileIntrospectionAllowed = (): void => {
      const flags = flagsContext(this.options);
      if (flags.WHICH === "compile" && flags.INTROSPECT === false) {
        throw new DbtError("This resource requires an introspective warehouse query, but introspection is disabled. Rerun compile with --introspect.", {
          code: "INTROSPECTION_DISABLED",
          filePath: node.originalFilePath,
        });
      }
    };
    const clearCachedRelation = (key: string): void => {
      this.relationMetadataResults.delete(key);
      this.relationColumnResults.delete(key);
      this.options.relationCache?.metadata.delete(key);
      this.options.relationCache?.columns.delete(key);
      this.options.relationCache?.metadataCachedAt?.delete(key);
      this.options.relationCache?.columnsCachedAt?.delete(key);
    };
    const clearRelationCache = (): void => {
      this.relationMetadataResults.clear();
      this.relationColumnResults.clear();
      this.options.relationCache?.metadata.clear();
      this.options.relationCache?.columns.clear();
      this.options.relationCache?.metadataCachedAt?.clear();
      this.options.relationCache?.columnsCachedAt?.clear();
    };
    const models = this.options.discovered.nodes;
    const sourceDefinitions = this.options.discovered.sourceDefinitions;
    const defaultAdapterType = this.options.profile?.defaultAdapterType ?? this.options.profile?.adapterType ?? adapter?.type ?? "duckdb";
    const adapterType = node.adapter ?? adapterTypeForNode(node, this.options.profile);
    const projectQuoting = projectQuotingPolicyForAdapter(this.options.discovered.project.config, adapterType, defaultAdapterType);
    const quoteByDefault = adapterType !== "snowflake";
    const quotePolicy = {
      database: projectQuoting.database ?? quoteByDefault,
      schema: projectQuoting.schema ?? quoteByDefault,
      identifier: projectQuoting.identifier ?? quoteByDefault,
    };
    const includePolicy = { database: adapter?.type !== "postgres", schema: true, identifier: true };
    const cliVariables = this.options.variables ?? {};
    const projectVariables = this.options.discovered.project.config.vars;
    const packageProject = this.options.discovered.resourceProjects.find(
      (candidate) => candidate.config.name === node.packageName && candidate.root !== this.options.discovered.project.root,
    );
    const varFunction = (...args: unknown[]): unknown => {
      const name = args[0];
      const fallback = positionalOrKeyword(args, 1, "default");
      if (typeof name !== "string") throw new DbtError("var() requires a variable name", { code: "INVALID_VAR", filePath: node.originalFilePath });
      if (Object.hasOwn(cliVariables, name)) return cliVariables[name];
      if (!this.options.queryCommentMode) {
        const projectValue = projectVariable(projectVariables, node.packageName, name);
        if (projectValue.found) return projectValue.value;
        if (packageProject) {
          const packageValue = projectVariable(packageProject.config.vars, node.packageName, name);
          if (packageValue.found) return packageValue.value;
        }
      }
      const keywordArguments = args.at(-1);
      const hasKeywordDefault =
        typeof keywordArguments === "object" && keywordArguments !== null && !Array.isArray(keywordArguments) && Object.hasOwn(keywordArguments, "default");
      if (fallback !== undefined || hasKeywordDefault || args.length > 1) return fallback;
      throw new DbtError(`Required var ${JSON.stringify(name)} was not provided`, { code: "VAR_NOT_FOUND", filePath: node.originalFilePath });
    };
    Object.assign(varFunction, {
      has_var: (...args: unknown[]): boolean => {
        const name = args[0];
        if (typeof name !== "string") throw new DbtError("var.has_var() requires a variable name", { code: "INVALID_VAR", filePath: node.originalFilePath });
        if (Object.hasOwn(cliVariables, name)) return true;
        if (this.options.queryCommentMode) return false;
        if (projectVariable(projectVariables, node.packageName, name).found) return true;
        return packageProject !== undefined && projectVariable(packageProject.config.vars, node.packageName, name).found;
      },
    });
    const currentRelation: RelationParts = {
      database: node.database ?? profile?.database ?? null,
      schema: node.schema || profile?.schema || "main",
      identifier: node.alias,
    };
    const relationObject = (
      parts: RelationParts,
      type: string | null = null,
      renderedName?: string,
      base?: DbtRelation,
      emptyRendering: Pick<DbtRelationOptions, "limit" | "emptyAliasMarker"> = {},
      quotePolicyOverride: Partial<RelationQuotePolicy> = {},
      relationAdapter: DbtAdapter | undefined = adapter,
    ): DbtRelation => {
      const createRelation = (rendering: Pick<DbtRelationOptions, "limit" | "emptyAliasMarker" | "emptyRelationMarker"> = {}): DbtRelation =>
        new DbtRelation(parts, {
          ...(relationAdapter ? { adapter: relationAdapter } : {}),
          type,
          quotePolicy: { ...(base?.quote_policy ?? quotePolicy), ...quotePolicyOverride },
          includePolicy: base?.include_policy ?? includePolicy,
          ...rendering,
          ...(renderedName !== undefined ? { renderedName } : {}),
        });
      const relation = createRelation(emptyRendering);
      if (emptyRendering.limit !== 0) return relation;
      const token = registerEmptyRelationToken(relation.toString(), createRelation().toString());
      return createRelation({ ...emptyRendering, emptyRelationMarker: token });
    };
    const eventTimeRelation = (
      parts: RelationParts,
      type: string | null,
      renderedName: string | undefined,
      eventTime: string | undefined,
      quotePolicyOverride: Partial<RelationQuotePolicy> = {},
      relationAdapter: DbtAdapter | undefined = adapter,
    ): DbtRelation => {
      const microbatch = this.options.microbatch;
      const eventTimeWindows = [...(node.language !== "python" && this.options.sample ? [this.options.sample] : []), ...(microbatch ? [microbatch] : [])];
      const emptyRendering = emptyRelationRendering(parts);
      if (eventTimeWindows.length === 0 || !eventTime)
        return relationObject(parts, type, renderedName, undefined, emptyRendering, quotePolicyOverride, relationAdapter);
      const createRelation = (rendering: Pick<DbtRelationOptions, "limit" | "emptyAliasMarker" | "emptyRelationMarker"> = {}): DbtEventTimeRelation =>
        new DbtEventTimeRelation(
          parts,
          {
            ...(relationAdapter ? { adapter: relationAdapter } : {}),
            type,
            quotePolicy: { ...quotePolicy, ...quotePolicyOverride },
            includePolicy,
            ...rendering,
            ...(renderedName !== undefined ? { renderedName } : {}),
          },
          eventTime,
          eventTimeWindows,
          (identifier) => relationAdapter?.quote(identifier) ?? quoteIdentifier(identifier),
        );
      const relation = createRelation(emptyRendering);
      if (emptyRendering.limit !== 0) return relation;
      const token = registerEmptyRelationToken(relation.toString(), createRelation().toString());
      return createRelation({ ...emptyRendering, emptyRelationMarker: token });
    };
    const lookupRelation = (parts: RelationParts, base?: DbtRelation): DbtRelation | null => {
      const localOwnRelation =
        node.config.schemaOrigin === "local" &&
        (this.options.which === undefined || this.options.which === "compile" || this.options.which === "check") &&
        relationKey(parts) === relationKey(currentRelation);
      if (localOwnRelation) return relationObject(parts, "table", undefined, base);
      if (this.options.symbolicIntrospection) return relationObject(parts, base?.type ?? null, undefined, base);
      if (!(this.options.execute ?? false) || !adapter) return null;
      const key = relationKey(parts);
      if (!this.relationMetadataResults.has(key)) {
        const sharedCache = this.options.relationCache?.metadata;
        if (sharedCache?.has(key)) {
          this.relationMetadataResults.set(key, sharedCache.get(key) ?? null);
        } else {
          assertCompileIntrospectionAllowed();
          const requestKey = "relation:" + key;
          if (!this.pendingOperations.has(requestKey)) {
            this.pendingOperations.set(requestKey, {
              kind: "adapter",
              run: async () => {
                const metadata = await adapter.getRelationMetadata(parts);
                this.relationMetadataResults.set(key, metadata);
                sharedCache?.set(key, metadata);
                this.options.relationCache?.metadataCachedAt?.set(key, Date.now());
              },
            });
          }
          return null;
        }
      }
      const metadata = this.relationMetadataResults.get(key);
      return metadata ? relationObject(parts, metadata.type, undefined, base) : null;
    };
    const columnsInRelation = (value: unknown): DbtColumn[] => {
      const parts = relationPartsFrom(value);
      if (!parts) return [];
      if (this.options.symbolicIntrospection) {
        return [new DbtColumn("your_columns", "unknown", (identifier) => adapter?.quote(identifier) ?? quoteIdentifier(identifier))];
      }
      if (!(this.options.execute ?? false) || !adapter) {
        return [];
      }
      const key = relationKey(parts);
      if (!this.relationColumnResults.has(key)) {
        const sharedCache = this.options.relationCache?.columns;
        if (sharedCache?.has(key)) {
          this.relationColumnResults.set(key, sharedCache.get(key) ?? []);
        } else {
          assertCompileIntrospectionAllowed();
          const requestKey = "columns:" + key;
          if (!this.pendingOperations.has(requestKey)) {
            this.pendingOperations.set(requestKey, {
              kind: "adapter",
              run: async () => {
                const columns = await adapter.getColumnsInRelation(parts);
                this.relationColumnResults.set(key, columns);
                sharedCache?.set(key, columns);
                this.options.relationCache?.columnsCachedAt?.set(key, Date.now());
              },
            });
          }
          return [];
        }
      }
      return (this.relationColumnResults.get(key) ?? []).map((column) => new DbtColumn(column.name, column.type, (identifier) => adapter.quote(identifier)));
    };
    const queueAdapterAction = (key: string, action: () => Promise<void>): string => {
      if (!(this.options.execute ?? false) || !adapter || this.completedAdapterActions.has(key)) return "";
      if (!this.pendingOperations.has(key)) {
        this.pendingOperations.set(key, {
          kind: "adapter",
          run: async () => {
            await action();
            this.completedAdapterActions.add(key);
          },
        });
      }
      return "";
    };
    const transactionActionCounts = new Map<string, number>();
    let transactionScheduledOpen = this.transactionOpen;
    const queueTransactionAction = (name: "begin" | "commit" | "rollback"): string => {
      const occurrence = transactionActionCounts.get(name) ?? 0;
      transactionActionCounts.set(name, occurrence + 1);
      const transactionMethod = name === "begin" ? adapter?.beginTransaction : name === "commit" ? adapter?.commitTransaction : adapter?.rollbackTransaction;
      const relationTransactionMethod =
        name === "begin"
          ? adapter?.beginTransactionForRelation
          : name === "commit"
            ? adapter?.commitTransactionForRelation
            : adapter?.rollbackTransactionForRelation;
      const sql = name === "begin" ? "BEGIN TRANSACTION" : name === "commit" ? "COMMIT" : "ROLLBACK";
      const result = queueAdapterAction(`transaction:${name}:${occurrence}`, async () => {
        if (relationTransactionMethod) await relationTransactionMethod.call(adapter, currentRelation);
        else if (transactionMethod) await transactionMethod.call(adapter);
        else if (adapter) await adapter.execute(sql);
        this.transactionOpen = name === "begin";
      });
      if (this.options.execute) transactionScheduledOpen = name === "begin";
      return result;
    };
    const statementCallCounts = new Map<string, number>();
    const queueStatement = (name: string, query: string, fetchResult: boolean, autoBegin: boolean): string => {
      query = finalizeEmptyAliases(query);
      if (!adapter || !query) return query;
      const occurrence = statementCallCounts.get(name) ?? 0;
      statementCallCounts.set(name, occurrence + 1);
      const callKey = `${name}:${occurrence}`;
      const relationAllowsTransactions = adapter.autoBeginTransactionsForRelation?.(currentRelation) ?? adapter.autoBeginTransactions !== false;
      if (autoBegin && relationAllowsTransactions && !transactionScheduledOpen) queueTransactionAction("begin");
      const previousResult = this.statementCallResults.get(callKey);
      if (previousResult) {
        this.statementResults.set(name, {
          response: { code: query.match(/^\s*([A-Za-z]+)/)?.[1]?.toUpperCase() ?? "OK", rows_affected: previousResult.rowCount },
          table: fetchResult && (previousResult.columns.length > 0 || previousResult.rows.length > 0) ? queryResultTable(previousResult) : null,
        });
        return query;
      }
      const operationKey = `statement:${callKey}`;
      if (!this.pendingOperations.has(operationKey)) {
        this.pendingOperations.set(operationKey, {
          kind: "query",
          run: async () => {
            const result = await adapter.execute(query, { fetch: true });
            if (queryChangesRelationMetadata(query)) clearRelationCache();
            this.statementCallResults.set(callKey, result);
            this.queryResults.set(query, result);
          },
        });
      }
      this.statementResults.set(name, {
        response: { code: query.match(/^\s*([A-Za-z]+)/)?.[1]?.toUpperCase() ?? "OK", rows_affected: 0 },
        table: null,
      });
      return query;
    };
    const queueQuery = (query: string, applyEmptyRewrite = true): string => {
      query = finalizeEmptyAliases(query, applyEmptyRewrite);
      if (!adapter || this.queryResults.has(query)) return query;
      const key = "query:" + query;
      if (this.pendingOperations.has(key)) return query;
      this.pendingOperations.set(key, {
        kind: "query",
        run: async () => {
          const result = await adapter.execute(query, { fetch: true });
          if (queryChangesRelationMetadata(query)) clearRelationCache();
          this.queryResults.set(query, result);
        },
      });
      return query;
    };
    const createSchema = (value: unknown): string => {
      if (!adapter) return "";
      const schema =
        typeof value === "string"
          ? value
          : typeof value === "object" && value !== null && typeof (value as Record<string, unknown>).schema === "string"
            ? ((value as Record<string, unknown>).schema as string)
            : "";
      if (!schema) return "";
      return queueAdapterAction("action:create-schema:" + schema, () => adapter.createSchema(schema));
    };
    const dropRelation = (value: unknown): string => {
      if (!adapter) return "";
      const parts = relationPartsFrom(value);
      if (!parts) return "";
      const key = relationKey(parts);
      return queueAdapterAction("action:drop-relation:" + key, async () => {
        await adapter.dropRelation(parts);
        clearCachedRelation(key);
      });
    };
    const dropSchema = (value: unknown): string => {
      if (!adapter) return "";
      const schema =
        typeof value === "string"
          ? value
          : typeof value === "object" && value !== null && typeof (value as Record<string, unknown>).schema === "string"
            ? ((value as Record<string, unknown>).schema as string)
            : "";
      if (!schema) return "";
      return queueAdapterAction("action:drop-schema:" + schema, async () => {
        await adapter.dropSchema(schema);
        clearRelationCache();
      });
    };
    const renameRelation = (...args: unknown[]): string => {
      if (!adapter) return "";
      const from = relationPartsFrom(positionalOrKeyword(args, 0, "from_relation"));
      const to = relationPartsFrom(positionalOrKeyword(args, 1, "to_relation"));
      if (!from || !to) return "";
      const fromKey = relationKey(from);
      const toKey = relationKey(to);
      return queueAdapterAction("action:rename-relation:" + fromKey + ":" + toKey, async () => {
        await adapter.renameRelation(from, to);
        clearCachedRelation(fromKey);
        clearCachedRelation(toKey);
      });
    };
    const cacheDroppedRelation = (value: unknown): string => {
      const parts = relationPartsFrom(value);
      if (!parts) return "";
      const key = relationKey(parts);
      clearCachedRelation(key);
      return "";
    };
    const cacheRenamedRelation = (...args: unknown[]): string => {
      const from = relationPartsFrom(positionalOrKeyword(args, 0, "from_relation"));
      const to = relationPartsFrom(positionalOrKeyword(args, 1, "to_relation"));
      if (!from || !to) return "";
      const fromKey = relationKey(from);
      const toKey = relationKey(to);
      clearCachedRelation(fromKey);
      clearCachedRelation(toKey);
      return "";
    };
    const expandTargetColumnTypes = (...args: unknown[]): string => {
      if (!adapter) return "";
      const from = relationPartsFrom(positionalOrKeyword(args, 0, "from_relation"));
      const to = relationPartsFrom(positionalOrKeyword(args, 1, "to_relation"));
      if (!from || !to) return "";
      const fromKey = relationKey(from);
      const toKey = relationKey(to);
      return queueAdapterAction("action:expand-column-types:" + fromKey + ":" + toKey, async () => {
        await adapter.expandTargetColumnTypes(from, to);
        this.relationColumnResults.delete(toKey);
        this.options.relationCache?.columns.delete(toKey);
        this.options.relationCache?.columnsCachedAt?.delete(toKey);
      });
    };
    const getMissingColumns = (...args: unknown[]): DbtColumn[] => {
      const sourceColumns = columnsInRelation(args[0]);
      const targetColumns = columnsInRelation(args[1]);
      const targetNames = new Set(targetColumns.map((column) => column.name));
      return sourceColumns.filter((column) => !targetNames.has(column.name));
    };
    const adapterGetRelation = (...args: unknown[]): DbtRelation | null => {
      if (this.options.emptyIntrospection) return null;
      const relationArgument = args[0];
      const directRelation = relationPartsFrom(relationArgument);
      if (directRelation) {
        const base = relationArgument instanceof DbtRelation ? relationArgument : undefined;
        const existing = lookupRelation(directRelation, base);
        if (existing || this.options.execute) return existing;
        return relationObject(directRelation, base?.type ?? null, undefined, base);
      }
      const database = positionalOrKeyword(args, 0, "database");
      const schema = positionalOrKeyword(args, 1, "schema");
      const identifier = positionalOrKeyword(args, 2, "identifier");
      if (typeof identifier !== "string") return null;
      const parts: RelationParts = { identifier };
      if (typeof database === "string" || database === null) parts.database = database;
      if (typeof schema === "string") parts.schema = schema;
      const existing = lookupRelation(parts);
      return existing ?? (this.options.execute ? null : relationObject(parts));
    };
    const loadRelation = (value: unknown): DbtRelation | null => {
      const parts = relationPartsFrom(value);
      const isDeferredRelation =
        parts && this.options.defer
          ? [...(this.options.deferredRelations?.values() ?? [])].some((entry) => relationKey(entry.relation) === relationKey(parts))
          : false;
      if (isDeferredRelation && value instanceof DbtRelation) return value;
      return parts ? lookupRelation(parts, value instanceof DbtRelation ? value : undefined) : null;
    };
    const relationCreate = (...args: unknown[]): DbtRelation => {
      const database = positionalOrKeyword(args, 0, "database");
      const schema = positionalOrKeyword(args, 1, "schema");
      const identifier = positionalOrKeyword(args, 2, "identifier");
      const type = positionalOrKeyword(args, 3, "type");
      const parts: RelationParts = { identifier: typeof identifier === "string" ? identifier : "" };
      if (typeof database === "string" || database === null) parts.database = database;
      if (typeof schema === "string") parts.schema = schema;
      return relationObject(parts, typeof type === "string" ? type : null);
    };
    const target = {
      ...(profile?.target ?? {}),
      name: profile?.targetName ?? "default",
      type: profile?.adapterType ?? "duckdb",
      schema: profile?.schema ?? node.schema,
      database: profile?.database ?? node.database ?? null,
      ...(profile ? { threads: profile.threads } : {}),
    };
    const configKeyAliases: Record<string, string> = {
      "pre-hook": "preHook",
      pre_hook: "preHook",
      "post-hook": "postHook",
      post_hook: "postHook",
      incremental_strategy: "incrementalStrategy",
      unique_key: "uniqueKey",
      merge_update_columns: "mergeUpdateColumns",
      merge_exclude_columns: "mergeExcludeColumns",
      on_schema_change: "onSchemaChange",
      full_refresh: "fullRefresh",
      persist_docs: "persistDocs",
      event_time: "eventTime",
      batch_size: "batchSize",
      concurrent_batches: "concurrentBatches",
      latest_version_pointer: "latestVersionPointer",
      static_analysis: "staticAnalysis",
    };
    const configValue = (key: unknown): unknown => {
      if (typeof key !== "string") return undefined;
      const normalizedKey = configKeyAliases[key] ?? key;
      const override = node.testType === "generic" ? node.testConfigOverrides : undefined;
      if (override && Object.hasOwn(override, normalizedKey)) return override[normalizedKey];
      return config[normalizedKey] ?? config[key];
    };
    const requiredConfigValue = (key: unknown, value: unknown, kind: "config" | "meta"): unknown => {
      if (typeof key !== "string" || key.trim().length === 0) {
        throw new DbtError(`config.${kind}_require() requires a non-empty configuration name`, {
          code: "INVALID_CONFIG_REQUIRE",
          filePath: node.originalFilePath,
        });
      }
      if (value === undefined || value === null) {
        throw new DbtError(`Required ${kind} configuration ${JSON.stringify(key)} was not provided for ${node.name}`, {
          code: "MISSING_REQUIRED_CONFIG",
          filePath: node.originalFilePath,
        });
      }
      return value;
    };
    const metaValue = (key: unknown): unknown => {
      if (typeof key !== "string") return undefined;
      const meta = config.meta;
      return typeof meta === "object" && meta !== null && !Array.isArray(meta) ? (meta as Record<string, unknown>)[key] : undefined;
    };
    const warnForMetaConfigAccess = (key: unknown, method: "get" | "require"): void => {
      if (typeof key !== "string" || key === "meta" || configValue(key) !== undefined) return;
      const meta = config.meta;
      if (typeof meta !== "object" || meta === null || Array.isArray(meta) || !Object.hasOwn(meta, key)) return;
      const metaMethod = method === "get" ? "meta_get" : "meta_require";
      const message = `The key '${key}' was not found using config.${method}('${key}'), but was detected as a custom config under 'meta'. Please use config.${metaMethod}('${key}') instead.`;
      emitDbtWarningOnce("ConfigGetFromMeta", message, `[WARNING]: ${message}`);
    };
    const configFunction = Object.assign(
      (...args: unknown[]): string => {
        const arg = args.find((entry) => typeof entry === "object" && entry !== null && !Array.isArray(entry));
        if (arg) {
          const updated = mergeModelConfig(config, arg as Record<string, unknown>);
          config = node.resourceType === "test" && node.testType === "generic" ? mergeDataTestConfig(config, updated, {}) : updated;
        }
        return "";
      },
      {
        get: (...args: unknown[]) => {
          const value = configValue(args[0]);
          warnForMetaConfigAccess(args[0], "get");
          return value === undefined ? positionalOrKeyword(args, 1, "default") : value;
        },
        require: (...args: unknown[]) => {
          const value = configValue(args[0]);
          warnForMetaConfigAccess(args[0], "require");
          return requiredConfigValue(args[0], value, "config");
        },
        meta_get: (...args: unknown[]) => {
          const value = metaValue(args[0]);
          return value === undefined ? positionalOrKeyword(args, 1, "default") : value;
        },
        meta_require: (...args: unknown[]) => requiredConfigValue(args[0], metaValue(args[0]), "meta"),
      },
    );
    const refFunction = (...args: unknown[]): DbtRelation => {
      const keywordArguments = args.at(-1);
      const hasKeywordOptions = typeof keywordArguments === "object" && keywordArguments !== null && !Array.isArray(keywordArguments);
      const keywords = hasKeywordOptions ? (keywordArguments as Record<string, unknown>) : {};
      const positional = hasKeywordOptions ? args.slice(0, -1) : args;
      const first = positional[0];
      const second = positional[1];
      const packageName = typeof second === "string" ? (typeof first === "string" ? first : undefined) : undefined;
      const modelName = typeof second === "string" ? second : typeof first === "string" ? first : undefined;
      const requestedVersion = positional[2] ?? keywords.version ?? keywords.v;
      if (requestedVersion !== undefined && typeof requestedVersion !== "string" && typeof requestedVersion !== "number") {
        throw new DbtError(`ref() version in ${node.name} must be a string or number`, { code: "INVALID_REF", filePath: node.originalFilePath });
      }
      if (!modelName) throw new DbtError(`ref() in ${node.name} requires a model name`, { code: "INVALID_REF", filePath: node.originalFilePath });
      const candidates = models.filter(
        (candidate) =>
          (candidate.resourceType === "model" || candidate.resourceType === "seed" || candidate.resourceType === "snapshot") && candidate.name === modelName,
      );
      const matchingCandidates = selectRefCandidates(candidates, this.options.discovered.project, node.packageName, packageName);
      const hasVersionedModel = matchingCandidates.some((candidate) => candidate.resourceType === "model" && candidate.version !== undefined);
      const targetModel =
        requestedVersion !== undefined
          ? matchingCandidates.find(
              (candidate) => candidate.resourceType === "model" && candidate.version !== undefined && String(candidate.version) === String(requestedVersion),
            )
          : (matchingCandidates.find((candidate) => candidate.version === undefined) ??
            matchingCandidates.find((candidate) => candidate.version !== undefined && String(candidate.version) === String(candidate.latestVersion)) ??
            (hasVersionedModel ? undefined : matchingCandidates[0]));
      if (!targetModel)
        throw new DbtError(
          `Model ${node.name} references unknown${requestedVersion === undefined ? "" : ` version ${JSON.stringify(requestedVersion)} of`} model ${packageName ? `${packageName}.` : ""}${modelName}`,
          { code: "REF_NOT_FOUND", filePath: node.originalFilePath },
        );
      const partitionValue = targetModel.config.partitionBy ?? targetModel.config.partition_by;
      const partitionConfig =
        typeof partitionValue === "object" && partitionValue !== null && !Array.isArray(partitionValue) ? (partitionValue as Record<string, unknown>) : {};
      const propagationTarget = targetModel.effectivePropagationTarget ?? targetModel.canonicalRelationAdapter;
      const targetAdapterType =
        targetModel.adapter ??
        (targetModel.config.adapter === undefined
          ? (this.options.profile?.adapterType ?? adapter?.type)
          : adapterTypeForNode(targetModel, this.options.profile));
      const targetProfile =
        this.options.profile && targetAdapterType
          ? targetAdapterType === this.options.profile.adapterType
            ? this.options.profile
            : profileForAdapterType(this.options.profile, targetAdapterType)
          : profile;
      const relationOwnerAdapterType = propagationTarget === "bigquery" ? "bigquery" : targetAdapterType;
      const relationRenderingAdapterType = this.options.profile?.adapterType ?? adapter?.type;
      const relationRenderingAdapter =
        (relationRenderingAdapterType ? this.options.adapters?.get(relationRenderingAdapterType) : undefined) ??
        adapter ??
        (relationOwnerAdapterType ? this.options.adapters?.get(relationOwnerAdapterType) : undefined);
      const ingestionEventTime =
        (propagationTarget === "bigquery" || relationOwnerAdapterType === "bigquery") &&
        targetModel.config.materialized !== "ephemeral" &&
        (partitionConfig.time_ingestion_partitioning === true || partitionConfig.timeIngestionPartitioning === true) &&
        typeof targetModel.config.eventTime === "string" &&
        typeof partitionConfig.field === "string" &&
        partitionConfig.field.toLowerCase() === targetModel.config.eventTime.toLowerCase();
      const eventTimeColumn = ingestionEventTime ? "_PARTITIONTIME" : targetModel.config.eventTime;
      const ref: DbtRef = packageName
        ? requestedVersion === undefined
          ? [modelName, packageName]
          : [modelName, packageName, requestedVersion]
        : requestedVersion === undefined
          ? [modelName]
          : [modelName, undefined, requestedVersion];
      if (!refs.some((entry) => JSON.stringify(entry) === JSON.stringify(ref))) refs.push(ref);
      const dependencyId = targetModel.uniqueId;
      if (!node.dependsOn.includes(dependencyId)) node.dependsOn.push(dependencyId);
      const relationOverride = this.options.relationOverrides?.get(targetModel.uniqueId);
      if (targetModel.config.materialized === "ephemeral") {
        const cteName = "__dbt__cte__" + targetModel.alias;
        const quotedCteName = relationRenderingAdapter?.quote(cteName) ?? quoteIdentifier(cteName);
        return eventTimeRelation({ identifier: cteName }, "cte", relationOverride ?? quotedCteName, eventTimeColumn);
      }
      const type = relationTypeForMaterialization(targetModel.config.materialized);
      let localRelation: RelationParts = {
        database: targetModel.database ?? targetProfile?.database ?? null,
        schema: targetModel.schema || targetProfile?.schema || "main",
        identifier: targetModel.alias,
      };
      const configQuotingValue = targetModel.config.quoting;
      const configQuoting =
        typeof configQuotingValue === "object" && configQuotingValue !== null && !Array.isArray(configQuotingValue)
          ? (configQuotingValue as Record<string, unknown>)
          : {};
      const defaultAdapterType = this.options.profile?.defaultAdapterType ?? this.options.profile?.adapterType ?? relationOwnerAdapterType;
      const effectiveRelationAdapterType = relationOwnerAdapterType ?? defaultAdapterType ?? adapter?.type ?? "duckdb";
      const targetProjectQuoting = projectQuotingPolicyForAdapter(
        this.options.discovered.project.config,
        effectiveRelationAdapterType,
        defaultAdapterType ?? effectiveRelationAdapterType,
      );
      const quoteByDefault = effectiveRelationAdapterType !== "snowflake" && effectiveRelationAdapterType !== "lakecompute";
      let targetQuotePolicy: Partial<RelationQuotePolicy> = {
        database: typeof configQuoting.database === "boolean" ? configQuoting.database : (targetProjectQuoting.database ?? quoteByDefault),
        schema: typeof configQuoting.schema === "boolean" ? configQuoting.schema : (targetProjectQuoting.schema ?? quoteByDefault),
        identifier: typeof configQuoting.identifier === "boolean" ? configQuoting.identifier : (targetProjectQuoting.identifier ?? quoteByDefault),
      };
      if (propagationTarget === "databricks") {
        localRelation = {
          database: localRelation.database?.toLowerCase() ?? null,
          schema: localRelation.schema?.toLowerCase() ?? "main",
          identifier: localRelation.identifier.toLowerCase(),
        };
        targetQuotePolicy = { database: false, schema: false, identifier: false };
      }
      if (relationOverride) return eventTimeRelation(localRelation, type, relationOverride, eventTimeColumn, targetQuotePolicy, relationRenderingAdapter);
      const stateRelation = this.options.deferredRelations?.get(targetModel.uniqueId);
      const selected = this.options.deferSelectedIds?.has(targetModel.uniqueId) ?? false;
      if (this.options.defer && stateRelation && !selected) {
        const deferred = eventTimeRelation(
          stateRelation.relation,
          stateRelation.type ?? type,
          stateRelation.relationName,
          eventTimeColumn,
          targetQuotePolicy,
          relationRenderingAdapter,
        );
        if (this.options.favorState) return deferred;
        if (this.options.execute && adapter) {
          const local = lookupRelation(localRelation);
          if (!this.relationMetadataResults.has(relationKey(localRelation)))
            return eventTimeRelation(localRelation, type, undefined, eventTimeColumn, targetQuotePolicy, relationRenderingAdapter);
          if (!local) return deferred;
        }
      }
      return eventTimeRelation(localRelation, type, undefined, eventTimeColumn, targetQuotePolicy, relationRenderingAdapter);
    };
    const sourceFunction = (sourceName: unknown, tableName: unknown): DbtRelation => {
      if (typeof sourceName !== "string" || typeof tableName !== "string")
        throw new DbtError("source() requires source and table names", { code: "INVALID_SOURCE_REF", filePath: node.originalFilePath });
      const definition = sourceDefinitions.get(`${node.packageName}.${sourceName}.${tableName}`);
      if (!definition)
        throw new DbtError(`Model ${node.name} references unknown source ${sourceName}.${tableName}`, {
          code: "SOURCE_NOT_FOUND",
          filePath: node.originalFilePath,
        });
      const source: [string, string] = [sourceName, tableName];
      if (!sources.some((entry) => entry[0] === sourceName && entry[1] === tableName)) sources.push(source);
      const sourceNodeId = `source.${node.packageName}.${sourceName}.${tableName}`;
      if (!node.dependsOn.includes(sourceNodeId)) node.dependsOn.push(sourceNodeId);
      const relationOverride = this.options.relationOverrides?.get(sourceNodeId);
      const sourceNode = this.options.discovered.sources.find((candidate) => candidate.uniqueId === sourceNodeId);
      const sourceAdapterType =
        sourceNode?.adapter ??
        (sourceNode?.config.adapter === undefined
          ? (this.options.profile?.adapterType ?? adapter?.type)
          : adapterTypeForNode(sourceNode, this.options.profile));
      const sourceProfile =
        this.options.profile && sourceAdapterType
          ? sourceAdapterType === this.options.profile.adapterType
            ? this.options.profile
            : profileForAdapterType(this.options.profile, sourceAdapterType)
          : profile;
      const sourceRenderingAdapterType = this.options.profile?.adapterType ?? adapter?.type;
      const sourceRenderingAdapter =
        (sourceRenderingAdapterType ? this.options.adapters?.get(sourceRenderingAdapterType) : undefined) ??
        adapter ??
        (sourceAdapterType ? this.options.adapters?.get(sourceAdapterType) : undefined);
      const externalSourceLocation =
        sourceAdapterType === "duckdb" && sourceNode ? duckdbExternalSourceLocation(sourceNode, definition, this.options.discovered.catalogs) : undefined;
      const sourceRelationAdapter =
        externalSourceLocation !== undefined && relationOverride === undefined && sourceAdapterType
          ? (this.options.adapters?.get(sourceAdapterType) ?? (adapter?.type === sourceAdapterType ? adapter : undefined))
          : sourceRenderingAdapter;
      const sourceQuoteByDefault = sourceAdapterType !== "snowflake" && sourceAdapterType !== "lakecompute";
      const defaultAdapterType =
        this.options.profile?.defaultAdapterType ?? this.options.profile?.adapterType ?? sourceAdapterType ?? sourceRenderingAdapterType ?? "duckdb";
      const sourceProjectQuoting = projectQuotingPolicyForAdapter(
        this.options.discovered.project.config,
        sourceAdapterType ?? defaultAdapterType,
        defaultAdapterType,
      );
      const sourceQuotePolicy: Partial<RelationQuotePolicy> = {
        database: sourceNode?.quoting?.database ?? sourceProjectQuoting.database ?? sourceQuoteByDefault,
        schema: sourceNode?.quoting?.schema ?? sourceProjectQuoting.schema ?? sourceQuoteByDefault,
        identifier: sourceNode?.quoting?.identifier ?? sourceProjectQuoting.identifier ?? sourceQuoteByDefault,
      };
      const sourceCatalogReference = sourceNode ? sourceCatalogReferenceName(sourceNode) : undefined;
      const sourceCatalogNameValue = sourceNode ? sourceCatalogName(sourceNode, this.options.discovered.catalogs, sourceAdapterType) : undefined;
      const sourceCatalog = sourceCatalogReference
        ? this.options.discovered.catalogs.find((entry) => entry.name.toLowerCase() === sourceCatalogReference.toLowerCase())
        : undefined;
      const sourceCatalogConfig = sourceCatalog?.config.duckdb ?? sourceCatalog?.config.default;
      const defaultCatalogSchema =
        sourceAdapterType === "duckdb" && typeof sourceCatalogConfig?.default_schema === "string" ? sourceCatalogConfig.default_schema.trim() : undefined;
      return eventTimeRelation(
        {
          database: sourceCatalogNameValue ?? sourceNode?.database ?? definition.database ?? sourceProfile?.database ?? null,
          schema:
            defaultCatalogSchema && sourceNode?.schemaExplicit !== true
              ? defaultCatalogSchema
              : (sourceNode?.schema ?? definition.schema ?? sourceProfile?.schema ?? "main"),
          identifier: sourceNode?.identifier ?? definition.identifier,
        },
        null,
        relationOverride ?? externalSourceLocation,
        definition.eventTime,
        sourceQuotePolicy,
        sourceRelationAdapter,
      );
    };
    const functionFunction = (nameValue: unknown, packageValue?: unknown): string => {
      if (typeof nameValue !== "string" || nameValue.trim().length === 0) {
        throw new DbtError("function() requires a function name", { code: "INVALID_FUNCTION_REF", filePath: node.originalFilePath });
      }
      const requestedPackage = typeof packageValue === "string" ? packageValue : undefined;
      const candidates = models.filter((candidate) => candidate.resourceType === "function" && candidate.name === nameValue);
      const functionNode =
        candidates.find((candidate) => candidate.packageName === (requestedPackage ?? node.packageName)) ??
        (requestedPackage === undefined ? candidates.find((candidate) => candidate.packageName === this.options.discovered.project.config.name) : undefined) ??
        (requestedPackage === undefined && candidates.length === 1 ? candidates[0] : undefined);
      const deferredEntry = [...(this.options.deferredRelations?.entries() ?? [])].find(
        ([, entry]) => entry.type === "function" && entry.name === nameValue && (requestedPackage === undefined || entry.packageName === requestedPackage),
      );
      if (!functionNode) {
        if (this.options.defer && deferredEntry) {
          const entry = deferredEntry[1];
          return entry.relationName ?? relationSql(entry.relation, adapter);
        }
        const qualifier = requestedPackage ? `${requestedPackage}.` : "";
        throw new DbtError(`Function ${qualifier}${nameValue} was not found`, { code: "FUNCTION_NOT_FOUND", filePath: node.originalFilePath });
      }
      const reference: [string, string?] = requestedPackage ? [functionNode.name, requestedPackage] : [functionNode.name];
      if (!functionRefs.some((entry) => JSON.stringify(entry) === JSON.stringify(reference))) functionRefs.push(reference);
      if (!node.dependsOn.includes(functionNode.uniqueId)) node.dependsOn.push(functionNode.uniqueId);
      const localRelation: RelationParts = {
        database: functionNode.database ?? profile?.database ?? null,
        schema: functionNode.schema || profile?.schema || "main",
        identifier: functionNode.alias,
      };
      const stateRelation = this.options.deferredRelations?.get(functionNode.uniqueId);
      const selected = this.options.deferSelectedIds?.has(functionNode.uniqueId) ?? false;
      if (this.options.defer && stateRelation && !selected) {
        return stateRelation.relationName ?? relationSql(stateRelation.relation, adapter);
      }
      return relationSql(localRelation, adapter);
    };
    const getWhereSubquery = (value: unknown): string => {
      const parts = relationPartsFrom(value);
      const relation = value instanceof DbtRelation ? value.render() : typeof value === "string" ? value : parts ? relationSql(parts, adapter) : "";
      if (!relation) throw new DbtError("get_where_subquery() requires a relation", { code: "INVALID_DATA_TEST_CONFIG", filePath: node.originalFilePath });
      const override = node.testType === "generic" ? node.testConfigOverrides : undefined;
      const whereValue = override && Object.hasOwn(override, "where") ? override.where : config.where;
      if (whereValue === undefined || whereValue === null) return relation;
      if (typeof whereValue !== "string") {
        throw new DbtError("Data test where must be a non-empty SQL string", { code: "INVALID_DATA_TEST_CONFIG", filePath: node.originalFilePath });
      }
      if (whereValue.trim().length === 0) return relation;
      return `(select * from ${relation} where ${whereValue}) dbt_subquery`;
    };
    const generateSchemaName = (customSchemaName: unknown): string => {
      const defaultSchema = profile?.schema ?? node.schema;
      if (customSchemaName === undefined || customSchemaName === null) return defaultSchema;
      const customSchema = String(customSchemaName).trim();
      return customSchema ? `${defaultSchema}_${customSchema}` : defaultSchema;
    };
    const generateSchemaNameForEnv = (customSchemaName: unknown): string => {
      const defaultSchema = profile?.schema ?? node.schema;
      if (profile?.targetName === "prod" && customSchemaName !== undefined && customSchemaName !== null) {
        const customSchema = String(customSchemaName).trim();
        if (customSchema) return customSchema;
      }
      return defaultSchema;
    };
    const graphSources = this.graph.sources as Record<string, Record<string, unknown>>;
    const storedModel = this.graphNodes[node.uniqueId] ??
      graphSources[node.uniqueId] ?? { name: node.name, resource_type: node.resourceType, unique_id: node.uniqueId };
    const storedModelConfig =
      typeof storedModel.config === "object" && storedModel.config !== null && !Array.isArray(storedModel.config)
        ? (storedModel.config as Record<string, unknown>)
        : {};
    const currentModel = {
      ...storedModel,
      database: node.database,
      schema: node.schema,
      alias: node.alias,
      tags: node.tags,
      config: { ...storedModelConfig, ...config },
      batch: this.options.microbatch
        ? {
            id: this.options.microbatch.id,
            event_time_start: microbatchJinjaDateTime(this.options.microbatch.eventTimeStart),
            event_time_end: microbatchJinjaDateTime(this.options.microbatch.eventTimeEnd),
          }
        : null,
    };
    const invocationFlags = flagsContext(this.options);
    const jinjaNamespaces = new WeakSet<object>();
    const debugCallback = function (this: RuntimeJinjaContext, ...args: unknown[]): string {
      if (process.env.DBT_ENGINE_MACRO_DEBUGGING?.trim().toLowerCase() !== "write") return "";
      const debugArgument = args[args.length - 1];
      const frame =
        typeof debugArgument === "object" && debugArgument !== null && Object.hasOwn(debugArgument, dbtDebugFrameMarker)
          ? (debugArgument as Record<string, unknown>)[dbtDebugFrameMarker]
          : undefined;
      return jinjaDebugSnapshot(this, frame);
    };
    dbtDebugCallbacks.add(debugCallback);
    const context = {
      debug: debugCallback,
      execute: this.options.execute ?? false,
      varargs: [],
      kwargs: {},
      namespace: (...args: unknown[]) => {
        const value = createJinjaNamespace(args);
        jinjaNamespaces.add(value);
        return value;
      },
      dict: createJinjaDictFunction(),
      dbt_namespace_set: (targetValue: unknown, attributeValue: unknown, value: unknown) => {
        if (typeof targetValue !== "object" || targetValue === null || !jinjaNamespaces.has(targetValue)) {
          throw new DbtError("Jinja namespace attribute assignment requires an object created by namespace()", {
            code: "INVALID_JINJA_NAMESPACE_ASSIGNMENT",
            filePath: node.originalFilePath,
          });
        }
        Object.defineProperty(targetValue, String(attributeValue), { configurable: true, enumerable: true, writable: true, value });
        return null;
      },
      dbt_dict: (...values: unknown[]) => {
        const result: Record<string, unknown> = {};
        for (let index = 0; index + 1 < values.length; index += 2) result[String(values[index])] = values[index + 1];
        return result;
      },
      dbt_update: (targetValue: unknown, update: unknown) => {
        if (typeof targetValue === "object" && targetValue !== null && typeof update === "object" && update !== null) Object.assign(targetValue, update);
        return targetValue;
      },
      dbt_append: (targetValue: unknown, value: unknown) => {
        if (Array.isArray(targetValue)) targetValue.push(value);
        return null;
      },
      dbt_format: (value: unknown, ...args: unknown[]) => {
        let index = 0;
        return String(value).replace(/\{\}/g, () => String(args[index++] ?? ""));
      },
      dbt: {
        type_string: () => "VARCHAR",
        type_int: () => "INTEGER",
        type_bigint: () => "BIGINT",
        type_numeric: () => "DECIMAL",
        type_float: () => "DOUBLE",
        type_boolean: () => "BOOLEAN",
        type_timestamp: () => "TIMESTAMP",
        type_date: () => "DATE",
        concat: (values: unknown) => (Array.isArray(values) ? `concat(${values.map(String).join(", ")})` : `concat(${String(values)})`),
        hash: (value: unknown) => `md5(${String(value)})`,
        safe_cast: (value: unknown, type: unknown) => `try_cast(${String(value)} as ${String(type)})`,
        date: (value: unknown) => `cast(${String(value)} as date)`,
        current_timestamp: () => "current_timestamp",
      },
      equals: (left: unknown, right: unknown) => {
        const leftSql = String(left);
        const rightSql = String(right);
        if (invocationFlags.enable_truthy_nulls_equals_macro !== true) return `${leftSql} = ${rightSql}`;
        if (adapter?.type === "spark" || adapter?.type === "databricks") return `${leftSql} <=> ${rightSql}`;
        if (adapter?.type === "clickhouse") return `(${leftSql} = ${rightSql} OR (${leftSql} IS NULL AND ${rightSql} IS NULL))`;
        return `${leftSql} IS NOT DISTINCT FROM ${rightSql}`;
      },
      api: { Relation: { create: relationCreate } },
      info_schema: (value?: unknown) => {
        const name =
          typeof value === "string"
            ? value
                .trim()
                .replace(/^dbt\./i, "")
                .toLowerCase()
            : "";
        const relation = this.options.infoSchemaTables?.get(name);
        if (!relation) {
          const available = [...(this.options.infoSchemaTables?.keys() ?? [])].sort();
          throw new DbtError(`Information Schema view ${JSON.stringify(name || value)} is not available. Available views: ${available.join(", ") || "none"}`, {
            code: "INFO_SCHEMA_VIEW_NOT_FOUND",
            filePath: node.originalFilePath,
          });
        }
        return adapter?.quote(relation) ?? quoteIdentifier(relation);
      },
      target,
      schema: profile?.schema ?? node.schema,
      this: relationObject(
        currentRelation,
        node.config.materialized === "ephemeral" ? "cte" : relationTypeForMaterialization(node.config.materialized),
        this.options.thisOverride,
        undefined,
        emptyRelationRendering(currentRelation, useV2EmptySqlRewrite),
      ),
      model: currentModel,
      node: currentModel,
      connection_name: this.options.threadId ?? "Thread-1",
      get_where_subquery: getWhereSubquery,
      generate_schema_name: generateSchemaName,
      generate_schema_name_for_env: generateSchemaNameForEnv,
      graph: this.graph,
      builtins: { config: configFunction, ref: refFunction, source: sourceFunction },
      project_name: this.options.discovered.project.config.name,
      dbt_version: DBT_VERSION,
      invocation_id: this.options.invocationId ?? process.env.DBT_INVOCATION_ID ?? "",
      run_started_at: new DbtDateTime(new Date((this.options.invocationStartedAt ?? new Date()).getTime()), "UTC"),
      now: () => Date.now() / 1000,
      thread_id: this.options.threadId ?? "Thread-1",
      dbt_metadata_envs: dbtMetadataEnvs(),
      fromjson: (...args: unknown[]) => serializeWithDefault(positionalOrKeyword(args, 1, "default"), () => JSON.parse(String(args[0])) as unknown, "fromjson"),
      fromyaml: (...args: unknown[]) => serializeWithDefault(positionalOrKeyword(args, 1, "default"), () => parseYaml(String(args[0])) as unknown, "fromyaml"),
      tojson: (...args: unknown[]) => serializeWithDefault(positionalOrKeyword(args, 1, "default"), () => JSON.stringify(args[0]) ?? "null", "tojson"),
      toyaml: (...args: unknown[]) => serializeWithDefault(positionalOrKeyword(args, 1, "default"), () => stringifyYaml(args[0], { lineWidth: 0 }), "toyaml"),
      local_md5: (value: unknown) => createHash("md5").update(String(value)).digest("hex"),
      set: (...args: unknown[]) => {
        const fallback = positionalOrKeyword(args, 1, "default");
        try {
          return [...new Set(iterableValues(args[0], "set"))];
        } catch (error) {
          if (fallback !== undefined) return fallback;
          if (error instanceof DbtError) return null;
          throw error;
        }
      },
      set_strict: (value: unknown) => [...new Set(iterableValues(value, "set_strict"))],
      zip: (...args: unknown[]) => {
        const keywords = args.at(-1);
        const values =
          typeof keywords === "object" && keywords !== null && !Array.isArray(keywords) && Object.hasOwn(keywords, "default") ? args.slice(0, -1) : args;
        const fallback = positionalOrKeyword(args, values.length, "default");
        try {
          if (values.length === 0) return [];
          const sequences = values.map((value) => iterableValues(value, "zip"));
          const length = Math.min(...sequences.map((sequence) => sequence.length));
          return Array.from({ length }, (_unused, index) => sequences.map((sequence) => sequence[index]));
        } catch (error) {
          if (fallback !== undefined) return fallback;
          if (error instanceof DbtError) return null;
          throw error;
        }
      },
      zip_strict: (...values: unknown[]) => {
        const sequences = values.map((value) => iterableValues(value, "zip_strict"));
        const length = values.length === 0 ? 0 : Math.min(...sequences.map((sequence) => sequence.length));
        return Array.from({ length }, (_unused, index) => sequences.map((sequence) => sequence[index]));
      },
      flags: invocationFlags,
      ...(this.options.which === "run-operation" ? {} : { selected_resources: [...(this.options.selectedResources ?? [])] }),
      config: configFunction,
      ref: refFunction,
      source: sourceFunction,
      function: functionFunction,
      load_relation: loadRelation,
      var: varFunction,
      doc: (...args: unknown[]) => {
        const name = args[0];
        const requestedPackage = positionalOrKeyword(args, 1, "package");
        if (typeof name !== "string")
          throw new DbtError("doc() requires a documentation block name", { code: "DOC_BLOCK_NOT_FOUND", filePath: node.originalFilePath });
        const block = findDocsBlock(
          this.options.discovered.docs,
          name,
          node.packageName,
          this.options.discovered.project.config.name,
          typeof requestedPackage === "string" ? requestedPackage : undefined,
        );
        if (!block)
          throw new DbtError(`Documentation block ${JSON.stringify(name)} was not found`, { code: "DOC_BLOCK_NOT_FOUND", filePath: node.originalFilePath });
        return block.contents;
      },
      env_var: (...args: unknown[]) => {
        const name = args[0];
        const fallback = positionalOrKeyword(args, 1, "default");
        if (typeof name !== "string")
          throw new DbtError("env_var() requires an environment variable name", { code: "INVALID_ENV_VAR", filePath: node.originalFilePath });
        if (isDbtSecretEnvironmentVariable(name)) {
          throw new DbtError("Secret environment variables are only available in profiles.yml and package configuration", {
            code: "SECRET_ENV_VAR_NOT_ALLOWED",
            filePath: node.originalFilePath,
          });
        }
        if (!this.options.discovered.projectEnvVars.includes(name)) this.options.discovered.projectEnvVars.push(name);
        const value =
          this.options.environmentVariables && Object.hasOwn(this.options.environmentVariables, name)
            ? this.options.environmentVariables[name]
            : process.env[name];
        if (value !== undefined) return value;
        if (fallback !== undefined) return fallback;
        throw new DbtError(`Environment variable ${JSON.stringify(name)} was not set`, { code: "MISSING_ENV_VAR", filePath: node.originalFilePath });
      },
      log: (...args: unknown[]) => {
        writeJinjaLog(
          this.options.discovered.project.root,
          String(args[0] ?? ""),
          positionalOrKeyword(args, 1, "info") === true,
          positionalOrKeyword(args, 1, "info") === true,
        );
        return "";
      },
      print: (...args: unknown[]) => {
        if (flagsContext(this.options).PRINT !== false) {
          writeJinjaLog(this.options.discovered.project.root, String(args[0] ?? ""), true, true, true);
        }
        return "";
      },
      return: (value: unknown) => {
        if (macroCallDepth > 0) throw new MacroReturnSignal(value);
        return value;
      },
      is_incremental: () =>
        typeof this.options.macroOverrides?.is_incremental === "boolean"
          ? this.options.macroOverrides.is_incremental
          : (node.config.materialized === "incremental" || node.config.materialized === "distributed_incremental") &&
            this.options.incrementalModels?.has(node.uniqueId) === true,
      run_query: (...args: unknown[]) => {
        if (typeof args[0] !== "string" && !(args[0] instanceof String)) return null;
        const query = String(args[0]).trim();
        if (!query) return null;
        if (this.options.symbolicIntrospection) {
          return queryResultTable({ columns: ["your_column"], rows: [["your_value"]], rowCount: 1 });
        }
        if (!this.options.execute) {
          return null;
        }
        assertCompileIntrospectionAllowed();
        const executedQuery = queueQuery(query, false);
        if (!runQueries.includes(executedQuery)) runQueries.push(executedQuery);
        const result = this.queryResults.get(executedQuery);
        if (result && result.columns.length === 0 && result.rows.length === 0) return null;
        return queryResultTable(result ?? { columns: [], rows: [], rowCount: 0 });
      },
      statement: (...args: unknown[]) => {
        const name = typeof args[0] === "string" ? args[0] : "statement";
        const keywordArguments = args.at(-1);
        const fetchResult = positionalOrKeyword(args, 1, "fetch_result") === true;
        const autoBegin = positionalOrKeyword(args, 2, "auto_begin") !== false;
        const caller =
          typeof keywordArguments === "object" && keywordArguments !== null && !Array.isArray(keywordArguments)
            ? (keywordArguments as Record<string, unknown>).caller
            : undefined;
        const query = typeof caller === "function" ? finalizeEmptyAliases(String((caller as () => unknown)()).trim()) : "";
        if (this.options.symbolicIntrospection) {
          this.statementResults.set(name, {
            response: {},
            table: queryResultTable({ columns: ["your_column"], rows: [["your_value"]], rowCount: 1 }),
          });
          return "";
        }
        if (!this.options.execute || !query) {
          this.statementResults.set(name, { response: {}, table: null });
          return "";
        }
        if (fetchResult) assertCompileIntrospectionAllowed();
        if (!runQueries.includes(query)) runQueries.push(query);
        queueStatement(name, query, fetchResult, autoBegin);
        return "";
      },
      load_result: (name: unknown) => (typeof name === "string" ? this.statementResults.get(name) : undefined),
      store_result: (name: unknown, response: unknown, table: unknown) => {
        if (typeof name !== "string") return "";
        const normalizedResponse = typeof response === "object" && response !== null && !Array.isArray(response) ? (response as Record<string, unknown>) : {};
        const normalizedTable = typeof table === "object" && table !== null && !Array.isArray(table) ? (table as Record<string, unknown>) : null;
        this.statementResults.set(name, { response: normalizedResponse, table: normalizedTable });
        return "";
      },
      adapter: {
        type: () => profile?.adapterType ?? "duckdb",
        quote: (value: string) => adapter?.quote(value) ?? quoteIdentifier(value),
        render_relation: (value: unknown) => {
          const parts = relationPartsFrom(value);
          return parts ? relationSql(parts, adapter) : "";
        },
        get_relation: adapterGetRelation,
        get_columns_in_relation: (value: unknown) => columnsInRelation(value),
        get_missing_columns: getMissingColumns,
        create_schema: createSchema,
        drop_schema: dropSchema,
        drop_relation: dropRelation,
        rename_relation: renameRelation,
        cache_dropped: cacheDroppedRelation,
        cache_renamed: cacheRenamedRelation,
        expand_target_column_types: expandTargetColumnTypes,
        get_columns_in_table: (...args: unknown[]) => {
          const schema = positionalOrKeyword(args, 0, "schema_name");
          const identifier = positionalOrKeyword(args, 1, "table_name");
          if (typeof identifier !== "string") return [];
          return columnsInRelation({
            database: profile?.database ?? null,
            schema: typeof schema === "string" ? schema : (profile?.schema ?? node.schema),
            identifier,
          });
        },
        already_exists: (...args: unknown[]) => {
          const schema = positionalOrKeyword(args, 0, "schema");
          const identifier = positionalOrKeyword(args, 1, "table");
          if (typeof identifier !== "string") return false;
          const parts: RelationParts = {
            database: profile?.database ?? null,
            schema: typeof schema === "string" ? schema : (profile?.schema ?? node.schema),
            identifier,
          };
          return lookupRelation(parts) !== null;
        },
        dispatch: (name: string) => name,
        begin: () => queueTransactionAction("begin"),
        commit: () => queueTransactionAction("commit"),
        rollback: () => queueTransactionAction("rollback"),
      },
      exceptions: {
        raise_compiler_error: (message: unknown) => {
          throw new DbtError(String(message), { code: "COMPILER_ERROR", filePath: node.originalFilePath });
        },
        warn: (message: unknown) => {
          emitDbtWarning("JinjaLogWarning", String(message));
          return "";
        },
      },
      modules: dbtJinjaModules,
      validation: dbtValidationModule,
      dbt_datetime_arithmetic: dbtDateTimeArithmetic,
      run_hooks: (...args: unknown[]) => {
        if (!this.options.execute) return "";
        const value = args[0];
        const requestedInsideTransaction = positionalOrKeyword(args, 1, "inside_transaction");
        const hasTransactionFilter = requestedInsideTransaction !== undefined;
        const insideTransaction = requestedInsideTransaction !== false;
        const hooks = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
        const applicableHooks = hooks.filter((hook) => {
          const transaction = typeof hook === "object" && hook !== null && !Array.isArray(hook) ? (hook as Record<string, unknown>).transaction : undefined;
          const hookInsideTransaction = transaction === undefined ? true : transaction === true;
          return !hasTransactionFilter || hookInsideTransaction === insideTransaction;
        });
        if (hasTransactionFilter && !insideTransaction && applicableHooks.length > 0 && transactionScheduledOpen) queueTransactionAction("commit");
        let hookIndex = 0;
        for (const hook of applicableHooks) {
          const hookTransaction = typeof hook === "object" && hook !== null && !Array.isArray(hook) ? (hook as Record<string, unknown>).transaction : undefined;
          const hookInsideTransaction = hasTransactionFilter ? insideTransaction : hookTransaction === undefined ? true : hookTransaction === true;
          const script =
            typeof hook === "string"
              ? hook
              : typeof hook === "object" && hook !== null && typeof (hook as Record<string, unknown>).sql === "string"
                ? String((hook as Record<string, unknown>).sql)
                : "";
          if (!script.trim()) continue;
          const renderedHook = this.render(node, script, contextOverrides ?? this.options.contextOverrides, true, false, undefined, true);
          const query = renderedHook.sql.trim();
          if (query) {
            if (!runQueries.includes(query)) runQueries.push(query);
            hookIndex += 1;
            if (!hookInsideTransaction && transactionScheduledOpen) queueTransactionAction("commit");
            queueStatement(`__hook_${hookInsideTransaction ? "in" : "out"}_${hookIndex}`, query, false, hookInsideTransaction);
          }
        }
        return "";
      },
      ...(this.options.contextOverrides ?? {}),
      ...(contextOverrides ?? {}),
    };

    try {
      const adapterType = profile?.adapterType ?? "duckdb";
      const overriddenSource = overrideMacroCalls(source, this.options.macroOverrides ?? {});
      const packageSource = rewriteMacroCalls(overriddenSource, node.packageName, this.macroCatalog, this.options.discovered.project.config.name);
      const template = prepareTemplate(
        this.macros + "\n" + packageSource,
        adapterType,
        this.macros,
        this.options.discovered.project.config.name,
        this.options.discovered.project.config.dispatch,
      );
      const templateExtensions = (this.environment as nunjucks.Environment & { extensionsList?: nunjucks.Extension[] }).extensionsList ?? [];
      warnForNestedJinjaReturns(template, templateExtensions);
      let nativeReturnValue: unknown;
      let hasNativeReturnValue = false;
      const capture = captureMacroReturn
        ? (value: unknown): void => {
            nativeReturnValue = value;
            hasNativeReturnValue = true;
          }
        : undefined;
      const renderedTemplate = new nunjucks.Template(template, this.environment, node.originalFilePath);
      const sql = renderWithNativeMacroReturns(() => renderedTemplate.render(context), capture);
      const finalizedSql = finalizeEmptyAliases(sql);
      const renderedConfig =
        node.resourceType === "test" && node.testType === "generic" && node.testConfigOverrides
          ? mergeDataTestConfig(node.testConfigBase ?? {}, config, node.testConfigOverrides)
          : config;
      const resolvedConfig =
        node.resourceType === "model"
          ? resolveCatalogModelConfig(
              renderedConfig,
              this.options.discovered.catalogs,
              node.adapter ?? adapterTypeForNode(node, profile),
              node.originalFilePath,
            )
          : renderedConfig;
      return {
        sql: preserveWhitespace ? finalizedSql : finalizedSql.trim(),
        runQueries: runQueries.map((query) => finalizeEmptyAliases(query)),
        refs,
        sources,
        functionRefs,
        config: resolvedConfig,
        ...(hasNativeReturnValue ? { nativeReturnValue } : {}),
      };
    } catch (error) {
      if (error instanceof DbtError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      const templatePathPrefix = `(${node.originalFilePath})`;
      const detail = message.startsWith(templatePathPrefix) ? message.slice(templatePathPrefix.length).trimStart() : message;
      throw new DbtError(`Could not render ${node.originalFilePath}: ${detail}`, {
        code: "TEMPLATE_RENDER_ERROR",
        filePath: node.originalFilePath,
        cause: error,
      });
    }
  }

  async renderExecuting(node: DbtNode, source = node.rawCode, contextOverrides?: Record<string, unknown>): Promise<RenderedModel> {
    if (!this.options.execute)
      throw new DbtError("Execution rendering requires execute mode", { code: "RENDER_EXECUTION_REQUIRED", filePath: node.originalFilePath });
    const adapter = this.options.adapter;
    if (!adapter) throw new DbtError("Execution rendering requires a database adapter", { code: "ADAPTER_NOT_FOUND", filePath: node.originalFilePath });
    this.queryResults.clear();
    this.statementResults.clear();
    this.statementCallResults.clear();
    this.relationMetadataResults.clear();
    this.relationColumnResults.clear();
    this.pendingOperations.clear();
    this.completedAdapterActions.clear();
    this.transactionOpen = false;
    let rendered = this.render(node, source, contextOverrides);
    let executedQueries = 0;
    let executedAdapterRequests = 0;
    while (true) {
      const operations = [...this.pendingOperations.values()];
      this.pendingOperations.clear();
      if (operations.length === 0) return { ...rendered, runQueries: [...this.queryResults.keys()] };
      for (const operation of operations) {
        if (operation.kind === "query") {
          executedQueries += 1;
          if (executedQueries > 100)
            throw new DbtError("Jinja rendering for " + node.name + " produced more than 100 distinct run_query statements", {
              code: "RUN_QUERY_LIMIT",
              filePath: node.originalFilePath,
            });
        } else {
          executedAdapterRequests += 1;
          if (executedAdapterRequests > 100)
            throw new DbtError("Jinja rendering for " + node.name + " requested more than 100 distinct adapter operations", {
              code: "JINJA_ADAPTER_REQUEST_LIMIT",
              filePath: node.originalFilePath,
            });
        }
        await operation.run();
      }
      rendered = this.render(node, source, contextOverrides);
    }
  }

  renderYamlWithNativeValues(
    node: DbtNode,
    source: string,
    contextOverrides?: Record<string, unknown>,
  ): { sql: string; nativeValues: ReadonlyMap<string, unknown> } {
    const nativeValues = new Map<string, unknown>();
    this.yamlNativeCaptures = nativeValues;
    try {
      return {
        sql: this.render(node, source, contextOverrides, false, true).sql,
        nativeValues,
      };
    } finally {
      this.yamlNativeCaptures = undefined;
    }
  }
}

interface JinjaOutputExpression {
  bodyStart: number;
  bodyEnd: number;
  closeEnd: number;
}

function jinjaOutputExpressionAt(source: string, start: number): JinjaOutputExpression | undefined {
  const bodyStart = start + (source[start + 2] === "-" ? 3 : 2);
  let index = bodyStart;
  let quote: string | undefined;
  let escaped = false;
  let nestedBraces = 0;
  while (index < source.length) {
    const character = source[index] ?? "";
    if (quote) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === quote) quote = undefined;
      index += 1;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      index += 1;
      continue;
    }
    if (character === "{") {
      nestedBraces += 1;
      index += 1;
      continue;
    }
    if (character === "}") {
      if (nestedBraces > 0) {
        nestedBraces -= 1;
        index += 1;
        continue;
      }
      if (source[index + 1] === "}") {
        const bodyEnd = index > bodyStart && source[index - 1] === "-" ? index - 1 : index;
        return { bodyStart, bodyEnd, closeEnd: index + 2 };
      }
    }
    index += 1;
  }
  return undefined;
}

function expressionIsInYamlComment(source: string, expressionStart: number): boolean {
  const lineStart = source.lastIndexOf("\n", expressionStart - 1) + 1;
  let quote: string | undefined;
  let escaped = false;
  for (let index = lineStart; index < expressionStart; index += 1) {
    const character = source[index] ?? "";
    if (quote) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === quote) quote = undefined;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      continue;
    }
    if (character === "#" && (index === lineStart || /\s/.test(source[index - 1] ?? ""))) return true;
  }
  return false;
}

function captureYamlJinjaOutputs(source: string): { source: string; hasOutputs: boolean } {
  const replacements: Array<{ start: number; end: number; source: string }> = [];
  const nonce = randomUUID().replaceAll("-", "");
  let expressionNumber = 0;
  let index = 0;
  while (index < source.length) {
    const remaining = source.slice(index);
    const rawTag = remaining.match(/^\{%[-+]?\s*(raw|endraw)\s*[-+]?%\}/);
    if (rawTag?.[1] === "raw") {
      const rawEnd = /\{%[-+]?\s*endraw\s*[-+]?%\}/.exec(source.slice(index + rawTag[0].length));
      if (rawEnd) {
        index += rawTag[0].length + rawEnd.index + rawEnd[0].length;
        continue;
      }
    }
    if (!source.startsWith("{{", index)) {
      index += 1;
      continue;
    }
    const expression = jinjaOutputExpressionAt(source, index);
    if (!expression) {
      index += 2;
      continue;
    }
    if (!expressionIsInYamlComment(source, index)) {
      const body = source.slice(expression.bodyStart, expression.bodyEnd);
      const leadingWhitespace = body.match(/^\s*/)?.[0] ?? "";
      const trailingWhitespace = body.match(/\s*$/)?.[0] ?? "";
      const expressionBody = body.slice(leadingWhitespace.length, body.length - trailingWhitespace.length);
      if (expressionBody) {
        const marker = `__DBT_NATIVE_${nonce}_${expressionNumber}__`;
        expressionNumber += 1;
        const opening = source.slice(index, expression.bodyStart);
        const closing = source.slice(expression.bodyEnd, expression.closeEnd);
        replacements.push({
          start: index,
          end: expression.closeEnd,
          source: `${opening}${leadingWhitespace}${expressionBody} | __dbt_native_yaml_capture(${JSON.stringify(marker)})${trailingWhitespace}${closing}`,
        });
      }
    }
    index = expression.closeEnd;
  }
  if (replacements.length === 0) return { source, hasOutputs: false };
  let output = "";
  let offset = 0;
  for (const replacement of replacements) {
    output += source.slice(offset, replacement.start) + replacement.source;
    offset = replacement.end;
  }
  output += source.slice(offset);
  return { source: output, hasOutputs: true };
}

function jinjaOutputString(value: unknown): string {
  const runtime = (nunjucks as unknown as { runtime: { suppressValue(value: unknown, autoescape: boolean): unknown } }).runtime;
  return String(runtime.suppressValue(value instanceof NativeYamlTextValue ? value.toString() : value, false));
}

function yamlKeypath(path: readonly unknown[]): string[] {
  return path.flatMap((entry) => {
    if (!isPair(entry) || !isScalar(entry.key) || typeof entry.key.value !== "string") return [];
    return [entry.key.value];
  });
}

function shouldRenderYamlValueNatively(keypath: readonly string[]): boolean {
  if (keypath.some((key) => ["tests", "data_tests", "description", "loaded_at_query"].includes(key))) return false;
  const configIndex = keypath.lastIndexOf("config");
  if (configIndex >= 0 && ["pre_hook", "post_hook", "loaded_at_query"].includes(keypath[configIndex + 1] ?? "")) return false;
  if (keypath.includes("metrics") && keypath.includes("filter")) return false;
  if (keypath.includes("saved_queries") && keypath.includes("query_params") && keypath.includes("where")) return false;
  return true;
}

function renderCapturedYamlOutputs(source: string, values: ReadonlyMap<string, unknown>): string {
  if (values.size === 0) return source;
  const renderAsText = (value: string): string => {
    let text = value;
    for (const [marker, nativeValue] of values) {
      if (text.includes(marker)) text = text.replaceAll(marker, jinjaOutputString(nativeValue));
    }
    return text;
  };
  let document: ReturnType<typeof parseDocument>;
  try {
    document = parseDocument(source, { uniqueKeys: true, prettyErrors: true });
  } catch {
    return renderAsText(source);
  }
  if (document.errors.length > 0) return renderAsText(source);
  try {
    visitYaml(document, {
      Scalar: (key, node, path) => {
        if (typeof node.value !== "string") return;
        const marker = node.value;
        const exactValue = values.get(marker);
        const exactMarker = values.has(marker);
        const containsMarker = [...values.keys()].some((candidate) => marker.includes(candidate));
        if (!exactMarker && !containsMarker) return;
        const nativeValue = exactMarker ? exactValue : renderAsText(marker);
        const value =
          key !== "key" && exactMarker && shouldRenderYamlValueNatively(yamlKeypath(path))
            ? dbtNativeYamlValue(nativeValue)
            : exactMarker
              ? jinjaOutputString(nativeValue)
              : nativeValue;
        const replacement = document.createNode(value, { flow: true, keepUndefined: true });
        if (node.comment !== undefined) replacement.comment = node.comment;
        if (node.commentBefore !== undefined) replacement.commentBefore = node.commentBefore;
        if (node.spaceBefore !== undefined) replacement.spaceBefore = node.spaceBefore;
        if (node.anchor) Object.assign(replacement, { anchor: node.anchor });
        return replacement;
      },
    });
    return renderAsText(document.toString());
  } catch {
    return renderAsText(source);
  }
}

export class ProjectYamlRenderer {
  private readonly discovered: DiscoveredProject;
  private readonly renderer: TemplateRenderer;
  private readonly target: Record<string, unknown>;

  constructor(options: {
    project: DbtProject;
    resourceProjects: DbtProject[];
    macroFiles: MacroFile[];
    docs: DocsBlockDefinition[];
    projectEnvVars?: string[];
    variables?: Record<string, unknown>;
    targetName?: string;
    target?: Record<string, unknown>;
  }) {
    this.discovered = {
      project: options.project,
      resourceProjects: options.resourceProjects,
      projectEnvVars: options.projectEnvVars ?? [...new Set(options.resourceProjects.flatMap((resourceProject) => resourceProject.config.usedEnvVars))],
      catalogs: [],
      selectors: [],
      nodes: [],
      disabledNodes: [],
      sources: [],
      sourceDefinitions: new Map(),
      macroFiles: options.macroFiles,
      macroProperties: new Map(),
      schemaFiles: [],
      analysisFiles: [],
      seedFiles: [],
      testFiles: [],
      genericTests: [],
      docs: options.docs,
      unitTests: [],
      exposures: [],
      disabledExposures: [],
      groups: [],
      semanticModels: [],
      disabledSemanticModels: [],
      metrics: [],
      disabledMetrics: [],
      savedQueries: [],
      disabledSavedQueries: [],
      checks: [],
      disabledChecks: [],
      warnings: [],
    };
    this.renderer = new TemplateRenderer({
      discovered: this.discovered,
      ...(options.variables ? { variables: options.variables } : {}),
    });
    this.target = {
      ...(options.target ?? {}),
      name: options.targetName ?? options.target?.name ?? "default",
      type: options.target?.type ?? "duckdb",
    };
  }

  render(source: string, filePath: string, packageName: string): string {
    return this.renderInternal(source, filePath, packageName, false);
  }

  renderSchema(source: string, filePath: string, packageName: string): string {
    return this.renderInternal(source, filePath, packageName, true);
  }

  private renderInternal(source: string, filePath: string, packageName: string, nativeYamlValues: boolean): string {
    const packageProject = this.discovered.resourceProjects.find((candidate) => candidate.config.name === packageName) ?? this.discovered.project;
    const nodeName = "__yaml__";
    const node: DbtNode = {
      name: nodeName,
      uniqueId: `model.${packageName}.${nodeName}`,
      resourceType: "model",
      packageName,
      path: path.relative(packageProject.root, filePath).split(path.sep).join("/"),
      originalFilePath: filePath,
      rootPath: packageProject.root,
      fqn: [packageName, nodeName],
      database: typeof this.target.database === "string" ? this.target.database : null,
      schema: typeof this.target.schema === "string" ? this.target.schema : "main",
      alias: nodeName,
      rawCode: source,
      config: {},
      dependsOn: [],
      refs: [],
      sources: [],
      description: "",
      columns: [],
      tags: [],
      checksum: { name: "sha256", checksum: createHash("sha256").update(source).digest("hex") },
      language: "sql",
    };
    const unavailable =
      (name: string): (() => never) =>
      () => {
        throw new DbtError(`${name}() is not available in properties.yml or selectors.yml`, {
          code: "JINJA_CONTEXT_NOT_AVAILABLE",
          filePath,
        });
      };
    const metricFlowTemplate =
      (name: "Dimension" | "TimeDimension" | "Entity" | "Metric") =>
      (...args: unknown[]): string => {
        if (typeof args[0] !== "string")
          throw new DbtError(`${name}() requires a string name in properties.yml or selectors.yml`, { code: "INVALID_SAVED_QUERY", filePath });
        if (name === "Metric") {
          const metricName = `'${args[0].replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
          const groupBy = positionalOrKeyword(args, 1, "group_by");
          if (groupBy === undefined) return `{{Metric(${metricName})}}`;
          if (!Array.isArray(groupBy) || groupBy.some((value) => typeof value !== "string")) {
            throw new DbtError("Metric() group_by in properties.yml or selectors.yml must be a list of entity names", {
              code: "INVALID_SAVED_QUERY",
              filePath,
            });
          }
          const groupByValues = groupBy.map((value) => `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`);
          return `{{Metric(${metricName}, group_by=[${groupByValues.join(", ")}])}}`;
        }
        const values = args.map((value) => {
          if (typeof value !== "string")
            throw new DbtError(`${name}() arguments must be strings in properties.yml or selectors.yml`, { code: "INVALID_SAVED_QUERY", filePath });
          return `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
        });
        return `{{${name}(${values.join(", ")})}}`;
      };
    const blocked = {
      config: unavailable("config"),
      ref: unavailable("ref"),
      source: unavailable("source"),
      Dimension: metricFlowTemplate("Dimension"),
      TimeDimension: metricFlowTemplate("TimeDimension"),
      Entity: metricFlowTemplate("Entity"),
      Metric: metricFlowTemplate("Metric"),
      adapter: undefined,
      this: undefined,
      model: undefined,
      graph: undefined,
      execute: undefined,
      flags: undefined,
      function: undefined,
      load_relation: undefined,
      is_incremental: undefined,
      run_query: undefined,
      statement: undefined,
      load_result: undefined,
      store_result: undefined,
      exceptions: undefined,
      modules: undefined,
      run_hooks: undefined,
      builtins: {
        config: unavailable("config"),
        ref: unavailable("ref"),
        source: unavailable("source"),
      },
    };
    const context = {
      ...blocked,
      target: this.target,
    };
    if (!nativeYamlValues) return this.renderer.render(node, source, context, false, true).sql;
    const capturedSource = captureYamlJinjaOutputs(source);
    if (!capturedSource.hasOutputs) return this.renderer.render(node, source, context, false, true).sql;
    const rendered = this.renderer.renderYamlWithNativeValues(node, capturedSource.source, context);
    return renderCapturedYamlOutputs(rendered.sql, rendered.nativeValues);
  }
}
