import type { Dirent } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { DbtError } from "../core/errors.js";
import { emitDbtWarningOnce } from "../core/warnings.js";
import type { DbtNode, DbtProject, MetricDefinition, SemanticModelDefinition } from "../core/types.js";
import { isDbtPathIgnored, loadDbtIgnore } from "./dbt-ignore.js";
import { validateSemanticModelName } from "./semantic-model-name.js";
import type { DbtIgnoreMatcher } from "./dbt-ignore.js";

type Mapping = Record<string, unknown>;

interface RelationIdentifier {
  value: string;
  quoted: boolean;
}

interface ConvertedResources {
  semanticModels: SemanticModelDefinition[];
  metrics: MetricDefinition[];
}

function mapping(value: unknown): Mapping {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Mapping) : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function requiredText(value: unknown, label: string, filePath: string): string {
  const result = text(value);
  if (!result) throw new DbtError(`${label} must be a non-empty string`, { code: "INVALID_OSSIE_DOCUMENT", filePath });
  return result;
}

function relationIdentifiers(value: string, filePath: string): RelationIdentifier[] {
  const identifiers: RelationIdentifier[] = [];
  let token = "";
  let quote: '"' | "`" | "]" | undefined;
  let quoted = false;
  const push = (): void => {
    const trimmed = token.trim();
    if (!trimmed)
      throw new DbtError(`Dataset source ${JSON.stringify(value)} contains an empty relation component`, { code: "INVALID_OSSIE_SOURCE", filePath });
    identifiers.push({ value: trimmed, quoted });
    token = "";
    quoted = false;
  };
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index] ?? "";
    if (quote !== undefined) {
      if (character === quote) {
        const doubledQuote = quote !== "]" && value[index + 1] === quote;
        if (doubledQuote) {
          token += character;
          index += 1;
        } else {
          quote = undefined;
        }
      } else {
        token += character;
      }
      continue;
    }
    if (character === '"' || character === "`") {
      if (token.trim().length > 0)
        throw new DbtError(`Dataset source ${JSON.stringify(value)} has malformed quoting`, { code: "INVALID_OSSIE_SOURCE", filePath });
      quote = character;
      quoted = true;
    } else if (character === "[") {
      if (token.trim().length > 0)
        throw new DbtError(`Dataset source ${JSON.stringify(value)} has malformed quoting`, { code: "INVALID_OSSIE_SOURCE", filePath });
      quote = "]";
      quoted = true;
    } else if (character === ".") {
      push();
    } else {
      token += character;
    }
  }
  if (quote !== undefined)
    throw new DbtError(`Dataset source ${JSON.stringify(value)} has an unclosed quoted identifier`, { code: "INVALID_OSSIE_SOURCE", filePath });
  push();
  if (identifiers.length !== 3) {
    throw new DbtError(`Dataset source ${JSON.stringify(value)} must use database.schema.alias`, { code: "INVALID_OSSIE_SOURCE", filePath });
  }
  return identifiers;
}

function matchesIdentifier(actual: string | null | undefined, expected: RelationIdentifier): boolean {
  if (actual === null || actual === undefined) return false;
  return expected.quoted ? actual === expected.value : actual.toLocaleLowerCase() === expected.value.toLocaleLowerCase();
}

function resolveDatasetNode(dataset: Mapping, modelNodes: readonly DbtNode[], filePath: string): DbtNode {
  const name = requiredText(dataset.name, "Each Ossie dataset name", filePath);
  const source = requiredText(dataset.source, `Dataset ${JSON.stringify(name)} source`, filePath);
  const parts = relationIdentifiers(source, filePath);
  const [database, schema, alias] = parts;
  const matches = modelNodes.filter(
    (node) =>
      node.resourceType === "model" &&
      matchesIdentifier(node.alias, alias!) &&
      matchesIdentifier(node.schema, schema!) &&
      matchesIdentifier(node.database, database!),
  );
  if (matches.length === 0)
    throw new DbtError(`Ossie dataset ${JSON.stringify(name)} source ${JSON.stringify(source)} does not resolve to a dbt model`, {
      code: "OSSIE_MODEL_NOT_FOUND",
      filePath,
    });
  if (matches.length > 1)
    throw new DbtError(`Ossie dataset ${JSON.stringify(name)} source ${JSON.stringify(source)} resolves to more than one dbt model`, {
      code: "OSSIE_MODEL_AMBIGUOUS",
      filePath,
    });
  return matches[0]!;
}

