import { DbtError } from "../core/errors.js";

function intersectSets(sets: readonly ReadonlySet<string>[]): Set<string> {
  const result = new Set(sets[0] ?? []);
  for (const next of sets.slice(1)) {
    for (const id of result) {
      if (!next.has(id)) result.delete(id);
    }
  }
  return result;
}
import type { DbtNode } from "../core/types.js";
import { emitDbtWarningOnce } from "../core/warnings.js";

export interface GraphResource {
  uniqueId: string;
  name: string;
  resourceType: string;
  packageName: string;
  path: string;
  originalFilePath?: string;
  fqn: string[];
  tags: string[];
  dependsOn: string[];
  sourceName?: string;
  testType?: string;
  testMetadata?: { name: string };
  config?: Record<string, unknown>;
  version?: string | number;
  latestVersion?: string | number;
  versionOrder?: "numeric" | "lexical";
}

export type StateSelectorMap = ReadonlyMap<string, ReadonlySet<string>>;
export type NamedSelectorMap = ReadonlyMap<string, unknown>;
export type IndirectSelectionMode = "eager" | "cautious" | "buildable" | "empty";

const SELECTOR_METHODS = new Set([
  "access",
  "config",
  "exposure",
  "file",
  "fqn",
  "group",
  "metric",
  "package",
  "path",
  "resource_type",
  "result",
  "saved_query",
  "selector",
  "semantic_model",
  "source",
  "source_status",
  "state",
  "tag",
  "test_name",
  "test_type",
  "unit_test",
  "version",
]);

export interface SelectionCriterion {
  ids: ReadonlySet<string>;
  mode: IndirectSelectionMode;
}

export interface DetailedSelection {
  ids: Set<string>;
  criteria: SelectionCriterion[];
}

function indirectSelectionMode(value: unknown, fallback: IndirectSelectionMode): IndirectSelectionMode {
  if (value === undefined || value === null) return fallback;
  if (value === "eager" || value === "cautious" || value === "buildable" || value === "empty") return value;
  throw new DbtError(`Unknown indirect selection mode ${JSON.stringify(value)}`, { code: "INVALID_SELECTOR_YAML" });
}

function selectorMapping(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function selectorList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : value === undefined ? [] : [value];
}

function compareVersions(left: string | number, right: string | number, order: "numeric" | "lexical"): number {
  const leftNumber = Number(left);
  const rightNumber = Number(right);
  return order === "numeric" ? leftNumber - rightNumber : String(left).localeCompare(String(right));
}

function fileNames(node: GraphResource): string[] {
  if (node.resourceType !== "model" && node.resourceType !== "function") return [];
  const sourcePath = (node.originalFilePath ?? node.path).replaceAll("\\", "/");
  const filename = sourcePath.slice(sourcePath.lastIndexOf("/") + 1);
  const extensionIndex = filename.lastIndexOf(".");
  const stem = extensionIndex > 0 ? filename.slice(0, extensionIndex) : filename;
  return [filename, stem];
}

function alternateNames(node: GraphResource): string[] {
  const names = fileNames(node);
  names.push(node.fqn.join("."));
  if (node.version !== undefined) names.push(`${node.name}.v${node.version}`, `${node.name}_v${node.version}`);
  return names;
}

function parseGraphTerm(rawTerm: string) {
  let term = rawTerm;
  const includeChildAncestors = term.startsWith("@");
  if (includeChildAncestors) term = term.slice(1);

  let parentDepth: number | undefined;
  let childDepth: number | undefined;
  if (!includeChildAncestors) {
    const prefix = /^(\d*)\+/.exec(term);
    if (prefix) {
      parentDepth = prefix[1] ? Number(prefix[1]) : Number.POSITIVE_INFINITY;
      term = term.slice(prefix[0].length);
    }
    const suffix = /\+(\d*)$/.exec(term);
    if (suffix) {
      childDepth = suffix[1] ? Number(suffix[1]) : Number.POSITIVE_INFINITY;
      term = term.slice(0, -suffix[0].length);
    }
  }
  return { rawTerm, term, includeChildAncestors, parentDepth, childDepth };
}

