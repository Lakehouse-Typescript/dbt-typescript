import type { DbtAdapter, RelationParts } from "./types.js";

export function relationTypeForMaterialization(materialized: unknown): string {
  switch (materialized) {
    case "metric_view":
    case "materialized_view":
    case "dictionary":
    case "streaming_table":
      return materialized;
    case "view":
    case "external":
    case "table_function":
      return "view";
    default:
      return "table";
  }
}

export interface RelationQuotePolicy {
  database: boolean;
  schema: boolean;
  identifier: boolean;
}

export interface RelationIncludePolicy {
  database: boolean;
  schema: boolean;
  identifier: boolean;
}

export interface DbtRelationOptions {
  adapter?: DbtAdapter;
  type?: string | null;
  quotePolicy?: Partial<RelationQuotePolicy>;
  includePolicy?: Partial<RelationIncludePolicy>;
  renderedName?: string;
  limit?: number;
  emptyAliasMarker?: string;
  emptyRelationMarker?: string;
}

function quotedFallback(value: string): string {
  return '"' + value.replaceAll('"', '""') + '"';
}

export class DbtRelation {
  readonly database: string | null;
  readonly schema: string | null;
  readonly identifier: string;
  readonly name: string;
  readonly table: string;
  readonly type: string | null;
  readonly quote_policy: RelationQuotePolicy;
  readonly include_policy: RelationIncludePolicy;
  readonly limit: number | undefined;
  readonly emptyAliasMarker: string | undefined;
  readonly emptyRelationMarker: string | undefined;
  readonly is_table: boolean;
  readonly is_view: boolean;
  readonly is_materialized_view: boolean;
  readonly is_dictionary: boolean;
  readonly is_metric_view: boolean;
  readonly is_streaming_table: boolean;
  readonly is_dynamic_table: boolean;
  readonly is_interactive_table: boolean;
  readonly is_cte: boolean;

  protected readonly adapter: DbtAdapter | undefined;
  private readonly renderedName: string | undefined;

  constructor(parts: RelationParts, options: DbtRelationOptions = {}) {
    this.database = parts.database ?? null;
    this.schema = parts.schema ?? null;
    this.identifier = parts.identifier;
    this.name = parts.identifier;
    this.table = parts.identifier;
    this.type = options.type ?? null;
    this.quote_policy = { database: true, schema: true, identifier: true, ...options.quotePolicy };
    this.include_policy = { database: true, schema: true, identifier: true, ...options.includePolicy };
    this.limit = options.limit;
    this.emptyAliasMarker = options.emptyAliasMarker;
    this.emptyRelationMarker = options.emptyRelationMarker;
    const normalizedType = this.type?.toLowerCase() ?? "";
    this.is_cte = normalizedType === "cte";
    this.is_view = normalizedType === "view" || normalizedType === "table_function" || normalizedType === "metric_view";
    this.is_materialized_view = normalizedType === "materialized_view" || normalizedType === "materialized view";
    this.is_dictionary = normalizedType === "dictionary";
    this.is_metric_view = normalizedType === "metric_view" || normalizedType === "metric view";
    this.is_streaming_table = normalizedType === "streaming_table" || normalizedType === "streaming table";
    this.is_dynamic_table = normalizedType === "dynamic_table" || normalizedType === "dynamic table";
    this.is_interactive_table = normalizedType === "interactive_table" || normalizedType === "interactive table";
    this.is_table = normalizedType === "table" || this.is_interactive_table || this.is_streaming_table;
    this.adapter = options.adapter;
    this.renderedName = options.renderedName;
  }

  get path(): RelationParts {
    const parts: RelationParts = { identifier: this.identifier };
    if (this.database !== null) parts.database = this.database;
    if (this.schema !== null) parts.schema = this.schema;
    return parts;
  }

  render(): string {
    const relation = this.renderedName ?? this.renderIncluded(this.include_policy);
    return this.limit === undefined ? relation : this.render_limited(this.limit, relation);
  }

  include(options: Partial<RelationIncludePolicy> = {}): string {
    const include = { ...this.include_policy, ...options };
    const samePolicy =
      include.database === this.include_policy.database &&
      include.schema === this.include_policy.schema &&
      include.identifier === this.include_policy.identifier;
    const relation = samePolicy && this.renderedName !== undefined ? this.renderedName : this.renderIncluded(include);
    return this.limit === undefined ? relation : this.render_limited(this.limit, relation);
  }

