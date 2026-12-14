import { DbtError } from "../core/errors.js";
import { toPercentileFraction } from "../core/percentile.js";
import type { DbtAdapter, DbtNode, MetricDefinition, SavedQueryDefinition, SemanticModelDefinition } from "../core/types.js";
import type { DiscoveredProject } from "../project/discover.js";

export interface MetricFlowQueryRequest {
  metrics: string[];
  groupBy: string[];
  where: string[];
  startTime?: string;
  endTime?: string;
  limit?: number;
  orderBy: string[];
}

export interface MetricFlowQueryPlan {
  sql: string;
  metrics: string[];
  groupBy: string[];
  sourceRelation: string;
  dataflow: Array<{ metric: string; semanticModel: string; model: string; measure: string }>;
}

interface ResolvedMetric {
  metric: MetricDefinition;
  semanticModel: SemanticModelDefinition;
  measureName: string;
  aggregation: string;
  expression: string;
  percentile?: { value: number; type: PercentileFunctionType };
  measureFilter?: string;
  metricFilter?: string;
  fillNullsWith?: number | null;
  joinToTimeSpine?: boolean;
  aggTimeDimension?: string;
  nonAdditiveDimension?: { name: string; windowChoice: "min" | "max"; windowGroupings: string[] };
}

type PercentileFunctionType = "continuous" | "discrete" | "approximate_continuous" | "approximate_discrete";

type MetricExpression =
  | { kind: "simple"; metric: MetricDefinition; resolved: ResolvedMetric; filters: string[] }
  | { kind: "ratio"; metric: MetricDefinition; numerator: MetricExpression; denominator: MetricExpression }
  | {
      kind: "derived";
      metric: MetricDefinition;
      expression: string;
      inputs: Array<{ name: string; alias: string; expression: MetricExpression; offsetWindow?: { count: number; unit: string }; offsetToGrain?: string }>;
    }
  | {
      kind: "conversion";
      metric: MetricDefinition;
      entity: string;
      calculation: "conversion_rate" | "conversions";
      baseMetric: MetricExpression;
      conversionMetric: MetricExpression;
      window?: { count: number; unit: string };
      constantProperties: Array<{ baseProperty: string; conversionProperty: string }>;
    }
  | {
      kind: "cumulative";
      metric: MetricDefinition;
      input: MetricExpression;
      window?: { count: number; unit: string };
      grainToDate?: string;
      joinToTimeSpine: boolean;
      periodAggregation: "first" | "last" | "average" | "sum";
    };

interface MetricInput {
  name: string;
  alias: string;
  filter?: string;
  offsetWindow?: { count: number; unit: string };
  offsetToGrain?: string;
}

type MetricTimeOffset = { kind: "window"; count: number; unit: string } | { kind: "grain"; grain: string };

interface MetricLeaf {
  key: string;
  resolved: ResolvedMetric;
  filters: string[];
}

interface ResolvedDimension {
  expression: string;
  semanticModel: SemanticModelDefinition;
  outputName: string;
}

interface QuerySource {
  node: DbtNode;
  semanticModels: SemanticModelDefinition[];
  relation: string;
  alias: string;
  relations: Map<string, { node: DbtNode; relation: string; alias: string }>;
  customTimeSpines: Map<string, { columnName: string; alias: string }>;
  metricGroupByAliases: Map<string, { alias: string; metricName: string }>;
  joins: string;
}

interface MetricGroupByReference {
  name: string;
  groupBy: string[];
}

const METRIC_GROUP_BY_MARKER = "@metric-group-by:";
const activeMetricGroupByPlans = new Set<string>();