function expressionText(value: unknown, label: string, filePath: string): string {
  if (typeof value === "string" && value.trim()) return value.trim();
  const expression = mapping(value);
  const dialects = list(expression.dialects).map(mapping);
  const selected = dialects.find((dialect) => text(dialect.dialect)?.toUpperCase() === "ANSI_SQL") ?? dialects[0];
  const resolved = text(selected?.expression) ?? text(expression.sql);
  if (!resolved) throw new DbtError(`${label} requires an ANSI_SQL expression`, { code: "INVALID_OSSIE_EXPRESSION", filePath });
  return resolved;
}

function relativeResourcePath(project: DbtProject, filePath: string): { relativePath: string; fqnDirectory: string[] } {
  const relativePath = path.relative(project.root, filePath).split(path.sep).join("/");
  const fqnDirectory = path
    .dirname(relativePath)
    .split("/")
    .filter((segment) => segment && segment !== ".");
  return { relativePath, fqnDirectory };
}

function semanticModelFromDataset(
  project: DbtProject,
  filePath: string,
  semanticModel: Mapping,
  dataset: Mapping,
  datasets: Mapping[],
  modelNodes: readonly DbtNode[],
): SemanticModelDefinition {
  const datasetName = requiredText(dataset.name, "Each Ossie dataset name", filePath);
  const node = resolveDatasetNode(dataset, modelNodes, filePath);
  const { relativePath, fqnDirectory } = relativeResourcePath(project, filePath);
  const fields = list(dataset.fields).map((fieldValue) => {
    const field = mapping(fieldValue);
    const name = requiredText(field.name, `Fields in dataset ${JSON.stringify(datasetName)} require a name`, filePath);
    return { field, name, expression: expressionText(field.expression, `Field ${JSON.stringify(name)}`, filePath) };
  });
  const fieldNames = new Set(fields.map((field) => field.name));
  const primaryKeys = new Set(
    list(dataset.primary_key).map((entry) => requiredText(entry, `Dataset ${JSON.stringify(datasetName)} primary_key entries`, filePath)),
  );
  const uniqueKeys = new Set(
    list(dataset.unique_keys).flatMap((entry) => {
      if (!Array.isArray(entry) || entry.length === 0)
        throw new DbtError(`Dataset ${JSON.stringify(datasetName)} unique_keys entries must be non-empty lists`, { code: "INVALID_OSSIE_DATASET", filePath });
      return entry.map((column) => requiredText(column, `Dataset ${JSON.stringify(datasetName)} unique_keys entries`, filePath));
    }),
  );
  const relationships = list(semanticModel.relationships).map(mapping);
  const foreignKeys = new Set<string>();
  for (const relationship of relationships) {
    const fromDataset = text(relationship.from ?? relationship.from_dataset);
    if (fromDataset !== datasetName) continue;
    const toDataset = text(relationship.to ?? relationship.to_dataset);
    const target = datasets.find((candidate) => text(candidate.name) === toDataset);
    if (!target)
      throw new DbtError(`Ossie relationship references unknown dataset ${JSON.stringify(toDataset)}`, { code: "INVALID_OSSIE_RELATIONSHIP", filePath });
    const targetFields = new Set(
      list(target.fields)
        .map(mapping)
        .map((field) => text(field.name))
        .filter((name): name is string => name !== undefined),
    );
    const targetKeys = list(relationship.to_columns);
    const sourceKeys = list(relationship.from_columns);
    if (sourceKeys.length === 0 || targetKeys.length !== sourceKeys.length) {
      throw new DbtError(
        `Ossie relationship from ${JSON.stringify(datasetName)} to ${JSON.stringify(toDataset)} requires matching non-empty from_columns and to_columns lists`,
        { code: "INVALID_OSSIE_RELATIONSHIP", filePath },
      );
    }
    for (let index = 0; index < sourceKeys.length; index += 1) {
      const sourceKey = requiredText(sourceKeys[index], "Ossie relationship from_columns entries", filePath);
      const targetKey = requiredText(targetKeys[index], "Ossie relationship to_columns entries", filePath);
      if (!targetFields.has(targetKey))
        throw new DbtError(`Ossie relationship target key ${JSON.stringify(targetKey)} is not a declared field in dataset ${JSON.stringify(toDataset)}`, {
          code: "INVALID_OSSIE_RELATIONSHIP",
          filePath,
        });
      foreignKeys.add(sourceKey);
    }
  }
  for (const key of [...primaryKeys, ...uniqueKeys, ...foreignKeys]) {
    if (!fieldNames.has(key))
      throw new DbtError(`Ossie dataset ${JSON.stringify(datasetName)} key ${JSON.stringify(key)} does not match a declared field`, {
        code: "INVALID_OSSIE_DATASET",
        filePath,
      });
  }
  const entities: Array<Record<string, unknown>> = [];
  const dimensions: Array<Record<string, unknown>> = [];
  for (const { field, name, expression } of fields) {
    const type = primaryKeys.has(name) ? "primary" : uniqueKeys.has(name) ? "unique" : foreignKeys.has(name) ? "foreign" : undefined;
    const description = text(field.description);
    const label = text(field.label);
    if (type) {
      entities.push({
        name,
        type,
        ...(expression === name ? {} : { expr: expression }),
        ...(description ? { description } : {}),
        ...(label ? { label } : {}),
      });
    } else {
      const isTime = mapping(field.dimension).is_time === true || field.is_time === true;
      dimensions.push({
        name,
        type: isTime ? "time" : "categorical",
        ...(isTime ? { type_params: { time_granularity: "day" } } : {}),
        ...(expression === name ? {} : { expr: expression }),
        ...(description ? { description } : {}),
        ...(label ? { label } : {}),
      });
    }
  }
  const primaryEntity = fields.find(({ name }) => primaryKeys.has(name))?.name;
  const aggTimeDimension = text(dataset.agg_time_dimension ?? semanticModel.agg_time_dimension);
  return {
    name: datasetName,
    uniqueId: `semantic_model.${project.config.name}.${datasetName}`,
    resourceType: "semantic_model",
    packageName: project.config.name,
    path: relativePath,
    originalFilePath: relativePath,
    rootPath: project.root,
    fqn: [project.config.name, ...fqnDirectory, datasetName],
    modelName: node.name,
    modelPackageName: node.packageName,
    ...(node.version === undefined ? {} : { modelVersion: node.version }),
    modelUniqueId: "",
    description: text(dataset.description) ?? text(semanticModel.description) ?? "",
    ...(text(dataset.label ?? semanticModel.label) ? { label: text(dataset.label ?? semanticModel.label)! } : {}),
    ...(primaryEntity ? { primaryEntity } : {}),
    ...(aggTimeDimension ? { aggTimeDimension } : {}),
    entities,
    measures: [],
    dimensions,
    config: {},
    tags: [],
    meta: {},
    enabled: true,
    dependsOn: [],
  };
}