  render_limited(limit = this.limit ?? 0, relation = this.renderedName ?? this.renderIncluded(this.include_policy)): string {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError("Relation limit must be a non-negative integer");
    const where = limit === 0 ? " WHERE FALSE" : "";
    const alias =
      this.emptyAliasMarker !== undefined
        ? ` AS ${this.emptyAliasMarker}`
        : this.adapter?.type === "postgres" || this.adapter?.type === "redshift"
          ? " AS __dbt_limit_subq"
          : "";
    return `(SELECT * FROM ${relation}${where} LIMIT ${limit})${alias}`;
  }

  incorporate(
    options: {
      path?: Partial<RelationParts>;
      type?: string | null;
      quote_policy?: Partial<RelationQuotePolicy>;
      include_policy?: Partial<RelationIncludePolicy>;
    } = {},
  ): DbtRelation {
    const path = options.path ?? {};
    const parts: RelationParts = {
      database: path.database === undefined ? this.database : path.database,
      identifier: path.identifier ?? this.identifier,
    };
    const schema = path.schema === undefined ? this.schema : path.schema;
    if (schema !== null) parts.schema = schema;
    return new DbtRelation(parts, {
      ...(this.adapter ? { adapter: this.adapter } : {}),
      type: options.type === undefined ? this.type : options.type,
      quotePolicy: { ...this.quote_policy, ...options.quote_policy },
      includePolicy: { ...this.include_policy, ...options.include_policy },
      ...(this.limit !== undefined ? { limit: this.limit } : {}),
      ...(this.emptyAliasMarker !== undefined ? { emptyAliasMarker: this.emptyAliasMarker } : {}),
      ...(this.emptyRelationMarker !== undefined ? { emptyRelationMarker: this.emptyRelationMarker } : {}),
    });
  }

  replace_path(options: Partial<RelationParts> = {}): DbtRelation {
    return this.incorporate({ path: options });
  }

  matches(other: unknown): boolean {
    if (typeof other !== "object" || other === null) return false;
    const candidate = other as Record<string, unknown>;
    const identifier = candidate.identifier ?? candidate.name ?? candidate.table;
    if (identifier !== undefined && identifier !== this.identifier) return false;
    if (Object.hasOwn(candidate, "database") && (candidate.database ?? null) !== this.database) return false;
    if (Object.hasOwn(candidate, "schema") && (candidate.schema ?? null) !== this.schema) return false;
    return identifier !== undefined || Object.hasOwn(candidate, "database") || Object.hasOwn(candidate, "schema");
  }

  private renderIncluded(include: RelationIncludePolicy): string {
    const database = include.database ? this.database : null;
    const schema = include.schema ? this.schema : null;
    const identifier = include.identifier ? this.identifier : null;
    const parts: RelationParts = { identifier: identifier ?? "" };
    if (database !== null) parts.database = database;
    if (schema !== null) parts.schema = schema;
    const allQuoted = (!database || this.quote_policy.database) && (!schema || this.quote_policy.schema) && (!identifier || this.quote_policy.identifier);
    if (this.adapter && identifier && allQuoted) return this.adapter.renderRelation(parts);
    const values: Array<[string | null, boolean]> = [
      [database, this.quote_policy.database],
      [schema, this.quote_policy.schema],
      [identifier, this.quote_policy.identifier],
    ];
    return values
      .filter((entry): entry is [string, boolean] => typeof entry[0] === "string" && entry[0].length > 0)
      .map(([value, shouldQuote]) => (shouldQuote ? (this.adapter?.quote(value) ?? quotedFallback(value)) : value))
      .join(".");
  }

  toString(): string {
    return this.emptyRelationMarker ?? this.render();
  }
}

export class DbtEventTimeRelation extends DbtRelation {
  private readonly eventTime: string;
  private readonly windows: readonly { eventTimeStart: string; eventTimeEnd: string }[];
  private readonly quoteIdentifier: (identifier: string) => string;

  constructor(
    parts: RelationParts,
    options: DbtRelationOptions,
    eventTime: string,
    windows: readonly { eventTimeStart: string; eventTimeEnd: string }[],
    quoteIdentifier: (identifier: string) => string,
  ) {
    super(parts, options);
    this.eventTime = eventTime;
    this.windows = windows;
    this.quoteIdentifier = quoteIdentifier;
  }

