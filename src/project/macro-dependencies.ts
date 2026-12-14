import { JINJA_IDENTIFIER_PATTERN } from "../core/jinja-identifiers.js";

export interface MacroDispatchContext {
  adapterType: string;
  rootPackageName: string;
  dispatch?: Array<{ macroNamespace: string; searchOrder: string[] }>;
}

const adapterParentTypes: Readonly<Record<string, readonly string[]>> = {
  databricks: ["spark"],
  redshift: ["postgres"],
  starburst: ["trino"]
};

export function adapterDispatchPrefixes(adapterType: string): string[] {
  const prefixes: string[] = [];
  const pending = [adapterType.trim().toLowerCase()];
  while (pending.length > 0) {
    const prefix = pending.shift();
    if (!prefix || prefixes.includes(prefix)) continue;
    prefixes.push(prefix);
    pending.push(...(adapterParentTypes[prefix] ?? []));
  }
  prefixes.push("default");
  return prefixes;
}

function mapping(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function macroIdForName(macros: Record<string, unknown>, name: string, rootPackageName: string): string | undefined {
  let firstAvailable: string | undefined;
  for (const [id, value] of Object.entries(macros)) {
    const macro = mapping(value);
    if (macro?.name !== name) continue;
    if (macro.package_name === rootPackageName) return id;
    firstAvailable ??= id;
  }
  return firstAvailable;
}

function dispatchedMacroId(
  name: string,
  namespace: string | undefined,
  macros: Record<string, unknown>,
  context: MacroDispatchContext
): string | undefined {
  if (namespace === undefined) {
    for (const prefix of adapterDispatchPrefixes(context.adapterType)) {
      const id = macroIdForName(macros, `${prefix}__${name}`, context.rootPackageName);
      if (id) return id;
    }
    return macroIdForName(macros, name, context.rootPackageName);
  }

  const macroNamespace = namespace;
  const configured = context.dispatch?.find((entry) => entry.macroNamespace === macroNamespace);
  const searchOrder = configured?.searchOrder ?? (macroNamespace === "dbt"
    ? [context.rootPackageName, "dbt"]
    : [macroNamespace]);
  for (const packageName of searchOrder) {
    for (const prefix of adapterDispatchPrefixes(context.adapterType)) {
      const id = `macro.${packageName}.${prefix}__${name}`;
      if (Object.hasOwn(macros, id)) return id;
    }
  }
  return undefined;
}

export function macroDependenciesFor(
  record: Record<string, unknown>,
  macros: Record<string, unknown>,
  context: MacroDispatchContext
): Set<string> {
  const dependencies = new Set<string>();
  const declared = mapping(record.depends_on)?.macros;
  if (Array.isArray(declared)) {
    for (const id of declared) if (typeof id === "string") dependencies.add(id);
  }

  const source = typeof record.macro_sql === "string"
    ? record.macro_sql
    : typeof record.raw_code === "string" ? record.raw_code : "";
  const dispatchPattern = new RegExp(String.raw`\badapter\s*\.\s*dispatch\s*\(\s*(?<nameQuote>['"])(?<name>${JINJA_IDENTIFIER_PATTERN})\k<nameQuote>\s*(?:,\s*(?:(?<namespaceQuote>['"])(?<namespace>${JINJA_IDENTIFIER_PATTERN})\k<namespaceQuote>|macro_namespace\s*=\s*(?<keywordQuote>['"])(?<keywordNamespace>${JINJA_IDENTIFIER_PATTERN})\k<keywordQuote>)\s*)?\)`, "gu");
  for (const match of source.matchAll(dispatchPattern)) {
    const name = match.groups?.name;
    if (!name) continue;
    const namespace = match.groups?.namespace ?? match.groups?.keywordNamespace;
    const id = dispatchedMacroId(name, namespace, macros, context);
    if (id) dependencies.add(id);
  }
  return dependencies;
}

export function adapterTypeForStateRecord(record: Record<string, unknown>, fallback: string): string {
  const config = mapping(record.config);
  const configured = record.adapter ?? config?.adapter;
  return typeof configured === "string" && configured.trim().length > 0
    ? configured.trim().toLowerCase()
    : fallback;
}

