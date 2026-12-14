import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { parseDocument } from "yaml";
import nunjucks from "nunjucks";
import { DbtError } from "../core/errors.js";
import { pythonBooleanValue } from "../core/python-literal.js";
import { yamlToJS } from "../core/yaml.js";
import { installJinjaExtensions } from "../core/jinja-extensions.js";

export interface NamedSelector {
  name: string;
  definition: unknown;
  default?: boolean;
  description?: string;
}

function mapping(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function selectorArray(value: unknown, label: string, filePath: string, active: Set<object>): void {
  if (!Array.isArray(value)) {
    throw new DbtError(`${label} must be a list of selector definitions`, { code: "INVALID_SELECTOR_YAML", filePath });
  }
  value.forEach((entry, index) => {
    validateSelectorDefinition(entry, `${label}[${index}]`, filePath, active);
  });
}

function protectSelectorDefaultTemplates(source: string): { source: string; defaults: Map<string, string> } {
  const lines = source.match(/[^\n]*(?:\n|$)/g)?.filter((line) => line.length > 0) ?? [];
  const defaults = new Map<string, string>();
  const output: string[] = [];
  let selectorIndent: number | undefined;
  let markerPrefix = "__DBT_TYPESCRIPT_DEFERRED_SELECTOR_DEFAULT_";
  while (source.includes(markerPrefix)) markerPrefix += "_";

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const lineEnding = line.match(/\r?\n$/)?.[0] ?? "";
    const body = line.slice(0, line.length - lineEnding.length);
    if (selectorIndent === undefined) {
      const selectorsMatch = /^([ \t]*)selectors\s*:\s*(?:#.*)?$/.exec(body);
      if (selectorsMatch) selectorIndent = selectorsMatch[1]!.length;
      output.push(line);
      continue;
    }

    const lineIndent = body.match(/^[ \t]*/)?.[0].length ?? 0;
    if (body.trim().length > 0 && !body.trimStart().startsWith("#") && lineIndent <= selectorIndent) {
      selectorIndent = undefined;
      output.push(line);
      continue;
    }

    const defaultMatch = /^([ \t]*default\s*:\s*)(.*)$/.exec(body);
    if (!defaultMatch || lineIndent <= selectorIndent) {
      output.push(line);
      continue;
    }

    const rawValue = defaultMatch[2] ?? "";
    let blockEnd = index;
    const blockStyle = /^[|>][+-]?(?:\s|$)/.test(rawValue.trim());
    if (blockStyle) {
      for (let next = index + 1; next < lines.length; next += 1) {
        const nextBody = lines[next]!.replace(/\r?\n$/, "");
        const nextIndent = nextBody.match(/^[ \t]*/)?.[0].length ?? 0;
        if (nextBody.trim().length > 0 && nextIndent <= lineIndent) break;
        blockEnd = next;
      }
    }
    const blockText = lines
      .slice(index + 1, blockEnd + 1)
      .map((entry) => entry.replace(/\r?\n$/, ""))
      .join("\n");
    const hasJinja = /{{|{%|\{#/.test(`${rawValue}\n${blockText}`);
    if (!hasJinja) {
      output.push(line);
      continue;
    }

    let template: unknown;
    try {
      const scalarSource = `value: ${rawValue}${blockEnd > index ? `\n${blockText}` : ""}`;
      const scalarDocument = parseDocument(scalarSource);
      if (scalarDocument.errors.length === 0) {
        const scalarRoot = mapping(scalarDocument.toJS());
        template = scalarRoot?.value;
      }
    } catch {
      template = undefined;
    }
    if (typeof template !== "string" || !/{{|{%|\{#/.test(template)) {
      template = `${rawValue.trim()}${blockText ? `\n${blockText}` : ""}`;
      if (
        typeof template === "string" &&
        template.length >= 2 &&
        ((template.startsWith('"') && template.endsWith('"')) || (template.startsWith("'") && template.endsWith("'")))
      ) {
        template = template.slice(1, -1);
      }
    }
    if (typeof template !== "string" || !/{{|{%|\{#/.test(template)) {
      output.push(line);
      continue;
    }

    const marker = `${markerPrefix}${defaults.size}__`;
    defaults.set(marker, template);
    output.push(`${defaultMatch[1]}${JSON.stringify(marker)}${lineEnding}`);
    for (let skipped = index + 1; skipped <= blockEnd; skipped += 1) {
      const ending = lines[skipped]!.match(/\r?\n$/)?.[0] ?? "";
      output.push(ending);
    }
    index = blockEnd;
  }
  return { source: output.join(""), defaults };
}

function validateSelectorDefinition(value: unknown, label: string, filePath: string, active = new Set<object>()): void {
  if (typeof value === "string") return;
  if (typeof value !== "object" || value === null) {
    throw new DbtError(`${label} must be a string, list, or mapping`, { code: "INVALID_SELECTOR_YAML", filePath });
  }
  if (active.has(value)) {
    throw new DbtError(`${label} contains a recursive selector definition`, { code: "INVALID_SELECTOR_YAML", filePath });
  }
  active.add(value);
  try {
    if (Array.isArray(value)) {
      value.forEach((entry, index) => {
        validateSelectorDefinition(entry, `${label}[${index}]`, filePath, active);
      });
      return;
    }
    const definition = value as Record<string, unknown>;
    const hasUnion = Object.hasOwn(definition, "union");
    const hasIntersection = Object.hasOwn(definition, "intersection");
    if (hasUnion || hasIntersection) {
      if (hasUnion && hasIntersection) {
        throw new DbtError(`${label} must use either union or intersection`, { code: "INVALID_SELECTOR_YAML", filePath });
      }
      const key = hasUnion ? "union" : "intersection";
      const unexpectedKey = Object.keys(definition).find((candidate) => candidate !== key && candidate !== "exclude");
      if (unexpectedKey !== undefined) {
        throw new DbtError(`${label} has unknown ${key} option ${JSON.stringify(unexpectedKey)}`, { code: "INVALID_SELECTOR_YAML", filePath });
      }
      const definitions = definition[key];
      if (!Array.isArray(definitions) || (hasIntersection && definitions.length === 0)) {
        throw new DbtError(`${label}.${key} must be a${hasIntersection ? " non-empty" : ""} list`, { code: "INVALID_SELECTOR_YAML", filePath });
      }
      selectorArray(definitions, `${label}.${key}`, filePath, active);
      if (definition.exclude !== undefined && definition.exclude !== null) selectorArray(definition.exclude, `${label}.exclude`, filePath, active);
      return;
    }

    if (typeof definition.method === "string") {
      const graphKeys = ["children", "parents", "childrens_parents", "children_depth", "parents_depth"];
      const allowedKeys = new Set(["method", "value", "exclude", "indirect_selection", ...graphKeys]);
      const unexpectedKey = Object.keys(definition).find((key) => !allowedKeys.has(key));
      if (unexpectedKey !== undefined) {
        throw new DbtError(`${label} has unknown method option ${JSON.stringify(unexpectedKey)}`, { code: "INVALID_SELECTOR_YAML", filePath });
      }
      const methodValue = definition.value;
      if (
        !Object.hasOwn(definition, "value") ||
        methodValue === null ||
        (typeof methodValue !== "string" && typeof methodValue !== "number" && typeof methodValue !== "boolean")
      ) {
        throw new DbtError(`${label}.value must be a string, boolean, or number`, { code: "INVALID_SELECTOR_YAML", filePath });
      }
      for (const key of ["children", "parents", "childrens_parents"]) {
        const flag = definition[key];
        if (flag !== undefined && typeof flag !== "boolean") {
          throw new DbtError(`${label}.${key} must be a boolean`, { code: "INVALID_SELECTOR_YAML", filePath });
        }
      }
      for (const key of ["children_depth", "parents_depth"]) {
        const depth = definition[key];
        if (depth !== undefined && depth !== null && (typeof depth !== "number" || !Number.isInteger(depth) || depth < 0 || depth > 0xffff_ffff)) {
          throw new DbtError(`${label}.${key} must be a non-negative integer`, { code: "INVALID_SELECTOR_YAML", filePath });
        }
      }
      const indirectSelection = definition.indirect_selection;
      if (indirectSelection !== undefined && indirectSelection !== null && !["eager", "cautious", "buildable", "empty"].includes(String(indirectSelection))) {
        throw new DbtError(`${label}.indirect_selection must be eager, cautious, buildable, or empty`, { code: "INVALID_SELECTOR_YAML", filePath });
      }
      if (definition.method === "selector" && graphKeys.some((key) => definition[key] !== undefined && definition[key] !== null)) {
        throw new DbtError(`${label} cannot apply graph operators to a selector reference`, { code: "INVALID_SELECTOR_YAML", filePath });
      }
      if (definition.method === "selector" && definition.indirect_selection !== undefined && definition.indirect_selection !== null) {
        throw new DbtError(`${label} cannot set indirect_selection on a selector reference`, { code: "INVALID_SELECTOR_YAML", filePath });
      }
      if (definition.exclude !== undefined && definition.exclude !== null) selectorArray(definition.exclude, `${label}.exclude`, filePath, active);
      return;
    }

    if (Object.hasOwn(definition, "exclude")) {
      if (Object.keys(definition).length !== 1) {
        throw new DbtError(`${label} exclude definition cannot include other options`, { code: "INVALID_SELECTOR_YAML", filePath });
      }
      selectorArray(definition.exclude, `${label}.exclude`, filePath, active);
      return;
    }

    const entries = Object.entries(definition);
    if (entries.length === 1) {
      const [method, methodValue] = entries[0]!;
      if (methodValue === null || typeof methodValue === "object") {
        throw new DbtError(`${label}.${method} must have a scalar value`, { code: "INVALID_SELECTOR_YAML", filePath });
      }
      return;
    }
    throw new DbtError(`${label} must use method/value, union, intersection, exclude, or one method key`, { code: "INVALID_SELECTOR_YAML", filePath });
  } finally {
    active.delete(value);
  }
}

function evaluateDefault(value: unknown, name: string, context: { targetName?: string; target?: Record<string, unknown> }, filePath: string): boolean {
  if (value === null) return false;
  if (value === undefined) return false;
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") {
    throw new DbtError(`Selector ${JSON.stringify(name)} default must be a boolean or string`, { code: "INVALID_SELECTOR_YAML", filePath });
  }
  let rendered = value;
  try {
    if (/{{|{%|\{#/.test(value)) {
      if (!context.targetName) {
        throw new DbtError(`Selector ${JSON.stringify(name)} uses a target-based default but no profile target is configured`, {
          code: "PROFILE_TARGET_NOT_FOUND",
          filePath,
        });
      }
      const environment = new nunjucks.Environment(null, { autoescape: false, throwOnUndefined: false, noCache: true });
      installJinjaExtensions(environment);
      environment.addFilter("as_bool", (input: unknown) => {
        const converted = pythonBooleanValue(input);
        if (converted !== undefined) return converted;
        throw new DbtError(`Cannot convert ${JSON.stringify(input)} to a boolean`, { code: "INVALID_SELECTOR_YAML", filePath });
      });
      rendered = environment.renderString(value, { target: { ...context.target, name: context.targetName } });
    }
    const normalized = rendered.trim().toLowerCase();
    return !["", "false", "0", "none", "null"].includes(normalized);
  } catch (error) {
    if (error instanceof DbtError) throw error;
    throw new DbtError(`Could not render default for selector ${JSON.stringify(name)}: ${error instanceof Error ? error.message : String(error)}`, {
      code: "INVALID_SELECTOR_YAML",
      filePath,
      cause: error,
    });
  }
}

export async function loadProjectSelectors(
  projectRoot: string,
  context: {
    targetName?: string;
    target?: Record<string, unknown>;
    render?: (source: string, filePath: string) => string;
    resolveDefaults?: boolean;
  } = {},
): Promise<NamedSelector[]> {
  const filePath = path.join(projectRoot, "selectors.yml");
  try {
    await access(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  let source: string;
  try {
    source = await readFile(filePath, "utf8");
  } catch (error) {
    throw new DbtError(`Cannot read selector file: ${filePath}`, { code: "INVALID_SELECTOR_YAML", filePath, cause: error });
  }
  const deferredDefaults = context.resolveDefaults === false ? protectSelectorDefaultTemplates(source) : undefined;
  if (deferredDefaults) source = deferredDefaults.source;
  if (context.render) source = context.render(source, filePath);
  const document = parseDocument(source, { uniqueKeys: true, prettyErrors: true });
  if (document.errors.length > 0) {
    throw new DbtError(document.errors.map((error) => error.message).join("\n"), { code: "INVALID_SELECTOR_YAML", filePath });
  }
  if (document.contents === null) return [];
  const root = mapping(yamlToJS(() => document.toJS(), { code: "INVALID_SELECTOR_YAML", filePath }));
  if (!root || !Array.isArray(root.selectors)) throw new DbtError("selectors.yml must define a selectors list", { code: "INVALID_SELECTOR_YAML", filePath });
  if (deferredDefaults) {
    for (const entry of root.selectors) {
      const definition = mapping(entry);
      if (!definition || typeof definition.default !== "string") continue;
      const template = deferredDefaults.defaults.get(definition.default);
      if (template !== undefined) definition.default = template;
    }
  }
  if (root.version !== undefined && root.version !== null && typeof root.version !== "string" && typeof root.version !== "number") {
    throw new DbtError("selectors.yml version must be a string or number", { code: "INVALID_SELECTOR_YAML", filePath });
  }
  const selectors: NamedSelector[] = [];
  const names = new Set<string>();
  let defaultName: string | undefined;
  for (const entry of root.selectors) {
    const definition = mapping(entry);
    if (!definition || typeof definition.name !== "string" || definition.name.length === 0 || !Object.hasOwn(definition, "definition")) {
      throw new DbtError("Each selector requires a name and definition", { code: "INVALID_SELECTOR_YAML", filePath });
    }
    const name = definition.name;
    if (definition.description !== undefined && definition.description !== null && typeof definition.description !== "string") {
      throw new DbtError(`Selector ${JSON.stringify(name)} description must be a string`, { code: "INVALID_SELECTOR_YAML", filePath });
    }
    validateSelectorDefinition(definition.definition, `Selector ${JSON.stringify(name)} definition`, filePath);
    if (names.has(name)) throw new DbtError(`Selector ${JSON.stringify(name)} is defined more than once`, { code: "DUPLICATE_SELECTOR", filePath });
    names.add(name);
    const defaultIsDeferred = context.resolveDefaults === false && typeof definition.default === "string" && /{{|{%|\{#/.test(definition.default);
    const isDefault = defaultIsDeferred ? false : evaluateDefault(definition.default, name, context, filePath);
    if (isDefault) {
      if (defaultName)
        throw new DbtError(`Selectors ${JSON.stringify(defaultName)} and ${JSON.stringify(name)} are both marked as default`, {
          code: "MULTIPLE_DEFAULT_SELECTORS",
          filePath,
        });
      defaultName = name;
    }
    selectors.push({
      name,
      definition: definition.definition,
      ...(isDefault ? { default: true } : {}),
      ...(typeof definition.description === "string" ? { description: definition.description } : {}),
    });
  }
  return selectors;
}
