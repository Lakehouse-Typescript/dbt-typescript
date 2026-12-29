import { dbtConsole } from "../core/logging.js";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import type { Stats } from "node:fs";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { format as formatSql, type FormatOptionsWithLanguage, type SqlLanguage } from "sql-formatter";
import { parse as parseSql, resolveDialect, type Token as SqlToken } from "sqllens";
import { TemplateRenderer } from "../compiler/renderer.js";
import {
  createTemplateSourceTracking,
  instrumentTemplateSource,
  stripTemplateSourceMarkers,
  type RenderedTemplateSourceSpan,
  type TemplateSourceTracking,
} from "../compiler/source-map.js";
import { DbtError } from "../core/errors.js";
import { emitDbtWarningOnce } from "../core/warnings.js";
import type { DbtAdapter, DbtNode, DbtProfile, DbtProject } from "../core/types.js";
import { isDbtPathIgnored, loadDbtIgnore } from "../project/dbt-ignore.js";
import type { DbtIgnoreMatcher } from "../project/dbt-ignore.js";
import type { DiscoveredProject } from "../project/discover.js";
import type { CliArguments } from "./arguments.js";
import type { JinjaRenderMode } from "./arguments.js";

interface SqlStyleConfig {
  dialect: string;
  rules: string[];
  excludeRules: string[];
  maxLineLength: number;
  indentWidth: number;
  useTabs: boolean;
  commaPosition: "leading" | "trailing";
  keywordPolicy: string;
  literalPolicy: string;
  functionPolicy: string;
  identifierPolicy: string;
  typePolicy: string;
  unquotedIdentifiersPolicy: "all" | "aliases" | "column_aliases" | "table_aliases";
  jinjaRenderMode: JinjaRenderMode;
  renderVariantLimit: number;
  keywordIgnoreWords: Set<string>;
  keywordIgnoreWordsRegex?: RegExp;
  literalIgnoreWords: Set<string>;
  literalIgnoreWordsRegex?: RegExp;
  functionIgnoreWords: Set<string>;
  functionIgnoreWordsRegex?: RegExp;
  identifierIgnoreWords: Set<string>;
  identifierIgnoreWordsRegex?: RegExp;
  typeIgnoreWords: Set<string>;
  typeIgnoreWordsRegex?: RegExp;
}

interface Diagnostic {
  code: string;
  message: string;
  line: number;
  column: number;
  severity: "error" | "warning";
  offset: number;
}

interface RenderedSqlVariant {
  sql: string;
  spans: RenderedTemplateSourceSpan[];
}

interface ProtectedSql {
  sql: string;
  restore(value: string): string;
}

const DEFAULT_RULES = ["CP01", "CP03", "CP04", "LT01", "LT02", "LT05", "LT12"];
const RULE_ALIASES = new Map([
  ["L001", "LT01"],
  ["L005", "LT01"],
  ["L006", "LT01"],
  ["L008", "LT01"],
  ["L023", "LT01"],
  ["L024", "LT01"],
  ["L039", "LT01"],
  ["L048", "LT01"],
  ["L071", "LT01"],
  ["L002", "LT02"],
  ["L003", "LT02"],
  ["L004", "LT02"],
  ["L016", "LT05"],
  ["L009", "LT12"],
  ["L010", "CP01"],
  ["L014", "CP02"],
  ["L030", "CP03"],
  ["L040", "CP04"],
  ["L063", "CP05"],
  ["LAYOUT.SPACING", "LT01"],
  ["LAYOUT.INDENT", "LT02"],
  ["LAYOUT.LONG_LINES", "LT05"],
  ["LAYOUT.END_OF_FILE", "LT12"],
  ["LAYOUT.END-OF-FILE", "LT12"],
  ["CAPITALISATION.KEYWORDS", "CP01"],
  ["CAPITALIZATION.KEYWORDS", "CP01"],
  ["CAPITALISATION.IDENTIFIERS", "CP02"],
  ["CAPITALIZATION.IDENTIFIERS", "CP02"],
  ["CAPITALISATION.FUNCTIONS", "CP03"],
  ["CAPITALIZATION.FUNCTIONS", "CP03"],
  ["CAPITALISATION.LITERALS", "CP04"],
  ["CAPITALIZATION.LITERALS", "CP04"],
  ["CAPITALISATION.TYPES", "CP05"],
  ["CAPITALIZATION.TYPES", "CP05"],
  ["DBT.IMPORT_CTES", "DBT01"],
  ["DBT.JOIN_CONDITION_OR", "DBT02"],
  ["DBT.FUNCTION_WRAPPED_FILTER_COLUMN", "DBT03"],
  ["DBT.LEADING_WILDCARD_LIKE", "DBT04"],
  ["DBT.HARD_CODED_REFERENCE", "DBT05"],
]);
const SQL_KEYWORDS = new Set([
  "all",
  "alter",
  "and",
  "as",
  "asc",
  "between",
  "by",
  "case",
  "cast",
  "cross",
  "current_date",
  "current_timestamp",
  "delete",
  "desc",
  "distinct",
  "drop",
  "else",
  "end",
  "except",
  "exists",
  "fetch",
  "filter",
  "first",
  "following",
  "for",
  "from",
  "full",
  "group",
  "having",
  "in",
  "inner",
  "insert",
  "intersect",
  "into",
  "is",
  "join",
  "left",
  "like",
  "limit",
  "natural",
  "not",
  "offset",
  "on",
  "or",
  "order",
  "outer",
  "over",
  "partition",
  "qualify",
  "range",
  "recursive",
  "right",
  "rows",
  "select",
  "then",
  "union",
  "update",
  "using",
  "values",
  "when",
  "where",
  "window",
  "with",
]);
const SQL_BOOLEAN_NULL_LITERALS = new Set(["false", "null", "true"]);

function parseIni(source: string): Map<string, Map<string, string>> {
  const sections = new Map<string, Map<string, string>>();
  let current = "sqlfluff";
  sections.set(current, new Map());
  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const section = /^\[([^\]]+)\]$/.exec(line);
    if (section) {
      current = (section[1] ?? "").trim().toLowerCase();
      if (!sections.has(current)) sections.set(current, new Map());
      continue;
    }
    const separator = line.indexOf("=");
    if (separator < 0) continue;
    const key = line.slice(0, separator).trim().toLowerCase();
    const value = line
      .slice(separator + 1)
      .trim()
      .replace(/^['"]|['"]$/g, "");
    sections.get(current)?.set(key, value);
  }
  return sections;
}