function hasCompleteOuterParentheses(value: string): boolean {
  if (!value.startsWith("(") || !value.endsWith(")")) return false;
  let depth = 0;
  let quote = "";
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (quote) {
      if (character === "\\" && index + 1 < value.length) index += 1;
      else if (character === quote) {
        if (value[index + 1] === quote) index += 1;
        else quote = "";
      }
    } else if (character === "'" || character === '"') quote = character;
    else if (character === "(") depth += 1;
    else if (character === ")") {
      depth -= 1;
      if (depth === 0) return index === value.length - 1;
    }
  }
  return false;
}

function unwrapExpression(expression: string): string {
  let result = expression.trim();
  while (hasCompleteOuterParentheses(result)) result = result.slice(1, -1).trim();
  return result;
}

function topLevelDivision(expression: string): [string, string] | undefined {
  const value = unwrapExpression(expression);
  let depth = 0;
  let quote = "";
  let division = -1;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index] ?? "";
    if (quote) {
      if (character === quote && value[index - 1] !== "\\") quote = "";
    } else if (character === "'" || character === '"') quote = character;
    else if (character === "(") depth += 1;
    else if (character === ")") depth -= 1;
    else if (character === "/" && depth === 0) {
      if (division >= 0) return undefined;
      division = index;
    }
  }
  if (division <= 0 || division >= value.length - 1) return undefined;
  return [value.slice(0, division).trim(), value.slice(division + 1).trim()];
}

interface AggregateExpression {
  aggregation: string;
  expression: string;
  percentile?: number;
  percentileType?: string;
}

