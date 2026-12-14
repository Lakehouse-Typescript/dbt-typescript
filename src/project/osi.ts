import { DbtError } from "../core/errors.js";
import { toPercentileFraction } from "../core/percentile.js";

type Mapping = Record<string, unknown>;

export interface OsiConversionIssue {
  code: "CONVERSION_METRIC_DROPPED" | "PRIVATE_METRIC_DROPPED" | "NATURAL_ENTITY_DROPPED" | "CUMULATIVE_SEMANTICS_LOSS";
  elementName: string;
}

function mapping(value: unknown): Mapping {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Mapping) : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function string(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function joinedFilters(...filters: Array<string | undefined>): string | undefined {
  const active = filters.filter((filter): filter is string => Boolean(filter));
  if (active.length === 0) return undefined;
  if (active.length === 1) return active[0];
  return active.map((filter) => `(${filter})`).join(" AND ");
}

function callArguments(expression: string): { name: string; arguments: string[]; suffix: string } | undefined {
  const open = expression.indexOf("(");
  if (open < 0) return undefined;
  const name = expression.slice(0, open).trim();
  if (!/^(Dimension|TimeDimension|Entity|Metric)$/.test(name)) return undefined;
  let quote = "";
  let escaped = false;
  let depth = 0;
  let close = -1;
  for (let index = open; index < expression.length; index += 1) {
    const character = expression[index] ?? "";
    if (quote) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === quote) quote = "";
      continue;
    }
    if (character === "'" || character === '"') quote = character;
    else if (character === "(") depth += 1;
    else if (character === ")") {
      depth -= 1;
      if (depth === 0) {
        close = index;
        break;
      }
    }
  }
  if (close < 0) return undefined;
  const argumentText = expression.slice(open + 1, close);
  const args: string[] = [];
  for (const match of argumentText.matchAll(/(['"])((?:\\.|(?!\1)[\s\S])*)\1/g)) {
    args.push((match[2] ?? "").replaceAll("\\'", "'").replaceAll('\\"', '"'));
  }
  return { name, arguments: args, suffix: expression.slice(close + 1) };
}

function renderFilterTemplate(template: string): string {
  return template.replace(/\{\{([\s\S]*?)\}\}/g, (whole, rawExpression: string) => {
    const call = callArguments(rawExpression.trim());
    if (!call?.arguments[0]) return whole;
    const entityPathMatch = /entity_path\s*=\s*\[([^\]]*)\]/.exec(rawExpression);
    const entityPath = entityPathMatch ? [...entityPathMatch[1]!.matchAll(/(['"])(.*?)\1/g)].map((match) => match[2] ?? "") : [];
    const name = call.arguments[0];
    const path = [...entityPath, name].join("__");
    if (call.name === "Metric") return name;
    let suffix = call.name === "TimeDimension" && call.arguments[1] ? `__${call.arguments[1]!.toLowerCase()}` : "";
    const grain = /\.(?:grain|date_part)\(\s*(['"])(.*?)\1\s*\)/i.exec(call.suffix);
    if (grain) suffix = `__${grain[2]!.toLowerCase()}`;
    if (call.name === "Dimension" || call.name === "TimeDimension" || call.name === "Entity") return `${path}${suffix}`;
    return whole;
  });
}

function filterSql(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  const filters = list(mapping(value).where_filters)
    .map((entry) => string(mapping(entry).where_sql_template).trim())
    .filter(Boolean);
  return joinedFilters(...filters.map(renderFilterTemplate));
}

function qualifyColumn(expression: string, semanticModel: string): string {
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(expression) && semanticModel) return `${semanticModel}.${expression}`;
  return expression;
}

function aggregateExpression(aggregation: string, column: string, params: Mapping, filter?: string): string {
  const filteredColumn = filter ? `CASE WHEN ${filter} THEN ${column === "*" ? "1" : column} END` : column;
  switch (aggregation.toLowerCase()) {
    case "sum":
      return `SUM(${filteredColumn})`;
    case "min":
      return `MIN(${filteredColumn})`;
    case "max":
      return `MAX(${filteredColumn})`;
    case "count":
      return `COUNT(${filteredColumn})`;
    case "count_distinct":
      return `COUNT(DISTINCT ${filteredColumn})`;
    case "avg":
    case "average":
      return `AVG(${filteredColumn})`;
    case "sum_boolean":
      return `SUM(CASE WHEN ${filter ? `(${filter}) AND ` : ""}${column} THEN 1 ELSE 0 END)`;
    case "median":
      return `PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY ${filteredColumn})`;
    case "percentile": {
      const aggParams = mapping(params.agg_params);
      const percentile = toPercentileFraction(aggParams.percentile, true);
      if (percentile === undefined)
        throw new DbtError("Percentile aggregation requires a percentile greater than 0 and at most 100", { code: "INVALID_OSSIE_METRIC" });
      const functionName = aggParams.use_discrete_percentile === true ? "PERCENTILE_DISC" : "PERCENTILE_CONT";
      return `${functionName}(${percentile}) WITHIN GROUP (ORDER BY ${filteredColumn})`;
    }
    default:
      throw new DbtError(`Aggregation ${JSON.stringify(aggregation)} is not supported by the Ossie converter`, { code: "UNSUPPORTED_OSSIE_AGGREGATION" });
  }
}

function metricExpression(
  metric: Mapping,
  metrics: Mapping[],
  semanticModels: Mapping[],
  inheritedFilter?: string,
  cache = new Map<string, string>(),
  visiting = new Set<string>(),
): string {
  const name = string(metric.name);
  const metricKey = string(metric.unique_id, name);
  const params = mapping(metric.type_params);
  const measureInput = mapping(params.measure);
  const filter = joinedFilters(inheritedFilter, filterSql(metric.filter), filterSql(measureInput.filter));
  const cacheKey = `${metricKey}\u0000${filter ?? ""}`;
  const cached = cache.get(cacheKey);
  if (cached !== undefined) return cached;
  if (visiting.has(metricKey)) throw new DbtError(`Metric ${name} contains a cycle`, { code: "METRIC_CYCLE" });
  const nextVisiting = new Set(visiting).add(metricKey);
  const metricByName = (reference: unknown): Mapping => {
    const inputName = string(mapping(reference).name, typeof reference === "string" ? reference : "");
    const inputPackage = string(metric.package_name);
    const candidates = metrics.filter((candidate) => candidate.name === inputName);
    const samePackage = candidates.filter((candidate) => candidate.package_name === inputPackage);
    const selected = samePackage.length === 1 ? samePackage[0] : candidates.length === 1 ? candidates[0] : undefined;
    if (!selected)
      throw new DbtError(`Metric ${name} references unresolved or ambiguous metric ${JSON.stringify(inputName)}`, { code: "METRIC_REFERENCE_NOT_FOUND" });
    return selected;
  };
  const resolveInput = (reference: unknown): string => {
    const input = mapping(reference);
    return metricExpression(metricByName(reference), metrics, semanticModels, joinedFilters(filter, filterSql(input.filter)), cache, nextVisiting);
  };
  const type = string(metric.type).toLowerCase();
  let expression: string;
  if (type === "simple") {
    const aggregation = mapping(params.metric_aggregation_params);
    const aggregate = string(aggregation.agg, string(params.agg));
    const semanticModel = string(aggregation.semantic_model);
    const semanticModelDefinition = semanticModels.find((candidate) => candidate.name === semanticModel);
    const measureName = string(measureInput.name);
    const measureDefinition = list(semanticModelDefinition?.measures)
      .map(mapping)
      .find((measure) => measure.name === measureName);
    const expressionFallback = aggregate.toLowerCase() === "count" && !measureName ? "*" : name;
    const column = string(aggregation.expr, string(params.expr, string(measureDefinition?.expr, string(measureInput.expr, measureName || expressionFallback))));
    const resolvedAggregation = {
      ...aggregation,
      agg_params: { ...mapping(measureDefinition?.agg_params), ...mapping(aggregation.agg_params) },
    };
    expression = aggregateExpression(
      aggregate,
      qualifyColumn(column, semanticModel),
      resolvedAggregation,
      joinedFilters(filter, filterSql(aggregation.filter)),
    );
  } else if (type === "cumulative") {
    const cumulative = mapping(params.cumulative_type_params);
    const input = cumulative.metric ?? params.metric;
    if (input === undefined) throw new DbtError(`Cumulative metric ${name} has no input metric`, { code: "INVALID_OSSIE_METRIC" });
    expression = resolveInput(input);
  } else if (type === "ratio") {
    if (params.numerator === undefined || params.denominator === undefined)
      throw new DbtError(`Ratio metric ${name} requires numerator and denominator`, { code: "INVALID_OSSIE_METRIC" });
    expression = `(${resolveInput(params.numerator)}) / (${resolveInput(params.denominator)})`;
  } else if (type === "derived") {
    expression = string(params.expr);
    for (const rawInput of list(params.metrics)) {
      const input = mapping(rawInput);
      const reference = string(input.alias, string(input.name));
      const value = resolveInput(rawInput);
      const matched = metricByName(rawInput);
      const replacement = ["ratio", "derived"].includes(string(matched.type).toLowerCase()) ? `(${value})` : value;
      expression = expression.replace(new RegExp(`\\b${reference.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "g"), replacement);
    }
  } else {
    throw new DbtError(`Metric ${name} uses unsupported type ${JSON.stringify(metric.type)}`, { code: "UNSUPPORTED_OSSIE_METRIC_TYPE" });
  }
  cache.set(cacheKey, expression);
  return expression;
}

function entityColumn(entity: Mapping): string {
  return string(entity.expr, string(entity.name));
}

function semanticDataset(semanticModel: Mapping, issues: OsiConversionIssue[]): Mapping {
  const name = string(semanticModel.name);
  const relation = mapping(semanticModel.node_relation);
  const source = string(relation.relation_name);
  if (!source) throw new DbtError(`Semantic model ${name} has no resolved source relation`, { code: "INVALID_OSSIE_SEMANTIC_MODEL" });
  const entities = list(semanticModel.entities).map(mapping);
  const fields: Mapping[] = [];
  for (const entity of entities) {
    fields.push({
      name: entity.name,
      expression: { dialects: [{ dialect: "ANSI_SQL", expression: entityColumn(entity) }] },
      ...(entity.label ? { label: entity.label } : {}),
      ...(entity.description ? { description: entity.description } : {}),
    });
    if (entity.type === "natural") issues.push({ code: "NATURAL_ENTITY_DROPPED", elementName: string(entity.name) });
  }
  for (const dimension of list(semanticModel.dimensions).map(mapping)) {
    const expression = string(dimension.expr, string(dimension.name));
    const dataType = string(dimension.datatype, string(dimension.data_type));
    fields.push({
      name: dimension.name,
      expression: { dialects: [{ dialect: "ANSI_SQL", expression }] },
      dimension: { is_time: dimension.type === "time" },
      ...(dataType ? { datatype: dataType } : {}),
      ...(dimension.label ? { label: dimension.label } : {}),
      ...(dimension.description ? { description: dimension.description } : {}),
    });
  }
  for (const measure of list(semanticModel.measures).map(mapping)) {
    const expression = string(measure.expr, string(measure.name));
    fields.push({
      name: measure.name,
      expression: { dialects: [{ dialect: "ANSI_SQL", expression }] },
      ...(measure.label ? { label: measure.label } : {}),
      ...(measure.description ? { description: measure.description } : {}),
    });
  }
  const primary = entities.find((entity) => entity.type === "primary");
  const uniqueKeys = entities.filter((entity) => entity.type === "unique").map((entity) => [entityColumn(entity)]);
  return {
    name,
    source,
    ...(primary ? { primary_key: [entityColumn(primary)] } : {}),
    ...(uniqueKeys.length > 0 ? { unique_keys: uniqueKeys } : {}),
    ...(semanticModel.description ? { description: semanticModel.description } : {}),
    ...(fields.length > 0 ? { fields } : {}),
  };
}

function relationships(semanticModels: Mapping[]): Mapping[] {
  const byEntity = new Map<string, Array<{ dataset: string; column: string; type: string }>>();
  for (const semanticModel of semanticModels) {
    const dataset = string(semanticModel.name);
    for (const entity of list(semanticModel.entities).map(mapping)) {
      if (entity.type === "natural") continue;
      const name = string(entity.name);
      const values = byEntity.get(name) ?? [];
      values.push({ dataset, column: entityColumn(entity), type: string(entity.type) });
      byEntity.set(name, values);
    }
  }
  const output: Mapping[] = [];
  for (const [entityName, entries] of byEntity) {
    for (let leftIndex = 0; leftIndex < entries.length; leftIndex += 1) {
      for (let rightIndex = leftIndex + 1; rightIndex < entries.length; rightIndex += 1) {
        const left = entries[leftIndex]!;
        const right = entries[rightIndex]!;
        if (left.dataset === right.dataset) continue;
        const leftIsOne = left.type === "primary" || left.type === "unique";
        const rightIsOne = right.type === "primary" || right.type === "unique";
        let from = left;
        let to = right;
        if ((leftIsOne && !rightIsOne) || (leftIsOne === rightIsOne && left.dataset > right.dataset)) {
          from = right;
          to = left;
        }
        output.push({
          name: `${from.dataset}__${to.dataset}__${entityName}`,
          from: from.dataset,
          to: to.dataset,
          from_columns: [from.column],
          to_columns: [to.column],
        });
      }
    }
  }
  return output;
}

export function buildOsiDocument(semanticManifest: Mapping): { document: Mapping; issues: OsiConversionIssue[] } {
  const semanticModels = list(semanticManifest.semantic_models).map(mapping);
  const metrics = list(semanticManifest.metrics).map(mapping);
  const issues: OsiConversionIssue[] = [];
  const datasets = semanticModels.map((semanticModel) => semanticDataset(semanticModel, issues));
  const convertedMetrics: Mapping[] = [];
  const cache = new Map<string, string>();
  for (const metric of metrics) {
    const name = string(metric.name);
    const type = string(metric.type).toLowerCase();
    const typeParams = mapping(metric.type_params);
    if (type === "conversion") {
      issues.push({ code: "CONVERSION_METRIC_DROPPED", elementName: name });
      continue;
    }
    if (typeParams.is_private === true) {
      issues.push({ code: "PRIVATE_METRIC_DROPPED", elementName: name });
      continue;
    }
    if (type === "cumulative") issues.push({ code: "CUMULATIVE_SEMANTICS_LOSS", elementName: name });
    const expression = metricExpression(metric, metrics, semanticModels, undefined, cache);
    convertedMetrics.push({
      name,
      expression: { dialects: [{ dialect: "ANSI_SQL", expression }] },
      ...(typeof metric.datatype === "string" ? { datatype: metric.datatype } : {}),
      ...(metric.description ? { description: metric.description } : {}),
    });
  }
  const modelRelationships = relationships(semanticModels);
  const semanticModel: Mapping = {
    name: "semantic_model",
    datasets,
    ...(modelRelationships.length > 0 ? { relationships: modelRelationships } : {}),
    ...(convertedMetrics.length > 0 ? { metrics: convertedMetrics } : {}),
  };
  return {
    document: { version: "0.1.1", dialects: ["ANSI_SQL"], semantic_model: [semanticModel] },
    issues,
  };
}