async function findStyleConfig(project: DbtProject, explicitPath?: string): Promise<Map<string, Map<string, string>>> {
  let filePath: string | undefined;
  if (explicitPath) {
    filePath = path.resolve(project.root, explicitPath);
  } else {
    let current = project.root;
    while (true) {
      const candidate = path.join(current, ".sqlfluff");
      try {
        await stat(candidate);
        filePath = candidate;
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  if (!filePath) return new Map([["sqlfluff", new Map()]]);
  try {
    return parseIni(await readFile(filePath, "utf8"));
  } catch (error) {
    throw new DbtError("Could not read SQL style config " + filePath, { code: "SQL_STYLE_CONFIG_INVALID", filePath, cause: error });
  }
}

function csvValues(value: string | undefined): string[] {
  return (
    value
      ?.split(/[,\s]+/)
      .map((entry) => entry.trim().toUpperCase())
      .filter(Boolean) ?? []
  );
}

function ignoreWords(value: string | undefined): Set<string> {
  if (!value || value.trim().toLowerCase() === "none") return new Set();
  return new Set(
    value
      .split(",")
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean),
  );
}

function parseIgnoreWordsRegex(value: string | undefined): RegExp | undefined {
  if (!value || value.trim().toLowerCase() === "none") return undefined;
  try {
    return new RegExp(value);
  } catch (error) {
    throw new DbtError("Invalid SQL style ignore_words_regex " + JSON.stringify(value), { code: "SQL_STYLE_CONFIG_INVALID", cause: error });
  }
}

function parseCapitalisationPolicy(value: string, rule: string): string {
  const policy = value.trim().toLowerCase();
  if (!["consistent", "upper", "lower", "capitalise"].includes(policy)) {
    throw new DbtError(`SQL style ${rule} capitalisation_policy must be consistent, upper, lower, or capitalise`, { code: "SQL_STYLE_CONFIG_INVALID" });
  }
  return policy;
}

function parseExtendedCapitalisationPolicy(value: string, rule: string): string {
  const policy = value.trim().toLowerCase();
  if (!["consistent", "upper", "lower", "pascal", "capitalise", "snake", "camel"].includes(policy)) {
    throw new DbtError(`SQL style ${rule} extended_capitalisation_policy must be consistent, upper, lower, pascal, capitalise, snake, or camel`, {
      code: "SQL_STYLE_CONFIG_INVALID",
    });
  }
  return policy;
}

function parseUnquotedIdentifiersPolicy(value: string): SqlStyleConfig["unquotedIdentifiersPolicy"] {
  const policy = value.trim().toLowerCase();
  if (policy === "all" || policy === "aliases" || policy === "column_aliases" || policy === "table_aliases") return policy;
  throw new DbtError("SQL style CP02 unquoted_identifiers_policy must be all, aliases, column_aliases, or table_aliases", { code: "SQL_STYLE_CONFIG_INVALID" });
}

function parseJinjaRenderMode(value: string | undefined): JinjaRenderMode {
  const mode = value?.trim().toLowerCase() ?? "symbolic";
  if (mode === "symbolic" || mode === "rendered" || mode === "turbo") return mode;
  throw new DbtError("SQL style jinja_render_mode must be symbolic, rendered, or turbo", { code: "SQL_STYLE_CONFIG_INVALID" });
}

function parseStyleConfig(args: CliArguments, sections: Map<string, Map<string, string>>): SqlStyleConfig {
  const general = sections.get("sqlfluff");
  const dbt = sections.get("dbt");
  const indentation = sections.get("sqlfluff:indentation");
  const comma = sections.get("sqlfluff:layout:type:comma") ?? sections.get("sqlfluff:rules:layout.commas");
  const capitalization =
    sections.get("sqlfluff:rules:capitalisation.keywords") ?? sections.get("sqlfluff:rules:capitalization.keywords") ?? sections.get("sqlfluff:rules:l010");
  const literalCapitalization =
    sections.get("sqlfluff:rules:capitalisation.literals") ?? sections.get("sqlfluff:rules:capitalization.literals") ?? sections.get("sqlfluff:rules:l040");
  const functionCapitalization =
    sections.get("sqlfluff:rules:capitalisation.functions") ?? sections.get("sqlfluff:rules:capitalization.functions") ?? sections.get("sqlfluff:rules:l030");
  const identifierCapitalization =
    sections.get("sqlfluff:rules:capitalisation.identifiers") ??
    sections.get("sqlfluff:rules:capitalization.identifiers") ??
    sections.get("sqlfluff:rules:l014");
  const typeCapitalization =
    sections.get("sqlfluff:rules:capitalisation.types") ?? sections.get("sqlfluff:rules:capitalization.types") ?? sections.get("sqlfluff:rules:l063");
  const generalRules = sections.get("sqlfluff:rules");
  const dialect = general?.get("dialect") ?? "sql";
  let maxLineLength = Number(general?.get("max_line_length") ?? 80);
  let indentWidth = Number(indentation?.get("tab_space_size") ?? 4);
  let useTabs = indentation?.get("indent_unit") === "tab";
  let commaPosition: "leading" | "trailing" = comma?.get("line_position") === "leading" ? "leading" : "trailing";
  for (const option of args.layout ?? []) {
    const separator = option.indexOf("=");
    if (separator < 1) throw new DbtError("--layout expects KEY=VALUE", { code: "CLI_USAGE" });
    const key = option.slice(0, separator).trim().toLowerCase();
    const value = option
      .slice(separator + 1)
      .trim()
      .toLowerCase();
    if (key === "indent") {
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 16)
        throw new DbtError("--layout indent must be an integer from 1 to 16", { code: "CLI_USAGE" });
      indentWidth = parsed;
      useTabs = false;
    } else if (key === "commas") {
      if (value !== "leading" && value !== "trailing") throw new DbtError("--layout commas must be leading or trailing", { code: "CLI_USAGE" });
      commaPosition = value;
    } else if (key === "line-length") {
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed) || parsed < 20 || parsed > 1000)
        throw new DbtError("--layout line-length must be an integer from 20 to 1000", { code: "CLI_USAGE" });
      maxLineLength = parsed;
    } else {
      throw new DbtError("Unsupported --layout key " + JSON.stringify(key), { code: "CLI_USAGE" });
    }
  }
  if (!Number.isSafeInteger(maxLineLength) || maxLineLength < 20) maxLineLength = 80;
  if (!Number.isSafeInteger(indentWidth) || indentWidth < 1) indentWidth = 4;
  const keywordPolicy = capitalization?.get("capitalisation_policy") ?? capitalization?.get("capitalization_policy") ?? "consistent";
  const literalPolicy = literalCapitalization?.get("capitalisation_policy") ?? literalCapitalization?.get("capitalization_policy") ?? "consistent";
  const functionPolicy =
    functionCapitalization?.get("extended_capitalisation_policy") ??
    functionCapitalization?.get("extended_capitalization_policy") ??
    functionCapitalization?.get("capitalisation_policy") ??
    functionCapitalization?.get("capitalization_policy") ??
    "consistent";
  const identifierPolicy =
    identifierCapitalization?.get("extended_capitalisation_policy") ?? identifierCapitalization?.get("extended_capitalization_policy") ?? "consistent";
  const typePolicy = typeCapitalization?.get("extended_capitalisation_policy") ?? typeCapitalization?.get("extended_capitalization_policy") ?? "consistent";
  const keywordIgnoreWordsRegex = parseIgnoreWordsRegex(capitalization?.get("ignore_words_regex"));
  const literalIgnoreWordsRegex = parseIgnoreWordsRegex(literalCapitalization?.get("ignore_words_regex"));
  const functionIgnoreWordsRegex = parseIgnoreWordsRegex(functionCapitalization?.get("ignore_words_regex"));
  const identifierIgnoreWordsRegex = parseIgnoreWordsRegex(identifierCapitalization?.get("ignore_words_regex"));
  const typeIgnoreWordsRegex = parseIgnoreWordsRegex(typeCapitalization?.get("ignore_words_regex"));
  const renderVariantLimit = Number(general?.get("render_variant_limit") ?? 5);
  if (!Number.isSafeInteger(renderVariantLimit) || renderVariantLimit < 1 || renderVariantLimit > 1000) {
    throw new DbtError("SQL style render_variant_limit must be an integer from 1 to 1000", { code: "SQL_STYLE_CONFIG_INVALID" });
  }
  return {
    dialect: dialect.toLowerCase(),
    rules: csvValues(args.rules ?? general?.get("rules")),
    excludeRules: csvValues(args.excludeRules ?? general?.get("exclude_rules")),
    maxLineLength,
    indentWidth,
    useTabs,
    commaPosition,
    keywordPolicy: parseCapitalisationPolicy(keywordPolicy, "CP01"),
    literalPolicy: parseCapitalisationPolicy(literalPolicy, "CP04"),
    functionPolicy: parseExtendedCapitalisationPolicy(functionPolicy, "CP03"),
    identifierPolicy: parseExtendedCapitalisationPolicy(identifierPolicy, "CP02"),
    typePolicy: parseExtendedCapitalisationPolicy(typePolicy, "CP05"),
    unquotedIdentifiersPolicy: parseUnquotedIdentifiersPolicy(
      identifierCapitalization?.get("unquoted_identifiers_policy") ?? generalRules?.get("unquoted_identifiers_policy") ?? "all",
    ),
    jinjaRenderMode: parseJinjaRenderMode(args.jinjaRenderMode ?? dbt?.get("jinja_render_mode")),
    renderVariantLimit,
    keywordIgnoreWords: ignoreWords(capitalization?.get("ignore_words")),
    ...(keywordIgnoreWordsRegex ? { keywordIgnoreWordsRegex } : {}),
    literalIgnoreWords: ignoreWords(literalCapitalization?.get("ignore_words")),
    ...(literalIgnoreWordsRegex ? { literalIgnoreWordsRegex } : {}),
    functionIgnoreWords: ignoreWords(functionCapitalization?.get("ignore_words")),
    ...(functionIgnoreWordsRegex ? { functionIgnoreWordsRegex } : {}),
    identifierIgnoreWords: ignoreWords(identifierCapitalization?.get("ignore_words")),
    ...(identifierIgnoreWordsRegex ? { identifierIgnoreWordsRegex } : {}),
    typeIgnoreWords: ignoreWords(typeCapitalization?.get("ignore_words")),
    ...(typeIgnoreWordsRegex ? { typeIgnoreWordsRegex } : {}),
  };
}

function insideProject(projectRoot: string, target: string): boolean {
  const relative = path.relative(projectRoot, target);
  return relative === "" || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
}

function globExpression(pattern: string): RegExp {
  const hasSlash = pattern.includes("/");
  let expression = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index] ?? "";
    if (character === "*" && pattern[index + 1] === "*") {
      index += 1;
      if (pattern[index + 1] === "/") {
        index += 1;
        expression += "(?:.*/)?";
      } else expression += ".*";
    } else if (character === "*") expression += "[^/]*";
    else if (character === "?") expression += "[^/]";
    else expression += character.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
  }
  return new RegExp(hasSlash ? "^" + expression + "$" : "(?:^|/)" + expression + "$");
}