function aggregateExpression(value: string): AggregateExpression | undefined {
  const expression = unwrapExpression(value);
  const percentile = /^(PERCENTILE_CONT|PERCENTILE_DISC)\s*\(\s*(0(?:\.\d+)?|1(?:\.0+)?)\s*\)\s+WITHIN\s+GROUP\s*(\(\s*ORDER\s+BY\s+[\s\S]+\))$/i.exec(
    expression,
  );
  if (percentile && hasCompleteOuterParentheses(percentile[3]!)) {
    const order = /^\(\s*ORDER\s+BY\s+([\s\S]+)\s*\)$/i.exec(percentile[3]!);
    if (!order) return undefined;
    return {
      aggregation: "percentile",
      expression: order[1]!.trim(),
      percentile: Number(percentile[2]) * 100,
      percentileType: percentile[1]!.toUpperCase() === "PERCENTILE_DISC" ? "discrete" : "continuous",
    };
  }
  const call = /^([A-Za-z_][A-Za-z0-9_]*)\s*(\([\s\S]*\))$/.exec(expression);
  if (!call || !hasCompleteOuterParentheses(call[2]!)) return undefined;
  const name = call[1]!.toLowerCase();
  let argument = call[2]!.slice(1, -1).trim();
  const distinct = /^distinct\s+([\s\S]+)$/i.exec(argument);
  if (distinct && name === "count") return { aggregation: "count_distinct", expression: distinct[1]!.trim() };
  const aggregation: Record<string, string> = {
    sum: "sum",
    min: "min",
    max: "max",
    count: "count",
    avg: "average",
    average: "average",
    median: "median",
  };
  const mapped = Object.hasOwn(aggregation, name) ? aggregation[name] : undefined;
  if (!mapped) return undefined;
  if (name === "count" && argument === "*") argument = "*";
  return { aggregation: mapped, expression: argument };
}

function metricDefinition(
  project: DbtProject,
  filePath: string,
  metricName: string,
  description: string,
  datasets: Mapping[],
  aggregate: AggregateExpression,
): MetricDefinition {
  const { relativePath, fqnDirectory } = relativeResourcePath(project, filePath);
  const qualifiedDataset = aggregate.expression.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*\./)?.[1];
  const unqualifiedExpression = aggregate.expression.split(".").at(-1);
  const selectedDataset =
    datasets.find((dataset) => text(dataset.name) === qualifiedDataset) ??
    datasets.find((dataset) =>
      list(dataset.fields)
        .map(mapping)
        .some((field) => {
          if (text(field.name) === unqualifiedExpression) return true;
          return (
            field.expression !== undefined &&
            expressionText(field.expression, `Field ${JSON.stringify(text(field.name) ?? "")}`, filePath) === aggregate.expression
          );
        }),
    ) ??
    datasets[0];
  const semanticModelName = text(selectedDataset?.name);
  const simpleDefinition: Mapping = {
    agg: aggregate.aggregation,
    expr: aggregate.expression,
    ...(aggregate.percentile === undefined ? {} : { percentile: aggregate.percentile, percentile_type: aggregate.percentileType }),
  };
  return {
    name: metricName,
    uniqueId: `metric.${project.config.name}.${metricName}`,
    resourceType: "metric",
    packageName: project.config.name,
    path: relativePath,
    originalFilePath: relativePath,
    rootPath: project.root,
    fqn: [project.config.name, ...fqnDirectory, metricName],
    type: "simple",
    description,
    ...(typeof selectedDataset?.label === "string" ? { label: selectedDataset.label } : {}),
    ...(semanticModelName ? { semanticModelName, semanticModelPackageName: project.config.name } : {}),
    definition: simpleDefinition,
    config: {},
    tags: [],
    meta: {},
    enabled: true,
    dependencyNames: [],
    dependsOn: [],
  };
}

function warnUnsupportedMetric(filePath: string, name: string): void {
  const message = `I078 Unsupported Ossie metric ${JSON.stringify(name)} in ${filePath}; its expression is not a simple aggregate or a ratio of simple aggregates`;
  emitDbtWarningOnce("OsiConversionIssue", message, `WARN ${message}`);
}

function convertedMetrics(project: DbtProject, filePath: string, semanticModel: Mapping, datasets: Mapping[]): MetricDefinition[] {
  const result: MetricDefinition[] = [];
  for (const metricValue of list(semanticModel.metrics)) {
    const metric = mapping(metricValue);
    const name = requiredText(metric.name, "Each Ossie metric requires a name", filePath);
    const expression = expressionText(metric.expression, `Metric ${JSON.stringify(name)}`, filePath);
    const description = text(metric.description) ?? "";
    const ratio = topLevelDivision(expression);
    const numerator = ratio ? aggregateExpression(ratio[0]) : undefined;
    const denominator = ratio ? aggregateExpression(ratio[1]) : undefined;
    if (ratio && numerator && denominator) {
      const numeratorName = `${name}__numerator`;
      const denominatorName = `${name}__denominator`;
      result.push(metricDefinition(project, filePath, numeratorName, "", datasets, numerator));
      result.push(metricDefinition(project, filePath, denominatorName, "", datasets, denominator));
      const { relativePath, fqnDirectory } = relativeResourcePath(project, filePath);
      result.push({
        name,
        uniqueId: `metric.${project.config.name}.${name}`,
        resourceType: "metric",
        packageName: project.config.name,
        path: relativePath,
        originalFilePath: relativePath,
        rootPath: project.root,
        fqn: [project.config.name, ...fqnDirectory, name],
        type: "ratio",
        description,
        definition: { numerator: numeratorName, denominator: denominatorName },
        config: {},
        tags: [],
        meta: {},
        enabled: true,
        dependencyNames: [
          { kind: "metric", name: numeratorName },
          { kind: "metric", name: denominatorName },
        ],
        dependsOn: [],
      });
    } else if (ratio) {
      warnUnsupportedMetric(filePath, name);
    } else {
      const aggregate = aggregateExpression(expression);
      if (!aggregate) {
        warnUnsupportedMetric(filePath, name);
        continue;
      }
      result.push(metricDefinition(project, filePath, name, description, datasets, aggregate));
    }
  }
  return result;
}