type GraphTerm = ReturnType<typeof parseGraphTerm>;

function matchesUnitTest(node: GraphResource, pattern: RegExp): boolean {
  return node.resourceType === "unit_test" && (pattern.test(node.name) || pattern.test(node.fqn.join(".")) || pattern.test(node.uniqueId));
}

function escapeRegexCharacter(value: string): string {
  return /[.*+?^${}()|[\]\\]/.test(value) ? `\\${value}` : value;
}

export class DependencyGraph<T extends GraphResource = DbtNode> {
  readonly nodes: ReadonlyMap<string, T>;
  readonly parents = new Map<string, Set<string>>();
  readonly children = new Map<string, Set<string>>();

  constructor(nodes: Iterable<T>) {
    const nodeMap = new Map<string, T>();
    for (const node of nodes) {
      if (nodeMap.has(node.uniqueId)) throw new DbtError(`Duplicate resource id ${node.uniqueId}`, { code: "DUPLICATE_RESOURCE" });
      nodeMap.set(node.uniqueId, node);
      this.parents.set(node.uniqueId, new Set());
      this.children.set(node.uniqueId, new Set());
    }
    this.nodes = nodeMap;

    for (const node of nodeMap.values()) {
      for (const parentId of node.dependsOn) {
        if (!nodeMap.has(parentId)) continue;
        this.parents.get(node.uniqueId)?.add(parentId);
        this.children.get(parentId)?.add(node.uniqueId);
      }
    }
  }

  topologicalSort(selected?: Iterable<string>): T[] {
    const selection = selected === undefined ? new Set(this.nodes.keys()) : new Set(selected);
    const ordered: T[] = [];
    const completed = new Set<string>();
    const stack: { id: string; parents: Iterator<string> }[] = [];
    const active = new Map<string, number>();

    const enter = (id: string): void => {
      if (completed.has(id)) return;
      const cycleStart = active.get(id);
      if (cycleStart !== undefined) {
        const cycle = stack.slice(cycleStart).map((frame) => frame.id);
        cycle.push(id);
        const names = cycle.map((entry) => this.nodes.get(entry)?.name ?? entry);
        throw new DbtError(`Dependency cycle detected: ${names.join(" -> ")}`, { code: "DEPENDENCY_CYCLE" });
      }
      active.set(id, stack.length);
      stack.push({ id, parents: (this.parents.get(id) ?? []).values() });
    };

    for (const id of selection) {
      if (!this.nodes.has(id)) throw new DbtError(`Unknown selected resource ${id}`, { code: "RESOURCE_NOT_FOUND" });
      enter(id);
      while (stack.length > 0) {
        const frame = stack[stack.length - 1]!;
        const parent = frame.parents.next();
        if (!parent.done) {
          enter(parent.value);
          continue;
        }
        stack.pop();
        active.delete(frame.id);
        completed.add(frame.id);
        if (selection.has(frame.id)) {
          const node = this.nodes.get(frame.id);
          if (node) ordered.push(node);
        }
      }
    }
    return ordered;
  }

  ancestors(ids: Iterable<string>, maxDepth = Number.POSITIVE_INFINITY): Set<string> {
    return this.traverse(ids, this.parents, maxDepth);
  }

  descendants(ids: Iterable<string>, maxDepth = Number.POSITIVE_INFINITY): Set<string> {
    return this.traverse(ids, this.children, maxDepth);
  }

  select(
    expression: string,
    excludedExpression?: string,
    resourceTypes?: readonly string[],
    stateSelectors?: StateSelectorMap,
    namedSelectors?: NamedSelectorMap,
  ): Set<string> {
    const ids = this.selectInternal(expression, excludedExpression, resourceTypes, stateSelectors, namedSelectors, [], undefined, "eager");
    if (ids.size === 0) emitDbtWarningOnce("NoNodesSelected", "Nothing to do. Try checking your model configs and model specification args");
    return ids;
  }