async function readIgnorePatterns(projectRoot: string): Promise<Array<{ negate: boolean; expression: RegExp }>> {
  try {
    const contents = await readFile(path.join(projectRoot, ".sqlfluffignore"), "utf8");
    return contents.split(/\r?\n/).flatMap((raw) => {
      const value = raw.trim();
      if (!value || value.startsWith("#")) return [];
      const negate = value.startsWith("!");
      const pattern = (negate ? value.slice(1) : value).replace(/^\/+/, "").replace(/\/+$/, "");
      return pattern ? [{ negate, expression: globExpression(pattern) }] : [];
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function ignoredRelativePath(
  projectRoot: string,
  absolutePath: string,
  relative: string,
  patterns: Array<{ negate: boolean; expression: RegExp }>,
  dbtIgnore: DbtIgnoreMatcher,
  directory = false,
): boolean {
  const segments = relative.split("/");
  if (segments.some((segment) => [".git", "target", "dbt_packages", "node_modules", ".venv"].includes(segment))) return true;
  let ignored = false;
  for (const pattern of patterns) {
    if (pattern.expression.test(relative)) ignored = !pattern.negate;
  }
  return ignored || isDbtPathIgnored(projectRoot, absolutePath, dbtIgnore, directory);
}

function allowsJinjaFileExtensions(project: DbtProject): boolean {
  const flags = project.config.raw.flags;
  return typeof flags === "object" && flags !== null && !Array.isArray(flags) && (flags as Record<string, unknown>).allow_jinja_file_extensions === true;
}

function isSqlFile(filePath: string, allowJinjaExtensions: boolean): boolean {
  const normalized = filePath.toLowerCase();
  return normalized.endsWith(".sql") || (allowJinjaExtensions && [".sql.j2", ".sql.jinja", ".sql.jinja2"].some((suffix) => normalized.endsWith(suffix)));
}

async function collectSqlFiles(
  project: DbtProject,
  requested: string[],
  patterns: Array<{ negate: boolean; expression: RegExp }>,
  dbtIgnore: DbtIgnoreMatcher,
): Promise<string[]> {
  const files = new Set<string>();
  const allowJinjaExtensions = allowsJinjaFileExtensions(project);
  const addFile = (filePath: string): void => {
    const relative = path.relative(project.root, filePath).split(path.sep).join("/");
    if (isSqlFile(filePath, allowJinjaExtensions) && !ignoredRelativePath(project.root, filePath, relative, patterns, dbtIgnore)) files.add(filePath);
  };
  const visit = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(project.root, absolute).split(path.sep).join("/");
      if (ignoredRelativePath(project.root, absolute, relative, patterns, dbtIgnore, entry.isDirectory())) continue;
      if (entry.isDirectory()) await visit(absolute);
      else if (entry.isFile()) addFile(absolute);
    }
  };
  if (requested.length === 0) await visit(project.root);
  else {
    for (const request of requested) {
      const target = path.resolve(project.root, request);
      if (!insideProject(project.root, target)) throw new DbtError("SQL paths must stay inside the project directory", { code: "CLI_USAGE" });
      let targetStat: Stats;
      try {
        targetStat = await stat(target);
      } catch (error) {
        throw new DbtError("SQL path does not exist: " + request, { code: "SQL_FILE_NOT_FOUND", filePath: target, cause: error });
      }
      if (targetStat.isDirectory()) await visit(target);
      else if (targetStat.isFile()) addFile(target);
      else throw new DbtError("SQL path is not a regular file or directory: " + request, { code: "CLI_USAGE", filePath: target });
    }
  }
  return [...files].sort((left, right) => left.localeCompare(right));
}

function changedSqlPaths(projectRoot: string, allowJinjaExtensions: boolean, dbtIgnore: DbtIgnoreMatcher): string[] {
  let output: string;
  let prefix: string;
  try {
    const options = { cwd: projectRoot, encoding: "utf8" } as const;
    prefix = execFileSync("git", ["rev-parse", "--show-prefix"], options).replace(/\r?\n$/, "");
    output = execFileSync("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "."], options);
  } catch (error) {
    throw new DbtError("--changed requires a Git working tree", { code: "GIT_REQUIRED", cause: error });
  }
  const entries = output.split("\0");
  const paths: string[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (!entry) continue;
    const status = entry.slice(0, 2);
    const file = entry.slice(3);
    if (status.includes("R") || status.includes("C")) index += 1;
    if (status.includes("D") || !file.startsWith(prefix)) continue;
    const relative = file.slice(prefix.length);
    const absolute = path.resolve(projectRoot, relative);
    if (isSqlFile(relative, allowJinjaExtensions) && existsSync(absolute) && !isDbtPathIgnored(projectRoot, absolute, dbtIgnore)) {
      paths.push(relative);
    }
  }
  return paths;
}

function protectJinja(source: string, expressionPlaceholder = false): ProtectedSql {
  const templates: string[] = [];
  const sql = source.replace(/\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\}|\{#[\s\S]*?#\}/g, (template) => {
    const expression = template.startsWith("{{");
    const token = expression && expressionPlaceholder ? "__DBT_TEMPLATE_EXPR_" + templates.length + "__" : "/*__DBT_TEMPLATE_" + templates.length + "__*/";
    templates.push(template);
    return token;
  });
  return {
    sql,
    restore: (formatted) =>
      formatted.replace(
        /\/\*__DBT_TEMPLATE_(\d+)__\*\/|__DBT_TEMPLATE_EXPR_(\d+)__/g,
        (token, commentIndex: string | undefined, expressionIndex: string | undefined) => templates[Number(commentIndex ?? expressionIndex)] ?? token,
      ),
  };
}

interface JinjaIfBranch {
  condition: string | undefined;
  start: number;
  end: number;
}

interface JinjaIfBlock {
  start: number;
  closeEnd: number;
  closed: boolean;
  topLevel: boolean;
  branches: JinjaIfBranch[];
}

function jinjaIfBlocks(source: string, includeNested = false): JinjaIfBlock[] {
  const blocks: JinjaIfBlock[] = [];
  const stack: JinjaIfBlock[] = [];
  const scanSource = source
    .replace(/\{%[-+]?\s*raw\s*[-+]?%\}[\s\S]*?\{%[-+]?\s*endraw\s*[-+]?%\}/g, (value) => value.replace(/[^\r\n]/g, " "))
    .replace(/\{\{[\s\S]*?\}\}|\{#[\s\S]*?#\}/g, (value) => value.replace(/[^\r\n]/g, " "));
  const tags = /\{%[-+]?\s*(if|elif|else|endif)\b([\s\S]*?)[-+]?%\}/g;
  for (const match of scanSource.matchAll(tags)) {
    const command = match[1];
    const index = match.index ?? 0;
    const end = index + match[0].length;
    if (command === "if") {
      const block: JinjaIfBlock = {
        start: index,
        closeEnd: source.length,
        closed: false,
        topLevel: stack.length === 0,
        branches: [{ condition: (match[2] ?? "").trim(), start: end, end: source.length }],
      };
      blocks.push(block);
      stack.push(block);
      continue;
    }
    const block = stack.at(-1);
    if (!block) continue;
    const branch = block.branches.at(-1);
    if (branch) branch.end = index;
    if (command === "elif" || command === "else") {
      block.branches.push({ condition: command === "elif" ? (match[2] ?? "").trim() : undefined, start: end, end: source.length });
    } else {
      block.closeEnd = end;
      block.closed = true;
      stack.pop();
      const finalBranch = block.branches.at(-1);
      if (finalBranch?.condition !== undefined) {
        block.branches.push({ condition: undefined, start: index, end: index });
      }
    }
  }
  return blocks.filter((block) => block.closed && (includeNested || block.topLevel));
}

function literalJinjaCondition(condition: string): boolean | undefined {
  const normalized = condition.trim().toLowerCase().replace(/\s+/g, " ");
  if (["true", "1", "not false", "not none", "not null"].includes(normalized)) return true;
  if (["false", "0", "none", "null", "not true"].includes(normalized)) return false;
  return undefined;
}

function resolvedJinjaBranch(block: JinjaIfBlock): number | undefined {
  for (let index = 0; index < block.branches.length; index += 1) {
    const branch = block.branches[index];
    if (!branch) continue;
    if (branch.condition === undefined) return index;
    const condition = literalJinjaCondition(branch.condition);
    if (condition === undefined) return undefined;
    if (condition) return index;
  }
  return -1;
}

function branchSource(source: string, block: JinjaIfBlock, branchIndex: number): string {
  if (branchIndex === -1) return source.slice(0, block.start) + source.slice(block.closeEnd);
  const branch = block.branches[branchIndex];
  if (!branch) return source;
  return source.slice(0, block.start) + source.slice(branch.start, branch.end) + source.slice(block.closeEnd);
}

function symbolicBranchSources(source: string, limit: number): string[] {
  const results: string[] = [];
  const seen = new Set<string>([source]);
  for (const block of jinjaIfBlocks(source, true)) {
    if (resolvedJinjaBranch(block) !== undefined) continue;
    for (let index = 0; index < block.branches.length && results.length < limit; index += 1) {
      const candidate = branchSource(source, block, index);
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      results.push(candidate);
    }
    if (results.length >= limit) break;
  }
  return results;
}

function turboSource(source: string): string {
  return source
    .replace(/\{#[\s\S]*?#\}/g, " ")
    .replace(/\{\{[\s\S]*?\}\}/g, "your_expression")
    .replace(/\{%[\s\S]*?%\}/g, "");
}

function turboVariants(source: string, limit: number): string[] {
  const blocks = jinjaIfBlocks(source);
  const candidates: string[] = [];
  const defaultChoices = new Map<JinjaIfBlock, number>();
  for (const block of blocks) defaultChoices.set(block, resolvedJinjaBranch(block) ?? 0);
  const replaceBlocks = (choices: ReadonlyMap<JinjaIfBlock, number>): string => {
    let output = source;
    for (const block of [...blocks].sort((left, right) => right.start - left.start)) {
      const branchIndex = choices.get(block);
      if (branchIndex === undefined) continue;
      output = branchSource(output, block, branchIndex);
    }
    return output;
  };
  candidates.push(replaceBlocks(defaultChoices));
  for (const block of blocks) {
    if (resolvedJinjaBranch(block) !== undefined) continue;
    for (let index = 0; index < block.branches.length && candidates.length < limit; index += 1) {
      if (index === defaultChoices.get(block)) continue;
      const choices = new Map(defaultChoices);
      choices.set(block, index);
      candidates.push(replaceBlocks(choices));
    }
    if (candidates.length >= limit) break;
  }
  return [...new Set(candidates)].slice(0, limit).map(turboSource);
}

function renderedSqlVariants(
  source: string,
  node: DbtNode | undefined,
  config: SqlStyleConfig,
  renderer: TemplateRenderer | undefined,
  tracking: TemplateSourceTracking,
): RenderedSqlVariant[] {
  if (config.jinjaRenderMode === "turbo") {
    return turboVariants(source, config.renderVariantLimit).map((variant) => stripTemplateSourceMarkers(variant, tracking));
  }
  if (!node || !renderer) return [stripTemplateSourceMarkers(source, tracking)];
  const candidates = config.jinjaRenderMode === "symbolic" ? [source, ...symbolicBranchSources(source, config.renderVariantLimit - 1)] : [source];
  const outputs: RenderedSqlVariant[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const rendered = stripTemplateSourceMarkers(renderer.render(node, candidate).sql, tracking);
    if (seen.has(rendered.sql)) continue;
    seen.add(rendered.sql);
    outputs.push(rendered);
  }
  return outputs.length > 0 ? outputs : [stripTemplateSourceMarkers(source, tracking)];
}

function languageForDialect(dialect: string): SqlLanguage {
  const normalized = dialect.toLowerCase();
  const language =
    normalized === "postgres" || normalized === "postgresql"
      ? "postgresql"
      : normalized === "databricks" || normalized === "spark3"
        ? "spark"
        : normalized === "starburst" || normalized === "athena"
          ? "trino"
          : normalized;
  const supported = new Set<SqlLanguage>(["bigquery", "duckdb", "postgresql", "redshift", "snowflake", "spark", "trino", "sql"]);
  if (!supported.has(language as SqlLanguage)) {
    throw new DbtError("SQL formatting does not support configured dialect " + JSON.stringify(dialect), { code: "SQL_DIALECT_UNSUPPORTED" });
  }
  return language as SqlLanguage;
}

function placeLeadingCommas(source: string): string {
  const lines = source.split("\n");
  for (let index = 0; index < lines.length - 1; index += 1) {
    const current = lines[index] ?? "";
    const match = /^(\s*)(.*?),\s*$/.exec(current);
    if (!match || !(lines[index + 1] ?? "").trim()) continue;
    const next = lines[index + 1] ?? "";
    const nextIndent = /^(\s*)/.exec(next)?.[1] ?? "";
    const nextContent = next.trimStart();
    lines[index] = (match[1] ?? "") + (match[2] ?? "");
    lines[index + 1] = nextIndent + ", " + nextContent;
  }
  return lines.join("\n");
}

function formatSource(source: string, config: SqlStyleConfig): string {
  const protectedSql = protectJinja(source, config.jinjaRenderMode === "turbo");
  const options: FormatOptionsWithLanguage = {
    language: languageForDialect(config.dialect),
    tabWidth: config.indentWidth,
    useTabs: config.useTabs,
    keywordCase: "preserve",
    identifierCase: "preserve",
    dataTypeCase: "preserve",
    functionCase: "preserve",
    expressionWidth: config.maxLineLength,
    linesBetweenQueries: 1,
    logicalOperatorNewline: "before",
  };
  let formatted: string;
  try {
    formatted = formatSql(protectedSql.sql, options);
  } catch (error) {
    throw new DbtError("Could not format SQL: " + (error instanceof Error ? error.message : String(error)), { code: "SQL_FORMAT_ERROR", cause: error });
  }
  formatted = protectedSql
    .restore(formatted)
    .replace(/[ \t]+\n/g, "\n")
    .trimEnd();
  if (config.commaPosition === "leading") formatted = placeLeadingCommas(formatted);
  return formatted.length > 0 ? formatted + "\n" : "";
}

function locationAt(source: string, offset: number): { line: number; column: number } {
  const before = source.slice(0, offset);
  const line = before.split("\n").length;
  const lastLine = before.lastIndexOf("\n");
  return { line, column: offset - lastLine };
}

function maskNonCode(source: string, preserveStrings = false, preserveExpressions = false, preserveIdentifiers = false): string {
  const characters = source.split("");
  const maskRange = (start: number, end: number): void => {
    for (let index = start; index < end; index += 1) {
      if (characters[index] !== "\n" && characters[index] !== "\r") characters[index] = " ";
    }
  };
  let index = 0;
  while (index < source.length) {
    if (source.startsWith("{{", index) || source.startsWith("{%", index) || source.startsWith("{#", index)) {
      const close = source.startsWith("{{", index) ? "}}" : source.startsWith("{%", index) ? "%}" : "#}";
      const end = source.indexOf(close, index + 2);
      const endIndex = end < 0 ? source.length : end + 2;
      if (!(preserveExpressions && source.startsWith("{{", index))) maskRange(index, endIndex);
      index = endIndex;
      continue;
    }
    if (source.startsWith("--", index)) {
      const end = source.indexOf("\n", index + 2);
      const endIndex = end < 0 ? source.length : end;
      maskRange(index, endIndex);
      index = endIndex;
      continue;
    }
    if (source.startsWith("/*", index)) {
      const end = source.indexOf("*/", index + 2);
      const endIndex = end < 0 ? source.length : end + 2;
      maskRange(index, endIndex);
      index = endIndex;
      continue;
    }
    const quote = source[index];
    if (quote === "'" || quote === '"' || source.charCodeAt(index) === 96 || (preserveIdentifiers && quote === "[")) {
      const closing = quote === "[" ? "]" : quote;
      let endIndex = index + 1;
      while (endIndex < source.length) {
        if (source[endIndex] === closing) {
          if (source[endIndex + 1] === closing) {
            endIndex += 2;
            continue;
          }
          endIndex += 1;
          break;
        }
        if (source[endIndex] === "\\" && endIndex + 1 < source.length) endIndex += 2;
        else endIndex += 1;
      }
      if (!(preserveStrings && quote === "'") && !(preserveIdentifiers && quote !== "'")) maskRange(index, endIndex);
      index = endIndex;
      continue;
    }
    index += 1;
  }
  return characters.join("");
}

function addDiagnostic(
  source: string,
  diagnostics: Diagnostic[],
  code: string,
  message: string,
  offset: number,
  severity: "error" | "warning" = "error",
): void {
  const position = locationAt(source, offset);
  diagnostics.push({ code, message, line: position.line, column: position.column, severity, offset });
}

function mapDiagnosticToSource(
  diagnostic: Diagnostic,
  spans: readonly RenderedTemplateSourceSpan[],
  tracking: TemplateSourceTracking,
  fallbackFile: string,
): { filePath: string; diagnostic: Diagnostic } {
  let span = spans.find((candidate) => diagnostic.offset >= candidate.outputStart && diagnostic.offset <= candidate.outputEnd);
  let sourceOffset: number | undefined;
  if (span) {
    sourceOffset = span.sourceStart + Math.min(Math.max(diagnostic.offset - span.outputStart, 0), span.sourceEnd - span.sourceStart);
  } else if (spans.length > 0) {
    let distance = Number.POSITIVE_INFINITY;
    for (const candidate of spans) {
      const candidateDistance = diagnostic.offset < candidate.outputStart ? candidate.outputStart - diagnostic.offset : diagnostic.offset - candidate.outputEnd;
      if (candidateDistance < distance) {
        span = candidate;
        distance = candidateDistance;
      }
    }
    if (span) sourceOffset = diagnostic.offset < span.outputStart ? span.sourceStart : span.sourceEnd;
  }
  const filePath = span?.filePath ?? fallbackFile;
  const source = tracking.sources.get(filePath);
  const boundedOffset = source === undefined ? undefined : Math.min(Math.max(sourceOffset ?? 0, 0), source.length);
  const position = source === undefined ? { line: 1, column: 1 } : locationAt(source, boundedOffset ?? 0);
  return {
    filePath,
    diagnostic: { ...diagnostic, line: position.line, column: position.column },
  };
}

function enabledRules(config: SqlStyleConfig): Set<string> {
  const canonicalRule = (rule: string): string => {
    const normalized = rule.trim().toUpperCase();
    return RULE_ALIASES.get(normalized) ?? normalized;
  };
  const enabled = new Set((config.rules.length > 0 ? config.rules : DEFAULT_RULES).map(canonicalRule));
  for (const rule of config.excludeRules) enabled.delete(canonicalRule(rule));
  return enabled;
}

function matchingWords(source: string, words: Set<string>, ignored: Set<string>, ignoredRegex?: RegExp): Array<{ word: string; index: number }> {
  const code = maskNonCode(source);
  return [...code.matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\b/g)]
    .filter((match) => {
      const word = match[0] ?? "";
      return words.has(word.toLowerCase()) && !ignored.has(word.toLowerCase()) && !ignoredRegex?.test(word);
    })
    .map((match) => ({ word: match[0] ?? "", index: match.index ?? 0 }));
}

function keywordMatches(source: string, config: SqlStyleConfig): Array<{ word: string; index: number }> {
  return matchingWords(source, SQL_KEYWORDS, config.keywordIgnoreWords, config.keywordIgnoreWordsRegex);
}

function literalMatches(source: string, config: SqlStyleConfig): Array<{ word: string; index: number }> {
  return matchingWords(source, SQL_BOOLEAN_NULL_LITERALS, config.literalIgnoreWords, config.literalIgnoreWordsRegex);
}

function functionMatches(source: string, config: SqlStyleConfig): Array<{ word: string; index: number }> {
  const code = maskNonCode(source);
  return [...code.matchAll(/\b[A-Za-z_][A-Za-z0-9_$]*\b(?=\s*\()/g)]
    .filter((match) => {
      const word = match[0] ?? "";
      const index = match.index ?? 0;
      const priorCharacter = code.slice(0, index).trimEnd().at(-1);
      return (
        priorCharacter !== "." &&
        !SQL_KEYWORDS.has(word.toLowerCase()) &&
        !config.functionIgnoreWords.has(word.toLowerCase()) &&
        !config.functionIgnoreWordsRegex?.test(word)
      );
    })
    .map((match) => ({ word: match[0] ?? "", index: match.index ?? 0 }));
}

type IdentifierAliasKind = "column_alias" | "table_alias";

interface IdentifierTokenMatch {
  word: string;
  index: number;
  aliasKind?: IdentifierAliasKind;
}

interface IdentifierContextSpan {
  start?: { start?: number };
  stop?: { stop?: number };
}

function identifierAliasKinds(ast: unknown): Map<string, IdentifierAliasKind> {
  const aliases = new Map<string, IdentifierAliasKind>();
  const visited = new Set<object>();
  const tableSourceKinds = new Set(["table", "subquery", "lateral", "graphtable"]);
  const visit = (value: unknown): void => {
    if (typeof value !== "object" || value === null || visited.has(value)) return;
    visited.add(value);
    if (Array.isArray(value)) {
      for (const entry of value) visit(entry);
      return;
    }
    const record = value as Record<string, unknown>;
    const aliasCst = record.aliasCst as IdentifierContextSpan | undefined;
    const aliasKind: IdentifierAliasKind | undefined = Object.hasOwn(record, "isStar")
      ? "column_alias"
      : typeof record.kind === "string" && tableSourceKinds.has(record.kind)
        ? "table_alias"
        : undefined;
    const start = aliasCst?.start?.start;
    const stop = aliasCst?.stop?.stop;
    if (aliasKind && typeof start === "number" && typeof stop === "number") {
      aliases.set(`${start}:${stop}`, aliasKind);
    }
    for (const [key, child] of Object.entries(record)) {
      if (key === "cst" || key === "aliasCst" || key === "nameCst") continue;
      visit(child);
    }
  };
  visit(ast);
  return aliases;
}

function isQuotedIdentifier(source: string, start: number, end: number, text: string): boolean {
  if (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("`") && text.endsWith("`")))) return true;
  const before = source[start - 1];
  const after = source[end + 1];
  return before === "`" && after === "`";
}

function identifierTokenText(token: SqlToken): { word: string; index: number } | undefined {
  const dotPrefix = token.text.startsWith(".") ? 1 : 0;
  const word = token.text.slice(dotPrefix);
  if (!/^[\p{L}_][\p{L}\p{N}_$]*$/u.test(word)) return undefined;
  return { word, index: token.start + dotPrefix };
}

function lexicalAliasKinds(source: string): Map<string, IdentifierAliasKind> {
  const code = maskNonCode(source);
  const aliases = new Map<string, IdentifierAliasKind>();
  const tableAliasPattern = /\b(?:from|join)\s+[\p{L}_][\p{L}\p{N}_$]*(?:\s*\.\s*[\p{L}_][\p{L}\p{N}_$]*)*\s+(?:as\s+)?([\p{L}_][\p{L}\p{N}_$]*)/giu;
  for (const match of code.matchAll(tableAliasPattern)) {
    const word = match[1] ?? "";
    const start = (match.index ?? 0) + match[0].lastIndexOf(word);
    if (SQL_KEYWORDS.has(word.toLowerCase())) continue;
    aliases.set(`${start}:${start + word.length - 1}`, "table_alias");
  }
  for (const match of code.matchAll(/\bas\s+([\p{L}_][\p{L}\p{N}_$]*)/giu)) {
    const word = match[1] ?? "";
    const start = (match.index ?? 0) + match[0].lastIndexOf(word);
    const key = `${start}:${start + word.length - 1}`;
    if (SQL_KEYWORDS.has(word.toLowerCase()) || aliases.has(key) || castTypePosition(code, start)) continue;
    aliases.set(key, "column_alias");
  }
  return aliases;
}

function lexicalIdentifierMatches(source: string): IdentifierTokenMatch[] {
  const code = maskNonCode(source);
  const aliases = lexicalAliasKinds(source);
  const matches: IdentifierTokenMatch[] = [];
  for (const match of code.matchAll(/[\p{L}_][\p{L}\p{N}_$]*/gu)) {
    const word = match[0] ?? "";
    const index = match.index ?? 0;
    if (SQL_KEYWORDS.has(word.toLowerCase())) continue;
    const suffix = code.slice(index + word.length).match(/^\s*(.)/s)?.[1];
    if (suffix === "(" || isQuotedIdentifier(source, index, index + word.length - 1, word)) continue;
    const aliasKind = aliases.get(`${index}:${index + word.length - 1}`);
    matches.push({ word, index, ...(aliasKind ? { aliasKind } : {}) });
  }
  return matches;
}

function applyIdentifierPolicy(matches: IdentifierTokenMatch[], config: SqlStyleConfig): IdentifierTokenMatch[] {
  return matches.filter((match) => {
    if (config.identifierIgnoreWords.has(match.word.toLowerCase()) || config.identifierIgnoreWordsRegex?.test(match.word)) return false;
    switch (config.unquotedIdentifiersPolicy) {
      case "aliases":
        return match.aliasKind !== undefined;
      case "column_aliases":
        return match.aliasKind === "column_alias";
      case "table_aliases":
        return match.aliasKind === "table_alias";
      default:
        return true;
    }
  });
}

function identifierMatches(source: string, config: SqlStyleConfig): IdentifierTokenMatch[] {
  const dialect = resolveDialect(config.dialect);
  if (!dialect) return applyIdentifierPolicy(lexicalIdentifierMatches(source), config);

  let parsed: ReturnType<typeof parseSql>;
  try {
    parsed = parseSql(source, dialect);
  } catch {
    return applyIdentifierPolicy(lexicalIdentifierMatches(source), config);
  }
  const visibleSource = maskNonCode(source);
  const aliases = identifierAliasKinds(parsed.ast);
  const matches: IdentifierTokenMatch[] = [];
  for (const token of parsed.tokens) {
    if (token.role !== "identifier" && !(token.role === "keyword" && token.consumedAs === "identifier")) continue;
    const candidate = identifierTokenText(token);
    if (!candidate || visibleSource[candidate.index] === " ") continue;
    const end = candidate.index + candidate.word.length - 1;
    if (isQuotedIdentifier(source, candidate.index, end, candidate.word)) continue;
    const aliasKind = aliases.get(`${candidate.index}:${end}`);
    matches.push({ ...candidate, ...(aliasKind ? { aliasKind } : {}) });
  }
  return applyIdentifierPolicy(matches, config);
}

const SQL_TYPE_WORDS = new Set([
  "array",
  "bigint",
  "bigserial",
  "binary",
  "bit",
  "blob",
  "bool",
  "boolean",
  "bytea",
  "byteint",
  "char",
  "character",
  "clob",
  "date",
  "datetime",
  "decimal",
  "double",
  "enum",
  "float",
  "float4",
  "float8",
  "geography",
  "geometry",
  "image",
  "int",
  "int2",
  "int4",
  "int8",
  "int16",
  "int32",
  "int64",
  "integer",
  "interval",
  "ipaddress",
  "ip_prefix",
  "json",
  "jsonb",
  "large",
  "map",
  "money",
  "number",
  "numeric",
  "nchar",
  "ntext",
  "nvarchar",
  "object",
  "precision",
  "real",
  "record",
  "row",
  "serial",
  "set",
  "signed",
  "smallint",
  "smallmoney",
  "smallserial",
  "string",
  "struct",
  "super",
  "text",
  "time",
  "timestamp",
  "tinyint",
  "unsigned",
  "uuid",
  "varbinary",
  "variant",
  "varchar",
  "varying",
  "xml",
  "year",
]);

function castTypePosition(code: string, index: number): boolean {
  const prefix = code.slice(0, index);
  for (const match of prefix.matchAll(/\b(?:cast|safe_cast|try_cast)\s*\(/gi)) {
    const opening = (match.index ?? 0) + match[0].lastIndexOf("(");
    let depth = 1;
    let closing = -1;
    for (let cursor = opening + 1; cursor < code.length; cursor += 1) {
      if (code[cursor] === "(") depth += 1;
      else if (code[cursor] === ")") {
        depth -= 1;
        if (depth === 0) {
          closing = cursor;
          break;
        }
      }
    }
    if (closing < index) continue;
    let innerDepth = 1;
    let asEnd = -1;
    for (let cursor = opening + 1; cursor < index; cursor += 1) {
      if (code[cursor] === "(") innerDepth += 1;
      else if (code[cursor] === ")") innerDepth -= 1;
      else if (innerDepth === 1 && /^as\b/i.test(code.slice(cursor, cursor + 3))) {
        const before = code[cursor - 1] ?? " ";
        if (!/[\p{L}\p{N}_$]/u.test(before)) asEnd = cursor + 2;
      }
    }
    if (asEnd >= 0 && /^[\s\p{L}\p{N}_$().,<>]*$/u.test(code.slice(asEnd, index))) return true;
  }
  return false;
}

function createTableTypePosition(code: string, index: number): boolean {
  let opening = -1;
  for (const match of code.slice(0, index).matchAll(/\bcreate\s+(?:or\s+replace\s+)?(?:temp(?:orary)?\s+)?table\b/gi)) {
    const candidate = code.indexOf("(", (match.index ?? 0) + match[0].length);
    if (candidate >= 0 && candidate < index) opening = candidate;
  }
  if (opening < 0) return false;
  let depth = 1;
  let segmentStart = opening + 1;
  for (let cursor = opening + 1; cursor < index; cursor += 1) {
    if (code[cursor] === "(") depth += 1;
    else if (code[cursor] === ")") depth -= 1;
    else if (code[cursor] === "," && depth === 1) segmentStart = cursor + 1;
  }
  if (depth < 1) return false;
  return /[\p{L}_][\p{L}\p{N}_$]*/u.test(code.slice(segmentStart, index));
}

function nestedTypePosition(code: string, index: number): boolean {
  const prefix = code.slice(0, index);
  return /\b(?:array|map|struct|row|tuple)\s*<[^<>]*$/i.test(prefix);
}

function knownTypePosition(code: string, index: number, word: string): boolean {
  if (!SQL_TYPE_WORDS.has(word.toLowerCase())) return false;
  const prefix = code.slice(0, index);
  return /::\s*$/.test(prefix) || castTypePosition(code, index) || createTableTypePosition(code, index) || nestedTypePosition(code, index);
}

function fallbackTypeMatches(source: string, config: SqlStyleConfig): Array<{ word: string; index: number }> {
  const code = maskNonCode(source);
  const matches: Array<{ word: string; index: number }> = [];
  for (const match of code.matchAll(/[\p{L}_][\p{L}\p{N}_$]*/gu)) {
    const word = match[0] ?? "";
    const index = match.index ?? 0;
    if (!knownTypePosition(code, index, word) || isQuotedIdentifier(source, index, index + word.length - 1, word)) continue;
    if (config.typeIgnoreWords.has(word.toLowerCase()) || config.typeIgnoreWordsRegex?.test(word)) continue;
    matches.push({ word, index });
  }
  return matches;
}

function typeMatches(source: string, config: SqlStyleConfig): Array<{ word: string; index: number }> {
  const dialect = resolveDialect(config.dialect);
  if (!dialect) return fallbackTypeMatches(source, config);
  let parsed: ReturnType<typeof parseSql>;
  try {
    parsed = parseSql(source, dialect);
  } catch {
    return fallbackTypeMatches(source, config);
  }
  const visibleSource = maskNonCode(source);
  const matches: Array<{ word: string; index: number }> = [];
  for (const token of parsed.tokens) {
    const explicitType = token.consumedAs === "type";
    const candidate = identifierTokenText(token);
    if (!candidate || visibleSource[candidate.index] === " ") continue;
    if (isQuotedIdentifier(source, candidate.index, candidate.index + candidate.word.length - 1, candidate.word)) continue;
    const knownTypeInContext = knownTypePosition(visibleSource, candidate.index, candidate.word);
    if (!explicitType && token.role === "keyword" && SQL_KEYWORDS.has(candidate.word.toLowerCase())) continue;
    if (!explicitType && !knownTypeInContext) continue;
    if (config.typeIgnoreWords.has(candidate.word.toLowerCase()) || config.typeIgnoreWordsRegex?.test(candidate.word)) continue;
    matches.push(candidate);
  }
  return matches;
}

type CapitalisationCase = "upper" | "lower" | "capitalise" | "pascal" | "snake" | "camel";

function expectedCapitalisation(word: string, policy: string, consistentCase: CapitalisationCase): string {
  const effectivePolicy = policy === "consistent" ? consistentCase : policy;
  if (effectivePolicy === "upper") return word.toUpperCase();
  if (effectivePolicy === "lower") return word.toLowerCase();
  if (effectivePolicy === "pascal" || effectivePolicy === "camel") {
    const lowerFirst = effectivePolicy === "camel";
    return word.replace(
      /([^a-zA-Z0-9]+|^)([a-zA-Z0-9])([a-zA-Z0-9]*)/g,
      (_match, separator: string, initial: string, rest: string) => separator + (lowerFirst ? initial.toLowerCase() : initial.toUpperCase()) + rest,
    );
  }
  if (effectivePolicy === "snake") {
    if (word === word.toUpperCase()) return word.toLowerCase();
    return word.replace(/(?<=[a-z0-9])([A-Z])|(?<=[A-Za-z])([0-9])|(?<=[0-9])([A-Za-z])/g, "_$&").toLowerCase();
  }
  return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
}

function consistentCapitalisation(matches: Array<{ word: string; index: number }>): CapitalisationCase {
  const first = matches[0]?.word;
  if (!first || first === first.toUpperCase()) return "upper";
  if (first === first.toLowerCase()) return "lower";
  if (first === first.charAt(0).toUpperCase() + first.slice(1).toLowerCase()) return "capitalise";
  return "upper";
}

function consistentIdentifierCapitalisation(matches: Array<{ word: string; index: number }>): CapitalisationCase {
  const counts = new Map<CapitalisationCase, number>();
  for (const { word } of matches) {
    const policy: CapitalisationCase | undefined =
      word === word.toUpperCase()
        ? "upper"
        : word === word.toLowerCase()
          ? "lower"
          : word === word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()
            ? "capitalise"
            : undefined;
    if (policy) counts.set(policy, (counts.get(policy) ?? 0) + 1);
  }
  let best: CapitalisationCase = "upper";
  let bestCount = counts.get(best) ?? 0;
  for (const policy of ["lower", "capitalise"] as const) {
    const count = counts.get(policy) ?? 0;
    if (count > bestCount) {
      best = policy;
      bestCount = count;
    }
  }
  return best;
}

function fixCapitalisationRules(source: string, config: SqlStyleConfig, rules: Set<string>): string {
  const fixes: Array<{ word: string; index: number; expected: string }> = [];
  const ruleMatches = [
    { rule: "CP01", matches: keywordMatches(source, config), policy: config.keywordPolicy },
    { rule: "CP02", matches: identifierMatches(source, config), policy: config.identifierPolicy },
    { rule: "CP03", matches: functionMatches(source, config), policy: config.functionPolicy },
    { rule: "CP04", matches: literalMatches(source, config), policy: config.literalPolicy },
    { rule: "CP05", matches: typeMatches(source, config), policy: config.typePolicy },
  ];
  for (const item of ruleMatches) {
    if (!rules.has(item.rule)) continue;
    const consistentCase =
      item.rule === "CP02" || item.rule === "CP05" ? consistentIdentifierCapitalisation(item.matches) : consistentCapitalisation(item.matches);
    for (const match of item.matches) {
      const expected = expectedCapitalisation(match.word, item.policy, consistentCase);
      if (match.word !== expected) fixes.push({ ...match, expected });
    }
  }
  let fixed = source;
  for (const fix of fixes.sort((left, right) => right.index - left.index)) {
    fixed = fixed.slice(0, fix.index) + fix.expected + fixed.slice(fix.index + fix.word.length);
  }
  return fixed;
}

function lintCapitalisationRule(
  source: string,
  diagnostics: Diagnostic[],
  code: string,
  subject: string,
  matches: Array<{ word: string; index: number }>,
  policy: string,
): void {
  const consistentCase = code === "CP02" || code === "CP05" ? consistentIdentifierCapitalisation(matches) : consistentCapitalisation(matches);
  for (const match of matches) {
    if (match.word === expectedCapitalisation(match.word, policy, consistentCase)) continue;
    const message =
      policy === "capitalise"
        ? subject + " must be capitalised."
        : ["pascal", "snake", "camel"].includes(policy)
          ? subject + " must use " + policy + " case."
          : subject + " must use " + (policy === "consistent" ? "consistent" : policy) + " capitalization.";
    addDiagnostic(source, diagnostics, code, message, match.index);
  }
}

function maskJinjaForSqlParsing(source: string): string {
  return source.replace(/\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\}|\{#[\s\S]*?#\}/g, (template) => template.replace(/[^\r\n]/g, " "));
}

function leadingIndent(source: string, token: SqlToken): string | undefined {
  const lineStart = source.lastIndexOf("\n", token.start - 1) + 1;
  const indent = source.slice(lineStart, token.start);
  return /^[\t ]*$/.test(indent) ? indent : undefined;
}

function lintIndentationRule(source: string, formatted: string, config: SqlStyleConfig, diagnostics: Diagnostic[]): void {
  const dialect = resolveDialect(config.dialect) ?? "postgres";
  let sourceTokens: SqlToken[];
  let formattedTokens: SqlToken[];
  try {
    sourceTokens = parseSql(maskJinjaForSqlParsing(source), dialect).tokens.filter((token) => token.text.trim().length > 0);
    formattedTokens = parseSql(maskJinjaForSqlParsing(formatted), dialect).tokens.filter((token) => token.text.trim().length > 0);
  } catch {
    return;
  }
  if (sourceTokens.length !== formattedTokens.length) return;
  for (let index = 0; index < sourceTokens.length; index += 1) {
    const sourceToken = sourceTokens[index];
    const formattedToken = formattedTokens[index];
    if (!sourceToken || !formattedToken || sourceToken.role !== formattedToken.role || sourceToken.text !== formattedToken.text) return;
  }

  for (let index = 0; index < sourceTokens.length; index += 1) {
    const sourceToken = sourceTokens[index];
    const formattedToken = formattedTokens[index];
    const previousSourceToken = sourceTokens[index - 1];
    const previousFormattedToken = formattedTokens[index - 1];
    if (!sourceToken || !formattedToken) continue;
    const startsSourceLine = !previousSourceToken || previousSourceToken.line !== sourceToken.line;
    const startsFormattedLine = !previousFormattedToken || previousFormattedToken.line !== formattedToken.line;
    if (!startsSourceLine || !startsFormattedLine || sourceToken.line !== formattedToken.line) continue;
    const sourceIndent = leadingIndent(source, sourceToken);
    const formattedIndent = leadingIndent(formatted, formattedToken);
    if (sourceIndent === undefined || formattedIndent === undefined || sourceIndent === formattedIndent) continue;
    addDiagnostic(source, diagnostics, "LT02", "Indentation differs from the configured layout.", sourceToken.start);
  }
}

function lintSource(source: string, formatted: string, config: SqlStyleConfig, rules: Set<string>): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  if (rules.has("LT12") && source.length > 0 && !source.endsWith("\n")) {
    addDiagnostic(source, diagnostics, "LT12", "Files must end with a newline.", source.length);
  }
  if (rules.has("LT01") && source !== formatted) {
    const originalLines = source.split("\n");
    const formattedLines = formatted.split("\n");
    const count = Math.max(originalLines.length, formattedLines.length);
    for (let index = 0; index < count; index += 1) {
      if (originalLines[index] === formattedLines[index]) continue;
      const offset = source.split("\n").slice(0, index).join("\n").length + (index > 0 ? 1 : 0);
      addDiagnostic(source, diagnostics, "LT01", "SQL layout differs from the configured formatter.", offset);
    }
  }
  if (rules.has("LT05")) {
    const lines = source.split("\n");
    lines.forEach((line, index) => {
      if (line.length <= config.maxLineLength) return;
      const offset = source.split("\n").slice(0, index).join("\n").length + (index > 0 ? 1 : 0);
      addDiagnostic(source, diagnostics, "LT05", "Line exceeds the configured maximum length of " + config.maxLineLength + ".", offset + config.maxLineLength);
    });
  }
  if (rules.has("LT02")) lintIndentationRule(source, formatted, config, diagnostics);
  if (rules.has("CP01")) lintCapitalisationRule(source, diagnostics, "CP01", "SQL keywords", keywordMatches(source, config), config.keywordPolicy);
  if (rules.has("CP02"))
    lintCapitalisationRule(source, diagnostics, "CP02", "Unquoted identifiers", identifierMatches(source, config), config.identifierPolicy);
  if (rules.has("CP03")) lintCapitalisationRule(source, diagnostics, "CP03", "Function names", functionMatches(source, config), config.functionPolicy);
  if (rules.has("CP04")) lintCapitalisationRule(source, diagnostics, "CP04", "Boolean/null literals", literalMatches(source, config), config.literalPolicy);
  if (rules.has("CP05")) lintCapitalisationRule(source, diagnostics, "CP05", "Data types", typeMatches(source, config), config.typePolicy);
  const dbtRules = ["DBT01", "DBT02", "DBT03", "DBT04", "DBT05"];
  const activeDbtRules = dbtRules.filter((rule) => rules.has(rule));
  if (activeDbtRules.length > 0) lintDbtRules(source, diagnostics, new Set(activeDbtRules));
  return diagnostics.sort((left, right) => left.line - right.line || left.column - right.column || left.code.localeCompare(right.code));
}

function topLevelCteSpans(source: string): Array<[number, number]> {
  const code = maskNonCode(source, false, false, true);
  const tokens = [...code.matchAll(/"(?:""|\\.|[^"\\])*"|\x60(?:\x60\x60|\\.|[^\x60\\])*\x60|\[(?:\]\]|[^\]])*\]|[\p{L}_][\p{L}\p{N}_$]*|[^\s]/gu)].map(
    (match) => ({ text: match[0], start: match.index }),
  );
  const spans: Array<[number, number]> = [];
  const afterGroup = (start: number): number | undefined => {
    let depth = 0;
    for (let index = start; index < tokens.length; index += 1) {
      if (tokens[index]?.text === "(") depth += 1;
      else if (tokens[index]?.text === ")" && --depth === 0) return index + 1;
    }
    return undefined;
  };
  const keyword = (index: number): string | undefined => tokens[index]?.text.toLowerCase();
  let depth = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]?.text;
    if (token === "(") depth += 1;
    else if (token === ")") depth = Math.max(0, depth - 1);
    if (depth !== 0 || keyword(index) !== "with") continue;
    let cursor = index + 1;
    if (keyword(cursor) === "recursive") cursor += 1;
    while (cursor < tokens.length) {
      const name = tokens[cursor]?.text;
      if (!name || !/^[\p{L}_"\x60\[]/u.test(name)) break;
      cursor += 1;
      if (keyword(cursor) === "(") {
        const afterColumns = afterGroup(cursor);
        if (afterColumns === undefined) break;
        cursor = afterColumns;
      }
      if (keyword(cursor) !== "as") break;
      cursor += 1;
      if (keyword(cursor) === "not") cursor += 1;
      if (keyword(cursor) === "materialized") cursor += 1;
      if (keyword(cursor) !== "(") break;
      const afterQuery = afterGroup(cursor);
      if (afterQuery === undefined) break;
      spans.push([tokens[cursor]!.start, tokens[afterQuery - 1]!.start]);
      cursor = afterQuery;
      if (keyword(cursor) !== ",") break;
      cursor += 1;
    }
  }
  return spans;
}

function lintDbtRules(source: string, diagnostics: Diagnostic[], rules: Set<string>): void {
  const code = maskNonCode(source);
  if (rules.has("DBT01")) {
    const cteSpans = topLevelCteSpans(source);
    for (const match of maskNonCode(source, false, true).matchAll(/\{\{\s*(?:ref|source)\s*\(/gi)) {
      const offset = match.index ?? 0;
      if (!cteSpans.some(([start, end]) => offset > start && offset < end)) {
        addDiagnostic(source, diagnostics, "DBT01", "Use ref() and source() inside a top-level CTE.", offset);
      }
    }
  }
  if (rules.has("DBT02")) {
    const tokens: Array<{ value: string; offset: number; depth: number }> = [];
    let depth = 0;
    for (let index = 0; index < code.length; ) {
      const character = code[index] ?? "";
      if (character === "(") {
        depth += 1;
        index += 1;
        continue;
      }
      if (character === ")") {
        depth = Math.max(0, depth - 1);
        index += 1;
        continue;
      }
      const word = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(code.slice(index));
      if (word) {
        tokens.push({ value: (word[0] ?? "").toLowerCase(), offset: index, depth });
        index += (word[0] ?? "").length;
      } else index += 1;
    }
    const boundaries = new Set([
      "from",
      "where",
      "group",
      "having",
      "qualify",
      "order",
      "limit",
      "union",
      "except",
      "intersect",
      "join",
      "left",
      "right",
      "inner",
      "outer",
      "full",
      "cross",
    ]);
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index]!;
      if (token.value !== "on") continue;
      const priorJoin = tokens
        .slice(0, index)
        .reverse()
        .find((candidate) => candidate.depth === token.depth && (candidate.value === "join" || boundaries.has(candidate.value)));
      if (priorJoin?.value !== "join") continue;
      for (let next = index + 1; next < tokens.length; next += 1) {
        const candidate = tokens[next]!;
        if (candidate.depth < token.depth || (candidate.depth === token.depth && boundaries.has(candidate.value))) break;
        if (candidate.depth === token.depth && candidate.value === "or") {
          addDiagnostic(source, diagnostics, "DBT02", "Avoid OR in a JOIN ON condition.", candidate.offset);
          break;
        }
      }
    }
  }
  if (rules.has("DBT03")) {
    const pattern = /\b(?:where|and|or)\s+[A-Za-z_][A-Za-z0-9_$]*\s*\(\s*[A-Za-z_][A-Za-z0-9_$]*\s*\)\s*(?:=|<>|!=|<=|>=|<|>)/gi;
    for (const match of code.matchAll(pattern)) addDiagnostic(source, diagnostics, "DBT03", "Avoid wrapping a filter column in a function.", match.index ?? 0);
  }
  if (rules.has("DBT04")) {
    const visibleStrings = maskNonCode(source, true);
    const pattern = /\b(?:like|ilike)\s+(['"])(?:%|_)[\s\S]*?['"]/gi;
    for (const match of visibleStrings.matchAll(pattern))
      addDiagnostic(source, diagnostics, "DBT04", "Avoid a leading wildcard in LIKE patterns.", match.index ?? 0);
  }
  if (rules.has("DBT05")) {
    const pattern = /\b(?:from|join)\s+([A-Za-z_][A-Za-z0-9_$]*(?:\.[A-Za-z_][A-Za-z0-9_$]*)+)\b/gi;
    for (const match of code.matchAll(pattern)) {
      const offset = (match.index ?? 0) + match[0].indexOf(match[1] ?? "");
      addDiagnostic(source, diagnostics, "DBT05", "Use ref() or source() instead of a hard-coded relation.", offset);
    }
  }
}

function printLintResults(files: string[], diagnosticsByFile: Map<string, Diagnostic[]>, outputFormat: string): number {
  const orderedFiles = [...new Set([...files, ...diagnosticsByFile.keys()])];
  const results = orderedFiles.flatMap((file) =>
    (diagnosticsByFile.get(file) ?? []).map((diagnostic) => ({
      file,
      code: diagnostic.code,
      message: diagnostic.message,
      line: diagnostic.line,
      column: diagnostic.column,
      severity: diagnostic.severity,
    })),
  );
  if (outputFormat === "json") {
    dbtConsole.log(JSON.stringify(results, null, 2));
  } else if (outputFormat === "github-annotation") {
    for (const result of results) {
      dbtConsole.log(
        "::" + result.severity + " file=" + result.file + ",line=" + result.line + ",col=" + result.column + "::[" + result.code + "] " + result.message,
      );
    }
  } else {
    for (const result of results) {
      dbtConsole.log(result.file + ":" + result.line + ":" + result.column + " [" + result.code + "] " + result.message);
    }
    dbtConsole.log(results.length + " issue" + (results.length === 1 ? "" : "s") + " in " + files.length + " SQL file" + (files.length === 1 ? "" : "s"));
  }
  return results.some((result) => result.severity === "error") ? 1 : 0;
}

export async function runSqlQualityCommand(
  args: CliArguments,
  project: DbtProject,
  discovered?: DiscoveredProject,
  profile?: DbtProfile,
  adapter?: DbtAdapter,
): Promise<number> {
  const isLint = args.command === "lint";
  if (!isLint && args.command !== "format") throw new DbtError("Unknown SQL quality command " + args.command, { code: "CLI_USAGE" });
  if (args.select || args.exclude || args.resourceType || args.excludeResourceType || args.inline) {
    throw new DbtError("SQL quality commands accept file and directory paths instead of resource selectors", { code: "CLI_USAGE" });
  }
  if (isLint && args.layout?.length) throw new DbtError("--layout is supported by format", { code: "CLI_USAGE" });
  if (!isLint && (args.rules || args.excludeRules || args.changed || args.fix)) {
    throw new DbtError("--rules, --exclude-rules, --changed, and --fix are supported by lint", { code: "CLI_USAGE" });
  }
  if (isLint && args.check) throw new DbtError("--check is supported by format", { code: "CLI_USAGE" });
  if (!isLint && args.output) throw new DbtError("--format is supported by lint output", { code: "CLI_USAGE" });
  if (isLint && args.output && !["human", "json", "github-annotation"].includes(args.output)) {
    throw new DbtError("--format must be human, json, or github-annotation for lint", { code: "CLI_USAGE" });
  }
  const styleSections = await findStyleConfig(project, args.configPath);
  const config = parseStyleConfig(args, styleSections);
  const templater = styleSections.get("sqlfluff")?.get("templater")?.trim() || "jinja";
  if (templater.toLowerCase() !== "dbt") {
    const message = `SQLFluff templater '${templater}' is not supported. dbt lint/format only supports SQLFluff templater 'dbt'. Continuing anyway.`;
    emitDbtWarningOnce("dbt9000", message, `[WARNING][NotSupported (dbt9000)]: ${message}`);
  }
  const dbtIgnore = await loadDbtIgnore(project.root);
  const requested = args.changed ? [...args.positional, ...changedSqlPaths(project.root, allowsJinjaFileExtensions(project), dbtIgnore)] : args.positional;
  const files = args.changed && requested.length === 0 ? [] : await collectSqlFiles(project, requested, await readIgnorePatterns(project.root), dbtIgnore);
  const nodesByFile = new Map((discovered?.nodes ?? []).map((node) => [path.resolve(node.rootPath, node.originalFilePath), node]));
  const sourceTracking = createTemplateSourceTracking();
  const renderer =
    isLint && discovered
      ? new TemplateRenderer({
          discovered,
          ...(profile ? { profile } : {}),
          ...(adapter ? { adapter } : {}),
          ...(args.vars ? { variables: args.vars } : {}),
          execute: config.jinjaRenderMode === "symbolic",
          symbolicIntrospection: config.jinjaRenderMode === "symbolic",
          emptyIntrospection: config.jinjaRenderMode === "rendered",
          sourceTracking,
          contextOverrides: { log: () => "", print: () => "" },
          which: args.command,
        })
      : undefined;
  if (isLint) {
    const rules = enabledRules(config);
    const sourceRules = new Set([...rules].filter((rule) => rule === "DBT01"));
    const renderedRules = new Set([...rules].filter((rule) => rule !== "DBT01"));
    const diagnosticsByFile = new Map<string, Diagnostic[]>();
    const diagnosticKeysByFile = new Map<string, Set<string>>();
    for (const file of files) {
      const source = await readFile(file, "utf8");
      const fixableSource = args.fix ? fixCapitalisationRules(source, config, rules) : source;
      const formattedSource = formatSource(fixableSource, config);
      const node = nodesByFile.get(path.resolve(file));
      const mappedSource = args.fix ? formattedSource : source;
      sourceTracking.sources.set(file, mappedSource);
      const instrumentedSource = instrumentTemplateSource(
        mappedSource,
        [
          {
            start: 0,
            end: mappedSource.length,
            filePath: file,
            sourceStart: 0,
            sourceText: mappedSource,
          },
        ],
        sourceTracking,
      );
      const variants = renderedSqlVariants(instrumentedSource, node, config, renderer, sourceTracking);
      const localDiagnostics: Array<{ filePath: string; diagnostic: Diagnostic }> = [];
      for (const diagnostic of lintSource(mappedSource, formatSource(mappedSource, config), config, sourceRules)) {
        localDiagnostics.push({ filePath: file, diagnostic });
      }
      for (const variant of variants) {
        const formattedVariant = formatSource(variant.sql, config);
        const diagnostics = lintSource(variant.sql, formattedVariant, config, renderedRules);
        for (const diagnostic of diagnostics) {
          localDiagnostics.push(mapDiagnosticToSource(diagnostic, variant.spans, sourceTracking, file));
        }
      }
      if (args.fix && source !== formattedSource) await writeFile(file, formattedSource, "utf8");
      for (const entry of localDiagnostics) {
        const relative = path.relative(project.root, entry.filePath).split(path.sep).join("/");
        const key = `${entry.diagnostic.code}:${entry.diagnostic.line}:${entry.diagnostic.column}:${entry.diagnostic.message}`;
        const keys = diagnosticKeysByFile.get(relative) ?? new Set<string>();
        if (keys.has(key)) continue;
        keys.add(key);
        diagnosticKeysByFile.set(relative, keys);
        diagnosticsByFile.set(relative, [...(diagnosticsByFile.get(relative) ?? []), entry.diagnostic]);
      }
    }
    const relativeFiles = files.map((file) => path.relative(project.root, file).split(path.sep).join("/"));
    return printLintResults(relativeFiles, diagnosticsByFile, args.output ?? "human");
  }
  let changed = 0;
  for (const file of files) {
    const source = await readFile(file, "utf8");
    const formatted = formatSource(source, config);
    if (source === formatted) continue;
    changed += 1;
    if (args.check) dbtConsole.log(path.relative(project.root, file) + " needs formatting");
    else {
      await writeFile(file, formatted, "utf8");
      dbtConsole.log("Formatted " + path.relative(project.root, file));
    }
  }
  if (args.check && changed > 0) {
    dbtConsole.error("Formatting check failed for " + changed + " SQL file" + (changed === 1 ? "" : "s") + ".");
    return 1;
  }
  if (changed === 0) dbtConsole.log("All " + files.length + " SQL file" + (files.length === 1 ? " is" : "s are") + " formatted.");
  return 0;
}