function parseDocument(source: string, filePath: string): Mapping {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch (error) {
    throw new DbtError(`Ossie document is not valid JSON: ${error instanceof Error ? error.message : String(error)}`, {
      code: "INVALID_OSSIE_DOCUMENT",
      filePath,
      cause: error,
    });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new DbtError("Ossie document must contain a JSON object", { code: "INVALID_OSSIE_DOCUMENT", filePath });
  }
  const document = parsed as Mapping;
  if (document.version !== "0.1.0" && document.version !== "0.1.1") {
    throw new DbtError(`Ossie document version must be 0.1.0 or 0.1.1; received ${JSON.stringify(document.version)}`, {
      code: "UNSUPPORTED_OSSIE_VERSION",
      filePath,
    });
  }
  const semanticModels = Array.isArray(document.semantic_model)
    ? document.semantic_model
    : document.semantic_model === undefined
      ? undefined
      : [document.semantic_model];
  if (!semanticModels || semanticModels.length === 0 || semanticModels.some((entry) => Object.keys(mapping(entry)).length === 0)) {
    throw new DbtError("Ossie document requires a non-empty semantic_model list", { code: "INVALID_OSSIE_DOCUMENT", filePath });
  }
  return document;
}

async function jsonFiles(directory: string, projectRoot: string, matcher: DbtIgnoreMatcher): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw error;
  }
  entries.sort((left, right) => left.name.localeCompare(right.name));
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".") || ["node_modules", "target", "dbt_packages"].includes(entry.name)) continue;
    const filePath = path.join(directory, entry.name);
    if (isDbtPathIgnored(projectRoot, filePath, matcher, entry.isDirectory())) continue;
    if (entry.isDirectory()) files.push(...(await jsonFiles(filePath, projectRoot, matcher)));
    else if (entry.isFile() && entry.name.toLowerCase().endsWith(".json")) files.push(filePath);
  }
  return files;
}

export async function discoverOsiResources(project: DbtProject, modelNodes: readonly DbtNode[]): Promise<ConvertedResources> {
  const matcher = await loadDbtIgnore(project.root);
  const files = [
    ...new Set(
      (await Promise.all(project.config.osiPaths.map((resourcePath) => jsonFiles(path.resolve(project.root, resourcePath), project.root, matcher)))).flat(),
    ),
  ].sort();
  const semanticModels: SemanticModelDefinition[] = [];
  const metrics: MetricDefinition[] = [];
  for (const filePath of files) {
    const document = parseDocument(await readFile(filePath, "utf8"), filePath);
    const modelDefinitions = Array.isArray(document.semantic_model) ? document.semantic_model : [document.semantic_model];
    for (const semanticModelValue of modelDefinitions) {
      const semanticModel = mapping(semanticModelValue);
      const modelName = requiredText(semanticModel.name, "Each Ossie semantic_model requires a name", filePath);
      validateSemanticModelName(modelName, filePath, "INVALID_OSSIE_SEMANTIC_MODEL");
      const datasets = list(semanticModel.datasets).map((dataset) => {
        const entry = mapping(dataset);
        requiredText(entry.name, `Datasets in Ossie semantic_model ${JSON.stringify(modelName)} require a name`, filePath);
        requiredText(entry.source, `Datasets in Ossie semantic_model ${JSON.stringify(modelName)} require a source`, filePath);
        return entry;
      });
      if (datasets.length === 0)
        throw new DbtError(`Ossie semantic_model ${JSON.stringify(modelName)} requires at least one dataset`, {
          code: "INVALID_OSSIE_SEMANTIC_MODEL",
          filePath,
        });
      semanticModels.push(...datasets.map((dataset) => semanticModelFromDataset(project, filePath, semanticModel, dataset, datasets, modelNodes)));
      metrics.push(...convertedMetrics(project, filePath, semanticModel, datasets));
    }
  }
  return { semanticModels, metrics };
}