  selectDetailed(
    expression: string,
    excludedExpression?: string,
    resourceTypes?: readonly string[],
    stateSelectors?: StateSelectorMap,
    namedSelectors?: NamedSelectorMap,
    defaultIndirectSelection: IndirectSelectionMode = "eager",
  ): DetailedSelection {
    const criteria: Array<{ ids: ReadonlySet<string>; mode: IndirectSelectionMode }> = [];
    const unfilteredIds = this.selectInternal(
      expression,
      excludedExpression,
      undefined,
      stateSelectors,
      namedSelectors,
      [],
      criteria,
      defaultIndirectSelection,
    );
    const ids = new Set(unfilteredIds);
    if (resourceTypes !== undefined) {
      const allowed = new Set(resourceTypes);
      for (const id of ids) if (!allowed.has(this.nodes.get(id)?.resourceType ?? "")) ids.delete(id);
    }
    if (ids.size === 0) emitDbtWarningOnce("NoNodesSelected", "Nothing to do. Try checking your model configs and model specification args");
    const selectedCriteria = criteria
      .map((criterion) => ({ ids: new Set([...criterion.ids].filter((id) => ids.has(id))), mode: criterion.mode }))
      .filter((criterion) => criterion.ids.size > 0);
    if (selectedCriteria.length === 0 && ids.size > 0) selectedCriteria.push({ ids: new Set(ids), mode: defaultIndirectSelection });
    return { ids, criteria: selectedCriteria };
  }

  private selectInternal(
    expression: string,
    excludedExpression: string | undefined,
    resourceTypes: readonly string[] | undefined,
    stateSelectors: StateSelectorMap | undefined,
    namedSelectors: NamedSelectorMap | undefined,
    activeSelectors: readonly string[],
    criteria: Array<{ ids: ReadonlySet<string>; mode: IndirectSelectionMode }> | undefined,
    defaultIndirectSelection: IndirectSelectionMode,
  ): Set<string> {
    const selector = expression.trim();
    const union = new Set<string>();
    if (selector.length === 0) {
      for (const id of this.nodes.keys()) union.add(id);
    } else {
      const groups = selector.split(/\s+/).map((group) => group.split(",").map(parseGraphTerm));
      const exactMatches = this.matchExactNames(groups);
      for (const group of groups) {
        const intersection = group.map((part) =>
          this.selectTerm(part, exactMatches.get(part.term), stateSelectors, namedSelectors, activeSelectors, criteria, defaultIndirectSelection),
        );
        const result = intersectSets(intersection);
        for (const id of result) union.add(id);
      }
    }
    if (excludedExpression?.trim()) {
      for (const id of this.selectInternal(
        excludedExpression,
        undefined,
        undefined,
        stateSelectors,
        namedSelectors,
        activeSelectors,
        undefined,
        defaultIndirectSelection,
      ))
        union.delete(id);
    }
    if (resourceTypes !== undefined) {
      const allowed = new Set(resourceTypes);
      for (const id of union) {
        if (!allowed.has(this.nodes.get(id)?.resourceType ?? "")) union.delete(id);
      }
    }
    return union;
  }