  override toString(): string {
    if (this.emptyRelationMarker !== undefined) return this.emptyRelationMarker;
    const column = this.quoteIdentifier(this.eventTime);
    if (this.windows.length === 0) return this.render();
    const predicates = this.windows.map((window) => {
      if (this.adapter?.renderEventTimePredicate) return this.adapter.renderEventTimePredicate(column, window);
      const start = window.eventTimeStart.replaceAll("'", "''");
      const end = window.eventTimeEnd.replaceAll("'", "''");
      return `${column} >= '${start}' and ${column} < '${end}'`;
    });
    const relation = `(select * from ${this.render()} where ${predicates.join(" and ")})`;
    return this.emptyAliasMarker === undefined ? relation : `${relation} AS ${this.emptyAliasMarker}`;
  }
}

export class DbtColumn {
  readonly name: string;
  readonly column: string;
  readonly data_type: string;
  readonly dtype: string;
  readonly quoted: string;
  readonly char_size?: number;
  readonly numeric_precision?: number;
  readonly numeric_scale?: number;

  constructor(name: string, type: string, quote: (identifier: string) => string = quotedFallback) {
    this.name = name;
    this.column = name;
    this.data_type = type;
    this.dtype = type
      .replace(/\([^)]*\)/g, "")
      .trim()
      .toLowerCase();
    this.quoted = quote(name);
    const characterSize = /(?:char(?:acter)? varying|varchar|nvarchar|nchar|character)\s*\((\d+)\)/i.exec(type);
    if (characterSize?.[1]) this.char_size = Number(characterSize[1]);
    const numericSize = /(?:numeric|decimal|number)\s*\((\d+)(?:\s*,\s*(\d+))?\)/i.exec(type);
    if (numericSize?.[1]) {
      this.numeric_precision = Number(numericSize[1]);
      this.numeric_scale = Number(numericSize[2] ?? 0);
    }
  }

  is_string(): boolean {
    return /char|text|string|uuid|clob|citext/i.test(this.dtype);
  }

  is_integer(): boolean {
    return /^(?:tinyint|smallint|int2|integer|int|int4|bigint|int8|serial|bigserial|unsigned|hugeint|uhugeint)$/.test(this.dtype);
  }

  is_float(): boolean {
    return /^(?:float|float4|float8|real|double|double precision)$/.test(this.dtype);
  }

  is_numeric(): boolean {
    return /^(?:numeric|decimal|number)$/.test(this.dtype);
  }

  is_number(): boolean {
    return this.is_integer() || this.is_float() || this.is_numeric() || this.dtype === "money";
  }

  string_type(type = this.dtype, size = this.char_size): string {
    return size === undefined ? type : type + "(" + size + ")";
  }

  numeric_type(type = this.dtype, precision = this.numeric_precision, scale = this.numeric_scale): string {
    if (precision === undefined) return type;
    return type + "(" + precision + (scale === undefined ? "" : "," + scale) + ")";
  }

  toString(): string {
    return this.name;
  }
}

export function expandedColumnType(sourceType: string, targetType: string): string | undefined {
  const source = new DbtColumn("source", sourceType);
  const target = new DbtColumn("target", targetType);
  if (source.is_string() && target.is_string()) {
    if (source.char_size === undefined && target.char_size !== undefined) return source.data_type;
    if (source.char_size !== undefined && target.char_size !== undefined && source.char_size > target.char_size) {
      return target.string_type(target.dtype, source.char_size);
    }
    return undefined;
  }
  if (!source.is_numeric() || !target.is_numeric()) return undefined;
  if (source.numeric_precision === undefined) {
    return target.numeric_precision === undefined ? undefined : source.data_type;
  }
  if (target.numeric_precision === undefined) return undefined;
  const sourceScale = source.numeric_scale ?? 0;
  const targetScale = target.numeric_scale ?? 0;
  const sourceIntegerDigits = source.numeric_precision - sourceScale;
  const targetIntegerDigits = target.numeric_precision - targetScale;
  if (sourceIntegerDigits <= targetIntegerDigits && sourceScale <= targetScale) return undefined;
  const scale = Math.max(sourceScale, targetScale);
  const precision = Math.max(sourceIntegerDigits, targetIntegerDigits) + scale;
  return target.numeric_type(target.dtype, precision, scale);
}