function mapping(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function metricTimeWindow(value: unknown, metric: MetricDefinition, field: string): { count: number; unit: string } | undefined {
  if (value === undefined || value === null) return undefined;
  const objectValue = mapping(value);
  const match = typeof value === "string" ? /^(\d+)\s*([a-z]+)$/i.exec(value.trim()) : undefined;
  const rawCount = match ? Number(match[1]) : objectValue.count;
  const rawUnit = match?.[2] ?? objectValue.granularity ?? objectValue.unit;
  const unitValue = text(rawUnit)?.toLowerCase();
  const unitAliases: Record<string, string> = {
    ns: "nanosecond",
    nanosecond: "nanosecond",
    nanoseconds: "nanosecond",
    us: "microsecond",
    microsecond: "microsecond",
    microseconds: "microsecond",
    ms: "millisecond",
    millisecond: "millisecond",
    milliseconds: "millisecond",
    s: "second",
    sec: "second",
    secs: "second",
    second: "second",
    seconds: "second",
    m: "minute",
    min: "minute",
    mins: "minute",
    minute: "minute",
    minutes: "minute",
    h: "hour",
    hr: "hour",
    hrs: "hour",
    hour: "hour",
    hours: "hour",
    d: "day",
    day: "day",
    days: "day",
    w: "week",
    wk: "week",
    wks: "week",
    week: "week",
    weeks: "week",
    mo: "month",
    mos: "month",
    month: "month",
    months: "month",
    q: "quarter",
    quarter: "quarter",
    quarters: "quarter",
    y: "year",
    yr: "year",
    yrs: "year",
    year: "year",
    years: "year",
  };
  const count = typeof rawCount === "number" ? rawCount : Number(rawCount);
  const unit = unitValue ? unitAliases[unitValue] : undefined;
  if (!Number.isSafeInteger(count) || count <= 0 || !unit) {
    throw new DbtError(`Metric ${metric.name} ${field} ${JSON.stringify(value)} must be a positive integer and time unit`, {
      code: "INVALID_METRIC_WINDOW",
      filePath: metric.originalFilePath,
    });
  }
  return { count, unit };
}

function definitionReference(value: unknown): { name?: string; filter?: string; fillNullsWith?: number | null } {
  if (typeof value === "string") return { name: value };
  const reference = mapping(value);
  const fill = reference.fill_nulls_with;
  const name = text(reference.name);
  const filter = text(reference.filter);
  return {
    ...(name ? { name } : {}),
    ...(filter ? { filter } : {}),
    ...(typeof fill === "number" || fill === null ? { fillNullsWith: fill } : {}),
  };
}

function percentileConfiguration(
  metric: MetricDefinition,
  definitionParams: Record<string, unknown>,
  measure?: Record<string, unknown>,
): ResolvedMetric["percentile"] {
  const metricAggregationParams = mapping(definitionParams.metric_aggregation_params);
  const metricAggregationAggParams = mapping(metricAggregationParams.agg_params);
  const legacyAggParams = {
    ...mapping(measure?.agg_params),
    ...mapping(metric.definition.agg_params),
    ...mapping(definitionParams.agg_params),
  };
  const aggParams = {
    ...legacyAggParams,
    ...metricAggregationAggParams,
  };
  const currentPercentile = metric.definition.percentile ?? definitionParams.percentile ?? metricAggregationAggParams.percentile;
  const percentile = currentPercentile === undefined ? toPercentileFraction(legacyAggParams.percentile, false) : toPercentileFraction(currentPercentile, true);
  if (percentile === undefined) {
    throw new DbtError(
      `Percentile metric ${metric.name} requires a percentile greater than 0 and at most 100; legacy agg_params.percentile values must be between 0 and 1`,
      { code: "INVALID_METRIC", filePath: metric.originalFilePath },
    );
  }

  const useDiscrete = aggParams.use_discrete_percentile;
  const useApproximate = aggParams.use_approximate_percentile;
  if (useDiscrete !== undefined && typeof useDiscrete !== "boolean") {
    throw new DbtError(`Percentile metric ${metric.name} agg_params.use_discrete_percentile must be a boolean`, {
      code: "INVALID_METRIC",
      filePath: metric.originalFilePath,
    });
  }
  if (useApproximate !== undefined && typeof useApproximate !== "boolean") {
    throw new DbtError(`Percentile metric ${metric.name} agg_params.use_approximate_percentile must be a boolean`, {
      code: "INVALID_METRIC",
      filePath: metric.originalFilePath,
    });
  }

  const rawType = metric.definition.percentile_type ?? definitionParams.percentile_type;
  let type: PercentileFunctionType;
  if (rawType !== undefined && rawType !== null) {
    if (typeof rawType !== "string") {
      throw new DbtError(`Percentile metric ${metric.name} percentile_type must be a string`, { code: "INVALID_METRIC", filePath: metric.originalFilePath });
    }
    const normalizedType = rawType.trim().toLowerCase();
    const typeAliases: Record<string, PercentileFunctionType> = {
      continuous: "continuous",
      discrete: "discrete",
      approximate: "approximate_continuous",
      approximate_continuous: "approximate_continuous",
      approximate_discrete: "approximate_discrete",
    };
    const resolvedType = typeAliases[normalizedType];
    if (!resolvedType) {
      throw new DbtError(
        `Percentile metric ${metric.name} percentile_type ${JSON.stringify(rawType)} must be continuous, discrete, approximate, or approximate_discrete`,
        { code: "INVALID_METRIC", filePath: metric.originalFilePath },
      );
    }
    type = resolvedType;
  } else {
    type =
      useApproximate === true ? (useDiscrete === true ? "approximate_discrete" : "approximate_continuous") : useDiscrete === true ? "discrete" : "continuous";
  }

  return { value: percentile, type };
}

function metricSemanticModels(metric: MetricDefinition, discovered: DiscoveredProject, visiting = new Set<string>()): SemanticModelDefinition[] {
  if (visiting.has(metric.uniqueId)) return [];
  const nextVisiting = new Set(visiting).add(metric.uniqueId);
  const models = new Map<string, SemanticModelDefinition>();
  if (metric.semanticModelName) {
    const direct = discovered.semanticModels.find(
      (model) => model.name === metric.semanticModelName && model.packageName === (metric.semanticModelPackageName ?? metric.packageName),
    );
    if (direct) models.set(direct.uniqueId, direct);
  }
  for (const dependencyId of metric.dependsOn) {
    const semanticModel = discovered.semanticModels.find((model) => model.uniqueId === dependencyId);
    if (semanticModel) models.set(semanticModel.uniqueId, semanticModel);
    const dependencyMetric = discovered.metrics.find((candidate) => candidate.uniqueId === dependencyId);
    if (dependencyMetric) {
      for (const model of metricSemanticModels(dependencyMetric, discovered, nextVisiting)) models.set(model.uniqueId, model);
    }
  }
  return [...models.values()];
}

function resolveMetric(name: string, discovered: DiscoveredProject, preferredPackage?: string): MetricDefinition {
  const separator = name.indexOf(".");
  const requestedPackage = separator > 0 ? name.slice(0, separator) : undefined;
  const requestedName = requestedPackage ? name.slice(separator + 1) : name;
  const candidates = discovered.metrics.filter((metric) => metric.name === requestedName && (!requestedPackage || metric.packageName === requestedPackage));
  if (candidates.length === 0) throw new DbtError(`Metric ${JSON.stringify(name)} was not found`, { code: "METRIC_NOT_FOUND" });
  const preferredCandidates =
    requestedPackage === undefined && preferredPackage !== undefined ? candidates.filter((metric) => metric.packageName === preferredPackage) : [];
  const selected = preferredCandidates.length > 0 ? preferredCandidates : candidates;
  if (selected.length > 1) throw new DbtError(`Metric ${JSON.stringify(name)} is ambiguous; qualify it with its package name`, { code: "METRIC_AMBIGUOUS" });
  return selected[0]!;
}

function simpleMetric(metric: MetricDefinition, discovered: DiscoveredProject): ResolvedMetric {
  if (metric.type !== "simple") {
    throw new DbtError(`Metric ${metric.name} uses ${metric.type}; this query planner currently supports simple metrics`, {
      code: "UNSUPPORTED_METRIC_TYPE",
      filePath: metric.originalFilePath,
    });
  }
  const definition = metric.definition;
  const params = mapping(definition.type_params);
  const measureReference = definitionReference(params.measure ?? definition.measure);
  const relatedModels = metricSemanticModels(metric, discovered);
  let semanticModel: SemanticModelDefinition | undefined;
  let measure: Record<string, unknown> | undefined;
  let measureName = measureReference.name ?? metric.name;

  if (measureReference.name) {
    const candidates = relatedModels.flatMap((model) =>
      model.measures.filter((entry) => text(entry.name) === measureReference.name).map((entry) => ({ model, measure: entry })),
    );
    if (candidates.length === 0) {
      throw new DbtError(`Metric ${metric.name} references measure ${JSON.stringify(measureReference.name)} which is not declared by its semantic models`, {
        code: "METRIC_MEASURE_NOT_FOUND",
        filePath: metric.originalFilePath,
      });
    }
    if (candidates.length > 1)
      throw new DbtError(`Metric ${metric.name} measure ${JSON.stringify(measureReference.name)} is ambiguous`, {
        code: "METRIC_MEASURE_AMBIGUOUS",
        filePath: metric.originalFilePath,
      });
    semanticModel = candidates[0]!.model;
    measure = candidates[0]!.measure;
  } else if (metric.semanticModelName && relatedModels.length === 1) {
    semanticModel = relatedModels[0];
  } else if (relatedModels.length === 1) {
    semanticModel = relatedModels[0]!;
    measure = semanticModel.measures.find((entry) => text(entry.name) === metric.name);
    if (measure) measureName = metric.name;
  } else if (relatedModels.length === 0) {
    throw new DbtError(`Metric ${metric.name} does not resolve to a semantic model`, {
      code: "METRIC_SEMANTIC_MODEL_NOT_FOUND",
      filePath: metric.originalFilePath,
    });
  } else {
    throw new DbtError(`Metric ${metric.name} resolves to multiple semantic models`, {
      code: "METRIC_SEMANTIC_MODEL_AMBIGUOUS",
      filePath: metric.originalFilePath,
    });
  }

  if (!semanticModel)
    throw new DbtError(`Metric ${metric.name} does not resolve to a semantic model`, {
      code: "METRIC_SEMANTIC_MODEL_NOT_FOUND",
      filePath: metric.originalFilePath,
    });
  const aggregation = text(definition.agg) ?? text(params.agg) ?? text(measure?.agg);
  if (!aggregation) throw new DbtError(`Metric ${metric.name} has no aggregation`, { code: "INVALID_METRIC", filePath: metric.originalFilePath });
  const percentile = aggregation.toLowerCase() === "percentile" ? percentileConfiguration(metric, params, measure) : undefined;
  const expression =
    text(definition.expr) ?? text(params.expr) ?? text(measure?.expr) ?? (aggregation === "count" && !measureReference.name ? "*" : measureName);
  const measureFilter = text(measure?.filter) ?? measureReference.filter;
  const metricFilter = text(definition.filter) ?? text(params.filter);
  const measureFill = definition.fill_nulls_with ?? params.fill_nulls_with ?? mapping(params.measure).fill_nulls_with ?? measureReference.fillNullsWith;
  const fillNullsWith = typeof measureFill === "number" || measureFill === null ? measureFill : undefined;
  const rawJoinToTimeSpine = definition.join_to_timespine ?? params.join_to_timespine ?? mapping(params.measure).join_to_timespine;
  if (rawJoinToTimeSpine !== undefined && typeof rawJoinToTimeSpine !== "boolean") {
    throw new DbtError(`Metric ${metric.name} join_to_timespine must be a boolean`, { code: "INVALID_METRIC", filePath: metric.originalFilePath });
  }
  const joinToTimeSpine = rawJoinToTimeSpine === true;
  const aggTimeDimension =
    text(definition.agg_time_dimension) ??
    text(params.agg_time_dimension) ??
    text(measure?.agg_time_dimension) ??
    metric.aggTimeDimension ??
    semanticModel.aggTimeDimension;
  const metricAggregationParams = mapping(params.metric_aggregation_params);
  const rawNonAdditiveDimension =
    definition.non_additive_dimension ??
    params.non_additive_dimension ??
    metricAggregationParams.non_additive_dimension ??
    mapping(params.measure).non_additive_dimension ??
    measure?.non_additive_dimension;
  let nonAdditiveDimension: ResolvedMetric["nonAdditiveDimension"];
  if (rawNonAdditiveDimension !== undefined && rawNonAdditiveDimension !== null) {
    const nonAdditive = mapping(rawNonAdditiveDimension);
    const name = text(nonAdditive.name);
    const windowChoiceValue = text(nonAdditive.window_choice ?? nonAdditive.window_agg)?.toLowerCase();
    const rawWindowGroupings = nonAdditive.window_groupings ?? nonAdditive.group_by ?? [];
    if (!name || (windowChoiceValue !== "min" && windowChoiceValue !== "max") || !Array.isArray(rawWindowGroupings)) {
      throw new DbtError(
        `Metric ${metric.name} has an invalid non_additive_dimension; provide a time dimension, min/max window_choice, and a list of window_groupings`,
        { code: "INVALID_NON_ADDITIVE_DIMENSION", filePath: metric.originalFilePath },
      );
    }
    const nonAdditiveTimeDimension = semanticModel.dimensions.find((dimension) => text(dimension.name) === name);
    if (!nonAdditiveTimeDimension || text(nonAdditiveTimeDimension.type)?.toLowerCase() !== "time") {
      throw new DbtError(
        `Metric ${metric.name} non_additive_dimension ${JSON.stringify(name)} must reference a time dimension in semantic model ${semanticModel.name}`,
        { code: "INVALID_NON_ADDITIVE_DIMENSION", filePath: metric.originalFilePath },
      );
    }
    const nonAdditiveTimeGrain = text(nonAdditiveTimeDimension.time_granularity) ?? text(mapping(nonAdditiveTimeDimension.type_params).time_granularity);
    if (nonAdditiveTimeGrain && !TIME_GRAINS.has(nonAdditiveTimeGrain.toLowerCase())) {
      throw new DbtError(`Metric ${metric.name} non_additive_dimension ${JSON.stringify(name)} must use a standard time grain`, {
        code: "INVALID_NON_ADDITIVE_DIMENSION",
        filePath: metric.originalFilePath,
      });
    }
    const windowGroupings = rawWindowGroupings.map((value) => text(value));
    if (windowGroupings.some((value) => !value)) {
      throw new DbtError(`Metric ${metric.name} non_additive_dimension window_groupings must contain entity names`, {
        code: "INVALID_NON_ADDITIVE_DIMENSION",
        filePath: metric.originalFilePath,
      });
    }
    const normalizedWindowGroupings = windowGroupings as string[];
    for (const grouping of normalizedWindowGroupings) {
      if (!semanticModel.entities.some((entity) => text(entity.name) === grouping)) {
        throw new DbtError(
          `Metric ${metric.name} non_additive_dimension window grouping ${JSON.stringify(grouping)} is not an entity in semantic model ${semanticModel.name}`,
          { code: "INVALID_NON_ADDITIVE_DIMENSION", filePath: metric.originalFilePath },
        );
      }
    }
    nonAdditiveDimension = { name, windowChoice: windowChoiceValue, windowGroupings: normalizedWindowGroupings };
  }
  return {
    metric,
    semanticModel,
    measureName,
    aggregation,
    expression,
    ...(percentile ? { percentile } : {}),
    ...(measureFilter ? { measureFilter } : {}),
    ...(metricFilter ? { metricFilter } : {}),
    ...(fillNullsWith === undefined ? {} : { fillNullsWith }),
    ...(joinToTimeSpine ? { joinToTimeSpine } : {}),
    ...(aggTimeDimension ? { aggTimeDimension } : {}),
    ...(nonAdditiveDimension ? { nonAdditiveDimension } : {}),
  };
}

function metricInput(value: unknown, metric: MetricDefinition, allowDerivedOffsets = false): MetricInput {
  const reference = mapping(value);
  const name = typeof value === "string" ? value.trim() : (text(reference.name) ?? text(reference.metric) ?? text(reference.measure));
  if (!name) throw new DbtError("A metric input requires a metric name", { code: "INVALID_METRIC_INPUT" });
  const alias = text(reference.alias) ?? name.split(".").at(-1) ?? name;
  const filter = text(reference.filter);
  if (reference.offset_window !== undefined && !allowDerivedOffsets) {
    throw new DbtError(`Metric ${metric.name} may only use offset_window on derived metric inputs`, {
      code: "INVALID_METRIC_WINDOW",
      filePath: metric.originalFilePath,
    });
  }
  if (reference.offset_to_grain !== undefined && !allowDerivedOffsets) {
    throw new DbtError(`Metric ${metric.name} may only use offset_to_grain on derived metric inputs`, {
      code: "INVALID_METRIC_WINDOW",
      filePath: metric.originalFilePath,
    });
  }
  const offsetWindow = allowDerivedOffsets ? metricTimeWindow(reference.offset_window, metric, "offset_window") : undefined;
  const rawOffsetToGrain = reference.offset_to_grain;
  const offsetToGrain = rawOffsetToGrain === undefined ? undefined : text(rawOffsetToGrain)?.toLowerCase();
  if (rawOffsetToGrain !== undefined && (!offsetToGrain || !TIME_GRAINS.has(offsetToGrain))) {
    throw new DbtError(`Metric ${metric.name} offset_to_grain ${JSON.stringify(rawOffsetToGrain)} must be a standard time grain`, {
      code: "INVALID_METRIC_WINDOW",
      filePath: metric.originalFilePath,
    });
  }
  if (offsetWindow && offsetToGrain) {
    throw new DbtError(`Metric ${metric.name} cannot set both offset_window and offset_to_grain on input ${name}`, {
      code: "INVALID_METRIC_WINDOW",
      filePath: metric.originalFilePath,
    });
  }
  return { name, alias, ...(filter ? { filter } : {}), ...(offsetWindow ? { offsetWindow } : {}), ...(offsetToGrain ? { offsetToGrain } : {}) };
}

function addMetricFilter(expression: MetricExpression, filter: string): MetricExpression {
  if (expression.kind === "simple") return { ...expression, filters: [...expression.filters, filter] };
  if (expression.kind === "ratio") {
    return {
      ...expression,
      numerator: addMetricFilter(expression.numerator, filter),
      denominator: addMetricFilter(expression.denominator, filter),
    };
  }
  if (expression.kind === "cumulative") {
    return { ...expression, input: addMetricFilter(expression.input, filter) };
  }
  if (expression.kind === "conversion") {
    return {
      ...expression,
      baseMetric: addMetricFilter(expression.baseMetric, filter),
      conversionMetric: addMetricFilter(expression.conversionMetric, filter),
    };
  }
  return {
    ...expression,
    inputs: expression.inputs.map((input) => ({ ...input, expression: addMetricFilter(input.expression, filter) })),
  };
}

function simpleMetricForMeasure(name: string, owner: MetricDefinition, discovered: DiscoveredProject): MetricExpression {
  const candidates = metricSemanticModels(owner, discovered).flatMap((semanticModel) =>
    semanticModel.measures.filter((measure) => text(measure.name) === name).map((measure) => ({ semanticModel, measure })),
  );
  if (candidates.length === 0) {
    throw new DbtError(`Conversion metric ${owner.name} references measure ${JSON.stringify(name)} which is not declared by its semantic models`, {
      code: "METRIC_MEASURE_NOT_FOUND",
      filePath: owner.originalFilePath,
    });
  }
  if (candidates.length > 1) {
    throw new DbtError(`Conversion metric ${owner.name} measure ${JSON.stringify(name)} is ambiguous`, {
      code: "METRIC_MEASURE_AMBIGUOUS",
      filePath: owner.originalFilePath,
    });
  }
  const { semanticModel } = candidates[0]!;
  const metric: MetricDefinition = {
    ...owner,
    name,
    uniqueId: `${owner.uniqueId}::measure::${semanticModel.uniqueId}::${name}`,
    type: "simple",
    semanticModelName: semanticModel.name,
    semanticModelPackageName: semanticModel.packageName,
    ...(semanticModel.aggTimeDimension ? { aggTimeDimension: semanticModel.aggTimeDimension } : {}),
    definition: { measure: name },
    dependencyNames: [],
    dependsOn: [semanticModel.uniqueId],
  };
  return { kind: "simple", metric, resolved: simpleMetric(metric, discovered), filters: [] };
}

function buildMetricExpression(metric: MetricDefinition, discovered: DiscoveredProject, visiting = new Set<string>()): MetricExpression {
  if (visiting.has(metric.uniqueId)) {
    throw new DbtError(`Metric dependency cycle includes ${metric.name}`, { code: "METRIC_DEPENDENCY_CYCLE", filePath: metric.originalFilePath });
  }
  const nextVisiting = new Set(visiting).add(metric.uniqueId);
  if (metric.type === "simple") return { kind: "simple", metric, resolved: simpleMetric(metric, discovered), filters: [] };

  const definition = metric.definition;
  const params = mapping(definition.type_params);
  const topFilter = text(definition.filter);
  if (metric.type === "ratio") {
    const numeratorInput = metricInput(definition.numerator ?? params.numerator, metric);
    const denominatorInput = metricInput(definition.denominator ?? params.denominator, metric);
    let numerator = buildMetricExpression(resolveMetric(numeratorInput.name, discovered, metric.packageName), discovered, nextVisiting);
    let denominator = buildMetricExpression(resolveMetric(denominatorInput.name, discovered, metric.packageName), discovered, nextVisiting);
    if (numeratorInput.filter) numerator = addMetricFilter(numerator, numeratorInput.filter);
    if (denominatorInput.filter) denominator = addMetricFilter(denominator, denominatorInput.filter);
    if (topFilter) {
      numerator = addMetricFilter(numerator, topFilter);
      denominator = addMetricFilter(denominator, topFilter);
    }
    return { kind: "ratio", metric, numerator, denominator };
  }

  if (metric.type === "derived") {
    const configuredInputValues = definition.input_metrics ?? params.input_metrics ?? definition.metrics ?? params.metrics;
    const inputValues =
      configuredInputValues === undefined
        ? metric.dependencyNames.filter((dependency) => dependency.kind === "metric").map((dependency) => ({ name: dependency.name, alias: dependency.name }))
        : configuredInputValues;
    if (!Array.isArray(inputValues) || inputValues.length === 0) {
      throw new DbtError(`Derived metric ${metric.name} must reference at least one metric in expr or input_metrics`, {
        code: "INVALID_METRIC",
        filePath: metric.originalFilePath,
      });
    }
    const expression = text(definition.expr) ?? text(params.expr);
    if (!expression) throw new DbtError(`Derived metric ${metric.name} requires expr`, { code: "INVALID_METRIC", filePath: metric.originalFilePath });
    const inputs = inputValues.map((value) => {
      const input = metricInput(value, metric, true);
      let child = buildMetricExpression(resolveMetric(input.name, discovered, metric.packageName), discovered, nextVisiting);
      if (input.filter) child = addMetricFilter(child, input.filter);
      if (topFilter) child = addMetricFilter(child, topFilter);
      return {
        name: input.name,
        alias: input.alias,
        expression: child,
        ...(input.offsetWindow ? { offsetWindow: input.offsetWindow } : {}),
        ...(input.offsetToGrain ? { offsetToGrain: input.offsetToGrain } : {}),
      };
    });
    const aliases = new Set<string>();
    for (const input of inputs) {
      if (aliases.has(input.alias))
        throw new DbtError(`Derived metric ${metric.name} defines input alias ${JSON.stringify(input.alias)} more than once`, {
          code: "DUPLICATE_METRIC_INPUT_ALIAS",
          filePath: metric.originalFilePath,
        });
      aliases.add(input.alias);
    }
    return { kind: "derived", metric, expression, inputs };
  }

  if (metric.type === "cumulative") {
    const cumulativeParams = mapping(params.cumulative_type_params ?? params.cumulative);
    const input = metricInput(definition.input_metric ?? params.input_metric ?? cumulativeParams.input_metric ?? cumulativeParams.metric, metric);
    let inputExpression = buildMetricExpression(resolveMetric(input.name, discovered, metric.packageName), discovered, nextVisiting);
    if (input.filter) inputExpression = addMetricFilter(inputExpression, input.filter);
    if (topFilter) inputExpression = addMetricFilter(inputExpression, topFilter);
    const rawWindow = definition.window ?? params.window ?? cumulativeParams.window;
    const window = metricTimeWindow(rawWindow, metric, "window");
    const rawGrainToDate = definition.grain_to_date ?? params.grain_to_date ?? cumulativeParams.grain_to_date;
    const grainToDate = text(rawGrainToDate);
    if (rawGrainToDate !== undefined && !grainToDate)
      throw new DbtError(`Cumulative metric ${metric.name} grain_to_date must be a time grain`, { code: "INVALID_METRIC", filePath: metric.originalFilePath });
    if (grainToDate && !TIME_GRAINS.has(grainToDate))
      throw new DbtError(`Cumulative metric ${metric.name} grain_to_date ${JSON.stringify(grainToDate)} is not supported`, {
        code: "INVALID_METRIC",
        filePath: metric.originalFilePath,
      });
    if (window && grainToDate)
      throw new DbtError(`Cumulative metric ${metric.name} cannot define both window and grain_to_date`, {
        code: "INVALID_METRIC",
        filePath: metric.originalFilePath,
      });
    const rawJoinToTimeSpine = definition.join_to_timespine ?? params.join_to_timespine ?? cumulativeParams.join_to_timespine;
    if (rawJoinToTimeSpine !== undefined && typeof rawJoinToTimeSpine !== "boolean") {
      throw new DbtError(`Cumulative metric ${metric.name} join_to_timespine must be a boolean`, { code: "INVALID_METRIC", filePath: metric.originalFilePath });
    }
    const rawPeriodAggregationValue = definition.period_agg ?? params.period_agg ?? cumulativeParams.period_agg;
    if (rawPeriodAggregationValue !== undefined && !text(rawPeriodAggregationValue)) {
      throw new DbtError(`Cumulative metric ${metric.name} period_agg must be first, last, average, or sum`, {
        code: "INVALID_METRIC",
        filePath: metric.originalFilePath,
      });
    }
    const rawPeriodAggregation = text(rawPeriodAggregationValue) ?? "first";
    const periodAggregation = rawPeriodAggregation.toLowerCase();
    if (periodAggregation !== "first" && periodAggregation !== "last" && periodAggregation !== "average" && periodAggregation !== "sum") {
      throw new DbtError(`Cumulative metric ${metric.name} period_agg must be first, last, average, or sum`, {
        code: "INVALID_METRIC",
        filePath: metric.originalFilePath,
      });
    }
    return {
      kind: "cumulative",
      metric,
      input: inputExpression,
      ...(window ? { window } : {}),
      ...(grainToDate ? { grainToDate } : {}),
      joinToTimeSpine: rawJoinToTimeSpine ?? false,
      periodAggregation,
    };
  }

  if (metric.type === "conversion") {
    const conversionParams = mapping(params.conversion_type_params ?? params.conversion);
    const baseMetricValue = definition.base_metric ?? params.base_metric ?? conversionParams.base_metric;
    const baseMeasureValue = definition.base_measure ?? params.base_measure ?? conversionParams.base_measure;
    const conversionMetricValue = definition.conversion_metric ?? params.conversion_metric ?? conversionParams.conversion_metric;
    const conversionMeasureValue = definition.conversion_measure ?? params.conversion_measure ?? conversionParams.conversion_measure;
    const baseValue = baseMetricValue ?? baseMeasureValue;
    const conversionValue = conversionMetricValue ?? conversionMeasureValue;
    if (baseValue === undefined || conversionValue === undefined) {
      throw new DbtError(`Conversion metric ${metric.name} requires base_metric and conversion_metric`, {
        code: "INVALID_METRIC",
        filePath: metric.originalFilePath,
      });
    }

    const buildInput = (value: unknown, isMeasure: boolean): MetricExpression => {
      const input = metricInput(value, metric);
      const child = isMeasure
        ? simpleMetricForMeasure(input.name, metric, discovered)
        : buildMetricExpression(resolveMetric(input.name, discovered, metric.packageName), discovered, nextVisiting);
      if (child.kind !== "simple") {
        throw new DbtError(`Conversion metric ${metric.name} inputs must resolve to simple metrics`, {
          code: "UNSUPPORTED_CONVERSION_INPUT",
          filePath: metric.originalFilePath,
        });
      }
      let filtered = input.filter ? addMetricFilter(child, input.filter) : child;
      if (topFilter) filtered = addMetricFilter(filtered, topFilter);
      return filtered;
    };

    const rawCalculation = text(definition.calculation ?? params.calculation ?? conversionParams.calculation) ?? "conversion_rate";
    const calculation = rawCalculation.toLowerCase();
    if (calculation !== "conversion_rate" && calculation !== "conversions") {
      throw new DbtError(`Conversion metric ${metric.name} calculation must be conversion_rate or conversions`, {
        code: "INVALID_METRIC",
        filePath: metric.originalFilePath,
      });
    }
    const entity = text(definition.entity ?? params.entity ?? conversionParams.entity);
    if (!entity) throw new DbtError(`Conversion metric ${metric.name} requires an entity`, { code: "INVALID_METRIC", filePath: metric.originalFilePath });
    const window = metricTimeWindow(definition.window ?? params.window ?? conversionParams.window, metric, "window");
    const rawConstantProperties = definition.constant_properties ?? params.constant_properties ?? conversionParams.constant_properties;
    const constantPropertyEntries = Array.isArray(rawConstantProperties)
      ? rawConstantProperties.map(mapping)
      : Object.entries(mapping(rawConstantProperties)).map(([baseProperty, conversionProperty]) => ({
          base_property: baseProperty,
          conversion_property: conversionProperty,
        }));
    const constantProperties = constantPropertyEntries.map((property, index) => {
      const baseProperty = text(property.base_property);
      const conversionProperty = text(property.conversion_property);
      if (!baseProperty || !conversionProperty) {
        throw new DbtError(`Conversion metric ${metric.name} constant_properties entry ${index + 1} requires base_property and conversion_property`, {
          code: "INVALID_METRIC",
          filePath: metric.originalFilePath,
        });
      }
      return { baseProperty, conversionProperty };
    });

    return {
      kind: "conversion",
      metric,
      entity,
      calculation,
      baseMetric: buildInput(baseMetricValue ?? baseMeasureValue, baseMetricValue === undefined),
      conversionMetric: buildInput(conversionMetricValue ?? conversionMeasureValue, conversionMetricValue === undefined),
      ...(window ? { window } : {}),
      constantProperties,
    };
  }

  throw new DbtError(`Metric ${metric.name} uses ${metric.type}; this query planner supports simple, ratio, derived, cumulative, and conversion metrics`, {
    code: "UNSUPPORTED_METRIC_TYPE",
    filePath: metric.originalFilePath,
  });
}

function collectSimpleMetrics(expression: MetricExpression, output: ResolvedMetric[] = []): ResolvedMetric[] {
  if (expression.kind === "simple") {
    output.push(expression.resolved);
  } else if (expression.kind === "ratio") {
    collectSimpleMetrics(expression.numerator, output);
    collectSimpleMetrics(expression.denominator, output);
  } else if (expression.kind === "cumulative") {
    collectSimpleMetrics(expression.input, output);
  } else if (expression.kind === "conversion") {
    collectSimpleMetrics(expression.baseMetric, output);
    collectSimpleMetrics(expression.conversionMetric, output);
  } else {
    for (const input of expression.inputs) collectSimpleMetrics(input.expression, output);
  }
  return output;
}

function collectMetricFilters(expression: MetricExpression, output: string[] = []): string[] {
  if (expression.kind === "simple") {
    const metric = expression.resolved;
    output.push(...[metric.measureFilter, metric.metricFilter, ...expression.filters].filter((filter): filter is string => filter !== undefined));
  } else if (expression.kind === "ratio") {
    collectMetricFilters(expression.numerator, output);
    collectMetricFilters(expression.denominator, output);
  } else if (expression.kind === "cumulative") {
    collectMetricFilters(expression.input, output);
  } else if (expression.kind === "conversion") {
    collectMetricFilters(expression.baseMetric, output);
    collectMetricFilters(expression.conversionMetric, output);
  } else {
    for (const input of expression.inputs) collectMetricFilters(input.expression, output);
  }
  return output;
}

function metricLeafKey(resolved: ResolvedMetric, filters: string[]): string {
  return JSON.stringify([
    resolved.metric.uniqueId,
    resolved.semanticModel.uniqueId,
    resolved.measureName,
    resolved.aggregation,
    resolved.expression,
    resolved.measureFilter ?? null,
    resolved.metricFilter ?? null,
    filters,
  ]);
}

function collectMetricLeaves(expression: MetricExpression, output: MetricLeaf[] = [], seen = new Set<string>()): MetricLeaf[] {
  if (expression.kind === "simple") {
    const key = metricLeafKey(expression.resolved, expression.filters);
    if (!seen.has(key)) {
      seen.add(key);
      output.push({ key, resolved: expression.resolved, filters: expression.filters });
    }
  } else if (expression.kind === "ratio") {
    collectMetricLeaves(expression.numerator, output, seen);
    collectMetricLeaves(expression.denominator, output, seen);
  } else if (expression.kind === "cumulative") {
    collectMetricLeaves(expression.input, output, seen);
  } else if (expression.kind === "conversion") {
    collectMetricLeaves(expression.baseMetric, output, seen);
    collectMetricLeaves(expression.conversionMetric, output, seen);
  } else {
    for (const input of expression.inputs) collectMetricLeaves(input.expression, output, seen);
  }
  return output;
}

function semanticReferencesInFilters(filters: string[]): string[] {
  const references: string[] = [];
  const macro = /\{\{\s*(Dimension|TimeDimension|Entity)\s*\(\s*(['"])([^'"]+)\2(?:\s*,\s*(['"])([^'"]+)\4)?\s*\)\s*\}\}/g;
  for (const filter of filters) {
    for (const match of filter.matchAll(macro)) {
      const kind = match[1];
      const name = match[3];
      const grain = match[5];
      if (!name) continue;
      if (kind === "Entity") references.push(`@entity:${name}`);
      else references.push(kind === "TimeDimension" && grain ? `${name}__${grain}` : name);
    }
  }
  for (const reference of metricGroupByReferencesInFilters(filters)) {
    references.push(metricGroupByMarker(reference));
    references.push(...reference.groupBy.map((name) => `@entity:${name}`));
  }
  return references;
}

function metricGroupByKey(reference: MetricGroupByReference): string {
  return JSON.stringify([reference.name, reference.groupBy]);
}

function metricGroupByMarker(reference: MetricGroupByReference): string {
  return `${METRIC_GROUP_BY_MARKER}${metricGroupByKey(reference)}`;
}

function metricGroupByFromMarker(value: string): MetricGroupByReference | undefined {
  if (!value.startsWith(METRIC_GROUP_BY_MARKER)) return undefined;
  try {
    const parsed = JSON.parse(value.slice(METRIC_GROUP_BY_MARKER.length)) as unknown;
    if (!Array.isArray(parsed) || typeof parsed[0] !== "string" || !Array.isArray(parsed[1]) || parsed[1].some((entry) => typeof entry !== "string"))
      return undefined;
    return { name: parsed[0], groupBy: parsed[1] as string[] };
  } catch {
    return undefined;
  }
}

function metricGroupByReferencesInFilters(filters: string[]): MetricGroupByReference[] {
  const references = new Map<string, MetricGroupByReference>();
  const macro = /\{\{\s*Metric\s*\(\s*(['"])([^'"]+)\1(?:\s*,\s*(?:group_by\s*=\s*)?(\[[^\]]*\]))?\s*\)\s*\}\}/g;
  for (const filter of filters) {
    for (const match of filter.matchAll(macro)) {
      const name = match[2]?.trim();
      if (!name) continue;
      const rawGroupBy = match[3];
      const groupBy =
        rawGroupBy === undefined
          ? []
          : rawGroupBy
              .slice(1, -1)
              .split(",")
              .map((entry) => {
                const value = entry.trim().replace(/^(['"])(.*)\1$/, "$2");
                if (!/^[A-Za-z_][A-Za-z0-9_$]*(?:__[A-Za-z_][A-Za-z0-9_$]*)*$/.test(value)) {
                  throw new DbtError(`Metric filter ${JSON.stringify(name)} group_by entries must be entity names`, { code: "INVALID_METRICFLOW_FILTER" });
                }
                return value;
              })
              .filter(Boolean);
      const reference = { name, groupBy };
      references.set(metricGroupByKey(reference), reference);
    }
  }
  return [...references.values()];
}

interface SemanticJoinStep {
  fromModel: SemanticModelDefinition;
  toModel: SemanticModelDefinition;
  entityName: string;
  fromEntity: Record<string, unknown>;
  toEntity: Record<string, unknown>;
}

function safeJoinTarget(entity: Record<string, unknown>): boolean {
  return ["primary", "unique", "natural"].includes(text(entity.type) ?? "");
}

function joinStepsBetween(
  starts: SemanticModelDefinition[],
  target: SemanticModelDefinition,
  models: SemanticModelDefinition[],
): SemanticJoinStep[] | undefined {
  if (starts.some((model) => model.modelUniqueId === target.modelUniqueId)) return [];
  const paths: SemanticJoinStep[][] = [];
  for (const start of starts) {
    const queue: Array<{ model: SemanticModelDefinition; path: SemanticJoinStep[]; visited: Set<string> }> = [
      { model: start, path: [], visited: new Set([start.uniqueId]) },
    ];
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (current.path.length >= 2) continue;
      for (const next of models) {
        if (current.visited.has(next.uniqueId) || next.modelUniqueId === current.model.modelUniqueId) continue;
        const matchingEntities = current.model.entities.flatMap((fromEntity) => {
          const name = text(fromEntity.name);
          if (!name) return [];
          const toEntity = next.entities.find((candidate) => text(candidate.name) === name && safeJoinTarget(candidate));
          return toEntity ? [{ fromEntity, toEntity, name }] : [];
        });
        if (matchingEntities.length === 0) continue;
        if (matchingEntities.length > 1) {
          throw new DbtError(`Semantic models ${current.model.name} and ${next.name} share multiple join entities`, { code: "AMBIGUOUS_SEMANTIC_JOIN" });
        }
        const match = matchingEntities[0]!;
        const step: SemanticJoinStep = {
          fromModel: current.model,
          toModel: next,
          entityName: match.name,
          fromEntity: match.fromEntity,
          toEntity: match.toEntity,
        };
        const path = [...current.path, step];
        if (next.uniqueId === target.uniqueId) paths.push(path);
        else queue.push({ model: next, path, visited: new Set([...current.visited, next.uniqueId]) });
      }
    }
  }
  if (paths.length === 0) return undefined;
  const shortest = Math.min(...paths.map((path) => path.length));
  const candidates = paths.filter((path) => path.length === shortest);
  const signatures = new Set(candidates.map((path) => path.map((step) => `${step.fromModel.uniqueId}:${step.entityName}:${step.toModel.uniqueId}`).join("/")));
  if (signatures.size > 1) throw new DbtError(`Semantic model ${target.name} has multiple equally short join paths`, { code: "AMBIGUOUS_SEMANTIC_JOIN" });
  return candidates[0];
}

function dimensionMatchesModel(value: string, model: SemanticModelDefinition): Record<string, unknown> | undefined {
  const reference = splitDimensionReference(value);
  const name = reference.name === "metric_time" ? (model.aggTimeDimension ?? "metric_time") : reference.name;
  return model.dimensions.find((dimension) => text(dimension.name) === name || (reference.name === "metric_time" && text(dimension.name) === "metric_time"));
}

function entityMatchesModel(value: string, model: SemanticModelDefinition): Record<string, unknown> | undefined {
  const entityReference = value.startsWith("@entity:") ? value.slice("@entity:".length) : value;
  const reference = splitDimensionReference(entityReference);
  return model.entities.find((entity) => text(entity.name) === reference.name);
}

function semanticReferenceMatchesModel(value: string, model: SemanticModelDefinition): Record<string, unknown> | undefined {
  return value.startsWith("@entity:") ? entityMatchesModel(value, model) : dimensionMatchesModel(value, model);
}

function semanticPrimaryEntity(model: SemanticModelDefinition): string | undefined {
  return model.primaryEntity ?? text(model.entities.find((entity) => text(entity.type) === "primary")?.name);
}

function referencePrefixMatches(value: string, model: SemanticModelDefinition, dimension?: Record<string, unknown>): boolean {
  const reference = value.startsWith("@entity:") ? value.slice("@entity:".length) : value;
  const prefix = splitDimensionReference(reference).prefix;
  if (!prefix) return true;
  const dimensionEntity = mapping(dimension?.entity);
  const entityName = typeof dimension?.entity === "string" ? dimension.entity : text(dimensionEntity.name);
  return prefix === model.name || prefix === model.packageName || prefix === semanticPrimaryEntity(model) || entityName === prefix;
}

function sourceFor(metrics: ResolvedMetric[], discovered: DiscoveredProject, adapter: DbtAdapter, requiredDimensions: string[] = []): QuerySource {
  const metricGroupByReferences = [
    ...new Map(
      requiredDimensions.flatMap((value) => {
        const reference = metricGroupByFromMarker(value);
        return reference ? [[metricGroupByKey(reference), reference] as const] : [];
      }),
    ).values(),
  ];
  const queryDimensions = [
    ...new Set([
      ...requiredDimensions.filter((value) => !value.startsWith(METRIC_GROUP_BY_MARKER)),
      ...metricGroupByReferences.flatMap((reference) => reference.groupBy.map((name) => `@entity:${name}`)),
    ]),
  ];
  const modelIds = new Set(metrics.map((entry) => entry.semanticModel.modelUniqueId));
  if (modelIds.size !== 1) {
    const modelNames = [...new Set(metrics.map((entry) => entry.semanticModel.name))].join(", ");
    throw new DbtError(`Metrics backed by separate models (${modelNames}) require metric-level aggregation joins`, { code: "CROSS_MODEL_METRIC_QUERY" });
  }
  const modelId = [...modelIds][0]!;
  const node = [...discovered.nodes, ...discovered.disabledNodes].find((entry) => entry.uniqueId === modelId);
  if (!node) throw new DbtError(`Semantic model source ${modelId} was not found`, { code: "SEMANTIC_MODEL_MODEL_NOT_FOUND" });
  const rootModels = [...new Map(metrics.map((entry) => [entry.semanticModel.uniqueId, entry.semanticModel])).values()];
  const paths: SemanticJoinStep[][] = [];
  for (const reference of queryDimensions) {
    const candidates = discovered.semanticModels.filter((model) => {
      const semanticElement = semanticReferenceMatchesModel(reference, model);
      return semanticElement !== undefined && referencePrefixMatches(reference, model, semanticElement);
    });
    if (candidates.length === 0) continue;
    const reachable = candidates.flatMap((candidate) => {
      const path = joinStepsBetween(rootModels, candidate, discovered.semanticModels);
      return path === undefined ? [] : [{ candidate, path }];
    });
    if (reachable.length === 0)
      throw new DbtError(`No safe semantic join path reaches dimension ${JSON.stringify(reference)}`, { code: "DIMENSION_JOIN_NOT_AVAILABLE" });
    const shortest = Math.min(...reachable.map((candidate) => candidate.path.length));
    const nearest = reachable.filter((candidate) => candidate.path.length === shortest);
    const targetIds = new Set(nearest.map((candidate) => candidate.candidate.uniqueId));
    if (targetIds.size > 1) throw new DbtError(`Dimension ${JSON.stringify(reference)} is ambiguous across semantic models`, { code: "DIMENSION_AMBIGUOUS" });
    paths.push(nearest[0]!.path);
  }

  const alias = "mf_source";
  const relation = adapter.renderRelation({ database: node.database, schema: node.schema, identifier: node.alias });
  const relations = new Map<string, { node: DbtNode; relation: string; alias: string }>([[modelId, { node, relation, alias }]]);
  const source: QuerySource = {
    node,
    semanticModels: rootModels,
    alias,
    relation,
    relations,
    customTimeSpines: new Map(),
    metricGroupByAliases: new Map(),
    joins: "",
  };
  const joinedModelIds = new Set([modelId]);
  const joinSql: string[] = [];
  for (const path of paths) {
    for (const step of path) {
      if (joinedModelIds.has(step.toModel.modelUniqueId)) continue;
      const targetNode = [...discovered.nodes, ...discovered.disabledNodes].find((entry) => entry.uniqueId === step.toModel.modelUniqueId);
      if (!targetNode) throw new DbtError(`Semantic model source ${step.toModel.modelUniqueId} was not found`, { code: "SEMANTIC_MODEL_MODEL_NOT_FOUND" });
      const targetRelation = adapter.renderRelation({ database: targetNode.database, schema: targetNode.schema, identifier: targetNode.alias });
      const targetAlias = `mf_join_${relations.size}`;
      relations.set(step.toModel.modelUniqueId, { node: targetNode, relation: targetRelation, alias: targetAlias });
      source.relations = relations;
      const fromExpression = qualifyExpression(text(step.fromEntity.expr) ?? step.entityName, source, adapter, step.fromModel);
      const toExpression = qualifyExpression(text(step.toEntity.expr) ?? step.entityName, source, adapter, step.toModel);
      joinSql.push(`LEFT JOIN ${targetRelation} AS ${adapter.quote(targetAlias)} ON ${fromExpression} = ${toExpression}`);
      joinedModelIds.add(step.toModel.modelUniqueId);
    }
  }
  source.semanticModels = discovered.semanticModels.filter((model) => joinedModelIds.has(model.modelUniqueId));

  const customTimeGrains = [
    ...new Set(
      queryDimensions.flatMap((reference) => {
        const dimension = splitDimensionReference(reference);
        return dimension.name === "metric_time" && dimension.grain && !TIME_GRAINS.has(dimension.grain) ? [dimension.grain] : [];
      }),
    ),
  ];
  const joinedTimeSpines = new Map<string, { alias: string; node: DbtNode }>();
  for (const grain of customTimeGrains) {
    const matches = discovered.nodes.flatMap((candidate) =>
      candidate.resourceType === "model" && candidate.timeSpine
        ? candidate.timeSpine.customGranularities.filter((custom) => custom.name === grain).map((custom) => ({ node: candidate, custom }))
        : [],
    );
    if (matches.length === 0) {
      throw new DbtError(`Custom time grain ${JSON.stringify(grain)} requires a configured time spine`, { code: "TIME_SPINE_CUSTOM_GRANULARITY_REQUIRED" });
    }
    if (matches.length > 1) {
      throw new DbtError(`Custom time grain ${JSON.stringify(grain)} is configured on multiple time spines`, {
        code: "TIME_SPINE_CUSTOM_GRANULARITY_AMBIGUOUS",
      });
    }
    const { node: timeSpine, custom } = matches[0]!;
    const standardColumnName = timeSpine.timeSpine!.standardGranularityColumn;
    const standardColumn = timeSpine.columns.find((column) => column.name === standardColumnName);
    const standardGrain = text(standardColumn?.granularity);
    if (!standardColumn || !standardGrain || !TIME_GRAINS.has(standardGrain)) {
      throw new DbtError(`Time spine ${timeSpine.name} requires a supported standard granularity before it can provide ${grain}`, {
        code: "INVALID_TIME_SPINE",
      });
    }

    const aggTimeDimensions = [
      ...new Set(
        metrics.map((metric) => metric.aggTimeDimension ?? metric.semanticModel.aggTimeDimension).filter((value): value is string => value !== undefined),
      ),
    ];
    if (aggTimeDimensions.length !== 1) {
      throw new DbtError(`Custom time grain ${JSON.stringify(grain)} requires a single aggregation-time dimension`, {
        code: "METRICFLOW_TIME_DIMENSION_REQUIRED",
      });
    }
    const aggTimeDimension = aggTimeDimensions[0]!;
    const timeDimensionCandidates = source.semanticModels.flatMap((model) =>
      model.dimensions
        .filter((dimension) => text(dimension.name) === aggTimeDimension || (aggTimeDimension === "metric_time" && text(dimension.name) === "metric_time"))
        .map((dimension) => ({ model, dimension })),
    );
    if (timeDimensionCandidates.length === 0) {
      throw new DbtError(`Aggregation-time dimension ${JSON.stringify(aggTimeDimension)} is not available for custom time grain ${JSON.stringify(grain)}`, {
        code: "METRICFLOW_TIME_DIMENSION_REQUIRED",
      });
    }
    if (timeDimensionCandidates.length > 1) {
      throw new DbtError(`Aggregation-time dimension ${JSON.stringify(aggTimeDimension)} is ambiguous for custom time grain ${JSON.stringify(grain)}`, {
        code: "METRICFLOW_TIME_DIMENSION_AMBIGUOUS",
      });
    }
    const { model: timeModel, dimension: timeDimension } = timeDimensionCandidates[0]!;
    let joinedTimeSpine = joinedTimeSpines.get(timeSpine.uniqueId);
    if (!joinedTimeSpine) {
      const timeRelation = adapter.renderRelation({ database: timeSpine.database, schema: timeSpine.schema, identifier: timeSpine.alias });
      const timeAlias = `mf_custom_time_spine_${joinedTimeSpines.size}`;
      const timeExpressionName = text(timeDimension.expr) ?? aggTimeDimension;
      const inputTimeExpression = qualifyExpression(timeExpressionName, source, adapter, timeModel);
      const inputTimeColumnName = /^[A-Za-z_][A-Za-z0-9_$]*$/.test(timeExpressionName) ? timeExpressionName : undefined;
      const timeModelRelation = source.relations.get(timeModel.modelUniqueId);
      const inputTimeType = inputTimeColumnName
        ? (timeModelRelation?.node.columns.find((column) => column.name === inputTimeColumnName)?.dataType ??
          timeModelRelation?.node.inferredColumns?.find((column) => column.name === inputTimeColumnName)?.dataType)
        : undefined;
      const inputTimeAtSpineGrain = timeExpression(inputTimeExpression, standardGrain, adapter.type, inputTimeType);
      const spineTime = `${adapter.quote(timeAlias)}.${adapter.quote(standardColumnName)}`;
      joinSql.push(`LEFT JOIN ${timeRelation} AS ${adapter.quote(timeAlias)} ON ${spineTime} = ${inputTimeAtSpineGrain}`);
      joinedTimeSpine = { alias: timeAlias, node: timeSpine };
      joinedTimeSpines.set(timeSpine.uniqueId, joinedTimeSpine);
    }
    source.customTimeSpines.set(grain, { columnName: custom.columnName, alias: joinedTimeSpine.alias });
  }

  for (const reference of metricGroupByReferences) {
    const key = metricGroupByKey(reference);
    if (source.metricGroupByAliases.has(key)) continue;
    const metric = resolveMetric(reference.name, discovered);
    const cycleKey = `${metric.uniqueId}:${JSON.stringify(reference.groupBy)}`;
    if (activeMetricGroupByPlans.has(cycleKey)) {
      throw new DbtError(`Metric filter dependency cycle detected for ${metric.name}`, { code: "METRIC_FILTER_CYCLE", filePath: metric.originalFilePath });
    }
    activeMetricGroupByPlans.add(cycleKey);
    let plan: MetricFlowQueryPlan;
    try {
      plan = planMetricFlowQuery(
        {
          metrics: [`${metric.packageName}.${metric.name}`],
          groupBy: reference.groupBy.map((name) => `@entity:${name}`),
          where: [],
          orderBy: [],
        },
        discovered,
        adapter,
      );
    } finally {
      activeMetricGroupByPlans.delete(cycleKey);
    }
    const metricName = plan.metrics[0];
    if (!metricName) throw new DbtError(`Metric filter ${JSON.stringify(reference.name)} produced no metric column`, { code: "INVALID_METRIC_PLAN" });
    const metricAlias = `mf_group_by_metric_${source.metricGroupByAliases.size}`;
    const metricRelation = `(${plan.sql
      .split("\n")
      .map((line) => `  ${line}`)
      .join("\n")}) AS ${adapter.quote(metricAlias)}`;
    const joinConditions = reference.groupBy.map((name) => {
      const sourceEntity = entityFor(`@entity:${name}`, source, adapter).expression;
      const metricEntity = `${adapter.quote(metricAlias)}.${adapter.quote(name)}`;
      return `${sourceEntity} = ${metricEntity}`;
    });
    joinSql.push(joinConditions.length > 0 ? `LEFT JOIN ${metricRelation} ON ${joinConditions.join(" AND ")}` : `CROSS JOIN ${metricRelation}`);
    source.metricGroupByAliases.set(key, { alias: metricAlias, metricName });
  }

  source.joins = joinSql.length > 0 ? `\n${joinSql.join("\n")}` : "";
  return {
    ...source,
  };
}

function qualifyExpression(expression: string, source: QuerySource, adapter: DbtAdapter, semanticModel?: SemanticModelDefinition): string {
  const trimmed = expression.trim();
  if (trimmed === "*") return "*";
  const relation = semanticModel ? source.relations.get(semanticModel.modelUniqueId) : source.relations.get(source.node.uniqueId);
  if (!relation)
    throw new DbtError(`Semantic model ${semanticModel?.name ?? source.node.name} is not in this query's join plan`, { code: "SEMANTIC_MODEL_NOT_IN_QUERY" });
  if (/^[A-Za-z_][A-Za-z0-9_$]*$/.test(trimmed)) return `${adapter.quote(relation.alias)}.${adapter.quote(trimmed)}`;
  if (/^[A-Za-z_][A-Za-z0-9_$]*(?:\.[A-Za-z_][A-Za-z0-9_$]*)+$/.test(trimmed)) {
    return trimmed
      .split(".")
      .map((part) => adapter.quote(part))
      .join(".");
  }
  const columns = [...relation.node.columns].sort((left, right) => right.name.length - left.name.length);
  let result = trimmed;
  for (const column of columns) {
    const pattern = new RegExp(`(?<![\\w.$])${column.name.replace(/[.*+?^${}()|[\\]\\]/g, "\\$&")}(?![\\w$])`, "g");
    result = result.replace(pattern, `${adapter.quote(relation.alias)}.${adapter.quote(column.name)}`);
  }
  return result;
}

const TIME_GRAINS = new Set(["nanosecond", "microsecond", "millisecond", "second", "minute", "hour", "day", "week", "month", "quarter", "year"]);

function timeExpression(expression: string, grain: string | undefined, adapterType: string, dataType?: string): string {
  if (!grain) return expression;
  if (!TIME_GRAINS.has(grain)) throw new DbtError(`Time grain ${JSON.stringify(grain)} is not supported`, { code: "INVALID_TIME_GRAIN" });
  if (grain === "nanosecond" && adapterType !== "snowflake")
    throw new DbtError("Nanosecond time grain is supported only by Snowflake", { code: "INVALID_TIME_GRAIN" });
  if (["trino", "starburst", "athena"].includes(adapterType) && grain === "microsecond")
    throw new DbtError("Trino and Athena time grains support millisecond precision and coarser", { code: "INVALID_TIME_GRAIN" });
  if (adapterType === "bigquery") {
    const declaredType = dataType?.toLowerCase() ?? "";
    const timeFunction = declaredType.includes("date") && !declaredType.includes("time") ? "DATE_TRUNC" : "TIMESTAMP_TRUNC";
    return `${timeFunction}(${expression}, ${grain.toUpperCase()})`;
  }
  if (adapterType === "clickhouse") {
    const functions: Record<string, string> = {
      microsecond: "toStartOfMicrosecond",
      millisecond: "toStartOfMillisecond",
      second: "toStartOfSecond",
      minute: "toStartOfMinute",
      hour: "toStartOfHour",
      day: "toStartOfDay",
      week: "toStartOfWeek",
      month: "toStartOfMonth",
      quarter: "toStartOfQuarter",
      year: "toStartOfYear",
    };
    return `${functions[grain]}(${expression})`;
  }
  return `DATE_TRUNC('${grain}', ${expression})`;
}

function splitDimensionReference(value: string): { name: string; prefix?: string; grain?: string } {
  const parts = value.trim().split("__").filter(Boolean);
  if (parts.length === 0) throw new DbtError("A group-by dimension cannot be empty", { code: "CLI_USAGE" });
  const possibleGrain = parts.at(-1)?.toLowerCase();
  const isCustomMetricTimeGrain = parts.at(-2)?.toLowerCase() === "metric_time";
  const grain = possibleGrain && (TIME_GRAINS.has(possibleGrain) || isCustomMetricTimeGrain) ? possibleGrain : undefined;
  const nameParts = grain ? parts.slice(0, -1) : parts;
  const name = nameParts.at(-1) ?? "";
  const prefix = nameParts.length > 1 ? nameParts.slice(0, -1).join("__") : undefined;
  return { name, ...(prefix ? { prefix } : {}), ...(grain ? { grain } : {}) };
}

function dimensionFor(value: string, source: QuerySource, adapter: DbtAdapter): ResolvedDimension {
  if (value.startsWith("@entity:")) return entityFor(value, source, adapter);
  const reference = splitDimensionReference(value);
  const candidates = source.semanticModels.flatMap((model) =>
    model.dimensions
      .filter(
        (dimension) =>
          text(dimension.name) === (reference.name === "metric_time" ? (model.aggTimeDimension ?? "metric_time") : reference.name) ||
          (reference.name === "metric_time" && text(dimension.name) === "metric_time"),
      )
      .filter((_dimension) => {
        if (!reference.prefix) return true;
        const dimensionEntity = mapping(_dimension.entity);
        const dimensionEntityName = typeof _dimension.entity === "string" ? _dimension.entity : text(dimensionEntity.name);
        return (
          reference.prefix === model.name ||
          reference.prefix === model.packageName ||
          reference.prefix === semanticPrimaryEntity(model) ||
          dimensionEntityName === reference.prefix
        );
      })
      .map((dimension) => ({ model, dimension })),
  );
  if (candidates.length === 0)
    throw new DbtError(`Dimension ${JSON.stringify(value)} is not available from the selected metrics`, { code: "DIMENSION_NOT_FOUND" });
  if (candidates.length > 1)
    throw new DbtError(`Dimension ${JSON.stringify(value)} is ambiguous; qualify it with its entity name`, { code: "DIMENSION_AMBIGUOUS" });
  const { model, dimension } = candidates[0]!;
  if (reference.name === "metric_time" && reference.grain && !TIME_GRAINS.has(reference.grain)) {
    const customTimeSpine = source.customTimeSpines.get(reference.grain);
    if (!customTimeSpine) {
      throw new DbtError(`Custom time grain ${JSON.stringify(reference.grain)} requires a configured time spine`, {
        code: "TIME_SPINE_CUSTOM_GRANULARITY_REQUIRED",
      });
    }
    return {
      expression: `${adapter.quote(customTimeSpine.alias)}.${adapter.quote(customTimeSpine.columnName)}`,
      semanticModel: model,
      outputName: value.trim(),
    };
  }
  const rawExpression = text(dimension.expr) ?? text(dimension.name) ?? reference.name;
  const expression = qualifyExpression(rawExpression, source, adapter, model);
  const kind = text(dimension.type);
  const time = kind === "time" || reference.name === "metric_time";
  const grain = reference.grain ?? (reference.name === "metric_time" ? "day" : undefined);
  const sourceColumnName = /^[A-Za-z_][A-Za-z0-9_$]*$/.test(rawExpression) ? rawExpression : undefined;
  const relation = source.relations.get(model.modelUniqueId);
  const dataType = sourceColumnName
    ? (relation?.node.columns.find((column) => column.name === sourceColumnName)?.dataType ??
      relation?.node.inferredColumns?.find((column) => column.name === sourceColumnName)?.dataType)
    : undefined;
  return {
    expression: time ? timeExpression(expression, grain, adapter.type, dataType) : expression,
    semanticModel: model,
    outputName: value.trim(),
  };
}

function entityFor(value: string, source: QuerySource, adapter: DbtAdapter): ResolvedDimension {
  const entityReference = value.startsWith("@entity:") ? value.slice("@entity:".length) : value;
  const reference = splitDimensionReference(entityReference);
  const candidates = source.semanticModels.flatMap((model) =>
    model.entities
      .filter((entity) => text(entity.name) === reference.name)
      .filter(() => {
        if (!reference.prefix) return true;
        return reference.prefix === model.name || reference.prefix === model.packageName || reference.prefix === semanticPrimaryEntity(model);
      })
      .map((entity) => ({ model, entity })),
  );
  if (candidates.length === 0)
    throw new DbtError(`Entity ${JSON.stringify(entityReference)} is not available from the selected metrics`, { code: "ENTITY_NOT_FOUND" });
  if (candidates.length > 1) throw new DbtError(`Entity ${JSON.stringify(entityReference)} is ambiguous`, { code: "ENTITY_AMBIGUOUS" });
  const { model, entity } = candidates[0]!;
  return {
    expression: qualifyExpression(text(entity.expr) ?? text(entity.name) ?? reference.name, source, adapter, model),
    semanticModel: model,
    outputName: entityReference.trim(),
  };
}

function conversionPropertyFor(value: string, source: QuerySource, adapter: DbtAdapter): ResolvedDimension {
  const entityReference = value.startsWith("@entity:") ? value.slice("@entity:".length) : value;
  const reference = splitDimensionReference(entityReference);
  const hasEntity = source.semanticModels.some((model) =>
    model.entities.some((entity) => {
      if (text(entity.name) !== reference.name) return false;
      return (
        !reference.prefix || reference.prefix === model.name || reference.prefix === model.packageName || reference.prefix === semanticPrimaryEntity(model)
      );
    }),
  );
  return hasEntity ? entityFor(entityReference, source, adapter) : dimensionFor(value, source, adapter);
}

function resolveMetricFilterReferences(value: string, source: QuerySource, adapter: DbtAdapter): string {
  const metricMacro = /\{\{\s*Metric\s*\(\s*(['"])([^'"]+)\1(?:\s*,\s*(?:group_by\s*=\s*)?(\[[^\]]*\]))?\s*\)\s*\}\}/g;
  return value.replace(metricMacro, (match) => {
    const reference = metricGroupByReferencesInFilters([match])[0];
    if (!reference) throw new DbtError(`MetricFlow filter contains an invalid Metric() reference: ${match}`, { code: "INVALID_METRICFLOW_FILTER" });
    const aggregate = source.metricGroupByAliases.get(metricGroupByKey(reference));
    if (!aggregate) throw new DbtError(`Metric ${JSON.stringify(reference.name)} is not available to this filter`, { code: "INVALID_METRICFLOW_FILTER" });
    return `${adapter.quote(aggregate.alias)}.${adapter.quote(aggregate.metricName)}`;
  });
}

function resolveFilterExpression(value: string, source: QuerySource, adapter: DbtAdapter): string {
  const macro = /\{\{\s*(Dimension|TimeDimension|Entity)\s*\(\s*(['"])([^'"]+)\2(?:\s*,\s*(['"])([^'"]+)\4)?\s*\)\s*\}\}/g;
  const withDimensions = value.replace(
    macro,
    (_match, kind: string, _quote: string, name: string, _grainQuote: string | undefined, grain: string | undefined) => {
      if (kind === "Entity") return entityFor(name, source, adapter).expression;
      const reference = kind === "TimeDimension" && grain ? `${name}__${grain}` : name;
      return dimensionFor(reference, source, adapter).expression;
    },
  );
  const result = resolveMetricFilterReferences(withDimensions, source, adapter);
  if (result.includes("{{") || result.includes("}}"))
    throw new DbtError(`MetricFlow filter contains an unsupported expression: ${value}`, { code: "INVALID_METRICFLOW_FILTER" });
  return result.trim();
}

function resolveCumulativeTimeFilter(value: string, spineTime: string, spineColumnType: string | undefined, source: QuerySource, adapter: DbtAdapter): string {
  const macro = /\{\{\s*(Dimension|TimeDimension|Entity)\s*\(\s*(['"])([^'"]+)\2(?:\s*,\s*(['"])([^'"]+)\4)?\s*\)\s*\}\}/g;
  const withDimensions = value.replace(
    macro,
    (_match, kind: string, _quote: string, name: string, _grainQuote: string | undefined, grain: string | undefined) => {
      if (kind === "Entity") return entityFor(name, source, adapter).expression;
      const reference = kind === "TimeDimension" && grain ? `${name}__${grain}` : name;
      const parsedReference = splitDimensionReference(reference);
      if (parsedReference.name.toLowerCase() !== "metric_time") return dimensionFor(reference, source, adapter).expression;
      return timeExpression(spineTime, parsedReference.grain ?? "day", adapter.type, spineColumnType);
    },
  );
  const resolved = resolveMetricFilterReferences(withDimensions, source, adapter);
  if (resolved.includes("{{") || resolved.includes("}}"))
    throw new DbtError(`MetricFlow filter contains an unsupported expression: ${value}`, { code: "INVALID_METRICFLOW_FILTER" });
  return resolved.trim();
}

function percentileFraction(value: number): { numerator: number; denominator: number } {
  const maxDenominator = 1_000_000;
  let numerator = value;
  let denominator = 1;
  let p0 = 0;
  let q0 = 1;
  let p1 = 1;
  let q1 = 0;

  while (true) {
    const term = Math.floor(numerator / denominator);
    const q2 = q0 + term * q1;
    if (q2 > maxDenominator) break;
    [p0, p1] = [p1, p0 + term * p1];
    [q0, q1] = [q1, q0 + term * q1];
    const remainder = numerator - term * denominator;
    if (Math.abs(remainder) <= Number.EPSILON) break;
    [numerator, denominator] = [denominator, remainder];
  }

  const multiplier = Math.floor((maxDenominator - q0) / q1);
  const lowerNumerator = p0 + multiplier * p1;
  const lowerDenominator = q0 + multiplier * q1;
  const lowerDistance = Math.abs(value - lowerNumerator / lowerDenominator);
  const upperDistance = Math.abs(value - p1 / q1);
  return upperDistance <= lowerDistance ? { numerator: p1, denominator: q1 } : { numerator: lowerNumerator, denominator: lowerDenominator };
}

function percentileExpression(
  expression: string,
  percentile: NonNullable<ResolvedMetric["percentile"]>,
  metric: MetricDefinition,
  adapterType: string,
): string {
  const { value, type } = percentile;
  const orderedSet = (functionName: string): string => `${functionName}(${value}) WITHIN GROUP (ORDER BY ${expression})`;
  const unsupported = (): never => {
    throw new DbtError(`Percentile type ${type} for metric ${metric.name} is not supported by the ${adapterType} adapter`, {
      code: "UNSUPPORTED_PERCENTILE_TYPE",
      filePath: metric.originalFilePath,
    });
  };

  if (adapterType === "bigquery") {
    if (type !== "approximate_continuous") return unsupported();
    const fraction = percentileFraction(value);
    return `APPROX_QUANTILES(${expression}, ${fraction.denominator})[OFFSET(${fraction.numerator})]`;
  }
  if (adapterType === "clickhouse") {
    if (type !== "continuous" && type !== "approximate_continuous") return unsupported();
    const functionName = type === "continuous" ? "quantileExactInclusive" : "quantile";
    return `${functionName}(${value})(toFloat64(${expression}))`;
  }
  if (adapterType === "duckdb") {
    if (type === "approximate_continuous") return `approx_quantile(${expression}, ${value})`;
    if (type === "continuous") return orderedSet("PERCENTILE_CONT");
    if (type === "discrete") return orderedSet("PERCENTILE_DISC");
    return unsupported();
  }
  if (adapterType === "snowflake") {
    if (type === "approximate_continuous") return `APPROX_PERCENTILE(${expression}, ${value})`;
    if (type === "continuous") return orderedSet("PERCENTILE_CONT");
    if (type === "discrete") return orderedSet("PERCENTILE_DISC");
    return unsupported();
  }
  if (adapterType === "postgres") {
    if (type === "continuous") return orderedSet("PERCENTILE_CONT");
    if (type === "discrete") return orderedSet("PERCENTILE_DISC");
    return unsupported();
  }
  if (adapterType === "redshift") {
    if (type === "continuous") return orderedSet("PERCENTILE_CONT");
    if (type === "approximate_discrete") return orderedSet("APPROXIMATE PERCENTILE_DISC");
    return unsupported();
  }
  if (adapterType === "databricks") {
    if (type === "continuous") return orderedSet("PERCENTILE_CONT");
    if (type === "approximate_discrete") return `APPROX_PERCENTILE(${expression}, ${value})`;
    return unsupported();
  }
  if (adapterType === "spark") {
    if (type === "continuous") return orderedSet("PERCENTILE_CONT");
    if (type === "discrete") return orderedSet("PERCENTILE_DISC");
    if (type === "approximate_discrete") return `APPROX_PERCENTILE(${expression}, ${value})`;
    return unsupported();
  }
  if (["trino", "starburst", "athena"].includes(adapterType)) {
    if (type === "approximate_continuous") return `approx_percentile(${expression}, ${value})`;
    return unsupported();
  }
  return unsupported();
}

function aggregationExpression(
  aggregation: string,
  expression: string,
  filter: string | undefined,
  metric: MetricDefinition,
  adapterType: string,
  percentile?: ResolvedMetric["percentile"],
): string {
  const condition = filter ? `CASE WHEN ${filter} THEN ${expression === "*" ? "1" : expression} ELSE NULL END` : expression;
  const normalized = aggregation.toLowerCase();
  switch (normalized) {
    case "sum":
      return `SUM(${condition})`;
    case "min":
      return `MIN(${condition})`;
    case "max":
      return `MAX(${condition})`;
    case "average":
    case "avg":
      return `AVG(${condition})`;
    case "count":
      return filter ? `COUNT(${condition})` : expression === "*" ? "COUNT(*)" : `COUNT(${expression})`;
    case "count_distinct":
      return `COUNT(DISTINCT ${condition})`;
    case "sum_boolean":
      return `SUM(CASE WHEN ${filter ? `(${filter}) AND ` : ""}${expression} THEN 1 ELSE 0 END)`;
    case "median":
      return ["trino", "starburst", "athena"].includes(adapterType) ? `approx_percentile(${condition}, 0.5)` : `MEDIAN(${condition})`;
    case "percentile": {
      if (!percentile)
        throw new DbtError(`Percentile metric ${metric.name} has no percentile configuration`, { code: "INVALID_METRIC", filePath: metric.originalFilePath });
      return percentileExpression(condition, percentile, metric, adapterType);
    }
    default:
      throw new DbtError(`Aggregation ${JSON.stringify(aggregation)} for metric ${metric.name} is not supported`, { code: "UNSUPPORTED_MEASURE_AGGREGATION" });
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function derivedMetricExpression(expression: string, inputs: Array<{ name: string; alias: string; value: string }>): string {
  const references = new Map<string, { token: string; value: string }>();
  let tokenIndex = 0;
  const tokenValues = new Map<string, string>();
  const referenceToken = (name: string, value: string): string => {
    const existing = references.get(name);
    if (existing) {
      if (existing.value !== value)
        throw new DbtError(`Derived metric input reference ${JSON.stringify(name)} is ambiguous`, { code: "INVALID_METRIC_EXPRESSION" });
      return existing.token;
    }
    const token = `\u0000mf_input_${tokenIndex++}\u0000`;
    references.set(name, { token, value });
    tokenValues.set(token, value);
    return token;
  };
  for (const input of inputs) {
    referenceToken(input.name, input.value);
    referenceToken(input.alias, input.value);
  }
  let rendered = expression.replace(/\{\{\s*Metric\s*\(\s*(['"])([^'"]+)\1\s*\)\s*\}\}/gi, (_match, _quote: string, name: string) => {
    const reference = references.get(name);
    if (!reference)
      throw new DbtError(`Derived metric expression references input ${JSON.stringify(name)} which is not declared in input_metrics`, {
        code: "INVALID_METRIC_EXPRESSION",
      });
    return reference.token;
  });
  const aliases = [...references.keys()].sort((left, right) => right.length - left.length);
  for (const alias of aliases) {
    const reference = references.get(alias);
    if (!reference) continue;
    const pattern = new RegExp(`(?<![\\w$])${escapeRegExp(alias)}(?![\\w$])`, "g");
    rendered = rendered.replace(pattern, reference.token);
  }
  if (rendered.includes("{{") || rendered.includes("}}"))
    throw new DbtError("Derived metric expression contains an unsupported Metric() reference", { code: "INVALID_METRIC_EXPRESSION" });
  for (const [token, value] of tokenValues) rendered = rendered.split(token).join(`(${value})`);
  return rendered.trim();
}

function renderMetricExpressionFromLeaves(expression: MetricExpression, leafReferences: Map<string, string>, adapter: DbtAdapter): string {
  if (expression.kind === "simple") {
    const reference = leafReferences.get(metricLeafKey(expression.resolved, expression.filters));
    if (!reference) throw new DbtError(`Metric ${expression.metric.name} has no aggregate result in this query plan`, { code: "METRIC_LEAF_NOT_PLANNED" });
    return reference;
  }
  if (expression.kind === "ratio") {
    const numerator = renderMetricExpressionFromLeaves(expression.numerator, leafReferences, adapter);
    const denominator = renderMetricExpressionFromLeaves(expression.denominator, leafReferences, adapter);
    return `(1.0 * (${numerator})) / NULLIF((${denominator}), 0)`;
  }
  if (expression.kind === "cumulative") {
    throw new DbtError(`Cumulative metric ${expression.metric.name} requires a time-spine query plan`, {
      code: "CUMULATIVE_PLAN_REQUIRED",
      filePath: expression.metric.originalFilePath,
    });
  }
  if (expression.kind === "conversion") {
    throw new DbtError(`Conversion metric ${expression.metric.name} requires an event-join query plan`, {
      code: "CONVERSION_PLAN_REQUIRED",
      filePath: expression.metric.originalFilePath,
    });
  }
  const inputs = expression.inputs.map((input) => ({
    name: input.name,
    alias: input.alias,
    value: renderMetricExpressionFromLeaves(input.expression, leafReferences, adapter),
  }));
  return derivedMetricExpression(expression.expression, inputs);
}

function renderMetricExpression(expression: MetricExpression, source: QuerySource, adapter: DbtAdapter): string {
  if (expression.kind === "simple") {
    const metric = expression.resolved;
    const filters = [metric.measureFilter, metric.metricFilter, ...expression.filters]
      .filter((filter): filter is string => filter !== undefined)
      .map((filter) => resolveFilterExpression(filter, source, adapter));
    const aggregate = aggregationExpression(
      metric.aggregation,
      qualifyExpression(metric.expression, source, adapter, metric.semanticModel),
      filters.length > 0 ? filters.join(" AND ") : undefined,
      metric.metric,
      adapter.type,
      metric.percentile,
    );
    return metric.fillNullsWith === undefined ? aggregate : `COALESCE(${aggregate}, ${metric.fillNullsWith === null ? "NULL" : String(metric.fillNullsWith)})`;
  }
  if (expression.kind === "ratio") {
    const numerator = renderMetricExpression(expression.numerator, source, adapter);
    const denominator = renderMetricExpression(expression.denominator, source, adapter);
    return `(1.0 * (${numerator})) / NULLIF((${denominator}), 0)`;
  }
  if (expression.kind === "cumulative") {
    throw new DbtError(`Cumulative metric ${expression.metric.name} requires a time-spine query plan`, {
      code: "CUMULATIVE_PLAN_REQUIRED",
      filePath: expression.metric.originalFilePath,
    });
  }
  if (expression.kind === "conversion") {
    throw new DbtError(`Conversion metric ${expression.metric.name} requires an event-join query plan`, {
      code: "CONVERSION_PLAN_REQUIRED",
      filePath: expression.metric.originalFilePath,
    });
  }
  const inputs = expression.inputs.map((input) => ({
    name: input.name,
    alias: input.alias,
    value: renderMetricExpression(input.expression, source, adapter),
  }));
  return derivedMetricExpression(expression.expression, inputs);
}

function resolveOrderBy(values: string[], groupBy: string[], metrics: string[], adapter: DbtAdapter): string[] {
  const available = new Set([...groupBy, ...metrics]);
  return values
    .map((entry) => {
      let value = entry.trim();
      if (!value) return "";
      let direction = "ASC";
      if (value.startsWith("-")) {
        direction = "DESC";
        value = value.slice(1);
      }
      const suffix = /\s+(asc|desc)$/i.exec(value);
      if (suffix) {
        direction = suffix[1]!.toUpperCase();
        value = value.slice(0, suffix.index).trim();
      }
      if (!available.has(value)) throw new DbtError(`Order-by field ${JSON.stringify(value)} is not selected`, { code: "INVALID_ORDER_BY" });
      return `${adapter.quote(value)} ${direction}`;
    })
    .filter(Boolean);
}

function quoteString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

const TIME_GRAIN_ORDER = ["nanosecond", "microsecond", "millisecond", "second", "minute", "hour", "day", "week", "month", "quarter", "year"];

function timeGrainRank(grain: string): number | undefined {
  const rank = TIME_GRAIN_ORDER.indexOf(grain);
  return rank < 0 ? undefined : rank;
}

function windowStartExpression(expression: string, window: { count: number; unit: string }, adapterType: string, dataType?: string): string {
  const { count, unit } = window;
  if (unit === "nanosecond" && adapterType !== "snowflake")
    throw new DbtError("Nanosecond time windows are supported only by Snowflake", { code: "UNSUPPORTED_TIME_WINDOW" });
  if (["trino", "starburst", "athena"].includes(adapterType) && unit === "microsecond")
    throw new DbtError("Trino and Athena time windows support millisecond precision and coarser", { code: "UNSUPPORTED_TIME_WINDOW" });
  const dateOnly = (dataType ?? "").toLowerCase().includes("date") && !(dataType ?? "").toLowerCase().includes("time");
  if (adapterType === "bigquery") {
    const calendarUnit = ["month", "quarter", "year"].includes(unit);
    if (dateOnly) return `DATE_SUB(${expression}, INTERVAL ${count} ${unit.toUpperCase()})`;
    if (calendarUnit) return `TIMESTAMP(DATETIME_SUB(DATETIME(${expression}), INTERVAL ${count} ${unit.toUpperCase()}))`;
    if (unit === "week") return `TIMESTAMP_SUB(${expression}, INTERVAL ${count * 7} DAY)`;
    return `TIMESTAMP_SUB(${expression}, INTERVAL ${count} ${unit.toUpperCase()})`;
  }
  if (adapterType === "clickhouse") {
    const functionUnit: Record<string, string> = {
      nanosecond: "Nanoseconds",
      microsecond: "Microseconds",
      millisecond: "Milliseconds",
      second: "Seconds",
      minute: "Minutes",
      hour: "Hours",
      day: "Days",
      week: "Weeks",
      month: "Months",
      quarter: "Quarters",
      year: "Years",
    };
    return `subtract${functionUnit[unit]}(${expression}, ${count})`;
  }
  if (["trino", "starburst", "athena"].includes(adapterType)) return `date_add('${unit}', -${count}, ${expression})`;
  if (adapterType === "snowflake" || adapterType === "redshift") return `DATEADD(${unit}, -${count}, ${expression})`;
  if (adapterType === "duckdb" || adapterType === "postgres") return `(${expression} - INTERVAL '${count} ${unit}')`;
  if (adapterType === "databricks" || adapterType === "spark") return `(${expression} - INTERVAL ${count} ${unit.toUpperCase()})`;
  return `DATEADD(${unit}, -${count}, ${expression})`;
}

function containsCumulative(expression: MetricExpression): boolean {
  if (expression.kind === "cumulative") return true;
  if (expression.kind === "ratio") return containsCumulative(expression.numerator) || containsCumulative(expression.denominator);
  if (expression.kind === "conversion") return containsCumulative(expression.baseMetric) || containsCumulative(expression.conversionMetric);
  if (expression.kind === "derived") return expression.inputs.some((input) => containsCumulative(input.expression));
  return false;
}

function containsMetricOffset(expression: MetricExpression): boolean {
  if (expression.kind === "ratio") return containsMetricOffset(expression.numerator) || containsMetricOffset(expression.denominator);
  if (expression.kind === "derived")
    return expression.inputs.some((input) => input.offsetWindow !== undefined || input.offsetToGrain !== undefined || containsMetricOffset(input.expression));
  if (expression.kind === "cumulative") return containsMetricOffset(expression.input);
  if (expression.kind === "conversion") return containsMetricOffset(expression.baseMetric) || containsMetricOffset(expression.conversionMetric);
  return false;
}

function containsConversion(expression: MetricExpression): boolean {
  if (expression.kind === "conversion") return true;
  if (expression.kind === "ratio") return containsConversion(expression.numerator) || containsConversion(expression.denominator);
  if (expression.kind === "derived") return expression.inputs.some((input) => containsConversion(input.expression));
  if (expression.kind === "cumulative") return containsConversion(expression.input);
  return false;
}

function containsNonAdditiveDimension(expression: MetricExpression): boolean {
  if (expression.kind === "simple") return expression.resolved.nonAdditiveDimension !== undefined;
  if (expression.kind === "ratio") return containsNonAdditiveDimension(expression.numerator) || containsNonAdditiveDimension(expression.denominator);
  if (expression.kind === "derived") return expression.inputs.some((input) => containsNonAdditiveDimension(input.expression));
  if (expression.kind === "cumulative") return containsNonAdditiveDimension(expression.input);
  return containsNonAdditiveDimension(expression.baseMetric) || containsNonAdditiveDimension(expression.conversionMetric);
}

function containsSimpleMetricTimeSpineJoin(expression: MetricExpression): boolean {
  if (expression.kind === "simple") return expression.resolved.joinToTimeSpine === true;
  if (expression.kind === "ratio") return containsSimpleMetricTimeSpineJoin(expression.numerator) || containsSimpleMetricTimeSpineJoin(expression.denominator);
  if (expression.kind === "derived") return expression.inputs.some((input) => containsSimpleMetricTimeSpineJoin(input.expression));
  return false;
}

function stripOuterParentheses(value: string): string {
  let result = value.trim();
  while (result.startsWith("(") && result.endsWith(")")) {
    let depth = 0;
    let quote = "";
    let wrapsEntireValue = true;
    for (let index = 0; index < result.length; index += 1) {
      const character = result[index]!;
      if (quote) {
        if (character === quote) {
          if (quote === "'" && result[index + 1] === "'") index += 1;
          else quote = "";
        } else if (character === "\\" && index + 1 < result.length) index += 1;
        continue;
      }
      if (character === "'" || character === '"') quote = character;
      else if (character === "(") depth += 1;
      else if (character === ")") {
        depth -= 1;
        if (depth === 0 && index !== result.length - 1) {
          wrapsEntireValue = false;
          break;
        }
      }
    }
    if (!wrapsEntireValue) break;
    result = result.slice(1, -1).trim();
  }
  return result;
}

function splitTopLevelAnd(value: string): string[] {
  const input = stripOuterParentheses(value);
  const parts: string[] = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let index = 0; index < input.length; index += 1) {
    const character = input[index]!;
    if (quote) {
      if (character === quote) {
        if (quote === "'" && input[index + 1] === "'") index += 1;
        else quote = "";
      } else if (character === "\\" && index + 1 < input.length) index += 1;
      continue;
    }
    if (character === "'" || character === '"') quote = character;
    else if (character === "(") depth += 1;
    else if (character === ")") depth -= 1;
    else if (
      depth === 0 &&
      input.slice(index, index + 3).toLowerCase() === "and" &&
      (index === 0 || !/[\w$]/.test(input[index - 1]!)) &&
      (index + 3 === input.length || !/[\w$]/.test(input[index + 3]!))
    ) {
      parts.push(input.slice(start, index).trim());
      start = index + 3;
      index += 2;
    }
  }
  parts.push(input.slice(start).trim());
  return parts.filter(Boolean);
}

function splitOffsetFilters(filters: string[]): { input: string[]; outputTime: string[] } {
  const input: string[] = [];
  const outputTime: string[] = [];
  const metricTimeMacro = /\{\{\s*(?:Dimension|TimeDimension)\s*\(\s*(['"])metric_time\1/i;
  for (const filter of filters) {
    for (const clause of splitTopLevelAnd(filter)) {
      if (!metricTimeMacro.test(clause)) {
        input.push(clause);
        continue;
      }
      const otherReferences = semanticReferencesInFilters([clause]).filter((reference) => splitDimensionReference(reference).name !== "metric_time");
      if (otherReferences.length > 0) {
        outputTime.push(clause);
        continue;
      }
      outputTime.push(clause);
    }
  }
  return { input, outputTime };
}

function splitCumulativeTimeFilters(filters: string[]): { input: string[]; outputTime: string[] } {
  const input: string[] = [];
  const outputTime: string[] = [];
  for (const filter of filters) {
    for (const clause of splitTopLevelAnd(filter)) {
      const references = semanticReferencesInFilters([clause]);
      const metricTimeReferences = references.filter((reference) => splitDimensionReference(reference).name.toLowerCase() === "metric_time");
      if (metricTimeReferences.length > 0 && metricTimeReferences.length === references.length) outputTime.push(clause);
      else input.push(clause);
    }
  }
  return { input, outputTime };
}

interface OffsetTimeSpine {
  node: DbtNode;
  columnName: string;
  grain: string;
  rank: number;
}

function planOffsetSimpleMetricQuery(
  request: MetricFlowQueryRequest,
  expression: Extract<MetricExpression, { kind: "simple" }>,
  selectedMetricName: string,
  offsets: MetricTimeOffset[],
  selectedDimensions: string[],
  discovered: DiscoveredProject,
  adapter: DbtAdapter,
): MetricFlowQueryPlan {
  if (offsets.length === 0)
    throw new DbtError(`Offset planning for metric ${expression.metric.name} requires at least one time offset`, {
      code: "INVALID_METRIC_PLAN",
      filePath: expression.metric.originalFilePath,
    });
  const simpleMetrics = [expression.resolved];
  const timeDimensionNames = new Set(simpleMetrics.map((entry) => entry.aggTimeDimension).filter((name): name is string => name !== undefined));
  if (timeDimensionNames.size !== 1 || simpleMetrics.some((entry) => !entry.aggTimeDimension)) {
    throw new DbtError(`Offset metric input ${expression.metric.name} requires one consistent aggregation-time dimension`, {
      code: "METRICFLOW_TIME_DIMENSION_REQUIRED",
      filePath: expression.metric.originalFilePath,
    });
  }
  const timeDimensionName = [...timeDimensionNames][0]!;
  const metricTimeDimensions = selectedDimensions.filter((value) => splitDimensionReference(value).name === "metric_time");
  if (metricTimeDimensions.length === 0) {
    throw new DbtError(`Derived metric ${expression.metric.name} with a time offset requires metric_time in the group-by`, {
      code: "OFFSET_METRIC_TIME_REQUIRED",
      filePath: expression.metric.originalFilePath,
    });
  }

  const splitFilters = splitOffsetFilters(request.where);
  const metricFilters = collectMetricFilters(expression);
  const requiredDimensions = [
    ...selectedDimensions.filter((value) => splitDimensionReference(value).name !== "metric_time"),
    timeDimensionName,
    ...(expression.resolved.nonAdditiveDimension
      ? [expression.resolved.nonAdditiveDimension.name, ...expression.resolved.nonAdditiveDimension.windowGroupings.map((name) => `@entity:${name}`)]
      : []),
    ...semanticReferencesInFilters([...splitFilters.input, ...splitFilters.outputTime, ...metricFilters]),
  ];
  const source = sourceFor(simpleMetrics, discovered, adapter, requiredDimensions);
  const inputTimeDimension = simpleMetrics[0]!.semanticModel.dimensions.find((dimension) => text(dimension.name) === timeDimensionName);
  const inputTimeColumnName = text(inputTimeDimension?.expr) ?? timeDimensionName;
  const inputRelation = source.relations.get(simpleMetrics[0]!.semanticModel.modelUniqueId);
  const inputTimeColumn =
    inputRelation?.node.columns.find((column) => column.name === inputTimeColumnName) ??
    inputRelation?.node.inferredColumns?.find((column) => column.name === inputTimeColumnName);
  const inputGrainValue = text(inputTimeDimension?.time_granularity) ?? text(mapping(inputTimeColumn).granularity);
  const inputGrainRank = inputGrainValue ? timeGrainRank(inputGrainValue) : undefined;
  if (inputGrainValue && inputGrainRank === undefined) {
    throw new DbtError(`Aggregation-time dimension ${timeDimensionName} declares unsupported grain ${JSON.stringify(inputGrainValue)}`, {
      code: "INVALID_TIME_GRAIN",
      filePath: expression.metric.originalFilePath,
    });
  }

  const requestedGrainRanks = selectedDimensions
    .flatMap((value) => {
      const reference = splitDimensionReference(value);
      return reference.name === "metric_time" ? [timeGrainRank(reference.grain ?? "day")] : [];
    })
    .filter((rank): rank is number => rank !== undefined);
  const offsetGrainRanks = offsets.map((offset) => {
    const grain = offset.kind === "window" ? offset.unit : offset.grain;
    const rank = timeGrainRank(grain);
    if (rank === undefined) throw new DbtError(`Offset grain ${JSON.stringify(grain)} is not supported`, { code: "INVALID_TIME_GRAIN" });
    return rank;
  });
  const outputFilterGrainRanks = splitFilters.outputTime.flatMap((filter) =>
    semanticReferencesInFilters([filter])
      .flatMap((value) => {
        const reference = splitDimensionReference(value);
        return reference.name.toLowerCase() === "metric_time" ? [timeGrainRank(reference.grain ?? "day")] : [];
      })
      .filter((rank): rank is number => rank !== undefined),
  );
  const requiredDataGrainRank = Math.min(...requestedGrainRanks, ...offsetGrainRanks);
  const requiredSpineGrainRank = Math.min(requiredDataGrainRank, ...outputFilterGrainRanks);
  if (inputGrainRank !== undefined && inputGrainRank > requiredDataGrainRank) {
    throw new DbtError(
      `Offset metric input ${expression.metric.name} is defined at ${inputGrainValue} grain, which is too coarse for the requested time grain and offset`,
      { code: "TIME_SPINE_GRAIN_UNAVAILABLE", filePath: expression.metric.originalFilePath },
    );
  }

  const timeSpines = discovered.nodes.flatMap((node): OffsetTimeSpine[] => {
    if (node.resourceType !== "model" || !node.timeSpine) return [];
    const columnName = node.timeSpine.standardGranularityColumn;
    const column = node.columns.find((entry) => entry.name === columnName);
    const grain = column?.granularity;
    const rank = grain ? timeGrainRank(grain) : undefined;
    return rank === undefined ? [] : [{ node, columnName, grain: grain!, rank }];
  });
  const compatibleSpines = timeSpines.filter((spine) => spine.rank <= requiredSpineGrainRank);
  if (compatibleSpines.length === 0) {
    throw new DbtError(`Offset metric ${expression.metric.name} requires a time spine at ${TIME_GRAIN_ORDER[requiredSpineGrainRank]} grain or finer`, {
      code: "TIME_SPINE_REQUIRED",
      filePath: expression.metric.originalFilePath,
    });
  }
  const timeSpine = compatibleSpines.sort((left, right) => right.rank - left.rank)[0]!;
  const timeSpineRelation = adapter.renderRelation({ database: timeSpine.node.database, schema: timeSpine.node.schema, identifier: timeSpine.node.alias });
  const spineAlias = adapter.quote("mf_offset_time_spine");
  const spineTime = `${spineAlias}.${adapter.quote(timeSpine.columnName)}`;
  const spineColumnType = timeSpine.node.columns.find((column) => column.name === timeSpine.columnName)?.dataType;
  const inputTimeDimensionResolved = dimensionFor(timeDimensionName, source, adapter);
  const inputTimeType = inputTimeColumn?.dataType;
  const sourceTime = timeExpression(inputTimeDimensionResolved.expression, timeSpine.grain, adapter.type, inputTimeType);
  const offsetInputTime = offsets.reduce(
    (time, offset) =>
      offset.kind === "window"
        ? windowStartExpression(time, offset, adapter.type, spineColumnType)
        : timeExpression(time, offset.grain, adapter.type, spineColumnType),
    spineTime,
  );

  const dimensions = selectedDimensions.map((name) => {
    const reference = splitDimensionReference(name);
    if (reference.name !== "metric_time") return dimensionFor(name, source, adapter);
    const grain = reference.grain ?? "day";
    const grainRank = timeGrainRank(grain);
    if (grainRank === undefined || grainRank < timeSpine.rank) {
      throw new DbtError(`Time grain ${JSON.stringify(grain)} is finer than the selected time spine`, { code: "TIME_SPINE_GRAIN_UNAVAILABLE" });
    }
    return {
      expression: timeExpression(spineTime, grain, adapter.type, spineColumnType),
      semanticModel: simpleMetrics[0]!.semanticModel,
      outputName: name,
    };
  });

  const resolveOutputTimeFilter = (filter: string, metricTimeExpression: string): string => {
    const macro = /\{\{\s*(Dimension|TimeDimension|Entity)\s*\(\s*(['"])([^'"]+)\2(?:\s*,\s*(['"])([^'"]+)\4)?\s*\)\s*\}\}/g;
    const withDimensions = filter.replace(
      macro,
      (_match, kind: string, _quote: string, name: string, _grainQuote: string | undefined, grain: string | undefined) => {
        if (name.toLowerCase() === "metric_time" && kind !== "Entity") {
          return timeExpression(metricTimeExpression, kind === "TimeDimension" && grain ? grain.toLowerCase() : "day", adapter.type, spineColumnType);
        }
        if (kind === "Entity") return entityFor(name, source, adapter).expression;
        return dimensionFor(kind === "TimeDimension" && grain ? `${name}__${grain}` : name, source, adapter).expression;
      },
    );
    const resolved = resolveMetricFilterReferences(withDimensions, source, adapter);
    if (resolved.includes("{{") || resolved.includes("}}"))
      throw new DbtError(`MetricFlow filter contains an unsupported expression: ${filter}`, { code: "INVALID_METRICFLOW_FILTER" });
    return resolved.trim();
  };
  const outputTimeFilters = splitFilters.outputTime.map((filter) => resolveOutputTimeFilter(filter, spineTime));

  const inputFilters = [...splitFilters.input, ...expression.filters].map((filter) => resolveFilterExpression(filter, source, adapter)).filter(Boolean);
  const outputFilters = [...outputTimeFilters];
  if (request.startTime !== undefined) outputFilters.push(`${spineTime} >= ${quoteString(request.startTime)}`);
  if (request.endTime !== undefined) outputFilters.push(`${spineTime} <= ${quoteString(request.endTime)}`);

  let semiAdditiveJoin = "";
  const nonAdditive = expression.resolved.nonAdditiveDimension;
  if (nonAdditive) {
    const nonAdditiveTime = dimensionFor(nonAdditive.name, source, adapter).expression;
    const selectedWindowDimension = selectedDimensions.find((value) => {
      const reference = splitDimensionReference(value);
      return reference.name === nonAdditive.name || (reference.name === "metric_time" && nonAdditive.name === timeDimensionName);
    });
    const latestSpineAlias = adapter.quote("mf_offset_latest_time_spine");
    const latestSpineTime = `${latestSpineAlias}.${adapter.quote(timeSpine.columnName)}`;
    const latestOffsetInputTime = offsets.reduce(
      (time, offset) =>
        offset.kind === "window"
          ? windowStartExpression(time, offset, adapter.type, spineColumnType)
          : timeExpression(time, offset.grain, adapter.type, spineColumnType),
      latestSpineTime,
    );
    const groupingExpressions: Array<{ main: string; latest: string }> = nonAdditive.windowGroupings.map((name) => {
      const entityExpression = entityFor(`@entity:${name}`, source, adapter).expression;
      return { main: entityExpression, latest: entityExpression };
    });
    if (selectedWindowDimension) {
      const reference = splitDimensionReference(selectedWindowDimension);
      const mainDimension = dimensions.find((dimension) => dimension.outputName === selectedWindowDimension);
      const latestExpression =
        reference.name === "metric_time"
          ? timeExpression(latestSpineTime, reference.grain ?? "day", adapter.type, spineColumnType)
          : dimensionFor(selectedWindowDimension, source, adapter).expression;
      if (!mainDimension)
        throw new DbtError(`Non-additive query window ${JSON.stringify(selectedWindowDimension)} is not selected`, { code: "INVALID_METRIC_PLAN" });
      groupingExpressions.push({ main: mainDimension.expression, latest: latestExpression });
    }
    const latestAlias = adapter.quote("mf_offset_non_additive_latest");
    const latestTimeName = "__mf_latest_time";
    const latestKeyNames = groupingExpressions.map((_entry, index) => `__mf_window_key_${index}`);
    const latestSelect = [
      ...groupingExpressions.map((entry, index) => `${entry.latest} AS ${adapter.quote(latestKeyNames[index]!)}`),
      `${nonAdditive.windowChoice.toUpperCase()}(${nonAdditiveTime}) AS ${adapter.quote(latestTimeName)}`,
    ];
    let latestSql = `SELECT\n  ${latestSelect.join(",\n  ")}\nFROM ${timeSpineRelation} AS ${latestSpineAlias}\nINNER JOIN ${source.relation} AS ${adapter.quote(source.alias)} ON ${sourceTime} = ${latestOffsetInputTime}${source.joins}`;
    const latestFilters = [...inputFilters, ...splitFilters.outputTime.map((filter) => resolveOutputTimeFilter(filter, latestSpineTime))];
    if (request.startTime !== undefined) latestFilters.push(`${latestSpineTime} >= ${quoteString(request.startTime)}`);
    if (request.endTime !== undefined) latestFilters.push(`${latestSpineTime} <= ${quoteString(request.endTime)}`);
    if (latestFilters.length > 0) latestSql += `\nWHERE ${latestFilters.map((filter) => `(${filter})`).join(" AND ")}`;
    if (groupingExpressions.length > 0) latestSql += `\nGROUP BY ${groupingExpressions.map((_entry, index) => String(index + 1)).join(", ")}`;
    const predicates = [`${nonAdditiveTime} = ${latestAlias}.${adapter.quote(latestTimeName)}`];
    for (let index = 0; index < groupingExpressions.length; index += 1) {
      const left = groupingExpressions[index]!.main;
      const right = `${latestAlias}.${adapter.quote(latestKeyNames[index]!)}`;
      predicates.push(`(${left} = ${right} OR (${left} IS NULL AND ${right} IS NULL))`);
    }
    semiAdditiveJoin = `\nINNER JOIN (\n${latestSql
      .split("\n")
      .map((line) => `  ${line}`)
      .join("\n")}\n) AS ${latestAlias} ON ${predicates.join(" AND ")}`;
  }

  const select = dimensions.map((dimension) => `${dimension.expression} AS ${adapter.quote(dimension.outputName)}`);
  select.push(`${renderMetricExpression(expression, source, adapter)} AS ${adapter.quote(selectedMetricName)}`);
  let sql = `SELECT\n  ${select.join(",\n  ")}\nFROM ${timeSpineRelation} AS ${spineAlias}\nINNER JOIN ${source.relation} AS ${adapter.quote(source.alias)} ON ${sourceTime} = ${offsetInputTime}${source.joins}${semiAdditiveJoin}`;
  const filters = [...inputFilters, ...outputFilters];
  if (filters.length > 0) sql += `\nWHERE ${filters.map((filter) => `(${filter})`).join(" AND ")}`;
  if (dimensions.length > 0) sql += `\nGROUP BY ${dimensions.map((_dimension, index) => String(index + 1)).join(", ")}`;

  const orderBy = resolveOrderBy(request.orderBy, selectedDimensions, [selectedMetricName], adapter);
  if (orderBy.length > 0) sql += `\nORDER BY ${orderBy.join(", ")}`;
  if (request.limit !== undefined) {
    if (!Number.isSafeInteger(request.limit) || request.limit < 0) throw new DbtError("--limit must be a non-negative integer", { code: "CLI_USAGE" });
    sql += `\nLIMIT ${request.limit}`;
  }
  return {
    sql,
    metrics: [selectedMetricName],
    groupBy: selectedDimensions,
    sourceRelation: `${source.relation}, ${timeSpineRelation}`,
    dataflow: simpleMetrics.map((entry) => ({
      metric: entry.metric.name,
      semanticModel: entry.semanticModel.name,
      model: entry.semanticModel.modelUniqueId,
      measure: entry.measureName,
    })),
  };
}

function requestWithoutMetricFlowOrdering(request: MetricFlowQueryRequest): MetricFlowQueryRequest {
  const { limit: _limit, ...requestWithoutLimit } = request;
  return { ...requestWithoutLimit, orderBy: [] };
}

function planOffsetCumulativeMetricQuery(
  request: MetricFlowQueryRequest,
  expression: Extract<MetricExpression, { kind: "cumulative" }>,
  selectedMetricName: string,
  offsets: MetricTimeOffset[],
  selectedDimensions: string[],
  discovered: DiscoveredProject,
  adapter: DbtAdapter,
): MetricFlowQueryPlan {
  if (offsets.length === 0)
    throw new DbtError(`Cumulative metric ${expression.metric.name} reached offset planning without a time offset`, {
      code: "INVALID_METRIC_PLAN",
      filePath: expression.metric.originalFilePath,
    });
  const metricTimeDimensions = selectedDimensions.filter((value) => splitDimensionReference(value).name.toLowerCase() === "metric_time");
  if (metricTimeDimensions.length === 0) {
    throw new DbtError(`Derived metric ${expression.metric.name} with a time offset requires metric_time in the group-by`, {
      code: "OFFSET_METRIC_TIME_REQUIRED",
      filePath: expression.metric.originalFilePath,
    });
  }

  const requestedGrainRanks = metricTimeDimensions.map((value) => {
    const reference = splitDimensionReference(value);
    const rank = timeGrainRank(reference.grain ?? "day");
    if (rank === undefined)
      throw new DbtError(`Offset metric ${expression.metric.name} uses unsupported time grain ${JSON.stringify(reference.grain)}`, {
        code: "INVALID_TIME_GRAIN",
        filePath: expression.metric.originalFilePath,
      });
    return rank;
  });
  const offsetGrainRanks = offsets.map((offset) => {
    const grain = offset.kind === "window" ? offset.unit : offset.grain;
    const rank = timeGrainRank(grain);
    if (rank === undefined)
      throw new DbtError(`Offset grain ${JSON.stringify(grain)} is not supported`, {
        code: "INVALID_TIME_GRAIN",
        filePath: expression.metric.originalFilePath,
      });
    return rank;
  });
  const baseGrainRank = Math.min(...requestedGrainRanks, ...offsetGrainRanks);
  const baseGrain = TIME_GRAIN_ORDER[baseGrainRank]!;
  const childGroupBy = [
    ...new Set(
      selectedDimensions.map((value) => {
        const reference = splitDimensionReference(value);
        return reference.name.toLowerCase() === "metric_time" ? `metric_time__${baseGrain}` : value;
      }),
    ),
  ];
  const splitFilters = splitCumulativeTimeFilters(request.where);
  const { startTime: _startTime, endTime: _endTime, ...unboundedRequest } = requestWithoutMetricFlowOrdering(request);
  const childRequest: MetricFlowQueryRequest = {
    ...unboundedRequest,
    groupBy: childGroupBy,
    where: splitFilters.input,
  };
  const childPlan = planCumulativeMetricFlowQuery(childRequest, expression, selectedMetricName, childGroupBy, discovered, adapter);
  const sourceMetric = childPlan.metrics[0];
  if (!sourceMetric)
    throw new DbtError(`Cumulative metric ${expression.metric.name} did not produce a metric column`, {
      code: "METRIC_PLAN_INVALID",
      filePath: expression.metric.originalFilePath,
    });

  const outputFilterGrainRanks = splitFilters.outputTime.flatMap((filter) =>
    semanticReferencesInFilters([filter])
      .flatMap((value) => {
        const reference = splitDimensionReference(value);
        return reference.name.toLowerCase() === "metric_time" ? [timeGrainRank(reference.grain ?? "day")] : [];
      })
      .filter((rank): rank is number => rank !== undefined),
  );
  const requiredSpineGrainRank = Math.min(baseGrainRank, ...outputFilterGrainRanks);
  const timeSpines = discovered.nodes.flatMap((node): OffsetTimeSpine[] => {
    if (node.resourceType !== "model" || !node.timeSpine) return [];
    const columnName = node.timeSpine.standardGranularityColumn;
    const column = node.columns.find((entry) => entry.name === columnName);
    const grain = column?.granularity;
    const rank = grain ? timeGrainRank(grain) : undefined;
    return rank === undefined ? [] : [{ node, columnName, grain: grain!, rank }];
  });
  const compatibleSpines = timeSpines.filter((spine) => spine.rank <= requiredSpineGrainRank);
  if (compatibleSpines.length === 0) {
    throw new DbtError(
      `Offset cumulative metric ${expression.metric.name} requires a time spine at ${TIME_GRAIN_ORDER[requiredSpineGrainRank]} grain or finer`,
      { code: "TIME_SPINE_REQUIRED", filePath: expression.metric.originalFilePath },
    );
  }
  const timeSpine = compatibleSpines.sort((left, right) => right.rank - left.rank)[0]!;
  const timeSpineRelation = adapter.renderRelation({ database: timeSpine.node.database, schema: timeSpine.node.schema, identifier: timeSpine.node.alias });
  const timeSpineSourceAlias = adapter.quote("mf_offset_cumulative_spine_source");
  const rawSpineTime = `${timeSpineSourceAlias}.${adapter.quote(timeSpine.columnName)}`;
  const spineColumnType = timeSpine.node.columns.find((column) => column.name === timeSpine.columnName)?.dataType;
  const offsetTimeName = "__mf_offset_output_time";
  const outputBaseTime = timeExpression(rawSpineTime, baseGrain, adapter.type, spineColumnType);
  const outputTimeFilters = splitFilters.outputTime.map((filter) => {
    const macro = /\{\{\s*(Dimension|TimeDimension)\s*\(\s*(['"])([^'"]+)\2(?:\s*,\s*(['"])([^'"]+)\4)?\s*\)\s*\}\}/g;
    const resolved = filter.replace(macro, (_match, kind: string, _quote: string, name: string, _grainQuote: string | undefined, grain: string | undefined) => {
      const reference = splitDimensionReference(kind === "TimeDimension" && grain ? `${name}__${grain.toLowerCase()}` : name);
      if (reference.name.toLowerCase() !== "metric_time") return _match;
      return timeExpression(rawSpineTime, reference.grain ?? "day", adapter.type, spineColumnType);
    });
    if (resolved.includes("{{") || resolved.includes("}}"))
      throw new DbtError(`MetricFlow filter contains an unsupported expression: ${filter}`, { code: "INVALID_METRICFLOW_FILTER" });
    return resolved.trim();
  });
  if (request.startTime !== undefined) outputTimeFilters.push(`${rawSpineTime} >= ${quoteString(request.startTime)}`);
  if (request.endTime !== undefined) outputTimeFilters.push(`${rawSpineTime} <= ${quoteString(request.endTime)}`);
  let outputSpineSql = `SELECT DISTINCT ${outputBaseTime} AS ${adapter.quote(offsetTimeName)}\nFROM ${timeSpineRelation} AS ${timeSpineSourceAlias}`;
  if (outputTimeFilters.length > 0) outputSpineSql += `\nWHERE ${outputTimeFilters.map((filter) => `(${filter})`).join(" AND ")}`;

  const timeSpineAlias = adapter.quote("mf_offset_cumulative_spine");
  const offsetOutputTime = `${timeSpineAlias}.${adapter.quote(offsetTimeName)}`;
  const offsetInputTime = offsets.reduce(
    (time, offset) =>
      offset.kind === "window"
        ? windowStartExpression(time, offset, adapter.type, spineColumnType)
        : timeExpression(time, offset.grain, adapter.type, spineColumnType),
    offsetOutputTime,
  );
  const sourceAlias = adapter.quote("mf_offset_cumulative_values");
  const sourceTimeName = `metric_time__${baseGrain}`;
  const sourceTime = `${sourceAlias}.${adapter.quote(sourceTimeName)}`;
  const sourceMetricExpression = `${sourceAlias}.${adapter.quote(sourceMetric)}`;
  const dimensions = selectedDimensions.map((name) => {
    const reference = splitDimensionReference(name);
    if (reference.name.toLowerCase() === "metric_time") {
      return {
        name,
        expression: timeExpression(offsetOutputTime, reference.grain ?? "day", adapter.type, spineColumnType),
      };
    }
    return { name, expression: `${sourceAlias}.${adapter.quote(name)}` };
  });
  const select = dimensions.map((dimension) => `${dimension.expression} AS ${adapter.quote(dimension.name)}`);
  const timeAggregationRequired = requestedGrainRanks.some((rank) => rank > baseGrainRank);
  if (timeAggregationRequired) {
    const partition = dimensions.length > 0 ? `PARTITION BY ${dimensions.map((dimension) => dimension.expression).join(", ")} ` : "";
    let aggregate: string;
    if (expression.periodAggregation === "sum") aggregate = `SUM(${sourceMetricExpression})`;
    else if (expression.periodAggregation === "average") aggregate = `AVG(${sourceMetricExpression})`;
    else {
      const functionName = expression.periodAggregation === "first" ? "FIRST_VALUE" : "LAST_VALUE";
      aggregate = `${functionName}(${sourceMetricExpression}) OVER (${partition}ORDER BY ${offsetOutputTime} ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)`;
    }
    select.push(`${aggregate} AS ${adapter.quote(selectedMetricName)}`);
  } else {
    select.push(`${sourceMetricExpression} AS ${adapter.quote(selectedMetricName)}`);
  }
  const ctes = [
    `${adapter.quote("mf_offset_cumulative_source")} AS (\n${childPlan.sql
      .split("\n")
      .map((line) => `  ${line}`)
      .join("\n")}\n)`,
    `${adapter.quote("mf_offset_cumulative_time_spine")} AS (\n${outputSpineSql
      .split("\n")
      .map((line) => `  ${line}`)
      .join("\n")}\n)`,
  ];
  let sql = `WITH\n${ctes.join(",\n")}\nSELECT${timeAggregationRequired && !["sum", "average"].includes(expression.periodAggregation) ? " DISTINCT" : ""}\n  ${select.join(",\n  ")}\nFROM ${adapter.quote("mf_offset_cumulative_time_spine")} AS ${timeSpineAlias}\nINNER JOIN ${adapter.quote("mf_offset_cumulative_source")} AS ${sourceAlias} ON ${sourceTime} = ${offsetInputTime}`;
  if (timeAggregationRequired && ["sum", "average"].includes(expression.periodAggregation)) {
    sql += `\nGROUP BY ${dimensions.map((_dimension, index) => String(index + 1)).join(", ")}`;
  }
  const orderBy = resolveOrderBy(request.orderBy, selectedDimensions, [selectedMetricName], adapter);
  if (orderBy.length > 0) sql += `\nORDER BY ${orderBy.join(", ")}`;
  if (request.limit !== undefined) {
    if (!Number.isSafeInteger(request.limit) || request.limit < 0) throw new DbtError("--limit must be a non-negative integer", { code: "CLI_USAGE" });
    sql += `\nLIMIT ${request.limit}`;
  }
  return {
    sql,
    metrics: [selectedMetricName],
    groupBy: selectedDimensions,
    sourceRelation: [...new Set([childPlan.sourceRelation, timeSpineRelation])].join(", "),
    dataflow: childPlan.dataflow,
  };
}

function planMetricExpressionWithOffsets(
  request: MetricFlowQueryRequest,
  expression: MetricExpression,
  selectedMetricName: string,
  offsets: MetricTimeOffset[],
  selectedDimensions: string[],
  discovered: DiscoveredProject,
  adapter: DbtAdapter,
): MetricFlowQueryPlan {
  const childRequest = requestWithoutMetricFlowOrdering(request);
  if (expression.kind === "simple") {
    if (offsets.length === 0)
      throw new DbtError(`Metric ${expression.metric.name} reached offset planning without a time offset`, { code: "INVALID_METRIC_PLAN" });
    return planOffsetSimpleMetricQuery(childRequest, expression, selectedMetricName, offsets, selectedDimensions, discovered, adapter);
  }
  if (expression.kind === "cumulative") {
    if (offsets.length > 0)
      return planOffsetCumulativeMetricQuery(childRequest, expression, selectedMetricName, offsets, selectedDimensions, discovered, adapter);
    if (containsMetricOffset(expression))
      throw new DbtError(`Cumulative metric ${expression.metric.name} contains an unsupported nested offset`, {
        code: "UNSUPPORTED_OFFSET_CUMULATIVE_METRIC",
        filePath: expression.metric.originalFilePath,
      });
    return planMetricFlowQuery({ ...childRequest, metrics: [`${expression.metric.packageName}.${expression.metric.name}`] }, discovered, adapter);
  }
  if (expression.kind === "conversion") {
    if (offsets.length > 0 || containsMetricOffset(expression)) {
      throw new DbtError(`Conversion metric ${expression.metric.name} cannot be shifted as part of an offset metric`, {
        code: "UNSUPPORTED_CONVERSION_OFFSET",
        filePath: expression.metric.originalFilePath,
      });
    }
    return planMetricExpressionWithConversions(childRequest, expression, selectedMetricName, selectedDimensions, discovered, adapter);
  }

  if (expression.kind === "ratio") {
    const plans = [expression.numerator, expression.denominator].map((input, index) =>
      offsets.length > 0 || containsMetricOffset(input)
        ? planMetricExpressionWithOffsets(childRequest, input, `__mf_ratio_${index}`, offsets, selectedDimensions, discovered, adapter)
        : planMetricFlowExpressions(childRequest, [input], [`__mf_ratio_${index}`], discovered, adapter),
    );
    return combineMetricFlowPlans(
      request,
      plans,
      selectedDimensions,
      selectedMetricName,
      (valueAt) => `(1.0 * (${valueAt(0)})) / NULLIF((${valueAt(1)}), 0)`,
      adapter,
    );
  }

  const plans = expression.inputs.map((input) => {
    const branchOffsets: MetricTimeOffset[] = [
      ...offsets,
      ...(input.offsetWindow ? [{ kind: "window" as const, ...input.offsetWindow }] : []),
      ...(input.offsetToGrain ? [{ kind: "grain" as const, grain: input.offsetToGrain }] : []),
    ];
    return branchOffsets.length > 0 || containsMetricOffset(input.expression)
      ? planMetricExpressionWithOffsets(childRequest, input.expression, input.alias, branchOffsets, selectedDimensions, discovered, adapter)
      : planMetricFlowExpressions(childRequest, [input.expression], [input.alias], discovered, adapter);
  });
  return combineMetricFlowPlans(
    request,
    plans,
    selectedDimensions,
    selectedMetricName,
    (valueAt) =>
      derivedMetricExpression(
        expression.expression,
        expression.inputs.map((input, index) => ({
          name: input.name,
          alias: input.alias,
          value: valueAt(index),
        })),
      ),
    adapter,
  );
}

function combineMetricFlowPlans(
  request: MetricFlowQueryRequest,
  plans: MetricFlowQueryPlan[],
  selectedDimensions: string[],
  selectedMetricName: string,
  renderExpression: (valueAt: (index: number) => string) => string,
  adapter: DbtAdapter,
): MetricFlowQueryPlan {
  if (plans.length === 0) throw new DbtError("A derived metric requires at least one input query", { code: "INVALID_METRIC_PLAN" });
  const aliases = plans.map((_plan, index) => `mf_offset_values_${index}`);
  const ctes = plans.map(
    (plan, index) =>
      `${adapter.quote(`mf_offset_metric_${index}`)} AS (\n${plan.sql
        .split("\n")
        .map((line) => `  ${line}`)
        .join("\n")}\n)`,
  );
  let from = `${adapter.quote("mf_offset_metric_0")} AS ${adapter.quote(aliases[0]!)}`;
  const joinedAliases = [aliases[0]!];
  for (let index = 1; index < plans.length; index += 1) {
    const rightAlias = aliases[index]!;
    const rightRelation = `${adapter.quote(`mf_offset_metric_${index}`)} AS ${adapter.quote(rightAlias)}`;
    if (selectedDimensions.length === 0) {
      from += `\nCROSS JOIN ${rightRelation}`;
    } else {
      const predicates = selectedDimensions.map((dimension) => {
        const leftValues = joinedAliases.map((alias) => `${adapter.quote(alias)}.${adapter.quote(dimension)}`);
        const left = leftValues.length === 1 ? leftValues[0]! : `COALESCE(${leftValues.join(", ")})`;
        const right = `${adapter.quote(rightAlias)}.${adapter.quote(dimension)}`;
        return `(${left} = ${right} OR (${left} IS NULL AND ${right} IS NULL))`;
      });
      from += `\nFULL OUTER JOIN ${rightRelation} ON ${predicates.join(" AND ")}`;
    }
    joinedAliases.push(rightAlias);
  }
  const select = selectedDimensions.map((dimension) => {
    const values = aliases.map((alias) => `${adapter.quote(alias)}.${adapter.quote(dimension)}`);
    return `${values.length === 1 ? values[0] : `COALESCE(${values.join(", ")})`} AS ${adapter.quote(dimension)}`;
  });
  const valueAt = (index: number): string => {
    const metric = plans[index]?.metrics[0];
    if (!metric) throw new DbtError("An input query did not return a metric column", { code: "METRIC_PLAN_INVALID" });
    return `${adapter.quote(aliases[index]!)}.${adapter.quote(metric)}`;
  };
  select.push(`${renderExpression(valueAt)} AS ${adapter.quote(selectedMetricName)}`);
  let sql = `WITH\n${ctes.join(",\n")}\nSELECT\n  ${select.join(",\n  ")}\nFROM ${from}`;
  const orderBy = resolveOrderBy(request.orderBy, selectedDimensions, [selectedMetricName], adapter);
  if (orderBy.length > 0) sql += `\nORDER BY ${orderBy.join(", ")}`;
  if (request.limit !== undefined) {
    if (!Number.isSafeInteger(request.limit) || request.limit < 0) throw new DbtError("--limit must be a non-negative integer", { code: "CLI_USAGE" });
    sql += `\nLIMIT ${request.limit}`;
  }
  return {
    sql,
    metrics: [selectedMetricName],
    groupBy: selectedDimensions,
    sourceRelation: [...new Set(plans.map((plan) => plan.sourceRelation))].join(", "),
    dataflow: plans.flatMap((plan) => plan.dataflow),
  };
}

function planConversionMetricFlowQuery(
  request: MetricFlowQueryRequest,
  expression: Extract<MetricExpression, { kind: "conversion" }>,
  selectedMetricName: string,
  selectedDimensions: string[],
  discovered: DiscoveredProject,
  adapter: DbtAdapter,
): MetricFlowQueryPlan {
  if (expression.baseMetric.kind !== "simple" || expression.conversionMetric.kind !== "simple") {
    throw new DbtError(`Conversion metric ${expression.metric.name} inputs must resolve to simple metrics`, {
      code: "UNSUPPORTED_CONVERSION_INPUT",
      filePath: expression.metric.originalFilePath,
    });
  }
  const baseInput = expression.baseMetric;
  const conversionInput = expression.conversionMetric;
  const baseTimeDimensionName = baseInput.resolved.aggTimeDimension;
  const conversionTimeDimensionName = conversionInput.resolved.aggTimeDimension;
  if (!baseTimeDimensionName || !conversionTimeDimensionName) {
    throw new DbtError(`Conversion metric ${expression.metric.name} requires aggregation-time dimensions on both input metrics`, {
      code: "METRICFLOW_TIME_DIMENSION_REQUIRED",
      filePath: expression.metric.originalFilePath,
    });
  }

  const baseFilters = [baseInput.resolved.measureFilter, baseInput.resolved.metricFilter, ...baseInput.filters].filter(
    (filter): filter is string => filter !== undefined,
  );
  const conversionFilters = [conversionInput.resolved.measureFilter, conversionInput.resolved.metricFilter, ...conversionInput.filters].filter(
    (filter): filter is string => filter !== undefined,
  );
  const baseProperties = expression.constantProperties.map((property) => property.baseProperty);
  const conversionProperties = expression.constantProperties.map((property) => property.conversionProperty);
  const baseRequiredDimensions = [
    ...selectedDimensions,
    baseTimeDimensionName,
    `@entity:${expression.entity}`,
    ...(baseInput.resolved.nonAdditiveDimension
      ? [baseInput.resolved.nonAdditiveDimension.name, ...baseInput.resolved.nonAdditiveDimension.windowGroupings.map((name) => `@entity:${name}`)]
      : []),
    ...baseProperties.flatMap((property) => [property, `@entity:${property}`]),
    ...semanticReferencesInFilters([...request.where, ...baseFilters]),
  ];
  const conversionRequiredDimensions = [
    conversionTimeDimensionName,
    `@entity:${expression.entity}`,
    ...(conversionInput.resolved.nonAdditiveDimension
      ? [conversionInput.resolved.nonAdditiveDimension.name, ...conversionInput.resolved.nonAdditiveDimension.windowGroupings.map((name) => `@entity:${name}`)]
      : []),
    ...conversionProperties.flatMap((property) => [property, `@entity:${property}`]),
    ...semanticReferencesInFilters([...request.where, ...conversionFilters]),
  ];
  const baseSource = sourceFor([baseInput.resolved], discovered, adapter, baseRequiredDimensions);
  const conversionSource = sourceFor([conversionInput.resolved], discovered, adapter, conversionRequiredDimensions);
  const outputDimensions = selectedDimensions.map((name) => dimensionFor(name, baseSource, adapter));
  const baseTime = dimensionFor(baseTimeDimensionName, baseSource, adapter).expression;
  const conversionTime = dimensionFor(conversionTimeDimensionName, conversionSource, adapter).expression;
  const baseEntity = entityFor(expression.entity, baseSource, adapter).expression;
  const conversionEntity = entityFor(expression.entity, conversionSource, adapter).expression;
  const basePropertyExpressions = baseProperties.map((property) => conversionPropertyFor(property, baseSource, adapter).expression);
  const conversionPropertyExpressions = conversionProperties.map((property) => conversionPropertyFor(property, conversionSource, adapter).expression);

  const baseRowValue =
    baseInput.resolved.expression === "*" ? "1" : qualifyExpression(baseInput.resolved.expression, baseSource, adapter, baseInput.resolved.semanticModel);
  const conversionRowValue =
    conversionInput.resolved.expression === "*"
      ? "1"
      : qualifyExpression(conversionInput.resolved.expression, conversionSource, adapter, conversionInput.resolved.semanticModel);
  const baseNonAdditive = baseInput.resolved.nonAdditiveDimension;
  const baseNonAdditiveTime = baseNonAdditive ? dimensionFor(baseNonAdditive.name, baseSource, adapter).expression : undefined;
  const baseWindowGroupingAliases = baseNonAdditive?.windowGroupings.map((_name, index) => `__mf_base_window_group_${index}`) ?? [];
  const baseWindowGroupingExpressions = baseNonAdditive?.windowGroupings.map((name) => entityFor(`@entity:${name}`, baseSource, adapter).expression) ?? [];
  const baseSelectedWindowDimension = baseNonAdditive
    ? selectedDimensions.find((value) => {
        const reference = splitDimensionReference(value);
        return reference.name === baseNonAdditive.name || (reference.name === "metric_time" && baseNonAdditive.name === baseTimeDimensionName);
      })
    : undefined;
  const baseSelectedWindowIndex = baseSelectedWindowDimension ? selectedDimensions.indexOf(baseSelectedWindowDimension) : -1;
  const dimensionAliases = outputDimensions.map((_dimension, index) => `__mf_dim_${index}`);
  const constantPropertyAliases = expression.constantProperties.map((_property, index) => `__mf_constant_${index}`);
  const baseEventSelect = [
    ...outputDimensions.map((dimension, index) => `${dimension.expression} AS ${adapter.quote(dimensionAliases[index]!)}`),
    `${baseTime} AS ${adapter.quote("__mf_base_time")}`,
    ...(baseNonAdditiveTime ? [`${baseNonAdditiveTime} AS ${adapter.quote("__mf_base_non_additive_time")}`] : []),
    ...baseWindowGroupingExpressions.map((grouping, index) => `${grouping} AS ${adapter.quote(baseWindowGroupingAliases[index]!)}`),
    `${baseEntity} AS ${adapter.quote("__mf_entity")}`,
    ...basePropertyExpressions.map((property, index) => `${property} AS ${adapter.quote(`${constantPropertyAliases[index]!}_base`)}`),
    `${baseRowValue} AS ${adapter.quote("__mf_base_value")}`,
  ];
  const baseEventFilters = [
    ...baseFilters.map((filter) => resolveFilterExpression(filter, baseSource, adapter)),
    ...request.where.map((filter) => resolveFilterExpression(filter, baseSource, adapter)),
  ].filter(Boolean);
  if (request.startTime !== undefined) baseEventFilters.push(`${baseTime} >= ${quoteString(request.startTime)}`);
  if (request.endTime !== undefined) baseEventFilters.push(`${baseTime} <= ${quoteString(request.endTime)}`);
  let baseEventsSql = `SELECT\n  ${baseEventSelect.join(",\n  ")}\nFROM ${baseSource.relation} AS ${adapter.quote(baseSource.alias)}${baseSource.joins}`;
  if (baseEventFilters.length > 0) baseEventsSql += `\nWHERE ${baseEventFilters.map((filter) => `(${filter})`).join(" AND ")}`;

  const baseOpportunityRowsName = baseNonAdditive ? "mf_base_opportunity_rows" : "mf_base_events";
  const baseSemiAdditiveCtes: string[] = [];
  if (baseNonAdditive) {
    const sourceAlias = adapter.quote("mf_base_opportunity_candidate");
    const latestAlias = adapter.quote("mf_base_opportunity_latest");
    const latestKeyNames = baseWindowGroupingAliases.map((_name, index) => `__mf_base_window_key_${index}`);
    const groupingColumns = [
      ...baseWindowGroupingAliases.map((name) => `${sourceAlias}.${adapter.quote(name)}`),
      ...(baseSelectedWindowIndex >= 0 ? [`${sourceAlias}.${adapter.quote(dimensionAliases[baseSelectedWindowIndex]!)}`] : []),
    ];
    const latestSelect = [
      ...groupingColumns.map((column, index) => `${column} AS ${adapter.quote(latestKeyNames[index] ?? `__mf_base_selected_window_${index}`)}`),
      `${baseNonAdditive.windowChoice.toUpperCase()}(${sourceAlias}.${adapter.quote("__mf_base_non_additive_time")}) AS ${adapter.quote("__mf_latest_time")}`,
    ];
    let latestSql = `SELECT\n  ${latestSelect.join(",\n  ")}\nFROM ${adapter.quote("mf_base_events")} AS ${sourceAlias}`;
    if (groupingColumns.length > 0) latestSql += `\nGROUP BY ${groupingColumns.map((_column, index) => String(index + 1)).join(", ")}`;
    const predicates = [`${sourceAlias}.${adapter.quote("__mf_base_non_additive_time")} = ${latestAlias}.${adapter.quote("__mf_latest_time")}`];
    for (let index = 0; index < groupingColumns.length; index += 1) {
      const left = groupingColumns[index]!;
      const right = `${latestAlias}.${adapter.quote(latestKeyNames[index] ?? `__mf_base_selected_window_${index}`)}`;
      predicates.push(`(${left} = ${right} OR (${left} IS NULL AND ${right} IS NULL))`);
    }
    const latestCte = `${adapter.quote("mf_base_opportunity_latest")} AS (\n${latestSql
      .split("\n")
      .map((line) => `  ${line}`)
      .join("\n")}\n)`;
    const filteredRowsSql = `SELECT ${sourceAlias}.*\nFROM ${adapter.quote("mf_base_events")} AS ${sourceAlias}\nINNER JOIN ${latestAlias} ON ${predicates.join(" AND ")}`;
    baseSemiAdditiveCtes.push(
      latestCte,
      `${adapter.quote(baseOpportunityRowsName)} AS (\n${filteredRowsSql
        .split("\n")
        .map((line) => `  ${line}`)
        .join("\n")}\n)`,
    );
  }

  const baseMetricAggregateRaw = aggregationExpression(
    baseInput.resolved.aggregation,
    `${adapter.quote("mf_base_events")}.${adapter.quote("__mf_base_value")}`,
    undefined,
    baseInput.resolved.metric,
    adapter.type,
    baseInput.resolved.percentile,
  );
  const baseMetricAggregate =
    baseInput.resolved.fillNullsWith === undefined
      ? baseMetricAggregateRaw
      : `COALESCE(${baseMetricAggregateRaw}, ${baseInput.resolved.fillNullsWith === null ? "NULL" : String(baseInput.resolved.fillNullsWith)})`;
  const baseAggregateSelect = [...dimensionAliases.map((alias) => `${adapter.quote(alias)}`), `${baseMetricAggregate} AS ${adapter.quote("__mf_base_metric")}`];
  let baseOpportunitiesSql = `SELECT\n  ${baseAggregateSelect.join(",\n  ")}\nFROM ${adapter.quote(baseOpportunityRowsName)}`;
  if (dimensionAliases.length > 0) {
    baseOpportunitiesSql += `\nGROUP BY ${dimensionAliases.map((_alias, index) => String(index + 1)).join(", ")}`;
  }

  const conversionRelationTimeDimension = conversionInput.resolved.semanticModel.dimensions.find(
    (dimension) => text(dimension.name) === conversionTimeDimensionName,
  );
  const conversionTimeExpressionName = text(conversionRelationTimeDimension?.expr) ?? conversionTimeDimensionName;
  const conversionTimeColumnName = /^[A-Za-z_][A-Za-z0-9_$]*$/.test(conversionTimeExpressionName) ? conversionTimeExpressionName : undefined;
  const conversionTimeRelation = conversionSource.relations.get(conversionInput.resolved.semanticModel.modelUniqueId);
  const conversionTimeType = conversionTimeColumnName
    ? (conversionTimeRelation?.node.columns.find((column) => column.name === conversionTimeColumnName)?.dataType ??
      conversionTimeRelation?.node.inferredColumns?.find((column) => column.name === conversionTimeColumnName)?.dataType)
    : undefined;
  const conversionNonAdditive = conversionInput.resolved.nonAdditiveDimension;
  const conversionNonAdditiveTime = conversionNonAdditive ? dimensionFor(conversionNonAdditive.name, conversionSource, adapter).expression : undefined;
  const conversionWindowGroupingAliases = conversionNonAdditive?.windowGroupings.map((_name, index) => `__mf_conversion_window_group_${index}`) ?? [];
  const conversionWindowGroupingExpressions =
    conversionNonAdditive?.windowGroupings.map((name) => entityFor(`@entity:${name}`, conversionSource, adapter).expression) ?? [];
  const conversionSelectedWindowDimension = conversionNonAdditive
    ? selectedDimensions.find((value) => {
        const reference = splitDimensionReference(value);
        return (
          reference.name === conversionNonAdditive.name || (reference.name === "metric_time" && conversionNonAdditive.name === conversionTimeDimensionName)
        );
      })
    : undefined;
  const conversionSelectedWindowIndex = conversionSelectedWindowDimension ? selectedDimensions.indexOf(conversionSelectedWindowDimension) : -1;
  const conversionEventSelect = [
    `${conversionTime} AS ${adapter.quote("__mf_conversion_time")}`,
    ...(conversionNonAdditiveTime ? [`${conversionNonAdditiveTime} AS ${adapter.quote("__mf_conversion_non_additive_time")}`] : []),
    ...conversionWindowGroupingExpressions.map((grouping, index) => `${grouping} AS ${adapter.quote(conversionWindowGroupingAliases[index]!)}`),
    `${conversionEntity} AS ${adapter.quote("__mf_entity")}`,
    ...conversionPropertyExpressions.map((property, index) => `${property} AS ${adapter.quote(`${constantPropertyAliases[index]!}_conversion`)}`),
    `${conversionRowValue} AS ${adapter.quote("__mf_conversion_value")}`,
    `ROW_NUMBER() OVER () AS ${adapter.quote("__mf_conversion_id")}`,
  ];
  const conversionEventFilters = [...conversionFilters, ...request.where]
    .map((filter) => resolveFilterExpression(filter, conversionSource, adapter))
    .filter(Boolean);
  let conversionEventsSql = `SELECT\n  ${conversionEventSelect.join(",\n  ")}\nFROM ${conversionSource.relation} AS ${adapter.quote(conversionSource.alias)}${conversionSource.joins}`;
  if (conversionEventFilters.length > 0) conversionEventsSql += `\nWHERE ${conversionEventFilters.map((filter) => `(${filter})`).join(" AND ")}`;

  const baseEventAlias = adapter.quote("mf_base_event");
  const conversionEventAlias = adapter.quote("mf_conversion_event");
  const conversionJoinConditions = [
    `${baseEventAlias}.${adapter.quote("__mf_entity")} = ${conversionEventAlias}.${adapter.quote("__mf_entity")}`,
    `${baseEventAlias}.${adapter.quote("__mf_base_time")} <= ${conversionEventAlias}.${adapter.quote("__mf_conversion_time")}`,
  ];
  if (expression.window) {
    const windowStart = windowStartExpression(
      `${conversionEventAlias}.${adapter.quote("__mf_conversion_time")}`,
      expression.window,
      adapter.type,
      conversionTimeType,
    );
    conversionJoinConditions.push(`${baseEventAlias}.${adapter.quote("__mf_base_time")} > ${windowStart}`);
  }
  for (let index = 0; index < constantPropertyAliases.length; index += 1) {
    const baseValue = `${baseEventAlias}.${adapter.quote(`${constantPropertyAliases[index]!}_base`)}`;
    const conversionValue = `${conversionEventAlias}.${adapter.quote(`${constantPropertyAliases[index]!}_conversion`)}`;
    conversionJoinConditions.push(`${baseValue} = ${conversionValue}`);
  }

  const matchedSelect = [
    ...dimensionAliases.map((alias) => `${baseEventAlias}.${adapter.quote(alias)} AS ${adapter.quote(alias)}`),
    ...(conversionNonAdditive
      ? [`${conversionEventAlias}.${adapter.quote("__mf_conversion_non_additive_time")} AS ${adapter.quote("__mf_conversion_non_additive_time")}`]
      : []),
    ...conversionWindowGroupingAliases.map((alias) => `${conversionEventAlias}.${adapter.quote(alias)} AS ${adapter.quote(alias)}`),
    `${conversionEventAlias}.${adapter.quote("__mf_conversion_value")} AS ${adapter.quote("__mf_conversion_value")}`,
    `ROW_NUMBER() OVER (PARTITION BY ${conversionEventAlias}.${adapter.quote("__mf_conversion_id")} ORDER BY ${baseEventAlias}.${adapter.quote("__mf_base_time")} DESC) AS ${adapter.quote("__mf_base_event_rank")}`,
  ];
  const attributedSelect = [
    ...dimensionAliases.map((alias) => adapter.quote(alias)),
    ...(conversionNonAdditive ? [adapter.quote("__mf_conversion_non_additive_time")] : []),
    ...conversionWindowGroupingAliases.map((alias) => adapter.quote(alias)),
    adapter.quote("__mf_conversion_value"),
  ];
  const conversionAggregate = aggregationExpression(
    conversionInput.resolved.aggregation,
    `${adapter.quote("mf_attributed_conversion")}.${adapter.quote("__mf_conversion_value")}`,
    undefined,
    conversionInput.resolved.metric,
    adapter.type,
    conversionInput.resolved.percentile,
  );
  const conversionAggregateSelect = [
    ...dimensionAliases.map((alias) => adapter.quote(alias)),
    `${conversionAggregate} AS ${adapter.quote("__mf_conversion_metric")}`,
  ];
  const conversionSemiAdditiveCtes: string[] = [];
  let conversionAggregateSource = "mf_attributed_conversions";
  if (conversionNonAdditive) {
    const candidateAlias = adapter.quote("mf_conversion_candidate");
    const latestAlias = adapter.quote("mf_conversion_latest");
    const selectedWindowAlias = conversionSelectedWindowIndex >= 0 ? dimensionAliases[conversionSelectedWindowIndex] : undefined;
    const groupingColumns = [
      ...conversionWindowGroupingAliases.map((alias) => `${candidateAlias}.${adapter.quote(alias)}`),
      ...(selectedWindowAlias ? [`${candidateAlias}.${adapter.quote(selectedWindowAlias)}`] : []),
    ];
    const latestKeyNames = groupingColumns.map((_column, index) => `__mf_conversion_window_key_${index}`);
    const latestSelect = [
      ...groupingColumns.map((column, index) => `${column} AS ${adapter.quote(latestKeyNames[index]!)}`),
      `${conversionNonAdditive.windowChoice.toUpperCase()}(${candidateAlias}.${adapter.quote("__mf_conversion_non_additive_time")}) AS ${adapter.quote("__mf_latest_time")}`,
    ];
    let latestSql = `SELECT\n  ${latestSelect.join(",\n  ")}\nFROM ${adapter.quote("mf_attributed_conversions")} AS ${candidateAlias}`;
    if (groupingColumns.length > 0) latestSql += `\nGROUP BY ${groupingColumns.map((_column, index) => String(index + 1)).join(", ")}`;
    const predicates = [`${candidateAlias}.${adapter.quote("__mf_conversion_non_additive_time")} = ${latestAlias}.${adapter.quote("__mf_latest_time")}`];
    for (let index = 0; index < groupingColumns.length; index += 1) {
      const left = groupingColumns[index]!;
      const right = `${latestAlias}.${adapter.quote(latestKeyNames[index]!)}`;
      predicates.push(`(${left} = ${right} OR (${left} IS NULL AND ${right} IS NULL))`);
    }
    const latestCte = `${adapter.quote("mf_conversion_latest")} AS (\n${latestSql
      .split("\n")
      .map((line) => `  ${line}`)
      .join("\n")}\n)`;
    const filteredSql = `SELECT ${candidateAlias}.*\nFROM ${adapter.quote("mf_attributed_conversions")} AS ${candidateAlias}\nINNER JOIN ${latestAlias} ON ${predicates.join(" AND ")}`;
    conversionAggregateSource = "mf_conversion_semi_additive";
    conversionSemiAdditiveCtes.push(
      latestCte,
      `${adapter.quote(conversionAggregateSource)} AS (\n${filteredSql
        .split("\n")
        .map((line) => `  ${line}`)
        .join("\n")}\n)`,
    );
  }
  const ctes = [
    `${adapter.quote("mf_base_events")} AS (\n${baseEventsSql
      .split("\n")
      .map((line) => `  ${line}`)
      .join("\n")}\n)`,
    ...baseSemiAdditiveCtes,
    `${adapter.quote("mf_base_opportunities")} AS (\n${baseOpportunitiesSql
      .split("\n")
      .map((line) => `  ${line}`)
      .join("\n")}\n)`,
    `${adapter.quote("mf_conversion_events")} AS (\n${conversionEventsSql
      .split("\n")
      .map((line) => `  ${line}`)
      .join("\n")}\n)`,
    `${adapter.quote("mf_conversion_matches")} AS (\n  SELECT\n    ${matchedSelect.join(",\n    ")}\n  FROM ${adapter.quote("mf_base_events")} AS ${baseEventAlias}\n  INNER JOIN ${adapter.quote("mf_conversion_events")} AS ${conversionEventAlias} ON ${conversionJoinConditions.join(" AND ")}\n)`,
    `${adapter.quote("mf_attributed_conversions")} AS (\n  SELECT\n    ${attributedSelect.join(",\n    ")}\n  FROM ${adapter.quote("mf_conversion_matches")}\n  WHERE ${adapter.quote("__mf_base_event_rank")} = 1\n)`,
    ...conversionSemiAdditiveCtes,
    `${adapter.quote("mf_conversion_aggregates")} AS (\n  SELECT\n    ${conversionAggregateSelect.join(",\n    ")}\n  FROM ${adapter.quote(conversionAggregateSource)} AS ${adapter.quote("mf_attributed_conversion")}${dimensionAliases.length > 0 ? `\n  GROUP BY ${dimensionAliases.map((_alias, index) => String(index + 1)).join(", ")}` : ""}\n)`,
  ];

  const baseAlias = adapter.quote("mf_base_opportunity");
  const conversionAlias = adapter.quote("mf_conversion_aggregate");
  const finalDimensions = dimensionAliases.map((alias, index) => `${baseAlias}.${adapter.quote(alias)} AS ${adapter.quote(selectedDimensions[index]!)}`);
  const joinConditions = dimensionAliases.map((alias) => {
    const left = `${baseAlias}.${adapter.quote(alias)}`;
    const right = `${conversionAlias}.${adapter.quote(alias)}`;
    return `(${left} = ${right} OR (${left} IS NULL AND ${right} IS NULL))`;
  });
  const conversionMetricValue = `${conversionAlias}.${adapter.quote("__mf_conversion_metric")}`;
  const inputFill = conversionInput.resolved.fillNullsWith;
  const filledConversionValue =
    inputFill === undefined ? conversionMetricValue : `COALESCE(${conversionMetricValue}, ${inputFill === null ? "NULL" : String(inputFill)})`;
  const baseMetricValue = `${baseAlias}.${adapter.quote("__mf_base_metric")}`;
  const metricFill = expression.metric.definition.fill_nulls_with ?? mapping(expression.metric.definition.type_params).fill_nulls_with;
  let metricValue = expression.calculation === "conversions" ? filledConversionValue : `(1.0 * (${filledConversionValue})) / NULLIF(${baseMetricValue}, 0)`;
  if (typeof metricFill === "number" || metricFill === null) {
    metricValue = `COALESCE(${metricValue}, ${metricFill === null ? "NULL" : String(metricFill)})`;
  }
  const finalSelect = [...finalDimensions, `${metricValue} AS ${adapter.quote(selectedMetricName)}`];
  const from =
    dimensionAliases.length === 0
      ? `${adapter.quote("mf_base_opportunities")} AS ${baseAlias}\nCROSS JOIN ${adapter.quote("mf_conversion_aggregates")} AS ${conversionAlias}`
      : `${adapter.quote("mf_base_opportunities")} AS ${baseAlias}\nLEFT JOIN ${adapter.quote("mf_conversion_aggregates")} AS ${conversionAlias} ON ${joinConditions.join(" AND ")}`;
  let sql = `WITH\n${ctes.join(",\n")}\nSELECT\n  ${finalSelect.join(",\n  ")}\nFROM ${from}`;
  const orderBy = resolveOrderBy(request.orderBy, selectedDimensions, [selectedMetricName], adapter);
  if (orderBy.length > 0) sql += `\nORDER BY ${orderBy.join(", ")}`;
  if (request.limit !== undefined) {
    if (!Number.isSafeInteger(request.limit) || request.limit < 0) throw new DbtError("--limit must be a non-negative integer", { code: "CLI_USAGE" });
    sql += `\nLIMIT ${request.limit}`;
  }

  return {
    sql,
    metrics: [selectedMetricName],
    groupBy: selectedDimensions,
    sourceRelation: [...new Set([...baseSource.relations.values(), ...conversionSource.relations.values()].map((relation) => relation.relation))].join(", "),
    dataflow: [baseInput.resolved, conversionInput.resolved].map((input) => ({
      metric: input.metric.name,
      semanticModel: input.semanticModel.name,
      model: input.semanticModel.modelUniqueId,
      measure: input.measureName,
    })),
  };
}

function planMetricExpressionWithConversions(
  request: MetricFlowQueryRequest,
  expression: MetricExpression,
  selectedMetricName: string,
  selectedDimensions: string[],
  discovered: DiscoveredProject,
  adapter: DbtAdapter,
): MetricFlowQueryPlan {
  const childRequest = requestWithoutMetricFlowOrdering(request);
  if (expression.kind === "conversion") {
    return planConversionMetricFlowQuery(request, expression, selectedMetricName, selectedDimensions, discovered, adapter);
  }
  if (expression.kind === "simple") {
    return planMetricFlowExpressions(childRequest, [expression], [selectedMetricName], discovered, adapter);
  }
  if (expression.kind === "cumulative") {
    throw new DbtError(`Conversion metrics cannot be nested inside cumulative metric ${expression.metric.name}`, {
      code: "UNSUPPORTED_CONVERSION_QUERY_SHAPE",
      filePath: expression.metric.originalFilePath,
    });
  }

  if (expression.kind === "ratio") {
    const plans = [expression.numerator, expression.denominator].map((input, index) =>
      containsConversion(input)
        ? planMetricExpressionWithConversions(childRequest, input, `__mf_ratio_${index}`, selectedDimensions, discovered, adapter)
        : planMetricFlowExpressions(childRequest, [input], [`__mf_ratio_${index}`], discovered, adapter),
    );
    return combineMetricFlowPlans(
      request,
      plans,
      selectedDimensions,
      selectedMetricName,
      (valueAt) => `(1.0 * (${valueAt(0)})) / NULLIF((${valueAt(1)}), 0)`,
      adapter,
    );
  }

  const plans = expression.inputs.map((input) => {
    if (containsConversion(input.expression)) {
      if (input.offsetWindow || input.offsetToGrain || containsMetricOffset(input.expression)) {
        throw new DbtError(`Conversion metric ${input.name} cannot use a time offset`, {
          code: "UNSUPPORTED_CONVERSION_OFFSET",
          filePath: expression.metric.originalFilePath,
        });
      }
      return planMetricExpressionWithConversions(childRequest, input.expression, input.alias, selectedDimensions, discovered, adapter);
    }
    return input.offsetWindow || input.offsetToGrain || containsMetricOffset(input.expression)
      ? planMetricExpressionWithOffsets(
          childRequest,
          input.expression,
          input.alias,
          [
            ...(input.offsetWindow ? [{ kind: "window" as const, ...input.offsetWindow }] : []),
            ...(input.offsetToGrain ? [{ kind: "grain" as const, grain: input.offsetToGrain }] : []),
          ],
          selectedDimensions,
          discovered,
          adapter,
        )
      : planMetricFlowExpressions(childRequest, [input.expression], [input.alias], discovered, adapter);
  });
  return combineMetricFlowPlans(
    request,
    plans,
    selectedDimensions,
    selectedMetricName,
    (valueAt) =>
      derivedMetricExpression(
        expression.expression,
        expression.inputs.map((input, index) => ({
          name: input.name,
          alias: input.alias,
          value: valueAt(index),
        })),
      ),
    adapter,
  );
}

function planCumulativeMetricFlowQuery(
  request: MetricFlowQueryRequest,
  expression: Extract<MetricExpression, { kind: "cumulative" }>,
  selectedMetricName: string,
  selectedDimensions: string[],
  discovered: DiscoveredProject,
  adapter: DbtAdapter,
): MetricFlowQueryPlan {
  if (expression.input.kind !== "simple") {
    throw new DbtError(`Cumulative metric ${expression.metric.name} currently requires a simple input metric`, {
      code: "UNSUPPORTED_CUMULATIVE_INPUT",
      filePath: expression.metric.originalFilePath,
    });
  }
  const input = expression.input;
  const inputMetric = input.resolved;
  const timeDimensionName = inputMetric.aggTimeDimension;
  if (!timeDimensionName)
    throw new DbtError(`Cumulative metric ${expression.metric.name} requires an aggregation-time dimension`, {
      code: "METRICFLOW_TIME_DIMENSION_REQUIRED",
      filePath: expression.metric.originalFilePath,
    });

  const splitFilters = splitCumulativeTimeFilters(request.where);
  const metricTimeDimensions = selectedDimensions.filter((value) => splitDimensionReference(value).name === "metric_time");
  const requestedTimeGrains = [
    ...selectedDimensions.flatMap((value) => {
      const reference = splitDimensionReference(value);
      return reference.name === "metric_time" && reference.grain ? [reference.grain] : [];
    }),
    ...semanticReferencesInFilters(splitFilters.outputTime).flatMap((value) => {
      const reference = splitDimensionReference(value);
      return reference.name.toLowerCase() === "metric_time" && reference.grain ? [reference.grain] : [];
    }),
  ];
  if ((expression.window || expression.grainToDate) && metricTimeDimensions.length === 0) {
    throw new DbtError(`Cumulative metric ${expression.metric.name} with a window or grain_to_date requires metric_time in the group-by`, {
      code: "CUMULATIVE_METRIC_TIME_REQUIRED",
      filePath: expression.metric.originalFilePath,
    });
  }

  const timeSpines = discovered.nodes.flatMap((node) => {
    if (node.resourceType !== "model" || !node.timeSpine) return [];
    const column = node.columns.find((entry) => entry.name === node.timeSpine!.standardGranularityColumn);
    const grain = column?.granularity;
    const rank = grain ? timeGrainRank(grain) : undefined;
    return rank === undefined ? [] : [{ node, columnName: node.timeSpine.standardGranularityColumn, grain: grain!, rank }];
  });
  if (timeSpines.length === 0)
    throw new DbtError("Cumulative metrics require an enabled time spine with a supported standard granularity", {
      code: "TIME_SPINE_REQUIRED",
      filePath: expression.metric.originalFilePath,
    });
  const inputTimeDimension = inputMetric.semanticModel.dimensions.find((dimension) => text(dimension.name) === timeDimensionName);
  const inputColumnName = text(inputTimeDimension?.expr) ?? timeDimensionName;
  const inputColumnGrain = input.resolved.semanticModel.modelUniqueId
    ? [...discovered.nodes, ...discovered.disabledNodes]
        .find((node) => node.uniqueId === input.resolved.semanticModel.modelUniqueId)
        ?.columns.find((column) => column.name === inputColumnName)?.granularity
    : undefined;
  const inputGrain = text(inputTimeDimension?.time_granularity) ?? inputColumnGrain;
  const desiredGrains = [...requestedTimeGrains, ...(inputGrain ? [inputGrain] : [])].map(timeGrainRank).filter((rank): rank is number => rank !== undefined);
  const maximumRank = desiredGrains.length > 0 ? Math.min(...desiredGrains) : Math.min(...timeSpines.map((spine) => spine.rank));
  const compatibleSpines = timeSpines.filter((spine) => spine.rank <= maximumRank);
  if (compatibleSpines.length === 0) {
    throw new DbtError(`No configured time spine is fine enough for cumulative metric ${expression.metric.name}`, {
      code: "TIME_SPINE_GRAIN_UNAVAILABLE",
      filePath: expression.metric.originalFilePath,
    });
  }
  const timeSpine = compatibleSpines.sort((left, right) => left.rank - right.rank)[0]!;
  const timeSpineRelation = adapter.renderRelation({ database: timeSpine.node.database, schema: timeSpine.node.schema, identifier: timeSpine.node.alias });
  const spineAlias = adapter.quote("mf_time_spine");
  const spineTime = `${spineAlias}.${adapter.quote(timeSpine.columnName)}`;
  const spineColumnType = timeSpine.node.columns.find((column) => column.name === timeSpine.columnName)?.dataType;
  const nonTimeNames = selectedDimensions.filter((value) => splitDimensionReference(value).name !== "metric_time");
  const requiredDimensions = [
    ...nonTimeNames,
    timeDimensionName,
    ...(inputMetric.nonAdditiveDimension
      ? [inputMetric.nonAdditiveDimension.name, ...inputMetric.nonAdditiveDimension.windowGroupings.map((name) => `@entity:${name}`)]
      : []),
    ...semanticReferencesInFilters([...splitFilters.input, ...collectMetricFilters(input)]),
  ];
  const source = sourceFor([inputMetric], discovered, adapter, requiredDimensions);
  const inputTimeDimensionResolved = dimensionFor(timeDimensionName, source, adapter);
  const inputRelation = source.relations.get(inputTimeDimensionResolved.semanticModel.modelUniqueId);
  const inputTimeColumnName = text(inputTimeDimension?.expr) ?? timeDimensionName;
  const inputTimeType =
    inputRelation?.node.columns.find((column) => column.name === inputTimeColumnName)?.dataType ??
    inputRelation?.node.inferredColumns?.find((column) => column.name === inputTimeColumnName)?.dataType;
  const inputTimeAtSpineGrain = timeExpression(inputTimeDimensionResolved.expression, timeSpine.grain, adapter.type, inputTimeType);
  const nonTimeDimensions = nonTimeNames.map((name) => dimensionFor(name, source, adapter));
  const dimensionAliases = nonTimeNames.map((_name, index) => `__mf_dim_${index}`);
  const inputValue = qualifyExpression(inputMetric.expression, source, adapter, inputMetric.semanticModel);
  const inputRowValue = inputMetric.expression === "*" ? "1" : inputValue;
  const inputFilters = [inputMetric.measureFilter, inputMetric.metricFilter, ...input.filters].filter((filter): filter is string => filter !== undefined);
  const filters = [...inputFilters, ...splitFilters.input].map((filter) => resolveFilterExpression(filter, source, adapter)).filter(Boolean);
  const spineFilters = splitFilters.outputTime.map((filter) => resolveCumulativeTimeFilter(filter, spineTime, spineColumnType, source, adapter));
  if (request.startTime !== undefined) spineFilters.push(`${spineTime} >= ${quoteString(request.startTime)}`);
  if (request.endTime !== undefined) spineFilters.push(`${spineTime} <= ${quoteString(request.endTime)}`);

  const inputSelect = [
    ...nonTimeDimensions.map((dimension, index) => `${dimension.expression} AS ${adapter.quote(dimensionAliases[index]!)}`),
    `${inputTimeAtSpineGrain} AS ${adapter.quote("__mf_time")}`,
    `${inputRowValue} AS ${adapter.quote("__mf_value")}`,
  ];
  let inputRowsSql = `SELECT\n  ${inputSelect.join(",\n  ")}\nFROM ${source.relation} AS ${adapter.quote(source.alias)}${source.joins}`;
  const nonAdditive = inputMetric.nonAdditiveDimension;
  if (nonAdditive) {
    const nonAdditiveTime = dimensionFor(nonAdditive.name, source, adapter).expression;
    const selectedWindowDimension = selectedDimensions.find((value) => {
      const reference = splitDimensionReference(value);
      return reference.name === nonAdditive.name || (reference.name === "metric_time" && nonAdditive.name === timeDimensionName);
    });
    const groupingExpressions: string[] = nonAdditive.windowGroupings.map((name) => entityFor(`@entity:${name}`, source, adapter).expression);
    if (selectedWindowDimension) {
      const reference = splitDimensionReference(selectedWindowDimension);
      const inputWindowDimension =
        reference.name === "metric_time"
          ? timeExpression(inputTimeDimensionResolved.expression, reference.grain ?? timeSpine.grain, adapter.type, inputTimeType)
          : dimensionFor(selectedWindowDimension, source, adapter).expression;
      groupingExpressions.push(inputWindowDimension);
    }
    const latestAlias = adapter.quote("mf_cumulative_non_additive_latest");
    const latestTimeName = "__mf_latest_time";
    const latestKeyNames = groupingExpressions.map((_entry, index) => `__mf_window_key_${index}`);
    const latestSelect = [
      ...groupingExpressions.map((entry, index) => `${entry} AS ${adapter.quote(latestKeyNames[index]!)}`),
      `${nonAdditive.windowChoice.toUpperCase()}(${nonAdditiveTime}) AS ${adapter.quote(latestTimeName)}`,
    ];
    let latestSql = `SELECT\n  ${latestSelect.join(",\n  ")}\nFROM ${source.relation} AS ${adapter.quote(source.alias)}${source.joins}`;
    if (filters.length > 0) latestSql += `\nWHERE ${filters.map((filter) => `(${filter})`).join(" AND ")}`;
    if (groupingExpressions.length > 0) latestSql += `\nGROUP BY ${groupingExpressions.map((_entry, index) => String(index + 1)).join(", ")}`;
    const predicates = [`${nonAdditiveTime} = ${latestAlias}.${adapter.quote(latestTimeName)}`];
    for (let index = 0; index < groupingExpressions.length; index += 1) {
      const left = groupingExpressions[index]!;
      const right = `${latestAlias}.${adapter.quote(latestKeyNames[index]!)}`;
      predicates.push(`(${left} = ${right} OR (${left} IS NULL AND ${right} IS NULL))`);
    }
    inputRowsSql += `\nINNER JOIN (\n${latestSql
      .split("\n")
      .map((line) => `  ${line}`)
      .join("\n")}\n) AS ${latestAlias} ON ${predicates.join(" AND ")}`;
  }
  if (filters.length > 0) inputRowsSql += `\nWHERE ${filters.map((filter) => `(${filter})`).join(" AND ")}`;

  const ctes: string[] = [];
  let timeSpineInput = `${timeSpineRelation} AS ${spineAlias}`;
  if (spineFilters.length > 0) {
    const filteredTimeSpineName = "mf_filtered_time_spine";
    const filteredTimeSpineSql = `SELECT ${spineTime} AS ${adapter.quote(timeSpine.columnName)}\nFROM ${timeSpineRelation} AS ${spineAlias}\nWHERE ${spineFilters.map((filter) => `(${filter})`).join(" AND ")}`;
    ctes.push(
      `${adapter.quote(filteredTimeSpineName)} AS (\n${filteredTimeSpineSql
        .split("\n")
        .map((line) => `  ${line}`)
        .join("\n")}\n)`,
    );
    timeSpineInput = `${adapter.quote(filteredTimeSpineName)} AS ${spineAlias}`;
  }
  ctes.push(
    `${adapter.quote("mf_input_rows")} AS (\n${inputRowsSql
      .split("\n")
      .map((line) => `  ${line}`)
      .join("\n")}\n)`,
  );
  if (expression.joinToTimeSpine && dimensionAliases.length > 0) {
    const dimensionColumns = dimensionAliases.map((alias) => adapter.quote(alias)).join(", ");
    ctes.push(`${adapter.quote("mf_dimension_values")} AS (\n  SELECT DISTINCT ${dimensionColumns}\n  FROM ${adapter.quote("mf_input_rows")}\n)`);
  }

  const timeConditions = [`${adapter.quote("mf_input")}.${adapter.quote("__mf_time")} <= ${spineTime}`];
  if (expression.window) {
    const lowerBound = windowStartExpression(spineTime, expression.window, adapter.type, spineColumnType);
    timeConditions.push(`${adapter.quote("mf_input")}.${adapter.quote("__mf_time")} > ${lowerBound}`);
  } else if (expression.grainToDate) {
    const periodStart = timeExpression(spineTime, expression.grainToDate, adapter.type, spineColumnType);
    timeConditions.push(`${adapter.quote("mf_input")}.${adapter.quote("__mf_time")} >= ${periodStart}`);
  }

  const selectedDimensionsForInput = expression.joinToTimeSpine
    ? dimensionAliases.map((alias) => `${adapter.quote("mf_dimension_values")}.${adapter.quote(alias)}`)
    : dimensionAliases.map((alias) => `${adapter.quote("mf_input")}.${adapter.quote(alias)}`);
  if (expression.joinToTimeSpine && dimensionAliases.length > 0) {
    for (const alias of dimensionAliases) {
      const left = `${adapter.quote("mf_dimension_values")}.${adapter.quote(alias)}`;
      const right = `${adapter.quote("mf_input")}.${adapter.quote(alias)}`;
      timeConditions.push(`(${left} = ${right} OR (${left} IS NULL AND ${right} IS NULL))`);
    }
  }
  const cumulativeSelect = [
    `${spineTime} AS ${adapter.quote("__mf_time")}`,
    ...selectedDimensionsForInput.map((dimension, index) => `${dimension} AS ${adapter.quote(dimensionAliases[index]!)}`),
  ];
  let aggregate = aggregationExpression(
    inputMetric.aggregation,
    `${adapter.quote("mf_input")}.${adapter.quote("__mf_value")}`,
    undefined,
    inputMetric.metric,
    adapter.type,
    inputMetric.percentile,
  );
  if (inputMetric.fillNullsWith !== undefined) {
    aggregate = `COALESCE(${aggregate}, ${inputMetric.fillNullsWith === null ? "NULL" : String(inputMetric.fillNullsWith)})`;
  }
  cumulativeSelect.push(`${aggregate} AS ${adapter.quote("__mf_cumulative_value")}`);

  let from = timeSpineInput;
  if (expression.joinToTimeSpine && dimensionAliases.length > 0) from += `\nCROSS JOIN ${adapter.quote("mf_dimension_values")}`;
  from += `\n${expression.joinToTimeSpine ? "LEFT JOIN" : "INNER JOIN"} ${adapter.quote("mf_input_rows")} AS ${adapter.quote("mf_input")} ON ${timeConditions.join(" AND ")}`;
  let cumulativeSql = `SELECT\n  ${cumulativeSelect.join(",\n  ")}\nFROM ${from}`;
  cumulativeSql += `\nGROUP BY ${cumulativeSelect
    .slice(0, -1)
    .map((_entry, index) => String(index + 1))
    .join(", ")}`;
  ctes.push(
    `${adapter.quote("mf_cumulative_base")} AS (\n${cumulativeSql
      .split("\n")
      .map((line) => `  ${line}`)
      .join("\n")}\n)`,
  );

  const baseAlias = adapter.quote("mf_cumulative");
  const baseTime = `${baseAlias}.${adapter.quote("__mf_time")}`;
  const outputDimensions = selectedDimensions.map((name) => {
    const reference = splitDimensionReference(name);
    if (reference.name === "metric_time") {
      const grain = reference.grain ?? timeSpine.grain;
      const rank = timeGrainRank(grain);
      if (rank === undefined || rank < timeSpine.rank) {
        throw new DbtError(`Time grain ${JSON.stringify(grain)} is finer than the selected time spine`, { code: "TIME_SPINE_GRAIN_UNAVAILABLE" });
      }
      return {
        name,
        expression: timeExpression(baseTime, grain, adapter.type, spineColumnType),
        timeGrain: grain,
      };
    }
    const index = nonTimeNames.indexOf(name);
    return { name, expression: `${baseAlias}.${adapter.quote(dimensionAliases[index]!)}` };
  });
  const periodAggregationRequired = outputDimensions.some((dimension) => "timeGrain" in dimension && timeGrainRank(dimension.timeGrain)! > timeSpine.rank);
  const outputExpressions = outputDimensions.map((dimension) => dimension.expression);
  const selectedColumns = outputDimensions.map((dimension) => `${dimension.expression} AS ${adapter.quote(dimension.name)}`);
  const cumulativeValue = `${baseAlias}.${adapter.quote("__mf_cumulative_value")}`;
  if (periodAggregationRequired) {
    const partition = outputExpressions.length > 0 ? `PARTITION BY ${outputExpressions.join(", ")} ` : "";
    let valueExpression: string;
    if (expression.periodAggregation === "sum") {
      valueExpression = `SUM(${cumulativeValue}) OVER (${partition})`;
    } else if (expression.periodAggregation === "average") {
      valueExpression = `AVG(${cumulativeValue}) OVER (${partition})`;
    } else {
      const functionName = expression.periodAggregation === "first" ? "FIRST_VALUE" : "LAST_VALUE";
      valueExpression = `${functionName}(${cumulativeValue}) OVER (${partition}ORDER BY ${baseTime} ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)`;
    }
    selectedColumns.push(`${valueExpression} AS ${adapter.quote(selectedMetricName)}`);
  } else {
    selectedColumns.push(`${cumulativeValue} AS ${adapter.quote(selectedMetricName)}`);
  }
  let sql = `WITH\n${ctes.join(",\n")}\nSELECT${periodAggregationRequired ? " DISTINCT" : ""}\n  ${selectedColumns.join(",\n  ")}\nFROM ${adapter.quote("mf_cumulative_base")} AS ${baseAlias}`;
  const orderBy = resolveOrderBy(request.orderBy, selectedDimensions, [selectedMetricName], adapter);
  if (orderBy.length > 0) sql += `\nORDER BY ${orderBy.join(", ")}`;
  if (request.limit !== undefined) {
    if (!Number.isSafeInteger(request.limit) || request.limit < 0) throw new DbtError("--limit must be a non-negative integer", { code: "CLI_USAGE" });
    sql += `\nLIMIT ${request.limit}`;
  }

  return {
    sql,
    metrics: [selectedMetricName],
    groupBy: selectedDimensions,
    sourceRelation: `${source.relation}, ${timeSpineRelation}`,
    dataflow: [
      {
        metric: inputMetric.metric.name,
        semanticModel: inputMetric.semanticModel.name,
        model: inputMetric.semanticModel.modelUniqueId,
        measure: inputMetric.measureName,
      },
    ],
  };
}

function planCumulativeScalarMetricFlowQuery(
  request: MetricFlowQueryRequest,
  expression: Extract<MetricExpression, { kind: "cumulative" }>,
  selectedMetricName: string,
  selectedDimensions: string[],
  discovered: DiscoveredProject,
  adapter: DbtAdapter,
): MetricFlowQueryPlan {
  if (expression.window || expression.grainToDate) {
    throw new DbtError(`Cumulative metric ${expression.metric.name} with a window or grain_to_date requires metric_time in the group-by`, {
      code: "CUMULATIVE_METRIC_TIME_REQUIRED",
      filePath: expression.metric.originalFilePath,
    });
  }
  if (expression.input.kind !== "simple") {
    throw new DbtError(`Cumulative metric ${expression.metric.name} currently requires a simple input metric`, {
      code: "UNSUPPORTED_CUMULATIVE_INPUT",
      filePath: expression.metric.originalFilePath,
    });
  }
  const input = expression.input;
  const metricFilters = collectMetricFilters(input);
  const requiredDimensions = [
    ...selectedDimensions,
    ...(request.startTime !== undefined || request.endTime !== undefined ? [input.resolved.aggTimeDimension ?? "metric_time"] : []),
    ...(input.resolved.nonAdditiveDimension
      ? [input.resolved.nonAdditiveDimension.name, ...input.resolved.nonAdditiveDimension.windowGroupings.map((name) => `@entity:${name}`)]
      : []),
    ...semanticReferencesInFilters([...request.where, ...metricFilters]),
  ];
  const source = sourceFor([input.resolved], discovered, adapter, requiredDimensions);
  const dimensions = selectedDimensions.map((value) => dimensionFor(value, source, adapter));
  const select = dimensions.map((dimension) => `${dimension.expression} AS ${adapter.quote(dimension.outputName)}`);
  select.push(`${renderMetricExpression(input, source, adapter)} AS ${adapter.quote(selectedMetricName)}`);
  const filters = request.where.map((filter) => resolveFilterExpression(filter, source, adapter)).filter(Boolean);
  if (request.startTime !== undefined || request.endTime !== undefined) {
    const timeName = input.resolved.aggTimeDimension;
    if (!timeName)
      throw new DbtError(`Cumulative metric ${expression.metric.name} requires an aggregation-time dimension`, {
        code: "METRICFLOW_TIME_DIMENSION_REQUIRED",
        filePath: expression.metric.originalFilePath,
      });
    const timeDimension = dimensionFor(timeName, source, adapter).expression;
    if (request.startTime !== undefined) filters.push(`${timeDimension} >= ${quoteString(request.startTime)}`);
    if (request.endTime !== undefined) filters.push(`${timeDimension} <= ${quoteString(request.endTime)}`);
  }
  let sql = `SELECT\n  ${select.join(",\n  ")}\nFROM ${source.relation} AS ${adapter.quote(source.alias)}${source.joins}`;
  const nonAdditive = input.resolved.nonAdditiveDimension;
  if (nonAdditive) {
    const nonAdditiveTime = dimensionFor(nonAdditive.name, source, adapter).expression;
    const selectedWindowDimension = selectedDimensions.find((value) => {
      const reference = splitDimensionReference(value);
      return reference.name === nonAdditive.name || (reference.name === "metric_time" && nonAdditive.name === input.resolved.aggTimeDimension);
    });
    const groupingExpressions: string[] = nonAdditive.windowGroupings.map((name) => entityFor(`@entity:${name}`, source, adapter).expression);
    if (selectedWindowDimension) groupingExpressions.push(dimensionFor(selectedWindowDimension, source, adapter).expression);
    const latestAlias = adapter.quote("mf_cumulative_scalar_non_additive_latest");
    const latestTimeName = "__mf_latest_time";
    const latestKeyNames = groupingExpressions.map((_entry, index) => `__mf_window_key_${index}`);
    const latestSelect = [
      ...groupingExpressions.map((entry, index) => `${entry} AS ${adapter.quote(latestKeyNames[index]!)}`),
      `${nonAdditive.windowChoice.toUpperCase()}(${nonAdditiveTime}) AS ${adapter.quote(latestTimeName)}`,
    ];
    const latestFilters = [...filters, ...input.filters].map((filter) => resolveFilterExpression(filter, source, adapter)).filter(Boolean);
    let latestSql = `SELECT\n  ${latestSelect.join(",\n  ")}\nFROM ${source.relation} AS ${adapter.quote(source.alias)}${source.joins}`;
    if (latestFilters.length > 0) latestSql += `\nWHERE ${latestFilters.map((filter) => `(${filter})`).join(" AND ")}`;
    if (groupingExpressions.length > 0) latestSql += `\nGROUP BY ${groupingExpressions.map((_entry, index) => String(index + 1)).join(", ")}`;
    const predicates = [`${nonAdditiveTime} = ${latestAlias}.${adapter.quote(latestTimeName)}`];
    for (let index = 0; index < groupingExpressions.length; index += 1) {
      const left = groupingExpressions[index]!;
      const right = `${latestAlias}.${adapter.quote(latestKeyNames[index]!)}`;
      predicates.push(`(${left} = ${right} OR (${left} IS NULL AND ${right} IS NULL))`);
    }
    sql += `\nINNER JOIN (\n${latestSql
      .split("\n")
      .map((line) => `  ${line}`)
      .join("\n")}\n) AS ${latestAlias} ON ${predicates.join(" AND ")}`;
  }
  if (filters.length > 0) sql += `\nWHERE ${filters.map((filter) => `(${filter})`).join(" AND ")}`;
  if (dimensions.length > 0) sql += `\nGROUP BY ${dimensions.map((_dimension, index) => String(index + 1)).join(", ")}`;
  const orderBy = resolveOrderBy(request.orderBy, selectedDimensions, [selectedMetricName], adapter);
  if (orderBy.length > 0) sql += `\nORDER BY ${orderBy.join(", ")}`;
  if (request.limit !== undefined) {
    if (!Number.isSafeInteger(request.limit) || request.limit < 0) throw new DbtError("--limit must be a non-negative integer", { code: "CLI_USAGE" });
    sql += `\nLIMIT ${request.limit}`;
  }
  return {
    sql,
    metrics: [selectedMetricName],
    groupBy: selectedDimensions,
    sourceRelation: source.relation,
    dataflow: [
      {
        metric: input.resolved.metric.name,
        semanticModel: input.resolved.semanticModel.name,
        model: input.resolved.semanticModel.modelUniqueId,
        measure: input.resolved.measureName,
      },
    ],
  };
}

function planCombinedMetricFlowQuery(
  request: MetricFlowQueryRequest,
  metricNames: string[],
  selectedDimensions: string[],
  selectedMetricNames: string[],
  discovered: DiscoveredProject,
  adapter: DbtAdapter,
): MetricFlowQueryPlan {
  const { limit: _limit, ...queryWithoutLimit } = request;
  const plans = metricNames.map((metric) =>
    planMetricFlowQuery(
      {
        ...queryWithoutLimit,
        metrics: [metric],
        orderBy: [],
      },
      discovered,
      adapter,
    ),
  );
  const aliases = plans.map((_plan, index) => `mf_values_${index}`);
  const ctes = plans.map(
    (plan, index) =>
      `${adapter.quote(`mf_metric_${index}`)} AS (\n${plan.sql
        .split("\n")
        .map((line) => `  ${line}`)
        .join("\n")}\n)`,
  );
  let from = `${adapter.quote("mf_metric_0")} AS ${adapter.quote(aliases[0]!)}`;
  const joinedAliases = [aliases[0]!];
  for (let index = 1; index < plans.length; index += 1) {
    const rightAlias = aliases[index]!;
    const rightRelation = `${adapter.quote(`mf_metric_${index}`)} AS ${adapter.quote(rightAlias)}`;
    if (selectedDimensions.length === 0) {
      from += `\nCROSS JOIN ${rightRelation}`;
    } else {
      const predicates = selectedDimensions.map((dimension) => {
        const leftValues = joinedAliases.map((alias) => `${adapter.quote(alias)}.${adapter.quote(dimension)}`);
        const left = leftValues.length === 1 ? leftValues[0]! : `COALESCE(${leftValues.join(", ")})`;
        const right = `${adapter.quote(rightAlias)}.${adapter.quote(dimension)}`;
        return `(${left} = ${right} OR (${left} IS NULL AND ${right} IS NULL))`;
      });
      from += `\nFULL OUTER JOIN ${rightRelation} ON ${predicates.join(" AND ")}`;
    }
    joinedAliases.push(rightAlias);
  }
  const select = selectedDimensions.map((dimension) => {
    const values = aliases.map((alias) => `${adapter.quote(alias)}.${adapter.quote(dimension)}`);
    return `${values.length === 1 ? values[0] : `COALESCE(${values.join(", ")})`} AS ${adapter.quote(dimension)}`;
  });
  for (const [index, plan] of plans.entries()) {
    const metric = plan.metrics[0];
    if (!metric) throw new DbtError("A metric query plan did not return its metric column", { code: "METRIC_PLAN_INVALID" });
    select.push(`${adapter.quote(aliases[index]!)}.${adapter.quote(metric)} AS ${adapter.quote(selectedMetricNames[index]!)}`);
  }
  let sql = `WITH\n${ctes.join(",\n")}\nSELECT\n  ${select.join(",\n  ")}\nFROM ${from}`;
  const orderBy = resolveOrderBy(request.orderBy, selectedDimensions, selectedMetricNames, adapter);
  if (orderBy.length > 0) sql += `\nORDER BY ${orderBy.join(", ")}`;
  if (request.limit !== undefined) {
    if (!Number.isSafeInteger(request.limit) || request.limit < 0) throw new DbtError("--limit must be a non-negative integer", { code: "CLI_USAGE" });
    sql += `\nLIMIT ${request.limit}`;
  }
  return {
    sql,
    metrics: selectedMetricNames,
    groupBy: selectedDimensions,
    sourceRelation: [...new Set(plans.map((plan) => plan.sourceRelation))].join(", "),
    dataflow: plans.flatMap((plan) => plan.dataflow),
  };
}

function planMetricExpressionWithTimeSpine(
  request: MetricFlowQueryRequest,
  expression: MetricExpression,
  selectedMetricName: string,
  selectedDimensions: string[],
  discovered: DiscoveredProject,
  adapter: DbtAdapter,
): MetricFlowQueryPlan {
  const childRequest = requestWithoutMetricFlowOrdering(request);
  if (expression.kind === "simple") {
    if (!expression.resolved.joinToTimeSpine) {
      return planMetricFlowExpressions(childRequest, [expression], [selectedMetricName], discovered, adapter);
    }
    return planSimpleMetricWithTimeSpine(childRequest, expression, selectedMetricName, selectedDimensions, discovered, adapter);
  }
  if (expression.kind === "ratio") {
    const inputs = [expression.numerator, expression.denominator];
    const plans = inputs.map((input, index) =>
      containsSimpleMetricTimeSpineJoin(input)
        ? planMetricExpressionWithTimeSpine(childRequest, input, `__mf_ratio_${index}`, selectedDimensions, discovered, adapter)
        : planMetricFlowExpressions(childRequest, [input], [`__mf_ratio_${index}`], discovered, adapter),
    );
    return combineMetricFlowPlans(
      request,
      plans,
      selectedDimensions,
      selectedMetricName,
      (valueAt) => `(1.0 * (${valueAt(0)})) / NULLIF((${valueAt(1)}), 0)`,
      adapter,
    );
  }
  if (expression.kind === "derived") {
    const plans = expression.inputs.map((input) => {
      const branchOffsets: MetricTimeOffset[] = [
        ...(input.offsetWindow ? [{ kind: "window" as const, ...input.offsetWindow }] : []),
        ...(input.offsetToGrain ? [{ kind: "grain" as const, grain: input.offsetToGrain }] : []),
      ];
      if (branchOffsets.length === 0 && containsSimpleMetricTimeSpineJoin(input.expression)) {
        return planMetricExpressionWithTimeSpine(childRequest, input.expression, input.alias, selectedDimensions, discovered, adapter);
      }
      return branchOffsets.length > 0 || containsMetricOffset(input.expression)
        ? planMetricExpressionWithOffsets(childRequest, input.expression, input.alias, branchOffsets, selectedDimensions, discovered, adapter)
        : planMetricFlowExpressions(childRequest, [input.expression], [input.alias], discovered, adapter);
    });
    return combineMetricFlowPlans(
      request,
      plans,
      selectedDimensions,
      selectedMetricName,
      (valueAt) =>
        derivedMetricExpression(
          expression.expression,
          expression.inputs.map((input, index) => ({
            name: input.name,
            alias: input.alias,
            value: valueAt(index),
          })),
        ),
      adapter,
    );
  }
  return planMetricFlowExpressions(childRequest, [expression], [selectedMetricName], discovered, adapter);
}

function planSimpleMetricWithTimeSpine(
  request: MetricFlowQueryRequest,
  expression: Extract<MetricExpression, { kind: "simple" }>,
  selectedMetricName: string,
  selectedDimensions: string[],
  discovered: DiscoveredProject,
  adapter: DbtAdapter,
): MetricFlowQueryPlan {
  const metric = expression.resolved;
  const timeDimensionName = metric.aggTimeDimension;
  if (!timeDimensionName) {
    throw new DbtError(`Metric ${metric.metric.name} requires an aggregation-time dimension to join to the time spine`, {
      code: "METRICFLOW_TIME_DIMENSION_REQUIRED",
      filePath: metric.metric.originalFilePath,
    });
  }
  const normalizedTimeDimensionName = timeDimensionName.toLowerCase();
  const isMetricTimeReference = (value: string): boolean => {
    const name = splitDimensionReference(value).name.toLowerCase();
    return name === "metric_time" || name === normalizedTimeDimensionName;
  };
  const selectedTimeDimensions = selectedDimensions.filter(isMetricTimeReference);
  if (selectedTimeDimensions.length === 0) {
    const rawExpression: MetricExpression = { ...expression, resolved: { ...metric, joinToTimeSpine: false } };
    return planMetricFlowExpressions(request, [rawExpression], [selectedMetricName], discovered, adapter);
  }

  const splitFilters = (filters: string[]): { input: string[]; outputTime: string[] } => {
    const input: string[] = [];
    const outputTime: string[] = [];
    for (const filter of filters) {
      for (const clause of splitTopLevelAnd(filter)) {
        const references = semanticReferencesInFilters([clause]);
        if (references.length > 0 && references.every(isMetricTimeReference)) outputTime.push(clause);
        else input.push(clause);
      }
    }
    return { input, outputTime };
  };
  const filterParts = splitFilters(request.where);
  const inputNode = [...discovered.nodes, ...discovered.disabledNodes].find((node) => node.uniqueId === metric.semanticModel.modelUniqueId);
  const semanticTimeDimension = metric.semanticModel.dimensions.find((dimension) => text(dimension.name)?.toLowerCase() === normalizedTimeDimensionName);
  const inputTimeColumnName = text(semanticTimeDimension?.expr) ?? timeDimensionName;
  const inputColumn = inputNode?.columns.find((column) => column.name.toLowerCase() === inputTimeColumnName.toLowerCase());
  const inputGrain =
    text(semanticTimeDimension?.time_granularity) ?? text(mapping(semanticTimeDimension?.type_params).time_granularity) ?? text(inputColumn?.granularity);

  type ConfiguredSpine = { node: DbtNode; columnName: string; grain: string; rank: number };
  type ConfiguredCustomSpine = { node: DbtNode; columnName: string; standardColumnName: string; standardGrain: string; standardRank: number };
  const timeSpines = discovered.nodes.flatMap((node): ConfiguredSpine[] => {
    if (node.resourceType !== "model" || !node.timeSpine) return [];
    const columnName = node.timeSpine.standardGranularityColumn;
    const grain = text(node.columns.find((column) => column.name === columnName)?.granularity);
    const rank = grain ? timeGrainRank(grain) : undefined;
    return rank === undefined ? [] : [{ node, columnName, grain: grain!, rank }];
  });
  if (timeSpines.length === 0) {
    throw new DbtError("Metrics with join_to_timespine require a configured time spine", {
      code: "TIME_SPINE_REQUIRED",
      filePath: metric.metric.originalFilePath,
    });
  }
  const customSpinesFor = (grain: string): ConfiguredCustomSpine[] =>
    discovered.nodes.flatMap((node) => {
      if (node.resourceType !== "model" || !node.timeSpine) return [];
      const custom = node.timeSpine.customGranularities.find((entry) => entry.name.toLowerCase() === grain.toLowerCase());
      if (!custom) return [];
      const standardColumnName = node.timeSpine.standardGranularityColumn;
      const standardGrain = text(node.columns.find((column) => column.name === standardColumnName)?.granularity);
      const standardRank = standardGrain ? timeGrainRank(standardGrain) : undefined;
      return standardRank === undefined ? [] : [{ node, columnName: custom.columnName, standardColumnName, standardGrain: standardGrain!, standardRank }];
    });
  const requestedTimeReferences = [...selectedTimeDimensions, ...filterParts.outputTime.flatMap((filter) => semanticReferencesInFilters([filter]))];
  const customSpines = new Map<string, ConfiguredCustomSpine>();
  const standardGrainRanks: number[] = [];
  for (const value of requestedTimeReferences) {
    const reference = splitDimensionReference(value);
    if (reference.name.toLowerCase() !== "metric_time") {
      if (reference.grain) {
        const rank = timeGrainRank(reference.grain);
        if (rank !== undefined) standardGrainRanks.push(rank);
      }
      continue;
    }
    const grain = reference.grain ?? "day";
    const rank = timeGrainRank(grain);
    if (rank !== undefined) {
      standardGrainRanks.push(rank);
      continue;
    }
    const candidates = customSpinesFor(grain);
    if (candidates.length === 0) {
      throw new DbtError(`Custom time grain ${JSON.stringify(grain)} requires a configured time spine`, { code: "TIME_SPINE_CUSTOM_GRANULARITY_REQUIRED" });
    }
    if (candidates.length > 1) {
      throw new DbtError(`Custom time grain ${JSON.stringify(grain)} is configured on multiple time spines`, {
        code: "TIME_SPINE_CUSTOM_GRANULARITY_AMBIGUOUS",
      });
    }
    customSpines.set(grain.toLowerCase(), candidates[0]!);
    standardGrainRanks.push(candidates[0]!.standardRank);
  }
  const requiredSpineRank = standardGrainRanks.length > 0 ? Math.min(...standardGrainRanks) : Math.min(...timeSpines.map((spine) => spine.rank));
  const compatibleSpines = timeSpines.filter((spine) => spine.rank <= requiredSpineRank);
  if (compatibleSpines.length === 0) {
    throw new DbtError(`Metric ${metric.metric.name} requires a time spine at ${TIME_GRAIN_ORDER[requiredSpineRank]} grain or finer`, {
      code: "TIME_SPINE_GRAIN_UNAVAILABLE",
      filePath: metric.metric.originalFilePath,
    });
  }
  const timeSpine = compatibleSpines.sort((left, right) => right.rank - left.rank)[0]!;
  const timeSpineRelation = adapter.renderRelation({ database: timeSpine.node.database, schema: timeSpine.node.schema, identifier: timeSpine.node.alias });
  const timeSpineAlias = adapter.quote("mf_join_to_timespine_source");
  const timeSpineTime = `${timeSpineAlias}.${adapter.quote(timeSpine.columnName)}`;
  const timeSpineColumnType = timeSpine.node.columns.find((column) => column.name === timeSpine.columnName)?.dataType;
  const customAliases = new Map<string, string>([[timeSpine.node.uniqueId, timeSpineAlias]]);
  const additionalSpineJoins: string[] = [];
  for (const [grain, custom] of customSpines) {
    if (!customAliases.has(custom.node.uniqueId)) {
      const alias = adapter.quote(`mf_join_to_timespine_custom_${customAliases.size - 1}`);
      const relation = adapter.renderRelation({ database: custom.node.database, schema: custom.node.schema, identifier: custom.node.alias });
      const customStandardColumn = `${alias}.${adapter.quote(custom.standardColumnName)}`;
      const baseAtCustomGrain = timeExpression(timeSpineTime, custom.standardGrain, adapter.type, timeSpineColumnType);
      additionalSpineJoins.push(`LEFT JOIN ${relation} AS ${alias} ON ${customStandardColumn} = ${baseAtCustomGrain}`);
      customAliases.set(custom.node.uniqueId, alias);
    }
    customSpines.set(grain, custom);
  }

  const timeDimensionExpression = (name: string, grain?: string): string => {
    const parsed = splitDimensionReference(grain ? `${name}__${grain}` : name);
    const normalizedName = parsed.name.toLowerCase();
    if (normalizedName !== "metric_time" && normalizedName !== normalizedTimeDimensionName) {
      throw new DbtError(`Time filter dimension ${JSON.stringify(name)} is not the aggregation-time dimension for metric ${metric.metric.name}`, {
        code: "METRICFLOW_TIME_DIMENSION_REQUIRED",
        filePath: metric.metric.originalFilePath,
      });
    }
    const requestedGrain = parsed.grain ?? (normalizedName === "metric_time" ? "day" : (inputGrain ?? timeSpine.grain));
    const rank = timeGrainRank(requestedGrain);
    if (normalizedName === "metric_time" && rank === undefined) {
      const custom = customSpines.get(requestedGrain.toLowerCase());
      if (!custom)
        throw new DbtError(`Custom time grain ${JSON.stringify(requestedGrain)} requires a configured time spine`, {
          code: "TIME_SPINE_CUSTOM_GRANULARITY_REQUIRED",
        });
      const alias = customAliases.get(custom.node.uniqueId);
      if (!alias)
        throw new DbtError(`Custom time spine ${JSON.stringify(requestedGrain)} is not part of the query plan`, {
          code: "TIME_SPINE_CUSTOM_GRANULARITY_REQUIRED",
        });
      return `${alias}.${adapter.quote(custom.columnName)}`;
    }
    if (rank === undefined) throw new DbtError(`Time grain ${JSON.stringify(requestedGrain)} is not supported`, { code: "INVALID_TIME_GRAIN" });
    if (rank < timeSpine.rank)
      throw new DbtError(`Time grain ${JSON.stringify(requestedGrain)} is finer than the selected time spine`, { code: "TIME_SPINE_GRAIN_UNAVAILABLE" });
    return timeExpression(timeSpineTime, requestedGrain, adapter.type, timeSpineColumnType);
  };
  const timeDimensionSet = new Set(selectedTimeDimensions);
  const nonTimeDimensions = selectedDimensions.filter((dimension) => !timeDimensionSet.has(dimension));
  const timeDimensionNames = selectedTimeDimensions.map((_dimension, index) => `__mf_time_${index}`);
  const timeExpressions = selectedTimeDimensions.map((dimension) => {
    const reference = splitDimensionReference(dimension);
    return timeDimensionExpression(reference.name, reference.grain);
  });
  const sourceForTimeFilters = sourceFor([metric], discovered, adapter, [...selectedDimensions, ...semanticReferencesInFilters(filterParts.outputTime)]);
  const outputTimeFilters = filterParts.outputTime.map((filter) => {
    const macro = /\{\{\s*(Dimension|TimeDimension|Entity)\s*\(\s*(['"])([^'"]+)\2(?:\s*,\s*(['"])([^'"]+)\4)?\s*\)\s*\}\}/g;
    const withDimensions = filter.replace(
      macro,
      (_match, kind: string, _quote: string, name: string, _grainQuote: string | undefined, grain: string | undefined) => {
        if (kind === "Entity") return entityFor(name, sourceForTimeFilters, adapter).expression;
        return timeDimensionExpression(name, kind === "TimeDimension" ? grain : undefined);
      },
    );
    const resolved = resolveMetricFilterReferences(withDimensions, sourceForTimeFilters, adapter);
    if (resolved.includes("{{") || resolved.includes("}}"))
      throw new DbtError(`MetricFlow filter contains an unsupported expression: ${filter}`, { code: "INVALID_METRICFLOW_FILTER" });
    return resolved.trim();
  });
  if (request.startTime !== undefined) {
    outputTimeFilters.push(`${timeSpineTime} >= ${timeExpression(quoteString(request.startTime), timeSpine.grain, adapter.type, timeSpineColumnType)}`);
  }
  if (request.endTime !== undefined) {
    outputTimeFilters.push(`${timeSpineTime} <= ${timeExpression(quoteString(request.endTime), timeSpine.grain, adapter.type, timeSpineColumnType)}`);
  }

  const rawExpression: MetricExpression = { ...expression, resolved: { ...metric, joinToTimeSpine: false } };
  const inputRequest = { ...requestWithoutMetricFlowOrdering(request), where: filterParts.input };
  const { limit: _inputLimit, ...inputRequestWithoutLimit } = inputRequest;
  const { startTime: _startTime, endTime: _endTime, ...unboundedDimensionRequest } = inputRequestWithoutLimit;
  const valuePlan = planMetricFlowExpressions(inputRequestWithoutLimit, [rawExpression], [selectedMetricName], discovered, adapter);
  const dimensionPlan =
    nonTimeDimensions.length > 0 ? planMetricFlowExpressions(unboundedDimensionRequest, [rawExpression], [selectedMetricName], discovered, adapter) : undefined;
  const ctes = [
    `${adapter.quote("mf_join_to_timespine_values")} AS (\n${valuePlan.sql
      .split("\n")
      .map((line) => `  ${line}`)
      .join("\n")}\n)`,
  ];
  if (dimensionPlan && nonTimeDimensions.length > 0) {
    const dimensionSelect = nonTimeDimensions.map((dimension) => adapter.quote(dimension)).join(", ");
    ctes.push(
      `${adapter.quote("mf_join_to_timespine_dimensions")} AS (\n  SELECT DISTINCT ${dimensionSelect}\n  FROM (\n${dimensionPlan.sql
        .split("\n")
        .map((line) => `    ${line}`)
        .join("\n")}\n  ) AS ${adapter.quote("mf_join_to_timespine_dimension_source")}\n)`,
    );
  }
  const timeSpineSelect = timeExpressions.map((timeExpression, index) => `${timeExpression} AS ${adapter.quote(timeDimensionNames[index]!)}`);
  let timeSpineSql = `SELECT DISTINCT\n  ${timeSpineSelect.join(",\n  ")}\nFROM ${timeSpineRelation} AS ${timeSpineAlias}${additionalSpineJoins.length > 0 ? `\n${additionalSpineJoins.join("\n")}` : ""}`;
  if (outputTimeFilters.length > 0) timeSpineSql += `\nWHERE ${outputTimeFilters.map((filter) => `(${filter})`).join(" AND ")}`;
  ctes.push(
    `${adapter.quote("mf_join_to_timespine_dates")} AS (\n${timeSpineSql
      .split("\n")
      .map((line) => `  ${line}`)
      .join("\n")}\n)`,
  );

  const dimensionAlias = adapter.quote("mf_join_to_timespine_dimensions");
  const dateAlias = adapter.quote("mf_join_to_timespine_dates");
  const gridSelect = selectedDimensions.map((dimension) => {
    const timeIndex = selectedTimeDimensions.indexOf(dimension);
    const value = timeIndex >= 0 ? `${dateAlias}.${adapter.quote(timeDimensionNames[timeIndex]!)}` : `${dimensionAlias}.${adapter.quote(dimension)}`;
    return `${value} AS ${adapter.quote(dimension)}`;
  });
  let gridSql = `SELECT\n  ${gridSelect.join(",\n  ")}\nFROM ${adapter.quote("mf_join_to_timespine_dates")} AS ${dateAlias}`;
  if (nonTimeDimensions.length > 0) gridSql += `\nCROSS JOIN ${adapter.quote("mf_join_to_timespine_dimensions")} AS ${dimensionAlias}`;
  ctes.push(
    `${adapter.quote("mf_join_to_timespine_grid")} AS (\n${gridSql
      .split("\n")
      .map((line) => `  ${line}`)
      .join("\n")}\n)`,
  );

  const gridAlias = adapter.quote("mf_join_to_timespine_grid");
  const valuesAlias = adapter.quote("mf_join_to_timespine_values");
  const joinConditions = selectedDimensions.map((dimension) => {
    const left = `${gridAlias}.${adapter.quote(dimension)}`;
    const right = `${valuesAlias}.${adapter.quote(dimension)}`;
    return `(${left} = ${right} OR (${left} IS NULL AND ${right} IS NULL))`;
  });
  const metricValue = `${valuesAlias}.${adapter.quote(selectedMetricName)}`;
  const filledMetricValue =
    metric.fillNullsWith === undefined ? metricValue : `COALESCE(${metricValue}, ${metric.fillNullsWith === null ? "NULL" : String(metric.fillNullsWith)})`;
  const finalSelect = [
    ...selectedDimensions.map((dimension) => `${gridAlias}.${adapter.quote(dimension)} AS ${adapter.quote(dimension)}`),
    `${filledMetricValue} AS ${adapter.quote(selectedMetricName)}`,
  ];
  let sql = `WITH\n${ctes.join(",\n")}\nSELECT\n  ${finalSelect.join(",\n  ")}\nFROM ${adapter.quote("mf_join_to_timespine_grid")} AS ${gridAlias}\nLEFT JOIN ${adapter.quote("mf_join_to_timespine_values")} AS ${valuesAlias} ON ${joinConditions.join(" AND ")}`;
  const orderBy = resolveOrderBy(request.orderBy, selectedDimensions, [selectedMetricName], adapter);
  if (orderBy.length > 0) sql += `\nORDER BY ${orderBy.join(", ")}`;
  if (request.limit !== undefined) {
    if (!Number.isSafeInteger(request.limit) || request.limit < 0) throw new DbtError("--limit must be a non-negative integer", { code: "CLI_USAGE" });
    sql += `\nLIMIT ${request.limit}`;
  }
  return {
    sql,
    metrics: [selectedMetricName],
    groupBy: selectedDimensions,
    sourceRelation: [
      ...new Set([
        valuePlan.sourceRelation,
        ...[...customSpines.values()].map((spine) =>
          adapter.renderRelation({ database: spine.node.database, schema: spine.node.schema, identifier: spine.node.alias }),
        ),
        timeSpineRelation,
      ]),
    ].join(", "),
    dataflow: valuePlan.dataflow,
  };
}

function planMultiModelMetricFlowQuery(
  request: MetricFlowQueryRequest,
  expressions: MetricExpression[],
  leaves: MetricLeaf[],
  resolved: ResolvedMetric[],
  selectedDimensions: string[],
  selectedMetricNames: string[],
  discovered: DiscoveredProject,
  adapter: DbtAdapter,
): MetricFlowQueryPlan {
  const leavesByModel = new Map<string, MetricLeaf[]>();
  for (const leaf of leaves) {
    const modelId = leaf.resolved.semanticModel.modelUniqueId;
    const bucket = leavesByModel.get(modelId) ?? [];
    bucket.push(leaf);
    leavesByModel.set(modelId, bucket);
  }

  const leafReferences = new Map<string, string>();
  const ctes: string[] = [];
  const cteNames: string[] = [];
  const sourceRelations: string[] = [];
  let leafIndex = 0;

  for (const [modelIndex, modelLeaves] of [...leavesByModel.values()].entries()) {
    const metricFilters = modelLeaves.flatMap((leaf) =>
      [leaf.resolved.measureFilter, leaf.resolved.metricFilter, ...leaf.filters].filter((filter): filter is string => filter !== undefined),
    );
    const timeDimensions = new Set(modelLeaves.map((leaf) => leaf.resolved.aggTimeDimension).filter((name): name is string => name !== undefined));
    const requiredDimensions = [
      ...selectedDimensions,
      ...(request.startTime !== undefined || request.endTime !== undefined ? [...timeDimensions] : []),
      ...semanticReferencesInFilters([...request.where, ...metricFilters]),
    ];
    const source = sourceFor(
      modelLeaves.map((leaf) => leaf.resolved),
      discovered,
      adapter,
      requiredDimensions,
    );
    sourceRelations.push(source.relation);

    const dimensions = selectedDimensions.map((name) => dimensionFor(name, source, adapter));
    const filters = request.where.map((filter) => resolveFilterExpression(filter, source, adapter)).filter(Boolean);
    if (request.startTime !== undefined || request.endTime !== undefined) {
      if (timeDimensions.size !== 1) {
        throw new DbtError(`A single aggregation-time dimension is required for the metrics backed by ${source.node.name}`, {
          code: "METRICFLOW_TIME_DIMENSION_REQUIRED",
        });
      }
      const timeExpression = dimensionFor([...timeDimensions][0]!, source, adapter).expression;
      if (request.startTime !== undefined) filters.push(`${timeExpression} >= ${quoteString(request.startTime)}`);
      if (request.endTime !== undefined) filters.push(`${timeExpression} <= ${quoteString(request.endTime)}`);
    }

    const cteName = `mf_metric_${modelIndex}`;
    const cteAlias = `mf_values_${modelIndex}`;
    cteNames.push(cteName);
    const select = dimensions.map((dimension) => `${dimension.expression} AS ${adapter.quote(dimension.outputName)}`);
    for (const leaf of modelLeaves) {
      const alias = `__mf_value_${leafIndex++}`;
      const aggregate = renderMetricExpression(
        { kind: "simple", metric: leaf.resolved.metric, resolved: leaf.resolved, filters: leaf.filters },
        source,
        adapter,
      );
      select.push(`${aggregate} AS ${adapter.quote(alias)}`);
      leafReferences.set(leaf.key, `${adapter.quote(cteAlias)}.${adapter.quote(alias)}`);
    }

    let sql = `SELECT\n  ${select.join(",\n  ")}\nFROM ${source.relation} AS ${adapter.quote(source.alias)}${source.joins}`;
    if (filters.length > 0) sql += `\nWHERE ${filters.map((filter) => `(${filter})`).join(" AND ")}`;
    if (dimensions.length > 0) sql += `\nGROUP BY ${dimensions.map((_dimension, index) => String(index + 1)).join(", ")}`;
    ctes.push(
      `${adapter.quote(cteName)} AS (\n${sql
        .split("\n")
        .map((line) => `  ${line}`)
        .join("\n")}\n)`,
    );
  }

  const cteAliases = cteNames.map((_name, index) => `mf_values_${index}`);
  let from = `${adapter.quote(cteNames[0]!)} AS ${adapter.quote(cteAliases[0]!)}`;
  const joinedAliases = [cteAliases[0]!];
  for (let index = 1; index < cteNames.length; index += 1) {
    const rightAlias = cteAliases[index]!;
    const rightRelation = `${adapter.quote(cteNames[index]!)} AS ${adapter.quote(rightAlias)}`;
    if (selectedDimensions.length === 0) {
      from += `\nCROSS JOIN ${rightRelation}`;
    } else {
      const predicates = selectedDimensions.map((dimension) => {
        const leftValues = joinedAliases.map((alias) => `${adapter.quote(alias)}.${adapter.quote(dimension)}`);
        const left = leftValues.length === 1 ? leftValues[0]! : `COALESCE(${leftValues.join(", ")})`;
        const right = `${adapter.quote(rightAlias)}.${adapter.quote(dimension)}`;
        return `(${left} = ${right} OR (${left} IS NULL AND ${right} IS NULL))`;
      });
      from += `\nFULL OUTER JOIN ${rightRelation} ON ${predicates.join(" AND ")}`;
    }
    joinedAliases.push(rightAlias);
  }

  const select = selectedDimensions.map((dimension) => {
    const values = cteAliases.map((alias) => `${adapter.quote(alias)}.${adapter.quote(dimension)}`);
    return `${values.length === 1 ? values[0] : `COALESCE(${values.join(", ")})`} AS ${adapter.quote(dimension)}`;
  });
  const metricSql = expressions.map(
    (expression, index) => `${renderMetricExpressionFromLeaves(expression, leafReferences, adapter)} AS ${adapter.quote(selectedMetricNames[index]!)}`,
  );
  select.push(...metricSql);
  let sql = `WITH\n${ctes.join(",\n")}\nSELECT\n  ${select.join(",\n  ")}\nFROM ${from}`;
  const orderBy = resolveOrderBy(request.orderBy, selectedDimensions, selectedMetricNames, adapter);
  if (orderBy.length > 0) sql += `\nORDER BY ${orderBy.join(", ")}`;
  if (request.limit !== undefined) {
    if (!Number.isSafeInteger(request.limit) || request.limit < 0) throw new DbtError("--limit must be a non-negative integer", { code: "CLI_USAGE" });
    sql += `\nLIMIT ${request.limit}`;
  }

  return {
    sql,
    metrics: selectedMetricNames,
    groupBy: selectedDimensions,
    sourceRelation: sourceRelations.join(", "),
    dataflow: resolved.map((entry) => ({
      metric: entry.metric.name,
      semanticModel: entry.semanticModel.name,
      model: entry.semanticModel.modelUniqueId,
      measure: entry.measureName,
    })),
  };
}

export function savedQueryRequest(savedQuery: SavedQueryDefinition, overrides: Partial<MetricFlowQueryRequest>): MetricFlowQueryRequest {
  const params = savedQuery.queryParams;
  const stringList = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : []);
  const where =
    params.where === undefined
      ? []
      : Array.isArray(params.where)
        ? params.where.filter((entry): entry is string => typeof entry === "string")
        : typeof params.where === "string"
          ? [params.where]
          : [];
  const overrideMetrics = overrides.metrics ?? [];
  const overrideGroupBy = overrides.groupBy ?? [];
  const overrideWhere = overrides.where ?? [];
  const overrideOrderBy = overrides.orderBy ?? [];
  const metrics = overrideMetrics.length > 0 ? overrideMetrics : stringList(params.metrics).length > 0 ? stringList(params.metrics) : savedQuery.metricNames;
  const groupBy = overrideGroupBy.length > 0 ? overrideGroupBy : stringList(params.group_by);
  const queryWhere = [...where, ...overrideWhere];
  const paramsLimit = typeof params.limit === "number" && Number.isSafeInteger(params.limit) && params.limit >= 0 ? params.limit : undefined;
  const paramsOrderBy = Array.isArray(params.order_by)
    ? stringList(params.order_by)
    : typeof params.order_by === "string"
      ? params.order_by
          .split(",")
          .map((entry) => entry.trim())
          .filter(Boolean)
      : [];
  return {
    metrics,
    groupBy,
    where: queryWhere,
    ...(overrides.startTime === undefined && typeof params.start_time === "string"
      ? { startTime: params.start_time }
      : overrides.startTime === undefined
        ? {}
        : { startTime: overrides.startTime }),
    ...(overrides.endTime === undefined && typeof params.end_time === "string"
      ? { endTime: params.end_time }
      : overrides.endTime === undefined
        ? {}
        : { endTime: overrides.endTime }),
    ...(overrides.limit === undefined && paramsLimit !== undefined ? { limit: paramsLimit } : overrides.limit === undefined ? {} : { limit: overrides.limit }),
    orderBy: overrideOrderBy.length > 0 ? overrideOrderBy : paramsOrderBy,
  };
}

export function findSavedQuery(name: string, discovered: DiscoveredProject): SavedQueryDefinition {
  const separator = name.indexOf(".");
  const requestedPackage = separator > 0 ? name.slice(0, separator) : undefined;
  const requestedName = requestedPackage ? name.slice(separator + 1) : name;
  const candidates = discovered.savedQueries.filter((query) => query.name === requestedName && (!requestedPackage || query.packageName === requestedPackage));
  if (candidates.length === 0) throw new DbtError(`Saved query ${JSON.stringify(name)} was not found`, { code: "SAVED_QUERY_NOT_FOUND" });
  if (candidates.length > 1)
    throw new DbtError(`Saved query ${JSON.stringify(name)} is ambiguous; qualify it with its package name`, { code: "SAVED_QUERY_AMBIGUOUS" });
  return candidates[0]!;
}

function planNonAdditiveSimpleMetricQuery(
  request: MetricFlowQueryRequest,
  expression: Extract<MetricExpression, { kind: "simple" }>,
  selectedMetricName: string,
  selectedDimensions: string[],
  discovered: DiscoveredProject,
  adapter: DbtAdapter,
): MetricFlowQueryPlan {
  const metric = expression.resolved;
  const nonAdditive = metric.nonAdditiveDimension;
  if (!nonAdditive)
    throw new DbtError(`Metric ${metric.metric.name} reached non-additive planning without a non-additive dimension`, { code: "INVALID_METRIC_PLAN" });
  const aggTimeDimension = metric.aggTimeDimension;
  if (!aggTimeDimension)
    throw new DbtError(`Metric ${metric.metric.name} with a non-additive dimension requires an aggregation-time dimension`, {
      code: "METRICFLOW_TIME_DIMENSION_REQUIRED",
      filePath: metric.metric.originalFilePath,
    });

  const requiredDimensions = [
    ...selectedDimensions,
    aggTimeDimension,
    nonAdditive.name,
    ...nonAdditive.windowGroupings.map((name) => `@entity:${name}`),
    ...semanticReferencesInFilters([...request.where, ...collectMetricFilters(expression)]),
  ];
  const source = sourceFor([metric], discovered, adapter, requiredDimensions);
  const nonAdditiveTime = dimensionFor(nonAdditive.name, source, adapter);
  const selectedWindowDimension = selectedDimensions.find((value) => {
    const reference = splitDimensionReference(value);
    return reference.name === nonAdditive.name || (reference.name === "metric_time" && nonAdditive.name === aggTimeDimension);
  });
  const windowGroupExpressions = nonAdditive.windowGroupings.map((name) => entityFor(`@entity:${name}`, source, adapter).expression);
  if (selectedWindowDimension) windowGroupExpressions.push(dimensionFor(selectedWindowDimension, source, adapter).expression);

  const latestAlias = adapter.quote("mf_non_additive_latest");
  const latestTimeName = "__mf_latest_time";
  const latestKeyNames = windowGroupExpressions.map((_expression, index) => `__mf_window_key_${index}`);
  const latestSelect = [
    ...windowGroupExpressions.map((groupExpression, index) => `${groupExpression} AS ${adapter.quote(latestKeyNames[index]!)}`),
    `${nonAdditive.windowChoice.toUpperCase()}(${nonAdditiveTime.expression}) AS ${adapter.quote(latestTimeName)}`,
  ];
  const inputFilters = [...request.where, ...expression.filters].map((filter) => resolveFilterExpression(filter, source, adapter)).filter(Boolean);
  const aggTimeExpression = dimensionFor(aggTimeDimension, source, adapter).expression;
  if (request.startTime !== undefined) inputFilters.push(`${aggTimeExpression} >= ${quoteString(request.startTime)}`);
  if (request.endTime !== undefined) inputFilters.push(`${aggTimeExpression} <= ${quoteString(request.endTime)}`);

  let latestSql = `SELECT\n  ${latestSelect.join(",\n  ")}\nFROM ${source.relation} AS ${adapter.quote(source.alias)}${source.joins}`;
  if (inputFilters.length > 0) latestSql += `\nWHERE ${inputFilters.map((filter) => `(${filter})`).join(" AND ")}`;
  if (windowGroupExpressions.length > 0) latestSql += `\nGROUP BY ${windowGroupExpressions.map((_value, index) => String(index + 1)).join(", ")}`;

  const latestTime = `${latestAlias}.${adapter.quote(latestTimeName)}`;
  const predicates = [`${nonAdditiveTime.expression} = ${latestTime}`];
  for (let index = 0; index < windowGroupExpressions.length; index += 1) {
    const left = windowGroupExpressions[index]!;
    const right = `${latestAlias}.${adapter.quote(latestKeyNames[index]!)}`;
    predicates.push(`(${left} = ${right} OR (${left} IS NULL AND ${right} IS NULL))`);
  }
  const semiAdditiveJoin = `\nINNER JOIN (\n${latestSql
    .split("\n")
    .map((line) => `  ${line}`)
    .join("\n")}\n) AS ${latestAlias} ON ${predicates.join(" AND ")}`;

  const dimensions = selectedDimensions.map((value) => dimensionFor(value, source, adapter));
  const select = dimensions.map((dimension) => `${dimension.expression} AS ${adapter.quote(dimension.outputName)}`);
  select.push(`${renderMetricExpression(expression, source, adapter)} AS ${adapter.quote(selectedMetricName)}`);
  const where = [...request.where, ...expression.filters].map((filter) => resolveFilterExpression(filter, source, adapter)).filter(Boolean);
  if (request.startTime !== undefined) where.push(`${aggTimeExpression} >= ${quoteString(request.startTime)}`);
  if (request.endTime !== undefined) where.push(`${aggTimeExpression} <= ${quoteString(request.endTime)}`);

  let sql = `SELECT\n  ${select.join(",\n  ")}\nFROM ${source.relation} AS ${adapter.quote(source.alias)}${source.joins}${semiAdditiveJoin}`;
  if (where.length > 0) sql += `\nWHERE ${where.map((filter) => `(${filter})`).join(" AND ")}`;
  if (dimensions.length > 0) sql += `\nGROUP BY ${dimensions.map((_dimension, index) => String(index + 1)).join(", ")}`;
  const orderBy = resolveOrderBy(request.orderBy, selectedDimensions, [selectedMetricName], adapter);
  if (orderBy.length > 0) sql += `\nORDER BY ${orderBy.join(", ")}`;
  if (request.limit !== undefined) {
    if (!Number.isSafeInteger(request.limit) || request.limit < 0) throw new DbtError("--limit must be a non-negative integer", { code: "CLI_USAGE" });
    sql += `\nLIMIT ${request.limit}`;
  }
  return {
    sql,
    metrics: [selectedMetricName],
    groupBy: selectedDimensions,
    sourceRelation: source.relation,
    dataflow: [
      {
        metric: metric.metric.name,
        semanticModel: metric.semanticModel.name,
        model: metric.semanticModel.modelUniqueId,
        measure: metric.measureName,
      },
    ],
  };
}

function planMetricFlowExpressions(
  request: MetricFlowQueryRequest,
  expressions: MetricExpression[],
  selectedMetricNames: string[],
  discovered: DiscoveredProject,
  adapter: DbtAdapter,
): MetricFlowQueryPlan {
  const metrics = expressions.map((expression) => expression.metric);
  const resolvedById = new Map<string, ResolvedMetric>();
  for (const expression of expressions) {
    for (const resolved of collectSimpleMetrics(expression))
      resolvedById.set(`${resolved.metric.uniqueId}:${resolved.semanticModel.uniqueId}:${resolved.measureName}`, resolved);
  }
  const resolved = [...resolvedById.values()];
  const leaves = expressions.flatMap((expression) => collectMetricLeaves(expression));
  const selectedDimensions = [...new Set(request.groupBy.map((value) => value.trim()).filter(Boolean))];
  if (expressions.length > 1 && expressions.some(containsNonAdditiveDimension)) {
    return planCombinedMetricFlowQuery(
      request,
      metrics.map((metric) => `${metric.packageName}.${metric.name}`),
      selectedDimensions,
      selectedMetricNames,
      discovered,
      adapter,
    );
  }
  if (expressions.some(containsConversion)) {
    if (expressions.length > 1) {
      return planCombinedMetricFlowQuery(
        request,
        metrics.map((metric) => `${metric.packageName}.${metric.name}`),
        selectedDimensions,
        selectedMetricNames,
        discovered,
        adapter,
      );
    }
    return planMetricExpressionWithConversions(request, expressions[0]!, selectedMetricNames[0]!, selectedDimensions, discovered, adapter);
  }
  if (expressions.some(containsMetricOffset)) {
    if (expressions.length > 1) {
      return planCombinedMetricFlowQuery(
        request,
        metrics.map((metric) => `${metric.packageName}.${metric.name}`),
        selectedDimensions,
        selectedMetricNames,
        discovered,
        adapter,
      );
    }
    return planMetricExpressionWithOffsets(request, expressions[0]!, selectedMetricNames[0]!, [], selectedDimensions, discovered, adapter);
  }
  if (expressions.some(containsCumulative)) {
    const nestedCumulative = expressions.some((expression) => containsCumulative(expression) && expression.kind !== "cumulative");
    if (nestedCumulative) {
      if (expressions.length === 1 && expressions[0]?.kind === "derived") {
        return planMetricExpressionWithOffsets(request, expressions[0], selectedMetricNames[0]!, [], selectedDimensions, discovered, adapter);
      }
      if (expressions.length > 1) {
        return planCombinedMetricFlowQuery(
          request,
          metrics.map((metric) => `${metric.packageName}.${metric.name}`),
          selectedDimensions,
          selectedMetricNames,
          discovered,
          adapter,
        );
      }
      throw new DbtError("Cumulative metrics can be composed inside derived metrics when their input metric is simple", {
        code: "UNSUPPORTED_CUMULATIVE_QUERY_SHAPE",
      });
    }
    if (expressions.length === 1) {
      const expression = expressions[0]!;
      if (expression.kind !== "cumulative")
        throw new DbtError("Cumulative metric planning requires a cumulative root metric", { code: "UNSUPPORTED_CUMULATIVE_QUERY_SHAPE" });
      const hasMetricTime = request.groupBy.some((value) => splitDimensionReference(value).name === "metric_time");
      return hasMetricTime
        ? planCumulativeMetricFlowQuery(request, expression, selectedMetricNames[0]!, selectedDimensions, discovered, adapter)
        : planCumulativeScalarMetricFlowQuery(request, expression, selectedMetricNames[0]!, selectedDimensions, discovered, adapter);
    }
    return planCombinedMetricFlowQuery(
      request,
      metrics.map((metric) => `${metric.packageName}.${metric.name}`),
      selectedDimensions,
      selectedMetricNames,
      discovered,
      adapter,
    );
  }
  if (expressions.some(containsNonAdditiveDimension)) {
    if (expressions.length !== 1) throw new DbtError("Non-additive metric planning requires separate metric queries", { code: "INVALID_METRIC_PLAN" });
    const expression = expressions[0]!;
    if (expression.kind === "simple") {
      return planNonAdditiveSimpleMetricQuery(request, expression, selectedMetricNames[0]!, selectedDimensions, discovered, adapter);
    }
    return planMetricExpressionWithOffsets(request, expression, selectedMetricNames[0]!, [], selectedDimensions, discovered, adapter);
  }
  if (expressions.some(containsSimpleMetricTimeSpineJoin)) {
    if (expressions.length > 1) {
      return planCombinedMetricFlowQuery(
        request,
        metrics.map((metric) => `${metric.packageName}.${metric.name}`),
        selectedDimensions,
        selectedMetricNames,
        discovered,
        adapter,
      );
    }
    return planMetricExpressionWithTimeSpine(request, expressions[0]!, selectedMetricNames[0]!, selectedDimensions, discovered, adapter);
  }
  const metricFilters = expressions.flatMap((expression) => collectMetricFilters(expression));
  const timeDimensions = resolved.map((entry) => entry.aggTimeDimension).filter((name): name is string => name !== undefined);
  const requiredDimensions = [
    ...selectedDimensions,
    ...(request.startTime !== undefined || request.endTime !== undefined ? timeDimensions : []),
    ...semanticReferencesInFilters([...request.where, ...metricFilters]),
  ];
  const leafModelIds = new Set(leaves.map((leaf) => leaf.resolved.semanticModel.modelUniqueId));
  if (leafModelIds.size > 1) {
    return planMultiModelMetricFlowQuery(request, expressions, leaves, resolved, selectedDimensions, selectedMetricNames, discovered, adapter);
  }
  const source = sourceFor(resolved, discovered, adapter, requiredDimensions);
  const dimensions = selectedDimensions.map((value) => dimensionFor(value, source, adapter));
  const select = dimensions.map((dimension) => `${dimension.expression} AS ${adapter.quote(dimension.outputName)}`);
  const metricSql = expressions.map(
    (expression, index) => `${renderMetricExpression(expression, source, adapter)} AS ${adapter.quote(selectedMetricNames[index]!)}`,
  );
  select.push(...metricSql);

  const where = request.where.map((filter) => resolveFilterExpression(filter, source, adapter)).filter(Boolean);
  const timeNames = new Set(timeDimensions);
  if (request.startTime !== undefined || request.endTime !== undefined) {
    if (timeNames.size !== 1)
      throw new DbtError("A single, consistent aggregation-time dimension is required for --start-time or --end-time", {
        code: "METRICFLOW_TIME_DIMENSION_REQUIRED",
      });
    const timeName = [...timeNames][0]!;
    const timeDimension = dimensionFor(timeName, source, adapter).expression;
    if (request.startTime !== undefined) where.push(`${timeDimension} >= ${quoteString(request.startTime)}`);
    if (request.endTime !== undefined) where.push(`${timeDimension} <= ${quoteString(request.endTime)}`);
  }

  let sql = `SELECT\n  ${select.join(",\n  ")}\nFROM ${source.relation} AS ${adapter.quote(source.alias)}${source.joins}`;
  if (where.length > 0) sql += `\nWHERE ${where.map((filter) => `(${filter})`).join(" AND ")}`;
  if (dimensions.length > 0) sql += `\nGROUP BY ${dimensions.map((_dimension, index) => String(index + 1)).join(", ")}`;
  const orderBy = resolveOrderBy(request.orderBy, selectedDimensions, selectedMetricNames, adapter);
  if (orderBy.length > 0) sql += `\nORDER BY ${orderBy.join(", ")}`;
  if (request.limit !== undefined) {
    if (!Number.isSafeInteger(request.limit) || request.limit < 0) throw new DbtError("--limit must be a non-negative integer", { code: "CLI_USAGE" });
    sql += `\nLIMIT ${request.limit}`;
  }

  return {
    sql,
    metrics: selectedMetricNames,
    groupBy: selectedDimensions,
    sourceRelation: source.relation,
    dataflow: resolved.map((entry) => ({
      metric: entry.metric.name,
      semanticModel: entry.semanticModel.name,
      model: entry.semanticModel.modelUniqueId,
      measure: entry.measureName,
    })),
  };
}

export function planMetricFlowQuery(request: MetricFlowQueryRequest, discovered: DiscoveredProject, adapter: DbtAdapter): MetricFlowQueryPlan {
  if (request.metrics.length === 0) throw new DbtError("MetricFlow query requires at least one metric or --saved-query", { code: "CLI_USAGE" });
  const metricIds = new Set<string>();
  const metrics = request.metrics
    .map((name) => resolveMetric(name, discovered))
    .filter((metric) => {
      if (metricIds.has(metric.uniqueId)) return false;
      metricIds.add(metric.uniqueId);
      return true;
    });
  const expressions = metrics.map((metric) => buildMetricExpression(metric, discovered));
  const metricNameCounts = new Map<string, number>();
  for (const metric of metrics) metricNameCounts.set(metric.name, (metricNameCounts.get(metric.name) ?? 0) + 1);
  const selectedMetricNames = metrics.map((metric) => (metricNameCounts.get(metric.name) === 1 ? metric.name : `${metric.packageName}.${metric.name}`));
  return planMetricFlowExpressions(request, expressions, selectedMetricNames, discovered, adapter);
}

export function metricFlowCatalog(
  discovered: DiscoveredProject,
  selectedMetricNames: string[] = [],
): { metrics: MetricDefinition[]; semanticModels: SemanticModelDefinition[] } {
  const selected = selectedMetricNames.length > 0 ? selectedMetricNames.map((name) => resolveMetric(name, discovered)) : discovered.metrics;
  const seenMetrics = new Set<string>();
  const metrics = selected.filter((metric) => {
    if (seenMetrics.has(metric.uniqueId)) return false;
    seenMetrics.add(metric.uniqueId);
    return true;
  });
  const rootModelsById = new Map(metrics.flatMap((metric) => metricSemanticModels(metric, discovered).map((model) => [model.uniqueId, model] as const)));
  const rootModels = [...rootModelsById.values()];
  const semanticModels =
    selectedMetricNames.length === 0
      ? discovered.semanticModels
      : discovered.semanticModels.filter((model) =>
          rootModels.some((root) => {
            try {
              return joinStepsBetween([root], model, discovered.semanticModels) !== undefined;
            } catch (error) {
              if (error instanceof DbtError && error.code === "AMBIGUOUS_SEMANTIC_JOIN") return false;
              throw error;
            }
          }),
        );
  return { metrics, semanticModels };
}

export function planDimensionValuesQuery(
  dimensionName: string,
  metrics: string[],
  where: string[],
  discovered: DiscoveredProject,
  adapter: DbtAdapter,
  options: { startTime?: string; endTime?: string } = {},
): string {
  if (metrics.length === 0) throw new DbtError("MetricFlow dimension-values requires --metrics", { code: "CLI_USAGE" });
  const expressions = metrics.map((name) => buildMetricExpression(resolveMetric(name, discovered), discovered));
  const resolvedById = new Map<string, ResolvedMetric>();
  for (const expression of expressions) {
    for (const resolved of collectSimpleMetrics(expression))
      resolvedById.set(`${resolved.metric.uniqueId}:${resolved.semanticModel.uniqueId}:${resolved.measureName}`, resolved);
  }
  const resolved = [...resolvedById.values()];
  const leaves = expressions.flatMap((expression) => collectMetricLeaves(expression));
  const metricsByModel = new Map<string, ResolvedMetric[]>();
  for (const entry of resolved) {
    const entries = metricsByModel.get(entry.semanticModel.modelUniqueId) ?? [];
    entries.push(entry);
    metricsByModel.set(entry.semanticModel.modelUniqueId, entries);
  }
  const queries: string[] = [];
  for (const [modelId, modelMetrics] of metricsByModel) {
    const metricFilters = leaves
      .filter((leaf) => leaf.resolved.semanticModel.modelUniqueId === modelId)
      .flatMap((leaf) => [leaf.resolved.measureFilter, leaf.resolved.metricFilter, ...leaf.filters].filter((filter): filter is string => filter !== undefined));
    const timeDimensions = new Set(modelMetrics.map((entry) => entry.aggTimeDimension).filter((name): name is string => name !== undefined));
    const requiredDimensions = [
      dimensionName,
      ...(options.startTime !== undefined || options.endTime !== undefined ? [...timeDimensions] : []),
      ...semanticReferencesInFilters([...where, ...metricFilters]),
    ];
    const source = sourceFor(modelMetrics, discovered, adapter, requiredDimensions);
    const dimension = dimensionFor(dimensionName, source, adapter);
    const filterSql = where.map((filter) => resolveFilterExpression(filter, source, adapter));
    if (options.startTime !== undefined || options.endTime !== undefined) {
      if (timeDimensions.size !== 1)
        throw new DbtError(`A single aggregation-time dimension is required for metrics backed by ${source.node.name}`, {
          code: "METRICFLOW_TIME_DIMENSION_REQUIRED",
        });
      const timeDimension = dimensionFor([...timeDimensions][0]!, source, adapter).expression;
      if (options.startTime !== undefined) filterSql.push(`${timeDimension} >= ${quoteString(options.startTime)}`);
      if (options.endTime !== undefined) filterSql.push(`${timeDimension} <= ${quoteString(options.endTime)}`);
    }
    let sql = `SELECT DISTINCT ${dimension.expression} AS ${adapter.quote(dimension.outputName)}\nFROM ${source.relation} AS ${adapter.quote(source.alias)}${source.joins}`;
    if (filterSql.length > 0) sql += `\nWHERE ${filterSql.map((filter) => `(${filter})`).join(" AND ")}`;
    queries.push(sql);
  }
  const union = queries.join("\nUNION ALL\n");
  if (queries.length === 1) return `${union}\nORDER BY 1`;
  return `SELECT DISTINCT ${adapter.quote(dimensionName)}\nFROM (\n${union
    .split("\n")
    .map((line) => `  ${line}`)
    .join("\n")}\n) AS ${adapter.quote("mf_dimension_values")}\nORDER BY 1`;
}