  // Index only the names requested by this expression. Keep matches in graph order.
  private matchExactNames(groups: GraphTerm[][]): Map<string, Set<string>> {
    const matches = new Map<string, Set<string>>();
    for (const group of groups) {
      for (const { term } of group) {
        if (term && !/[:*?[]/.test(term)) matches.set(term, new Set());
      }
    }
    if (matches.size === 0) return matches;
    for (const [id, node] of this.nodes) {
      matches.get(node.name)?.add(id);
      matches.get(id)?.add(id);
      for (const name of alternateNames(node)) matches.get(name)?.add(id);
    }
    return matches;
  }

  private selectTerm(
    { rawTerm, term, includeChildAncestors, parentDepth, childDepth }: GraphTerm,
    exactMatches: ReadonlySet<string> | undefined,
    stateSelectors?: StateSelectorMap,
    namedSelectors?: NamedSelectorMap,
    activeSelectors: readonly string[] = [],
    criteria?: Array<{ ids: ReadonlySet<string>; mode: IndirectSelectionMode }>,
    defaultIndirectSelection: IndirectSelectionMode = "eager",
  ): Set<string> {
    if (term.length === 0) throw new DbtError(`Invalid selector ${JSON.stringify(rawTerm)}`, { code: "INVALID_SELECTOR" });

    const matching = new Set(exactMatches);
    const separator = term.indexOf(":");
    const method = separator < 0 ? undefined : term.slice(0, separator);
    const value = term.slice(separator + 1);
    if (method !== undefined && !value) throw new DbtError(`Invalid selector ${JSON.stringify(rawTerm)}`, { code: "INVALID_SELECTOR" });
    if (method !== undefined && !SELECTOR_METHODS.has(method) && !method.startsWith("config.")) {
      throw new DbtError(`'${method}' is not a valid method name`, { code: "INVALID_SELECTOR" });
    }
    let configPath: string[] | undefined;
    let configPattern = value;
    if (method === "config") {
      const separator = value.indexOf(":");
      if (separator <= 0 || separator === value.length - 1) throw new DbtError(`Invalid selector ${JSON.stringify(rawTerm)}`, { code: "INVALID_SELECTOR" });
      configPath = value.slice(0, separator).split(".");
      configPattern = value.slice(separator + 1);
    } else if (method?.startsWith("config.")) {
      configPath = method.slice("config.".length).split(".");
    }
    if (configPath?.some((segment) => segment.length === 0)) throw new DbtError(`Invalid selector ${JSON.stringify(rawTerm)}`, { code: "INVALID_SELECTOR" });
    if (method === "state") {
      if (!stateSelectors) throw new DbtError("State selectors require --state", { code: "STATE_REQUIRED" });
      if (!stateSelectors.has(value)) throw new DbtError(`Unknown state selector ${JSON.stringify(value)}`, { code: "INVALID_SELECTOR" });
    }
    if (method === "result") {
      if (!stateSelectors) throw new DbtError("Result selectors require --state", { code: "STATE_REQUIRED" });
      if (!["success", "error", "skipped", "no-op", "pass", "fail", "warn"].includes(value)) {
        throw new DbtError(`Unknown result status ${JSON.stringify(value)}`, { code: "INVALID_SELECTOR" });
      }
      if (!stateSelectors.has(`result:${value}`)) {
        throw new DbtError("Result selectors require run_results.json in the state directory", { code: "STATE_RUN_RESULTS_NOT_FOUND" });
      }
    }
    if (method === "source_status") {
      if (!stateSelectors) throw new DbtError("Source status selectors require --state", { code: "STATE_REQUIRED" });
      if (value !== "fresher") throw new DbtError(`Unknown source status ${JSON.stringify(value)}`, { code: "INVALID_SELECTOR" });
      if (!stateSelectors.has(`source_status:${value}`)) {
        throw new DbtError(
          "Source status selectors require sources.json in both the current target and --state directories; run source freshness in both environments",
          { code: "STATE_SOURCE_RESULTS_NOT_FOUND" },
        );
      }
    }
    if (method === "selector") {
      if (!namedSelectors?.has(value)) throw new DbtError(`Named selector ${JSON.stringify(value)} was not found`, { code: "SELECTOR_NOT_FOUND" });
      if (activeSelectors.includes(value))
        throw new DbtError(`Named selector cycle detected: ${[...activeSelectors, value].join(" -> ")}`, { code: "SELECTOR_CYCLE" });
    }

    if (method === "selector") {
      const entry = namedSelectors?.get(value);
      const record = selectorMapping(entry);
      const definition = record && Object.hasOwn(record, "definition") ? record.definition : entry;
      for (const id of this.selectDefinition(definition, stateSelectors, namedSelectors, [...activeSelectors, value], criteria, defaultIndirectSelection))
        matching.add(id);
    } else if (!exactMatches) {
      const pattern = globToRegExp(configPath ? configPattern : value);
      for (const [id, node] of this.nodes) {
        const matched =
          method === undefined
            ? pattern.test(node.name) || pattern.test(id) || alternateNames(node).some((name) => pattern.test(name))
            : method === "tag"
              ? node.tags.some((tag) => pattern.test(tag))
              : method === "resource_type"
                ? pattern.test(node.resourceType)
                : method === "file"
                  ? fileNames(node).some((name) => pattern.test(name))
                  : method === "path"
                    ? pattern.test(node.path)
                    : method === "fqn"
                      ? pattern.test(node.fqn.join("."))
                      : method === "source"
                        ? node.resourceType === "source" &&
                          (pattern.test(node.name) ||
                            pattern.test(node.sourceName ?? "") ||
                            pattern.test(`${node.sourceName ?? ""}.${node.name}`) ||
                            pattern.test(node.fqn.join(".")) ||
                            pattern.test(id))
                        : method === "exposure"
                          ? node.resourceType === "exposure" && (pattern.test(node.name) || pattern.test(node.fqn.join(".")) || pattern.test(id))
                          : method === "semantic_model"
                            ? node.resourceType === "semantic_model" && (pattern.test(node.name) || pattern.test(node.fqn.join(".")) || pattern.test(id))
                            : method === "metric"
                              ? node.resourceType === "metric" && (pattern.test(node.name) || pattern.test(node.fqn.join(".")) || pattern.test(id))
                              : method === "saved_query"
                                ? node.resourceType === "saved_query" && (pattern.test(node.name) || pattern.test(node.fqn.join(".")) || pattern.test(id))
                                : configPath
                                  ? configValues(node.config, configPath).some((entry) => pattern.test(String(entry)))
                                  : method === "package"
                                    ? pattern.test(node.packageName)
                                    : method === "group"
                                      ? typeof node.config?.group === "string" && pattern.test(node.config.group)
                                      : method === "access"
                                        ? typeof node.config?.access === "string" && pattern.test(node.config.access)
                                        : method === "version"
                                          ? node.resourceType === "model" &&
                                            (value === "none"
                                              ? node.version === undefined
                                              : node.version !== undefined &&
                                                node.latestVersion !== undefined &&
                                                (value === "latest"
                                                  ? String(node.version) === String(node.latestVersion)
                                                  : value === "old"
                                                    ? compareVersions(node.version, node.latestVersion, node.versionOrder ?? "lexical") < 0
                                                    : value === "prerelease" &&
                                                      compareVersions(node.version, node.latestVersion, node.versionOrder ?? "lexical") > 0))
                                          : method === "test_type"
                                            ? value === "data"
                                              ? node.testType === "generic" || node.testType === "singular"
                                              : pattern.test(node.testType ?? "")
                                            : method === "test_name"
                                              ? node.resourceType === "test" && pattern.test(node.testMetadata?.name ?? node.name)
                                              : method === "unit_test"
                                                ? matchesUnitTest(node, pattern)
                                                : method === "state"
                                                  ? stateSelectors?.get(value)?.has(id) === true
                                                  : method === "result"
                                                    ? stateSelectors?.get(`result:${value}`)?.has(id) === true
                                                    : method === "source_status"
                                                      ? stateSelectors?.get(`source_status:${value}`)?.has(id) === true
                                                      : false;
        if (matched) matching.add(id);
      }
    }

    if (matching.size === 0 && method !== "selector") {
      emitDbtWarningOnce("NoNodesForSelectionCriteria", `The selection criterion ${JSON.stringify(rawTerm)} does not match any enabled nodes`);
    }
    if (method === "metric" && matching.size > 0) {
      const metricParents = new Set<string>();
      for (const metricId of matching) for (const parentId of this.parents.get(metricId) ?? []) metricParents.add(parentId);
      matching.clear();
      for (const id of metricParents) matching.add(id);
      if (matching.size === 0) throw new DbtError(`Metric selector ${JSON.stringify(rawTerm)} has no parent resources`, { code: "SELECTION_EMPTY" });
    }
    const namedSelectorIds = method === "selector" ? new Set(matching) : undefined;
    if (includeChildAncestors) {
      const descendants = this.descendants(matching);
      for (const id of descendants) matching.add(id);
      for (const id of this.ancestors(descendants)) matching.add(id);
    } else {
      const base = new Set(matching);
      if (parentDepth !== undefined) for (const id of this.ancestors(base, parentDepth)) matching.add(id);
      if (childDepth !== undefined) for (const id of this.descendants(base, childDepth)) matching.add(id);
    }
    if (criteria) {
      if (method === "selector") {
        const expanded = new Set([...matching].filter((id) => !namedSelectorIds?.has(id)));
        if (expanded.size > 0) criteria.push({ ids: expanded, mode: defaultIndirectSelection });
      } else criteria.push({ ids: new Set(matching), mode: defaultIndirectSelection });
    }
    return matching;
  }

  private selectDefinition(
    definition: unknown,
    stateSelectors: StateSelectorMap | undefined,
    namedSelectors: NamedSelectorMap | undefined,
    activeSelectors: readonly string[],
    criteria: Array<{ ids: ReadonlySet<string>; mode: IndirectSelectionMode }> | undefined,
    defaultIndirectSelection: IndirectSelectionMode,
  ): Set<string> {
    if (typeof definition === "string")
      return this.selectInternal(definition, undefined, undefined, stateSelectors, namedSelectors, activeSelectors, criteria, defaultIndirectSelection);
    if (Array.isArray(definition)) {
      return this.unionDefinitions(definition, stateSelectors, namedSelectors, activeSelectors, criteria, defaultIndirectSelection);
    }
    const record = selectorMapping(definition);
    if (!record) throw new DbtError("Selector definitions must be strings, lists, or mappings", { code: "INVALID_SELECTOR_YAML" });
    const hasUnion = Object.hasOwn(record, "union");
    const hasIntersection = Object.hasOwn(record, "intersection");
    const graphOperatorKeys = ["children", "parents", "children_depth", "parents_depth", "childrens_parents"];
    if (hasUnion && (hasIntersection || typeof record.method === "string")) {
      throw new DbtError("Selector definitions must use one of union, intersection, or method/value", { code: "INVALID_SELECTOR_YAML" });
    }
    if (hasIntersection && typeof record.method === "string") {
      throw new DbtError("Selector definitions must use one of intersection or method/value", { code: "INVALID_SELECTOR_YAML" });
    }

    let selected: Set<string>;
    if (hasUnion) {
      const unknownKeys = Object.keys(record).filter((key) => key !== "union" && key !== "exclude");
      if (unknownKeys.length > 0) throw new DbtError(`Unknown union selector option ${JSON.stringify(unknownKeys[0])}`, { code: "INVALID_SELECTOR_YAML" });
      selected = this.unionDefinitions(selectorList(record.union), stateSelectors, namedSelectors, activeSelectors, criteria, defaultIndirectSelection);
    } else if (hasIntersection) {
      const unknownKeys = Object.keys(record).filter((key) => key !== "intersection" && key !== "exclude");
      if (unknownKeys.length > 0)
        throw new DbtError(`Unknown intersection selector option ${JSON.stringify(unknownKeys[0])}`, { code: "INVALID_SELECTOR_YAML" });
      const definitions = selectorList(record.intersection);
      if (definitions.length === 0) throw new DbtError("Selector intersections require at least one definition", { code: "INVALID_SELECTOR_YAML" });
      const sets = definitions.map((entry) =>
        this.selectDefinition(entry, stateSelectors, namedSelectors, activeSelectors, criteria, defaultIndirectSelection),
      );
      selected = intersectSets(sets);
    } else if (typeof record.method === "string") {
      const allowedKeys = new Set(["method", "value", "exclude", "indirect_selection", ...graphOperatorKeys]);
      const unknownKeys = Object.keys(record).filter((key) => !allowedKeys.has(key));
      if (unknownKeys.length > 0) throw new DbtError(`Unknown selector method option ${JSON.stringify(unknownKeys[0])}`, { code: "INVALID_SELECTOR_YAML" });
      if (
        !Object.hasOwn(record, "value") ||
        record.value === null ||
        (typeof record.value !== "string" && typeof record.value !== "number" && typeof record.value !== "boolean")
      ) {
        throw new DbtError(`Selector method ${JSON.stringify(record.method)} requires a string, boolean, or number value`, { code: "INVALID_SELECTOR_YAML" });
      }
      const method = record.method;
      if (method === "selector" && graphOperatorKeys.some((key) => record[key] !== undefined && record[key] !== null)) {
        throw new DbtError("Selector inheritance returns the named selector's complete resource set", { code: "INVALID_SELECTOR_YAML" });
      }
      if (method === "selector" && record.indirect_selection !== undefined && record.indirect_selection !== null) {
        throw new DbtError("Selector inheritance uses the named selector's indirect selection modes", { code: "INVALID_SELECTOR_YAML" });
      }
      const value = String(record.value);
      const term = method === "config" ? `config:${value}` : `${method}:${value}`;
      const mode = indirectSelectionMode(record.indirect_selection, defaultIndirectSelection);
      if (method === "selector") {
        selected = this.selectInternal(term, undefined, undefined, stateSelectors, namedSelectors, activeSelectors, criteria, defaultIndirectSelection);
      } else {
        selected = this.selectInternal(term, undefined, undefined, stateSelectors, namedSelectors, activeSelectors, undefined, defaultIndirectSelection);
        selected = this.expandYamlGraphOperators(selected, record);
        criteria?.push({ ids: new Set(selected), mode });
      }
    } else if (record.exclude !== null && record.exclude !== undefined && Object.hasOwn(record, "exclude")) {
      if (Object.keys(record).length !== 1)
        throw new DbtError("Exclude-only selector definitions cannot include other options", { code: "INVALID_SELECTOR_YAML" });
      const excluded = this.unionDefinitions(
        selectorList(record.exclude),
        stateSelectors,
        namedSelectors,
        activeSelectors,
        undefined,
        defaultIndirectSelection,
      );
      selected = new Set([...this.nodes.keys()].filter((id) => !excluded.has(id)));
      criteria?.push({ ids: new Set(selected), mode: defaultIndirectSelection });
    } else if (Object.keys(record).length === 1) {
      const [method, value] = Object.entries(record)[0] ?? [];
      if (!method || value === undefined || typeof value === "object")
        throw new DbtError("Selector key-value definitions require a scalar value", { code: "INVALID_SELECTOR_YAML" });
      selected = this.selectInternal(
        `${method}:${String(value)}`,
        undefined,
        undefined,
        stateSelectors,
        namedSelectors,
        activeSelectors,
        criteria,
        defaultIndirectSelection,
      );
    } else {
      throw new DbtError("Selector mapping requires method/value, union, intersection, or exclude", { code: "INVALID_SELECTOR_YAML" });
    }

    if (
      record.exclude !== null &&
      record.exclude !== undefined &&
      Object.hasOwn(record, "exclude") &&
      (Object.hasOwn(record, "union") || Object.hasOwn(record, "intersection") || typeof record.method === "string")
    ) {
      const excluded = this.unionDefinitions(
        selectorList(record.exclude),
        stateSelectors,
        namedSelectors,
        activeSelectors,
        undefined,
        defaultIndirectSelection,
      );
      for (const id of excluded) selected.delete(id);
    }
    return selected;
  }

  private unionDefinitions(
    definitions: unknown[],
    stateSelectors: StateSelectorMap | undefined,
    namedSelectors: NamedSelectorMap | undefined,
    activeSelectors: readonly string[],
    criteria: Array<{ ids: ReadonlySet<string>; mode: IndirectSelectionMode }> | undefined,
    defaultIndirectSelection: IndirectSelectionMode,
  ): Set<string> {
    const selected = new Set<string>();
    const exclusions: unknown[] = [];
    for (const definition of definitions) {
      const mapping = selectorMapping(definition);
      if (mapping && Object.keys(mapping).length === 1 && Array.isArray(mapping.exclude)) {
        exclusions.push(...selectorList(mapping.exclude));
        continue;
      }
      for (const id of this.selectDefinition(definition, stateSelectors, namedSelectors, activeSelectors, criteria, defaultIndirectSelection)) selected.add(id);
    }
    if (exclusions.length) {
      const excluded = this.unionDefinitions(exclusions, stateSelectors, namedSelectors, activeSelectors, undefined, defaultIndirectSelection);
      for (const id of excluded) selected.delete(id);
    }
    return selected;
  }

  private expandYamlGraphOperators(selected: Set<string>, definition: Record<string, unknown>): Set<string> {
    const expanded = new Set(selected);
    const bool = (key: string): boolean => {
      const value = definition[key];
      if (value === undefined) return false;
      if (typeof value !== "boolean") throw new DbtError(`Selector ${key} must be a boolean`, { code: "INVALID_SELECTOR_YAML" });
      return value;
    };
    const depth = (key: string): number => {
      const value = definition[key];
      if (value === undefined || value === null) return Number.POSITIVE_INFINITY;
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0)
        throw new DbtError(`Selector ${key} must be a non-negative integer`, { code: "INVALID_SELECTOR_YAML" });
      return value;
    };
    const childrenParents = bool("childrens_parents");
    const children = bool("children");
    const parents = bool("parents");
    if (childrenParents) {
      const descendants = this.descendants(selected, depth("children_depth"));
      for (const id of descendants) expanded.add(id);
      for (const id of this.ancestors(descendants)) expanded.add(id);
    } else {
      if (children) for (const id of this.descendants(selected, depth("children_depth"))) expanded.add(id);
      if (parents) for (const id of this.ancestors(selected, depth("parents_depth"))) expanded.add(id);
    }
    return expanded;
  }

  private traverse(seeds: Iterable<string>, adjacency: Map<string, Set<string>>, maxDepth: number): Set<string> {
    const distanceById = new Map<string, number>();
    const pending: Array<[string, number]> = [];
    for (const id of seeds) {
      if (distanceById.has(id)) continue;
      distanceById.set(id, 0);
      pending.push([id, 0]);
    }
    for (let index = 0; index < pending.length; index += 1) {
      const [current, distance] = pending[index] ?? ["", 0];
      if (distance >= maxDepth) continue;
      for (const next of adjacency.get(current) ?? []) {
        if (distanceById.has(next)) continue;
        const nextDistance = distance + 1;
        distanceById.set(next, nextDistance);
        pending.push([next, nextDistance]);
      }
    }
    return new Set(distanceById.keys());
  }
}

function globToRegExp(pattern: string): RegExp {
  let expression = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index]!;
    if (character === "*") {
      expression += ".*";
      continue;
    }
    if (character === "?") {
      expression += ".";
      continue;
    }
    if (character === "[") {
      const closingIndex = pattern.indexOf("]", index + 1);
      if (closingIndex > index + 1) {
        const rawClass = pattern.slice(index + 1, closingIndex);
        const characterClass = rawClass.startsWith("!") ? `^${rawClass.slice(1)}` : rawClass;
        try {
          new RegExp(`[${characterClass}]`);
          expression += `[${characterClass}]`;
          index = closingIndex;
          continue;
        } catch {
          // Treat malformed ranges as literal text.
        }
      }
      expression += "\\[";
      continue;
    }
    expression += escapeRegexCharacter(character);
  }
  return new RegExp(`${expression}$`);
}

function normalizedConfigKey(value: string): string {
  return value.replaceAll("_", "").replaceAll("-", "").toLowerCase();
}

function configLeaves(value: unknown): unknown[] {
  if (Array.isArray(value)) return value.flatMap(configLeaves);
  if (typeof value === "object" && value !== null) return Object.values(value as Record<string, unknown>).flatMap(configLeaves);
  return [value];
}

function configValues(config: Record<string, unknown> | undefined, configPath: readonly string[]): unknown[] {
  let values: unknown[] = config ? [config] : [];
  for (const segment of configPath) {
    values = values.flatMap((value) => {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
      const record = value as Record<string, unknown>;
      const key = Object.keys(record).find((candidate) => normalizedConfigKey(candidate) === normalizedConfigKey(segment));
      return key === undefined ? [] : [record[key]];
    });
  }
  return values.flatMap(configLeaves);
}
