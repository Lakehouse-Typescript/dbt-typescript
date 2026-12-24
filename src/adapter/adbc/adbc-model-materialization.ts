import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { DbtError } from "../../core/errors.js";
import { enabled, mapping, optionMap, stringList, stringValue } from "./adbc-profile-options.js";
import { renderContractTableSchema } from "../../core/model-contract.js";
import { emitDbtWarning } from "../../core/warnings.js";
import { incrementalMergeUpdateColumns, resolveIncrementalPredicates } from "../incremental-config.js";
import type { AthenaAwsResources, AthenaGlueRelation } from "./athena-aws.js";
import type {
  DbtAdapter,
  DbtAdapterColumn,
  DbtIncrementalStrategySqlRenderer,
  DbtMicrobatchExecution,
  DbtModelConstraintSupport,
  DbtModelContract,
  DbtProfile,
  Materialization,
  ModelConfig,
  QueryResult,
  RelationParts,
} from "../../core/types.js";
import {
  type SnowflakeDynamicTableConfig,
  type SnowflakeDynamicTableState,
  type SnowflakeInteractiveTableConfig,
  type SnowflakeInteractiveTableState,
  type DatabricksLakeflowRelationConfig,
  type DatabricksLakeflowRelationState,
  type BigQueryMaterializedViewConfig,
  stringMap,
  sortedStringMap,
  bigQueryIntervalSignature,
  stringLiteral,
  clickhouseDoubleQuotedString,
  snowflakeTargetLag,
  snowflakeInteractiveTargetLag,
  normalizeSnowflakeTargetLag,
  normalizeSnowflakeWarehouse,
  snowflakeWarehouseIdentifier,
  optionalSnowflakeConfigValue,
  normalizeSnowflakeClusterBy,
  normalizeSnowflakeImmutableWhere,
  normalizeSnowflakeBaseLocation,
  cleanSql,
  withSqlHeader,
  yamlQuoteBacktickSources,
  metricViewYamlFingerprint,
  databricksConfigMap,
  databricksRefreshScheduleSql,
  canonicalDatabricksRefreshSchedule,
  parseDatabricksRefreshSchedule,
  databricksLakeflowRelationConfig,
  normalizeDatabricksSql,
  databricksStreamingQueryFromCreateSql,
  databricksStringArrayValue,
} from "./adbc-adapter-helpers.js";

const requireAthenaModule = createRequire(import.meta.url);

function loadAthenaResources(): typeof import("./athena-aws.js") {
  try {
    return requireAthenaModule("./athena-aws.js") as typeof import("./athena-aws.js");
  } catch (error) {
    const failure = error as NodeJS.ErrnoException;
    if (failure.code === "MODULE_NOT_FOUND" && failure.message.includes("@aws-sdk/")) {
      throw new DbtError("Install the Athena AWS SDK packages to use Athena resource operations", {
        code: "MISSING_ADAPTER_DEPENDENCY",
        cause: error,
      });
    }
    throw error;
  }
}

export type AdbcModelMaterializationContext = Pick<
  DbtAdapter,
  "type" | "quote" | "renderRelation" | "getRelationMetadata" | "getColumnsInRelation" | "createSchema" | "renameRelation"
> & {
  dropRelation(relation: RelationParts, config?: ModelConfig | Record<string, unknown>): Promise<void>;
  getColumnsInQuery: NonNullable<DbtAdapter["getColumnsInQuery"]>;
  getModelConstraintSupport(constraintType: string): DbtModelConstraintSupport;
  readonly supportsModelConstraints: boolean;
  readonly profile: DbtProfile | undefined;
  readonly projectFlags: Readonly<Record<string, unknown>>;
  readonly userSettingsFlags: Readonly<Record<string, unknown>>;
  athenaAwsResources: AthenaAwsResources | undefined;
  readonly clickhouseDatabaseEngineCache: Map<string, string | null>;
  readonly clickhouseHasLightweightDeletes: boolean;
  readonly clickhouseUsesLightweightDeletes: boolean;
  clickhouseServerVersionPromise: Promise<string> | undefined;
  databricksIcebergCapabilityPromise: Promise<void> | undefined;
  execute: DbtAdapter["execute"];
  bigQueryApiRequest(url: string, init?: RequestInit): Promise<Record<string, unknown>>;
  defaultDatabase(): string | null;
  defaultSchema(): string | null;
  quoteRelationPart(identifier: string, part: "database" | "schema" | "identifier"): string;
  relationPartIsQuoted(part: "database" | "schema" | "identifier", identifier?: string): boolean;
};

export class AdbcModelMaterialization {
  constructor(private readonly context: AdbcModelMaterializationContext) {}

  private projectBooleanFlag(name: string): boolean {
    const projectValue = this.context.projectFlags[name];
    if (typeof projectValue === "boolean") return projectValue;
    return this.context.userSettingsFlags[name] === true;
  }

  athenaTableType(config?: ModelConfig | Record<string, unknown>): "hive" | "iceberg" {
    const configured = (stringValue(config?.table_type ?? config?.tableType) ?? "hive").toLowerCase();
    if (configured !== "hive" && configured !== "iceberg") {
      throw new DbtError(`Athena table_type must be hive or iceberg, received ${JSON.stringify(configured)}`, { code: "INVALID_MODEL_CONFIG" });
    }
    return configured;
  }

  athenaTableLocation(relation: RelationParts, config?: ModelConfig | Record<string, unknown>, temporary = false): string {
    const target = this.context.profile?.target;
    const options = optionMap(target?.adbc_options ?? target?.adbcOptions);
    const explicitLocation = temporary ? undefined : stringValue(config?.external_location ?? config?.externalLocation);
    if (explicitLocation && this.athenaTableType(config) === "iceberg") {
      throw new DbtError("Athena external_location cannot be used with table_type iceberg", { code: "INVALID_MODEL_CONFIG" });
    }
    const dataDirectory = stringValue(config?.s3_data_dir ?? config?.s3DataDir ?? target?.s3_data_dir ?? target?.s3DataDir);
    const temporaryDirectory = temporary
      ? stringValue(config?.s3_tmp_table_dir ?? config?.s3TmpTableDir ?? target?.s3_tmp_table_dir ?? target?.s3TmpTableDir)
      : undefined;
    const stagingDirectory = stringValue(
      target?.s3_staging_dir ?? target?.s3StagingDir ?? target?.output_location ?? options["athena.statement.output_location"],
    );
    const root = explicitLocation ?? temporaryDirectory ?? dataDirectory ?? stagingDirectory;
    if (!root || !/^s3:\/\/[^/]+(?:\/.*)?$/i.test(root)) {
      throw new DbtError("Athena tables require s3_staging_dir or s3_data_dir with an S3 URI", { code: "INVALID_PROFILE" });
    }
    const rootWithTablePrefix = explicitLocation || temporaryDirectory || dataDirectory ? root : `${root.replace(/\/+$/, "")}/tables`;
    if (explicitLocation) return `${rootWithTablePrefix.replace(/\/+$/, "")}/`;
    const schema = relation.schema ?? this.context.profile?.schema ?? "default";
    const naming = (
      stringValue(config?.s3_data_naming ?? config?.s3DataNaming ?? target?.s3_data_naming ?? target?.s3DataNaming) ?? "schema_table_unique"
    ).toLowerCase();
    const table = relation.identifier;
    const pathParts =
      naming === "unique"
        ? [randomUUID()]
        : naming === "table"
          ? [table]
          : naming === "table_unique"
            ? [table, randomUUID()]
            : naming === "schema_table"
              ? [schema, table]
              : naming === "schema_table_unique"
                ? [schema, table, randomUUID()]
                : undefined;
    if (!pathParts) {
      throw new DbtError(`Athena s3_data_naming ${JSON.stringify(naming)} is not supported`, { code: "INVALID_MODEL_CONFIG" });
    }
    return `${rootWithTablePrefix.replace(/\/+$/, "")}/${pathParts.map(encodeURIComponent).join("/")}/`;
  }

  async athenaCtasOptions(relation: RelationParts, config?: ModelConfig): Promise<string> {
    const tableType = this.athenaTableType(config);
    const format = (stringValue(config?.format) ?? "PARQUET").toUpperCase();
    if (!["PARQUET", "ORC", "AVRO", "JSON", "TEXTFILE"].includes(format)) {
      throw new DbtError(`Athena format ${JSON.stringify(format)} is not supported`, { code: "INVALID_MODEL_CONFIG" });
    }
    if (tableType === "iceberg" && !["PARQUET", "ORC", "AVRO"].includes(format)) {
      throw new DbtError(`Athena Iceberg format ${JSON.stringify(format)} is not supported`, { code: "INVALID_MODEL_CONFIG" });
    }
    if (tableType === "iceberg" && stringValue(config?.external_location ?? config?.externalLocation)) {
      throw new DbtError("Athena external_location cannot be used with table_type iceberg", { code: "INVALID_MODEL_CONFIG" });
    }
    const target = this.context.profile?.target;
    const options = optionMap(target?.adbc_options ?? target?.adbcOptions);
    const workGroup = stringValue(target?.work_group ?? target?.workgroup) ?? options["athena.work_group"];
    const skipWorkGroupCheck = enabled(target?.skip_workgroup_check ?? target?.skipWorkgroupCheck);
    const workGroupOutputLocationEnforced =
      workGroup !== undefined && !skipWorkGroupCheck ? await this.athenaAws().isWorkGroupOutputLocationEnforced(workGroup) : false;
    const properties: string[] = [`table_type = '${tableType.toUpperCase()}'`, `is_external = ${tableType === "iceberg" ? "false" : "true"}`];
    const partitionSpecs = this.athenaPartitionSpecs(config);
    if (partitionSpecs.length > 0) {
      const partitionProperty = tableType === "iceberg" ? "partitioning" : "partitioned_by";
      properties.push(`${partitionProperty} = ARRAY[${partitionSpecs.map(stringLiteral).join(", ")}]`);
    }
    if (tableType === "iceberg") {
      properties.push(`location = ${stringLiteral(this.athenaTableLocation(relation, config))}`);
    } else {
      if (!workGroupOutputLocationEnforced) {
        const externalLocation = stringValue(config?.external_location ?? config?.externalLocation) ?? this.athenaTableLocation(relation, config);
        if (!/^s3:\/\/[^/]+(?:\/.*)?$/i.test(externalLocation)) {
          throw new DbtError("Athena external_location must be an S3 URI", { code: "INVALID_MODEL_CONFIG" });
        }
        properties.push(`external_location = ${stringLiteral(externalLocation)}`);
      }
    }

    const bucketedByValue = config?.bucketed_by ?? config?.bucketedBy;
    const bucketCountValue = config?.bucket_count ?? config?.bucketCount;
    let bucketedBy: string[] = [];
    let bucketCount: number | undefined;
    if (
      tableType === "iceberg" &&
      ((bucketedByValue !== undefined && bucketedByValue !== null) || (bucketCountValue !== undefined && bucketCountValue !== null))
    ) {
      emitDbtWarning("AthenaIcebergBucketsIgnored", "bucketed_by and bucket_count are ignored for Iceberg tables; use a bucket transform in partitioned_by");
    } else {
      if (bucketedByValue !== undefined && bucketedByValue !== null) {
        if (typeof bucketedByValue === "string") bucketedBy = [bucketedByValue];
        else if (Array.isArray(bucketedByValue) && bucketedByValue.every((value): value is string => typeof value === "string")) bucketedBy = bucketedByValue;
        else throw new DbtError("Athena bucketed_by must be a column name or a list of column names", { code: "INVALID_MODEL_CONFIG" });
        if (bucketedBy.length === 0 || bucketedBy.some((column) => column.trim().length === 0)) {
          throw new DbtError("Athena bucketed_by must contain at least one non-empty column name", { code: "INVALID_MODEL_CONFIG" });
        }
        bucketedBy = bucketedBy.map((column) => column.trim());
        if (new Set(bucketedBy.map((column) => column.toLowerCase())).size !== bucketedBy.length) {
          throw new DbtError("Athena bucketed_by cannot repeat a column", { code: "INVALID_MODEL_CONFIG" });
        }
      }
      if (bucketCountValue !== undefined && bucketCountValue !== null) {
        bucketCount = Number(bucketCountValue);
        if (!Number.isSafeInteger(bucketCount) || bucketCount < 1) {
          throw new DbtError("Athena bucket_count must be a positive integer", { code: "INVALID_MODEL_CONFIG" });
        }
      }
      if (bucketedBy.length > 0 !== (bucketCount !== undefined)) {
        throw new DbtError("Athena bucketed_by and bucket_count must be configured together", { code: "INVALID_MODEL_CONFIG" });
      }
      if (bucketedBy.length > 0 && bucketCount !== undefined) {
        properties.push(`bucketed_by = ARRAY[${bucketedBy.map(stringLiteral).join(", ")}]`, `bucket_count = ${bucketCount}`);
      }
    }

    const fieldDelimiterValue = config?.field_delimiter ?? config?.fieldDelimiter;
    if (fieldDelimiterValue !== undefined && fieldDelimiterValue !== null) {
      if (typeof fieldDelimiterValue !== "string" || fieldDelimiterValue.length !== 1) {
        throw new DbtError("Athena field_delimiter must be a single character string", { code: "INVALID_MODEL_CONFIG" });
      }
      if (format !== "TEXTFILE") throw new DbtError("Athena field_delimiter requires format TEXTFILE", { code: "INVALID_MODEL_CONFIG" });
      properties.push(`field_delimiter = ${stringLiteral(fieldDelimiterValue)}`);
    }
    const writeCompressionValue = config?.write_compression ?? config?.writeCompression;
    if (writeCompressionValue !== undefined && writeCompressionValue !== null) {
      if (typeof writeCompressionValue !== "string" || writeCompressionValue.trim().length === 0) {
        throw new DbtError("Athena write_compression must be a non-empty string", { code: "INVALID_MODEL_CONFIG" });
      }
      if (!["PARQUET", "ORC", "JSON", "TEXTFILE"].includes(format)) {
        throw new DbtError(`Athena write_compression is not supported for format ${JSON.stringify(format)}`, { code: "INVALID_MODEL_CONFIG" });
      }
      properties.push(`write_compression = ${stringLiteral(writeCompressionValue)}`);
    }

    const tablePropertiesValue = config?.table_properties ?? config?.tableProperties;
    if (
      tablePropertiesValue !== undefined &&
      (typeof tablePropertiesValue !== "object" || tablePropertiesValue === null || Array.isArray(tablePropertiesValue))
    ) {
      throw new DbtError("Athena table_properties must be a mapping", { code: "INVALID_MODEL_CONFIG" });
    }
    const tableProperties = mapping(tablePropertiesValue);
    const tablePropertyEntries = Object.entries(tableProperties);
    if (
      tablePropertyEntries.some(
        ([key, value]) =>
          !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key) ||
          !(typeof value === "string" || typeof value === "number" || typeof value === "boolean") ||
          (typeof value === "number" && !Number.isFinite(value)),
      )
    ) {
      throw new DbtError("Athena table_properties must map valid property names to scalar values", { code: "INVALID_MODEL_CONFIG" });
    }
    if (tablePropertyEntries.length > 0 && tableType !== "iceberg") {
      throw new DbtError("Athena table_properties are supported only for Iceberg tables", { code: "INVALID_MODEL_CONFIG" });
    }
    const reservedProperties = new Set([
      "table_type",
      "is_external",
      "location",
      "external_location",
      "partitioned_by",
      "partitioning",
      "bucketed_by",
      "bucket_count",
      "field_delimiter",
      "write_compression",
      "format",
    ]);
    const duplicateProperty = tablePropertyEntries.find(([key]) => reservedProperties.has(key.toLowerCase()));
    if (duplicateProperty) {
      throw new DbtError(`Athena table_properties cannot override CTAS property ${JSON.stringify(duplicateProperty[0])}`, { code: "INVALID_MODEL_CONFIG" });
    }
    const renderTablePropertyValue = (value: unknown): string => {
      if (typeof value === "boolean" || typeof value === "number") return String(value);
      if (typeof value !== "string")
        throw new DbtError("Athena table_properties values must be strings, numbers, or booleans", { code: "INVALID_MODEL_CONFIG" });
      if (/^(?:true|false)$/i.test(value.trim())) return value.trim().toLowerCase();
      if (/^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i.test(value.trim())) return value.trim();
      return stringLiteral(value);
    };
    for (const [key, value] of tablePropertyEntries) {
      properties.push(`${key} = ${renderTablePropertyValue(value)}`);
    }
    properties.push(`format = ${stringLiteral(format)}`);
    return ` WITH (${properties.join(", ")})`;
  }

  athenaAws(): AthenaAwsResources {
    if (this.context.type !== "athena")
      throw new DbtError("AWS resource access is only available for the Athena adapter", { code: "INVALID_ADAPTER_OPERATION" });
    if (this.context.athenaAwsResources) return this.context.athenaAwsResources;
    const target = this.context.profile?.target;
    if (!target) throw new DbtError("The Athena adapter is not connected", { code: "ADAPTER_NOT_CONNECTED" });
    const options = optionMap(target.adbc_options ?? target.adbcOptions);
    const profileName = stringValue(target.aws_profile_name) ?? options["athena.auth.profile.profile_name"];
    const accessKeyId = stringValue(target.aws_access_key_id) ?? options["athena.auth.access_key.access_key_id"];
    const secretAccessKey = stringValue(target.aws_secret_access_key) ?? options["athena.auth.access_key.secret_access_key"];
    const sessionToken = stringValue(target.aws_session_token) ?? options["athena.auth.access_key.session_token"];
    const configuredAuthType = (stringValue(target.athena_auth_type) ?? options["athena.auth.type"] ?? "").toLowerCase();
    const authType = configuredAuthType || (profileName ? "profile" : accessKeyId || secretAccessKey || sessionToken ? "access_key" : "default");
    const region = stringValue(target.region_name ?? target.region ?? target.aws_region) ?? options["athena.aws.region"];
    const { AthenaAwsResources } = loadAthenaResources();
    this.context.athenaAwsResources = new AthenaAwsResources({
      ...(region ? { region } : {}),
      ...(authType === "profile" && profileName ? { profileName } : {}),
      ...(authType === "access_key"
        ? {
            ...(accessKeyId ? { accessKeyId } : {}),
            ...(secretAccessKey ? { secretAccessKey } : {}),
            ...(sessionToken ? { sessionToken } : {}),
          }
        : {}),
    });
    return this.context.athenaAwsResources;
  }

  athenaGlueCatalogId(): string | undefined {
    const target = this.context.profile?.target;
    const catalogName = stringValue(target?.catalog ?? target?.database) ?? this.context.profile?.database ?? "AwsDataCatalog";
    const catalogId = stringValue(target?.glue_catalog_id ?? target?.catalog_id);
    if (catalogName.toLowerCase() !== "awsdatacatalog" && !catalogId) {
      throw new DbtError(`Athena Glue operations require AwsDataCatalog or a configured glue_catalog_id; received ${JSON.stringify(catalogName)}`, {
        code: "UNSUPPORTED_ATHENA_CATALOG_OPERATION",
      });
    }
    return catalogId;
  }

  athenaGlueRelation(relation: RelationParts): AthenaGlueRelation {
    const catalogId = this.athenaGlueCatalogId();
    return {
      databaseName: relation.schema ?? this.context.defaultSchema() ?? "default",
      tableName: relation.identifier,
      ...(catalogId ? { catalogId } : {}),
    };
  }

  athenaUsesGlueCatalog(): boolean {
    const target = this.context.profile?.target;
    const catalogName = stringValue(target?.catalog ?? target?.database) ?? this.context.profile?.database ?? "AwsDataCatalog";
    return catalogName.toLowerCase() === "awsdatacatalog" || stringValue(target?.glue_catalog_id ?? target?.catalog_id) !== undefined;
  }

  private athenaPartitionSpecs(config?: ModelConfig | Record<string, unknown>): string[] {
    const value = config?.partitioned_by ?? config?.partitionedBy;
    if (value === undefined || value === null) return [];
    const columns = typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
    if (columns.length === 0 || columns.some((column) => typeof column !== "string" || column.trim().length === 0)) {
      throw new DbtError("Athena partitioned_by must be a non-empty string or list of partition specifications", { code: "INVALID_MODEL_CONFIG" });
    }
    const specs = columns.map((column) => (column as string).trim());
    if (new Set(specs.map((spec) => spec.toLowerCase())).size !== specs.length) {
      throw new DbtError("Athena partitioned_by cannot repeat a partition specification", { code: "INVALID_MODEL_CONFIG" });
    }
    return specs;
  }

  private athenaPartitionColumns(config?: ModelConfig | Record<string, unknown>): string[] {
    if (this.athenaTableType(config) === "iceberg") return [];
    return this.athenaPartitionSpecs(config);
  }

  private athenaIcebergPartitionExpression(spec: string): string {
    const trimmed = spec.trim();
    return /^(?:year|month|day|hour|bucket|truncate)\s*\(/i.test(trimmed) ? trimmed : this.context.quote(trimmed);
  }

  async athenaCtasQuery(sql: string, config?: ModelConfig, sqlHeader?: string): Promise<string> {
    if (this.athenaTableType(config) === "iceberg") return cleanSql(sql);
    const partitionColumns = this.athenaPartitionColumns(config);
    if (partitionColumns.length === 0) return cleanSql(sql);
    const sourceColumns = await this.context.getColumnsInQuery(sql, sqlHeader);
    const byName = new Map(sourceColumns.map((column) => [column.name.toLowerCase(), column]));
    const missing = partitionColumns.filter((column) => !byName.has(column.toLowerCase()));
    if (missing.length > 0) {
      throw new DbtError(`Athena partitioned_by columns are missing from the model query: ${missing.join(", ")}`, { code: "INVALID_MODEL_CONFIG" });
    }
    const partitionSet = new Set(partitionColumns.map((column) => column.toLowerCase()));
    const orderedColumns = [
      ...sourceColumns.filter((column) => !partitionSet.has(column.name.toLowerCase())),
      ...partitionColumns.map((column) => byName.get(column.toLowerCase())!),
    ];
    return `SELECT ${orderedColumns.map((column) => `dbt_athena_source.${this.context.quote(column.name)}`).join(", ")} FROM (${cleanSql(sql)}) AS dbt_athena_source`;
  }

  private async athenaPartitionTuples(sql: string, partitionColumns: string[], sqlHeader?: string): Promise<Array<Array<string | null>>> {
    const projection = partitionColumns.map((column) => `CAST(dbt_athena_partitions.${this.context.quote(column)} AS VARCHAR)`).join(", ");
    const result = await this.context.execute(withSqlHeader(sqlHeader, `SELECT DISTINCT ${projection} FROM (${cleanSql(sql)}) AS dbt_athena_partitions`), {
      fetch: true,
    });
    const unique = new Map<string, Array<string | null>>();
    for (const row of result.rows) {
      const values = partitionColumns.map((_, index) => (row[index] === null || row[index] === undefined ? null : String(row[index])));
      unique.set(JSON.stringify(values), values);
    }
    return [...unique.values()];
  }

  private athenaPartitionPredicate(
    alias: string | undefined,
    partitionColumns: string[],
    tuples: Array<Array<string | null>>,
    columns: DbtAdapterColumn[],
  ): string {
    const columnTypes = new Map(columns.map((column) => [column.name.toLowerCase(), column.type]));
    return tuples
      .map(
        (values) =>
          `(${partitionColumns
            .map((name, index) => {
              const field = `${alias ? `${alias}.` : ""}${this.context.quote(name)}`;
              const value = values[index];
              if (value === null) return `${field} IS NULL`;
              if (value === undefined)
                throw new DbtError(`Athena partition tuple is missing a value for ${JSON.stringify(name)}`, { code: "INVALID_MODEL_CONFIG" });
              const type = columnTypes.get(name.toLowerCase());
              if (!type)
                throw new DbtError(`Athena partition column ${JSON.stringify(name)} is missing from the model query`, { code: "INVALID_MODEL_CONFIG" });
              const literal = stringLiteral(value);
              return /^(?:varchar|string|char)(?:\b|\s|\()/i.test(type) ? `${field} = ${literal}` : `${field} = CAST(${literal} AS ${type})`;
            })
            .join(" AND ")})`,
      )
      .join(" OR ");
  }

  private athenaPartitionBatchLimit(config?: ModelConfig): number {
    const configured = config?.partitions_limit ?? config?.partitionsLimit;
    const limit = configured === undefined ? 100 : Number(configured);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new DbtError("Athena partitions_limit must be an integer from 1 through 100", { code: "INVALID_MODEL_CONFIG" });
    }
    return limit;
  }

  private async athenaWriteIncremental(options: {
    relation: RelationParts;
    sql: string;
    columns: DbtAdapterColumn[];
    config?: ModelConfig;
    sqlHeader?: string;
    overwrite: boolean;
  }): Promise<void> {
    const { relation, sql, columns, config, sqlHeader, overwrite } = options;
    const tableType = this.athenaTableType(config);
    if (overwrite && tableType === "iceberg") {
      throw new DbtError("Athena insert_overwrite is only supported for Hive tables", { code: "UNSUPPORTED_INCREMENTAL_STRATEGY" });
    }
    const partitionColumns = this.athenaPartitionColumns(config);
    const shouldOverwrite = overwrite && partitionColumns.length > 0;
    const relationName = this.context.renderRelation(relation);
    if (partitionColumns.length === 0) {
      const insertColumns = columns.map((column) => this.context.quote(column.name)).join(", ");
      const selectColumns = columns.map((column) => `dbt_athena_source.${this.context.quote(column.name)}`).join(", ");
      await this.context.execute(
        withSqlHeader(sqlHeader, `INSERT INTO ${relationName} (${insertColumns})\nSELECT ${selectColumns} FROM (${cleanSql(sql)}) AS dbt_athena_source`),
      );
      return;
    }
    const columnNames = new Set(columns.map((column) => column.name.toLowerCase()));
    const missing = partitionColumns.filter((column) => !columnNames.has(column.toLowerCase()));
    if (missing.length > 0)
      throw new DbtError(`Athena partitioned_by columns are missing from the incremental query: ${missing.join(", ")}`, { code: "INVALID_MODEL_CONFIG" });
    const tuples = await this.athenaPartitionTuples(sql, partitionColumns, sqlHeader);
    if (tuples.length === 0) return;
    if (shouldOverwrite && !this.athenaUsesGlueCatalog()) {
      throw new DbtError("Athena Hive insert_overwrite requires a Glue Data Catalog relation", { code: "UNSUPPORTED_ATHENA_CATALOG_OPERATION" });
    }
    const batchLimit = this.athenaPartitionBatchLimit(config);
    const partitionSet = new Set(partitionColumns.map((column) => column.toLowerCase()));
    const orderedColumns = [
      ...columns.filter((column) => !partitionSet.has(column.name.toLowerCase())),
      ...partitionColumns.map((name) => columns.find((column) => column.name.toLowerCase() === name.toLowerCase())!),
    ];
    const insertColumns = orderedColumns.map((column) => this.context.quote(column.name)).join(", ");
    const selectColumns = orderedColumns.map((column) => `dbt_athena_source.${this.context.quote(column.name)}`).join(", ");
    for (let start = 0; start < tuples.length; start += batchLimit) {
      const batch = tuples.slice(start, start + batchLimit);
      if (shouldOverwrite) {
        const glueRelation = this.athenaGlueRelation(relation);
        for (const values of batch) {
          await this.athenaAws().deletePartition(
            glueRelation,
            values.map((value) => value ?? "__HIVE_DEFAULT_PARTITION__"),
          );
        }
      }
      const sourcePredicate = this.athenaPartitionPredicate("dbt_athena_source", partitionColumns, batch, columns);
      await this.context.execute(
        withSqlHeader(
          sqlHeader,
          `INSERT INTO ${relationName} (${insertColumns})\nSELECT ${selectColumns} FROM (${cleanSql(sql)}) AS dbt_athena_source WHERE ${sourcePredicate}`,
        ),
      );
    }
  }

  private async databricksMetricViewDefinition(relation: RelationParts): Promise<string> {
    const relationName = this.context.renderRelation(relation);
    let viewText: unknown;
    let describeError: unknown;
    try {
      const result = await this.context.execute(`DESCRIBE TABLE EXTENDED ${relationName}`, { fetch: true });
      viewText = result.rows.find(
        (row) =>
          String(row[0] ?? "")
            .trim()
            .toLowerCase() === "view text",
      )?.[1];
    } catch (error) {
      describeError = error;
    }
    if (typeof viewText !== "string" || viewText.trim().length === 0) {
      try {
        const result = await this.context.execute(`SHOW CREATE TABLE ${relationName}`, { fetch: true });
        viewText = result.rows[0]?.[0];
      } catch (showError) {
        throw new DbtError(`Could not read the existing Databricks metric view definition for ${relation.identifier}`, {
          code: "METRIC_VIEW_METADATA_UNAVAILABLE",
          cause: describeError === undefined ? showError : new AggregateError([describeError, showError]),
        });
      }
    }
    if (typeof viewText !== "string" || viewText.trim().length === 0) {
      throw new DbtError(`Databricks did not return a metric view definition for ${relation.identifier}`, { code: "METRIC_VIEW_METADATA_UNAVAILABLE" });
    }
    const definition = viewText.trim();
    const opening = definition.indexOf("$$");
    const closing = definition.lastIndexOf("$$");
    return opening >= 0 && closing > opening ? definition.slice(opening + 2, closing).trim() : definition;
  }

  private async databricksRelationTags(relation: RelationParts): Promise<Map<string, string>> {
    const catalog = relation.database ?? this.context.defaultDatabase();
    const schema = relation.schema ?? this.context.defaultSchema();
    if (!catalog || !schema) throw new DbtError("Databricks tags require a catalog and schema", { code: "INVALID_MODEL_CONFIG" });
    const result = await this.context.execute(
      `SELECT tag_name, tag_value FROM system.information_schema.table_tags WHERE LOWER(catalog_name) = LOWER(${stringLiteral(catalog)}) AND LOWER(schema_name) = LOWER(${stringLiteral(schema)}) AND LOWER(table_name) = LOWER(${stringLiteral(relation.identifier)})`,
      { fetch: true },
    );
    return new Map(
      result.rows.flatMap((row) => (typeof row[0] === "string" ? [[row[0], row[1] === null || row[1] === undefined ? "" : String(row[1])] as const] : [])),
    );
  }

  private async databricksRelationProperties(relation: RelationParts): Promise<Map<string, string>> {
    const result = await this.context.execute(`SHOW TBLPROPERTIES ${this.context.renderRelation(relation)}`, { fetch: true });
    return new Map(
      result.rows.flatMap((row) => (typeof row[0] === "string" ? [[row[0], row[1] === null || row[1] === undefined ? "" : String(row[1])] as const] : [])),
    );
  }

  private async databricksLakeflowRelationState(relation: RelationParts, config: DatabricksLakeflowRelationConfig): Promise<DatabricksLakeflowRelationState> {
    const relationName = this.context.renderRelation(relation);
    const describe = await this.context.execute("DESCRIBE TABLE EXTENDED " + relationName, { fetch: true });
    let queryValue = describe.rows.find(
      (row) =>
        String(row[0] ?? "")
          .trim()
          .toLowerCase() === "view text",
    )?.[1];
    if (typeof queryValue !== "string" || queryValue.trim().length === 0) {
      const create = await this.context.execute("SHOW CREATE TABLE " + relationName, { fetch: true });
      const createSql = create.rows[0]?.[0];
      queryValue = typeof createSql === "string" ? databricksStreamingQueryFromCreateSql(createSql) : undefined;
    }
    if (typeof queryValue !== "string" || queryValue.trim().length === 0) {
      throw new DbtError("Could not read the existing Databricks streaming table definition for " + relation.identifier, {
        code: "STREAMING_TABLE_METADATA_UNAVAILABLE",
      });
    }

    const properties = await this.databricksRelationProperties(relation);
    const tags = Object.keys(config.tags).length > 0 ? await this.databricksRelationTags(relation) : new Map<string, string>();
    const partitionBy: string[] = [];
    let readingPartitions = false;
    for (const row of describe.rows) {
      const label = String(row[0] ?? "").trim();
      if (label.toLowerCase() === "# partition information") {
        readingPartitions = true;
        continue;
      }
      if (readingPartitions && label.toLowerCase() === "# col_name") continue;
      if (readingPartitions && label.startsWith("# ")) {
        readingPartitions = false;
        continue;
      }
      if (readingPartitions && label.length > 0) partitionBy.push(label);
    }
    const property = (name: string): string | undefined => [...properties.entries()].find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
    const scheduleValue = describe.rows.find(
      (row) =>
        String(row[0] ?? "")
          .trim()
          .toLowerCase() === "refresh schedule",
    )?.[1];
    return {
      query: queryValue.trim(),
      partitionBy,
      liquidClusteredBy: databricksStringArrayValue(property("clusteringColumns")),
      autoLiquidCluster: enabled(property("clusterByAuto")),
      tblproperties: properties,
      tags,
      schedule: parseDatabricksRefreshSchedule(scheduleValue) ?? { mode: "manual" },
    };
  }

  private databricksStreamingTableDdl(
    relation: RelationParts,
    sql: string,
    config: DatabricksLakeflowRelationConfig,
    contract: DbtModelContract | undefined,
    refresh: boolean,
  ): string {
    const clauses: string[] = [];
    if (config.partitionBy.length > 0) clauses.push("PARTITIONED BY (" + config.partitionBy.join(", ") + ")");
    if (config.liquidClusteredBy.length > 0) clauses.push("CLUSTER BY (" + config.liquidClusteredBy.join(", ") + ")");
    else if (config.autoLiquidCluster) clauses.push("CLUSTER BY AUTO");
    if (Object.keys(config.tblproperties).length > 0) {
      clauses.push(
        "TBLPROPERTIES (" +
          Object.entries(config.tblproperties)
            .map(([key, value]) => stringLiteral(key) + " = " + stringLiteral(value))
            .join(", ") +
          ")",
      );
    }
    const schedule = databricksRefreshScheduleSql(config.schedule);
    if (schedule) clauses.push(schedule);
    const contractSql = contract
      ? renderContractTableSchema(this.context, {
          aliasTypes: contract.aliasTypes,
          columns: contract.columns.map(({ name, dataType }) => ({ name, dataType })),
        })
      : "";
    const columnClause = contractSql ? " (\n" + contractSql + "\n)" : "";
    const createPrefix = refresh ? "CREATE OR REFRESH STREAMING TABLE " : "CREATE STREAMING TABLE ";
    return createPrefix + this.context.renderRelation(relation) + columnClause + (clauses.length > 0 ? "\n  " + clauses.join("\n  ") : "") + "\nAS\n" + sql;
  }

  private async applyDatabricksStreamingTableTags(
    relation: RelationParts,
    config: DatabricksLakeflowRelationConfig,
    existingTags?: Map<string, string>,
  ): Promise<void> {
    const tags = existingTags ? Object.fromEntries(Object.entries(config.tags).filter(([key, value]) => existingTags.get(key) !== value)) : config.tags;
    if (Object.keys(tags).length === 0) return;
    const values = Object.entries(tags)
      .map(([key, value]) => stringLiteral(key) + " = " + stringLiteral(value))
      .join(", ");
    await this.context.execute("ALTER TABLE " + this.context.renderRelation(relation) + " SET TAGS (" + values + ")");
  }

  private async replaceDatabricksStreamingTable(
    relation: RelationParts,
    sql: string,
    config: DatabricksLakeflowRelationConfig,
    contract: DbtModelContract | undefined,
    existingType: string,
  ): Promise<void> {
    const backup: RelationParts = { ...relation, identifier: "__dbt_streaming_table_backup_" + randomUUID().replaceAll("-", "") };
    const relationKind =
      existingType === "view" || existingType === "metric_view"
        ? "VIEW"
        : existingType === "materialized_view"
          ? "MATERIALIZED VIEW"
          : existingType === "dynamic_table"
            ? "DYNAMIC TABLE"
            : "TABLE";
    await this.context.execute(
      "ALTER " + relationKind + " " + this.context.renderRelation(relation) + " RENAME TO " + this.context.quoteRelationPart(backup.identifier, "identifier"),
    );
    try {
      await this.context.execute(this.databricksStreamingTableDdl(relation, sql, config, contract, false));
      await this.applyDatabricksStreamingTableTags(relation, config);
    } catch (error) {
      await this.context.dropRelation(relation).catch(() => undefined);
      try {
        await this.context.execute(
          "ALTER " +
            relationKind +
            " " +
            this.context.renderRelation(backup) +
            " RENAME TO " +
            this.context.quoteRelationPart(relation.identifier, "identifier"),
        );
      } catch (restoreError) {
        throw new DbtError("Could not restore " + existingType + " relation " + relation.identifier + " after streaming table creation failed", {
          code: "STREAMING_TABLE_REPLACEMENT_FAILED",
          cause: new AggregateError([error, restoreError]),
        });
      }
      throw error;
    }
    await this.context.dropRelation(backup);
  }

  private databricksMaterializedViewDdl(
    relation: RelationParts,
    sql: string,
    config: DatabricksLakeflowRelationConfig,
    contract: DbtModelContract | undefined,
  ): string {
    const clauses: string[] = [];
    if (config.partitionBy.length > 0) clauses.push("PARTITIONED BY (" + config.partitionBy.join(", ") + ")");
    if (config.liquidClusteredBy.length > 0) clauses.push("CLUSTER BY (" + config.liquidClusteredBy.join(", ") + ")");
    else if (config.autoLiquidCluster) clauses.push("CLUSTER BY AUTO");
    if (Object.keys(config.tblproperties).length > 0) {
      clauses.push(
        "TBLPROPERTIES (" +
          Object.entries(config.tblproperties)
            .map(([key, value]) => stringLiteral(key) + " = " + stringLiteral(value))
            .join(", ") +
          ")",
      );
    }
    const schedule = databricksRefreshScheduleSql(config.schedule);
    if (schedule) clauses.push(schedule);
    const contractSql = contract
      ? renderContractTableSchema(this.context, {
          aliasTypes: contract.aliasTypes,
          columns: contract.columns.map(({ name, dataType }) => ({ name, dataType })),
        })
      : "";
    const columnClause = contractSql ? " (\n" + contractSql + "\n)" : "";
    return (
      "CREATE OR REPLACE MATERIALIZED VIEW " +
      this.context.renderRelation(relation) +
      columnClause +
      (clauses.length > 0 ? "\n  " + clauses.join("\n  ") : "") +
      "\nAS\n" +
      sql
    );
  }

  private async applyDatabricksMaterializedViewTags(
    relation: RelationParts,
    config: DatabricksLakeflowRelationConfig,
    existingTags?: Map<string, string>,
  ): Promise<void> {
    const tags = existingTags ? Object.fromEntries(Object.entries(config.tags).filter(([key, value]) => existingTags.get(key) !== value)) : config.tags;
    if (Object.keys(tags).length === 0) return;
    const values = Object.entries(tags)
      .map(([key, value]) => stringLiteral(key) + " = " + stringLiteral(value))
      .join(", ");
    await this.context.execute("ALTER MATERIALIZED VIEW " + this.context.renderRelation(relation) + " SET TAGS (" + values + ")");
  }

  private async replaceDatabricksMaterializedView(
    relation: RelationParts,
    sql: string,
    config: DatabricksLakeflowRelationConfig,
    contract: DbtModelContract | undefined,
    existingType: string,
    dropBeforeCreate = false,
  ): Promise<void> {
    if (existingType === "materialized_view" && !dropBeforeCreate) {
      await this.context.execute(this.databricksMaterializedViewDdl(relation, sql, config, contract));
      await this.applyDatabricksMaterializedViewTags(relation, config);
      return;
    }
    if (existingType === "metric_view" || dropBeforeCreate) {
      await this.context.dropRelation(relation);
      await this.context.execute(this.databricksMaterializedViewDdl(relation, sql, config, contract));
      await this.applyDatabricksMaterializedViewTags(relation, config);
      return;
    }
    const backup: RelationParts = { ...relation, identifier: "__dbt_materialized_view_backup_" + randomUUID().replaceAll("-", "") };
    const relationKind = existingType === "view" ? "VIEW" : "TABLE";
    await this.context.execute(
      "ALTER " + relationKind + " " + this.context.renderRelation(relation) + " RENAME TO " + this.context.quoteRelationPart(backup.identifier, "identifier"),
    );
    try {
      await this.context.execute(this.databricksMaterializedViewDdl(relation, sql, config, contract));
      await this.applyDatabricksMaterializedViewTags(relation, config);
    } catch (error) {
      await this.context.dropRelation(relation).catch(() => undefined);
      try {
        await this.context.execute(
          "ALTER " +
            relationKind +
            " " +
            this.context.renderRelation(backup) +
            " RENAME TO " +
            this.context.quoteRelationPart(relation.identifier, "identifier"),
        );
      } catch (restoreError) {
        throw new DbtError("Could not restore " + existingType + " relation " + relation.identifier + " after materialized view creation failed", {
          code: "MATERIALIZED_VIEW_REPLACEMENT_FAILED",
          cause: new AggregateError([error, restoreError]),
        });
      }
      throw error;
    }
    await this.context.dropRelation(backup);
  }

  private validateDatabricksMaterializedViewRebuild(
    config: DatabricksLakeflowRelationConfig,
    state: DatabricksLakeflowRelationState,
    partitionsChanged: boolean,
  ): void {
    const compatibilityKey = "delta.universalformat.compatibility.location";
    const desiredEntry = Object.entries(config.tblproperties).find(([key]) => key.toLowerCase() === compatibilityKey);
    if (!desiredEntry) return;
    const desiredLocation = desiredEntry[1];
    if (desiredLocation.trim().length === 0) {
      throw new DbtError("Databricks materialized view compatibility location must be a non-empty value", { code: "INVALID_MODEL_CONFIG" });
    }
    const existingLocation = [...state.tblproperties.entries()].find(([key]) => key.toLowerCase() === compatibilityKey)?.[1];
    if (existingLocation !== undefined && existingLocation !== desiredLocation) {
      throw new DbtError("Databricks materialized view compatibility location cannot change in place", { code: "MATERIALIZED_VIEW_CONFIGURATION_CHANGED" });
    }
    if (partitionsChanged) {
      throw new DbtError("Databricks materialized views with a compatibility location must keep the configured partition_by during a rebuild", {
        code: "MATERIALIZED_VIEW_CONFIGURATION_CHANGED",
      });
    }
  }

  private async createDatabricksMaterializedView(
    relation: RelationParts,
    sql: string,
    modelConfig: ModelConfig,
    fullRefresh: boolean,
    contract: DbtModelContract | undefined,
  ): Promise<void> {
    const config = databricksLakeflowRelationConfig(modelConfig);
    const existing = await this.context.getRelationMetadata(relation);
    if (!existing) {
      await this.context.execute(this.databricksMaterializedViewDdl(relation, sql, config, contract));
      await this.applyDatabricksMaterializedViewTags(relation, config);
      return;
    }
    if (existing.type !== "materialized_view") {
      await this.replaceDatabricksMaterializedView(relation, sql, config, contract, existing.type);
      return;
    }

    const state = await this.databricksLakeflowRelationState(relation, config);
    const backtick = String.fromCharCode(96);
    const normalizedNames = (values: string[]): string[] => values.map((value) => value.toLowerCase().split(backtick).join("").trim());
    const partitionsChanged = JSON.stringify(normalizedNames(config.partitionBy)) !== JSON.stringify(normalizedNames(state.partitionBy));
    if (fullRefresh) {
      this.validateDatabricksMaterializedViewRebuild(config, state, partitionsChanged);
      await this.replaceDatabricksMaterializedView(relation, sql, config, contract, existing.type, partitionsChanged);
      return;
    }

    const existingColumns = await this.context.getColumnsInRelation(relation);
    const queryColumns = await this.context.getColumnsInQuery(sql);
    const normalizedColumns = (columns: Array<{ name: string; type: string }>): string =>
      JSON.stringify(columns.map((column) => [column.name.toLowerCase(), normalizeDatabricksSql(column.type)]));
    const schemaDrifted = normalizedColumns(existingColumns) !== normalizedColumns(queryColumns);
    const changes: string[] = [];
    const clusteringChanged =
      JSON.stringify(normalizedNames(config.liquidClusteredBy)) !== JSON.stringify(normalizedNames(state.liquidClusteredBy)) ||
      config.autoLiquidCluster !== state.autoLiquidCluster;
    const queryChanged = normalizeDatabricksSql(sql) !== normalizeDatabricksSql(state.query);
    const propertiesChanged = Object.entries(config.tblproperties).some(([key, value]) => state.tblproperties.get(key) !== value);
    const tagsChanged = Object.entries(config.tags).some(([key, value]) => state.tags.get(key) !== value);
    const scheduleChanged = canonicalDatabricksRefreshSchedule(config.schedule) !== canonicalDatabricksRefreshSchedule(state.schedule);
    if (queryChanged) changes.push("query");
    if (schemaDrifted) changes.push("query_schema");
    if (partitionsChanged) changes.push("partition_by");
    if (clusteringChanged) changes.push("liquid_clustered_by");
    if (propertiesChanged) changes.push("tblproperties");
    if (tagsChanged) changes.push("databricks_tags");
    if (scheduleChanged) changes.push("schedule");

    if (changes.length === 0) {
      if (config.schedule.mode === "every" || config.schedule.mode === "on_update") return;
      await this.context.execute("REFRESH MATERIALIZED VIEW " + this.context.renderRelation(relation));
      return;
    }
    if (config.onConfigurationChange === "fail") {
      throw new DbtError("Configuration changes detected for " + this.context.renderRelation(relation) + ": " + changes.join(", "), {
        code: "MATERIALIZED_VIEW_CONFIGURATION_CHANGED",
      });
    }
    if (config.onConfigurationChange === "continue") {
      emitDbtWarning(
        "MaterializedViewConfigurationChange",
        "Configuration changes were identified and on_configuration_change was set to continue for " + this.context.renderRelation(relation) + ".",
      );
      return;
    }

    if (queryChanged || schemaDrifted || partitionsChanged || clusteringChanged || propertiesChanged) {
      this.validateDatabricksMaterializedViewRebuild(config, state, partitionsChanged);
      await this.replaceDatabricksMaterializedView(relation, sql, config, contract, existing.type, partitionsChanged);
      return;
    }
    if (scheduleChanged) {
      const scheduleSql = databricksRefreshScheduleSql(config.schedule);
      const scheduleAction =
        config.schedule.mode === "manual" ? "DROP SCHEDULE" : state.schedule.mode === "manual" ? "ADD " + scheduleSql : "ALTER " + scheduleSql;
      await this.context.execute("ALTER MATERIALIZED VIEW " + this.context.renderRelation(relation) + " " + scheduleAction);
      if (config.schedule.mode !== "every" && config.schedule.mode !== "on_update") {
        await this.context.execute("REFRESH MATERIALIZED VIEW " + this.context.renderRelation(relation));
      }
    }
    if (tagsChanged) await this.applyDatabricksMaterializedViewTags(relation, config, state.tags);
  }

  private async applyDatabricksMetricViewMetadata(relation: RelationParts, config: ModelConfig, compareExisting: boolean): Promise<void> {
    const configuredTags = databricksConfigMap(config.databricks_tags ?? config.databricksTags, "databricks_tags", true);
    const configuredProperties = databricksConfigMap(config.tblproperties ?? config.tblProperties, "tblproperties");
    const existingTags = compareExisting && Object.keys(configuredTags).length > 0 ? await this.databricksRelationTags(relation) : undefined;
    const tags = existingTags ? Object.fromEntries(Object.entries(configuredTags).filter(([key, value]) => existingTags.get(key) !== value)) : configuredTags;
    if (Object.keys(tags).length > 0) {
      const values = Object.entries(tags)
        .map(([key, value]) => `${stringLiteral(key)} = ${stringLiteral(value)}`)
        .join(", ");
      await this.context.execute(`ALTER VIEW ${this.context.renderRelation(relation)} SET TAGS (${values})`);
    }
    const existingProperties = compareExisting && Object.keys(configuredProperties).length > 0 ? await this.databricksRelationProperties(relation) : undefined;
    const properties = existingProperties
      ? Object.fromEntries(Object.entries(configuredProperties).filter(([key, value]) => existingProperties.get(key) !== value))
      : configuredProperties;
    if (Object.keys(properties).length > 0) {
      const values = Object.entries(properties)
        .map(([key, value]) => `${stringLiteral(key)} = ${stringLiteral(value)}`)
        .join(", ");
      await this.context.execute(`ALTER VIEW ${this.context.renderRelation(relation)} SET TBLPROPERTIES (${values})`);
    }
  }

  private async createDatabricksStreamingTable(
    relation: RelationParts,
    sql: string,
    modelConfig: ModelConfig,
    fullRefresh: boolean,
    contract: DbtModelContract | undefined,
  ): Promise<void> {
    const config = databricksLakeflowRelationConfig(modelConfig);
    const existing = await this.context.getRelationMetadata(relation);
    if (!existing) {
      await this.context.execute(this.databricksStreamingTableDdl(relation, sql, config, contract, false));
      await this.applyDatabricksStreamingTableTags(relation, config);
      return;
    }
    if (existing.type !== "streaming_table" || fullRefresh) {
      await this.replaceDatabricksStreamingTable(relation, sql, config, contract, existing.type);
      return;
    }

    const state = await this.databricksLakeflowRelationState(relation, config);
    const changes: string[] = [];
    const backtick = String.fromCharCode(96);
    const normalizedNames = (values: string[]): string[] => values.map((value) => value.toLowerCase().split(backtick).join("").trim());
    const partitionsChanged = JSON.stringify(normalizedNames(config.partitionBy)) !== JSON.stringify(normalizedNames(state.partitionBy));
    const clusteringChanged =
      JSON.stringify(normalizedNames(config.liquidClusteredBy)) !== JSON.stringify(normalizedNames(state.liquidClusteredBy)) ||
      config.autoLiquidCluster !== state.autoLiquidCluster;
    if (partitionsChanged) changes.push("partition_by");
    if (clusteringChanged) changes.push("liquid_clustered_by");
    const queryChanged = normalizeDatabricksSql(sql) !== normalizeDatabricksSql(state.query);
    if (queryChanged) changes.push("query");
    const propertiesChanged = Object.entries(config.tblproperties).some(([key, value]) => state.tblproperties.get(key) !== value);
    if (propertiesChanged) changes.push("tblproperties");
    const tagsChanged = Object.entries(config.tags).some(([key, value]) => state.tags.get(key) !== value);
    if (tagsChanged) changes.push("databricks_tags");
    const scheduleChanged = canonicalDatabricksRefreshSchedule(config.schedule) !== canonicalDatabricksRefreshSchedule(state.schedule);
    if (scheduleChanged) changes.push("schedule");

    let contractChanged = false;
    if (contract) {
      const existingColumns = await this.context.getColumnsInRelation(relation);
      const expected = contract.columns.map((column) => [column.name.toLowerCase(), normalizeDatabricksSql(column.dataType)]);
      const actual = existingColumns.map((column) => [column.name.toLowerCase(), normalizeDatabricksSql(column.type)]);
      contractChanged = JSON.stringify(expected) !== JSON.stringify(actual);
      if (contractChanged) changes.push("contract_columns");
    }

    if (changes.length === 0) {
      if (config.schedule.mode === "every" || config.schedule.mode === "on_update") return;
      await this.context.execute("REFRESH STREAMING TABLE " + this.context.renderRelation(relation));
      return;
    }
    if (config.onConfigurationChange === "fail") {
      throw new DbtError("Configuration changes detected for " + this.context.renderRelation(relation) + ": " + changes.join(", "), {
        code: "STREAMING_TABLE_CONFIGURATION_CHANGED",
      });
    }
    if (config.onConfigurationChange === "continue") {
      emitDbtWarning(
        "StreamingTableConfigurationChange",
        "Configuration changes were identified and on_configuration_change was set to continue for " + this.context.renderRelation(relation) + ".",
      );
      return;
    }
    if (partitionsChanged || contractChanged) {
      await this.replaceDatabricksStreamingTable(relation, sql, config, contract, existing.type);
      return;
    }

    const tableDdlChanged = queryChanged || propertiesChanged || clusteringChanged;
    if (tableDdlChanged) {
      await this.context.execute(this.databricksStreamingTableDdl(relation, sql, config, contract, true));
    } else if (scheduleChanged) {
      const scheduleSql = databricksRefreshScheduleSql(config.schedule);
      const scheduleAction =
        config.schedule.mode === "manual" ? "DROP SCHEDULE" : state.schedule.mode === "manual" ? "ADD " + scheduleSql : "ALTER " + scheduleSql;
      await this.context.execute("ALTER STREAMING TABLE " + this.context.renderRelation(relation) + " " + scheduleAction);
    }
    if (tagsChanged) await this.applyDatabricksStreamingTableTags(relation, config, state.tags);
  }

  private async createDatabricksMetricView(relation: RelationParts, yamlBody: string, config: ModelConfig, fullRefresh: boolean): Promise<void> {
    const configuredAlter = config.view_update_via_alter ?? config.viewUpdateViaAlter;
    if (configuredAlter !== undefined && typeof configuredAlter !== "boolean") {
      throw new DbtError("Databricks view_update_via_alter must be a boolean", { code: "INVALID_MODEL_CONFIG" });
    }
    const body = yamlQuoteBacktickSources(cleanSql(yamlBody));
    const relationName = this.context.renderRelation(relation);
    const createSql = `CREATE OR REPLACE VIEW ${relationName} WITH METRICS LANGUAGE YAML AS $$\n${body}\n$$`;
    const existing = await this.context.getRelationMetadata(relation);
    if (configuredAlter === true && !fullRefresh && existing?.type === "metric_view") {
      const currentBody = await this.databricksMetricViewDefinition(relation);
      if (metricViewYamlFingerprint(body) !== metricViewYamlFingerprint(currentBody)) {
        await this.context.execute(`ALTER VIEW ${relationName} AS $$\n${body}\n$$`);
      }
      await this.applyDatabricksMetricViewMetadata(relation, config, true);
      return;
    }

    if (existing && existing.type !== "metric_view") {
      const backup: RelationParts = { ...relation, identifier: `__dbt_metric_view_backup_${randomUUID().replaceAll("-", "")}` };
      const relationKind = existing.type === "view" ? "VIEW" : existing.type === "materialized_view" ? "MATERIALIZED VIEW" : "TABLE";
      await this.context.execute(`ALTER ${relationKind} ${relationName} RENAME TO ${this.context.quoteRelationPart(backup.identifier, "identifier")}`);
      try {
        await this.context.execute(createSql);
        await this.applyDatabricksMetricViewMetadata(relation, config, false);
      } catch (error) {
        await this.context.dropRelation(relation).catch(() => undefined);
        try {
          await this.context.execute(
            `ALTER ${relationKind} ${this.context.renderRelation(backup)} RENAME TO ${this.context.quoteRelationPart(relation.identifier, "identifier")}`,
          );
        } catch (restoreError) {
          throw new DbtError(`Could not restore ${existing.type} relation ${relation.identifier} after metric view creation failed`, {
            code: "METRIC_VIEW_REPLACEMENT_FAILED",
            cause: new AggregateError([error, restoreError]),
          });
        }
        throw error;
      }
      await this.context.dropRelation(backup);
      return;
    }

    await this.context.execute(createSql);
    await this.applyDatabricksMetricViewMetadata(relation, config, false);
  }

  async createModel(options: {
    relation: RelationParts;
    sql: string;
    materialized: Materialization;
    sqlHeader?: string;
    modelConfig?: ModelConfig;
    documentation?: { description?: string; columns?: Array<{ name: string; quote?: boolean; description?: string }> };
    incrementalStrategy?: string;
    renderIncrementalStrategySql?: DbtIncrementalStrategySqlRenderer;
    nullSafeKeyEquality?: boolean;
    onSchemaChange?: string;
    uniqueKey?: string | string[];
    fullRefresh?: boolean;
    microbatch?: DbtMicrobatchExecution;
    clickhouseManagedMaterializedViews?: Array<{ schema: string; name: string }>;
    contractEnforced?: boolean;
    contract?: DbtModelContract;
    snowflakeDefaultTransientDynamicTables?: boolean;
  }): Promise<void> {
    const sql = cleanSql(options.sql);
    if (!sql) throw new DbtError(`Model ${options.relation.identifier} compiled to an empty query`, { code: "EMPTY_MODEL" });
    if (options.materialized === "ephemeral") return;
    const modelConfig = options.modelConfig ?? {};
    if (this.context.type === "exasol" && (stringValue(modelConfig.catalog) || stringValue(modelConfig.catalog_name ?? modelConfig.catalogName))) {
      throw new DbtError("Exasol models cannot configure a catalog integration", { code: "UNSUPPORTED_MODEL_CONFIG" });
    }
    if (
      this.context.type === "clickhouse" &&
      ["table", "incremental", "distributed_table", "distributed_incremental", "materialized_view"].includes(options.materialized)
    ) {
      await this.clickhouseIndexProjectionClauses(modelConfig);
    }
    if (this.context.type === "clickhouse" && options.materialized === "view") this.clickhouseViewSecurityClause(modelConfig);
    if (options.materialized === "metric_view") {
      if (this.context.type !== "databricks") {
        throw new DbtError(`${this.context.type} does not support the metric_view materialization`, { code: "UNSUPPORTED_MATERIALIZATION" });
      }
      if (options.contractEnforced) {
        throw new DbtError("Databricks metric_view models do not support enforced model contracts", { code: "UNSUPPORTED_MODEL_CONTRACT_MATERIALIZATION" });
      }
      await this.context.createSchema(options.relation.schema ?? this.context.profile?.schema ?? "default");
      await this.createDatabricksMetricView(options.relation, sql, modelConfig, options.fullRefresh === true);
      return;
    }
    if (options.materialized === "streaming_table") {
      if (this.context.type !== "databricks") {
        throw new DbtError(this.context.type + " does not support the streaming_table materialization", { code: "UNSUPPORTED_MATERIALIZATION" });
      }
      await this.context.createSchema(options.relation.schema ?? this.context.profile?.schema ?? "default");
      await this.createDatabricksStreamingTable(
        options.relation,
        sql,
        modelConfig,
        options.fullRefresh === true,
        options.contractEnforced ? options.contract : undefined,
      );
      return;
    }
    if (options.materialized === "dynamic_table") {
      if (this.context.type !== "snowflake") {
        throw new DbtError(`${this.context.type} does not support the dynamic_table materialization`, { code: "UNSUPPORTED_MATERIALIZATION" });
      }
      if (options.contractEnforced) {
        throw new DbtError("Snowflake dynamic_table models do not support enforced model contracts", { code: "UNSUPPORTED_MODEL_CONTRACT_MATERIALIZATION" });
      }
      const dynamicTableConfig = this.snowflakeDynamicTableConfig(modelConfig, options.relation, options.snowflakeDefaultTransientDynamicTables === true);
      await this.context.createSchema(options.relation.schema ?? this.context.profile?.schema ?? "default");
      await this.createSnowflakeDynamicTable(options.relation, sql, dynamicTableConfig, options.fullRefresh === true);
      return;
    }
    if (options.materialized === "interactive_table") {
      if (this.context.type !== "snowflake") {
        throw new DbtError(`${this.context.type} does not support the interactive_table materialization`, { code: "UNSUPPORTED_MATERIALIZATION" });
      }
      if (options.contractEnforced) {
        throw new DbtError("Snowflake interactive_table models do not support enforced model contracts", {
          code: "UNSUPPORTED_MODEL_CONTRACT_MATERIALIZATION",
        });
      }
      const interactiveTableConfig = this.snowflakeInteractiveTableConfig(modelConfig, options.relation);
      await this.context.createSchema(options.relation.schema ?? this.context.profile?.schema ?? "default");
      await this.withSnowflakeWarehouse(optionalSnowflakeConfigValue(modelConfig.snowflake_warehouse ?? modelConfig.snowflakeWarehouse), () =>
        this.createSnowflakeInteractiveTable(options.relation, sql, interactiveTableConfig, options.fullRefresh === true),
      );
      return;
    }
    if (options.materialized === "dictionary") {
      if (this.context.type !== "clickhouse") {
        throw new DbtError(`${this.context.type} does not support the dictionary materialization`, { code: "UNSUPPORTED_MATERIALIZATION" });
      }
      if (options.contractEnforced) {
        throw new DbtError("ClickHouse dictionary models do not support enforced model contracts", { code: "UNSUPPORTED_MODEL_CONTRACT_MATERIALIZATION" });
      }
      await this.context.createSchema(options.relation.schema ?? this.context.profile?.schema ?? "default");
      const clusterClause = await this.clickhouseOnClusterClause(options.relation, modelConfig);
      await this.context.execute(this.clickhouseDictionaryDdl(options.relation, sql, modelConfig, clusterClause));
      return;
    }
    if (options.materialized === "distributed_table" || options.materialized === "distributed_incremental") {
      if (this.context.type !== "clickhouse") {
        throw new DbtError(`${this.context.type} does not support the ${options.materialized} materialization`, { code: "UNSUPPORTED_MATERIALIZATION" });
      }
      const config = modelConfig;
      const cluster = await this.clickhouseRequireDistributedSettings(config);
      const schema = options.relation.schema ?? this.context.profile?.schema ?? "default";
      await this.context.createSchema(schema);
      const localRelation = this.clickhouseDistributedLocalRelation(options.relation);
      await this.context.createSchema(localRelation.schema ?? schema);
      if (options.materialized === "distributed_table") {
        await this.createClickhouseDistributedTable({
          relation: options.relation,
          localRelation,
          sql,
          modelConfig: config,
          cluster,
          ...(options.sqlHeader ? { sqlHeader: options.sqlHeader } : {}),
          ...(options.contractEnforced ? { contract: options.contract } : {}),
        });
      } else {
        await this.createClickhouseDistributedIncremental({
          relation: options.relation,
          localRelation,
          sql,
          modelConfig: config,
          cluster,
          ...(options.sqlHeader ? { sqlHeader: options.sqlHeader } : {}),
          ...(options.contractEnforced ? { contract: options.contract } : {}),
          ...(options.incrementalStrategy ? { incrementalStrategy: options.incrementalStrategy } : {}),
          ...(options.onSchemaChange ? { onSchemaChange: options.onSchemaChange } : {}),
          ...(options.uniqueKey === undefined ? {} : { uniqueKey: options.uniqueKey }),
          fullRefresh: options.fullRefresh === true,
          ...(options.renderIncrementalStrategySql ? { renderIncrementalStrategySql: options.renderIncrementalStrategySql } : {}),
        });
      }
      return;
    }
    const tableFormat = (stringValue(modelConfig.table_format ?? modelConfig.tableFormat) ?? "").toLowerCase();
    const lakehouseCatalog = stringValue(modelConfig.lakehouse_catalog ?? modelConfig.lakehouseCatalog);
    const snowflakeCatalogLinkedDatabase =
      this.context.type === "snowflake" &&
      tableFormat === "iceberg" &&
      (stringValue(modelConfig.catalog_type ?? modelConfig.catalogType) ?? "horizon").toLowerCase() !== "horizon";
    if (["bigquery", "databricks", "snowflake"].includes(this.context.type) && tableFormat === "iceberg") {
      if (options.materialized !== "table" && options.materialized !== "incremental") {
        throw new DbtError(`${this.context.type} Iceberg models support table and incremental materializations`, { code: "UNSUPPORTED_MATERIALIZATION" });
      }
      if (this.context.type === "bigquery") this.bigQueryTableConfig(modelConfig, options.relation);
      else if (this.context.type === "databricks") await this.databricksTableConfig(modelConfig, options.relation);
      else this.snowflakeIcebergConfig(modelConfig, options.relation);
    }
    if (!(this.context.type === "bigquery" && lakehouseCatalog) && !snowflakeCatalogLinkedDatabase) {
      await this.context.createSchema(options.relation.schema ?? this.context.profile?.schema ?? "default");
    }
    if (options.materialized === "view") {
      await this.context.dropRelation(options.relation, modelConfig);
      if (this.context.type === "clickhouse") {
        const clusterClause = await this.clickhouseOnClusterClause(options.relation, modelConfig);
        const securityClause = this.clickhouseViewSecurityClause(modelConfig);
        const querySettings = this.clickhouseQuerySettings(modelConfig);
        await this.context.execute(
          withSqlHeader(
            options.sqlHeader,
            `CREATE VIEW ${this.context.renderRelation(options.relation)}${clusterClause}${securityClause ? ` ${securityClause}` : ""} AS (\n${sql}${querySettings}\n)`,
          ),
        );
      } else if (this.context.type === "exasol") {
        const documentation = options.documentation;
        const documentedColumns = documentation?.columns ?? [];
        const hasColumnDescriptions = documentedColumns.some((column) => typeof column.description === "string" && column.description.trim().length > 0);
        const queryColumns = hasColumnDescriptions ? await this.context.getColumnsInQuery(sql, options.sqlHeader) : [];
        const columnDefinitions = queryColumns.map((queryColumn) => {
          const documented = documentedColumns.find((column) =>
            column.quote ? column.name === queryColumn.name : column.name.toLowerCase() === queryColumn.name.toLowerCase(),
          );
          return `${this.context.quote(queryColumn.name)} COMMENT IS ${stringLiteral(documented?.description ?? "")}`;
        });
        const viewColumns = columnDefinitions.length > 0 ? ` (${columnDefinitions.join(", ")})` : "";
        const viewComment = documentation?.description?.trim() ? `\nCOMMENT IS ${stringLiteral(documentation.description)}` : "";
        await this.context.execute(
          withSqlHeader(
            options.sqlHeader,
            `CREATE OR REPLACE VIEW ${this.context.renderRelation(options.relation)}${viewColumns} AS\n(\n${sql}\n)${viewComment}`,
          ),
        );
      } else {
        await this.context.execute(withSqlHeader(options.sqlHeader, `CREATE VIEW ${this.context.renderRelation(options.relation)} AS\n${sql}`));
      }
      return;
    }
    if (options.materialized === "materialized_view") {
      if (this.context.type === "clickhouse") {
        await this.createClickhouseMaterializedView(options.relation, sql, options.modelConfig, options.fullRefresh, options.contract, options.onSchemaChange);
        return;
      }
      if (this.context.type === "databricks") {
        await this.context.createSchema(options.relation.schema ?? this.context.profile?.schema ?? "default");
        await this.createDatabricksMaterializedView(
          options.relation,
          sql,
          modelConfig,
          options.fullRefresh === true,
          options.contractEnforced ? options.contract : undefined,
        );
        return;
      }
      if (this.context.type === "bigquery") {
        await this.createBigQueryMaterializedView(options.relation, sql, modelConfig, options.fullRefresh === true);
        return;
      }
      if (this.context.type === "exasol")
        throw new DbtError("Exasol does not provide a materialized-view object type", { code: "UNSUPPORTED_MATERIALIZATION" });
      if (this.context.type === "spark")
        throw new DbtError(`${this.context.type} does not support dbt materialized_view models through the ADBC adapter`, {
          code: "UNSUPPORTED_MATERIALIZATION",
        });
      await this.context.dropRelation(options.relation, modelConfig);
      await this.context.execute(`CREATE MATERIALIZED VIEW ${this.context.renderRelation(options.relation)} AS\n${sql}`);
      return;
    }
    if (options.materialized === "table") {
      if (
        this.context.type === "clickhouse" &&
        (await this.createClickhouseManagedMaterializedViewTargetTable({
          relation: options.relation,
          sql,
          modelConfig,
          ...(options.sqlHeader ? { sqlHeader: options.sqlHeader } : {}),
          ...(options.contract ? { contract: options.contract } : {}),
          fullRefresh: options.fullRefresh === true,
          managedViews: options.clickhouseManagedMaterializedViews ?? [],
        }))
      )
        return;
      await this.createTable(options.relation, sql, options.contract, options.modelConfig, options.sqlHeader);
      return;
    }
    if (options.materialized !== "incremental")
      throw new DbtError(`${this.context.type} materialization ${JSON.stringify(options.materialized)} is not supported`, {
        code: "UNSUPPORTED_MATERIALIZATION",
      });
    const keys = typeof options.uniqueKey === "string" ? [options.uniqueKey] : (options.uniqueKey ?? []);
    const normalizedKeys = keys.map((key) => key.trim()).filter((key) => key.length > 0);
    const hasUniqueKey = normalizedKeys.length > 0;
    const clickhouseInsertsOnly = this.context.type === "clickhouse" && enabled(options.modelConfig?.insertsOnly ?? options.modelConfig?.inserts_only);
    const clickhouseDefaultStrategy = hasUniqueKey ? (this.context.clickhouseUsesLightweightDeletes ? "delete+insert" : "legacy") : "append";
    const athenaTableType = this.context.type === "athena" ? this.athenaTableType(options.modelConfig) : undefined;
    const athenaHivePartitioned = this.context.type === "athena" && athenaTableType === "hive" && this.athenaPartitionColumns(options.modelConfig).length > 0;
    const defaultStrategy =
      this.context.type === "athena"
        ? "insert_overwrite"
        : this.context.type === "clickhouse"
          ? clickhouseDefaultStrategy
          : this.context.type === "bigquery" || this.context.type === "snowflake" || this.context.type === "databricks" || this.context.type === "exasol"
            ? "merge"
            : this.context.type === "redshift" && hasUniqueKey
              ? "delete+insert"
              : "append";
    const requestedStrategy = options.incrementalStrategy ?? defaultStrategy;
    const normalizedRequestedStrategy = this.context.type === "athena" && requestedStrategy === "default" ? defaultStrategy : requestedStrategy;
    const configuredStrategy = clickhouseInsertsOnly
      ? "append"
      : this.context.type === "clickhouse" && requestedStrategy === "default"
        ? defaultStrategy
        : this.context.type === "athena" && athenaTableType === "hive" && normalizedRequestedStrategy === "insert_overwrite" && !athenaHivePartitioned
          ? "append"
          : normalizedRequestedStrategy;
    if (this.context.type === "athena") {
      const supportedStrategies = athenaTableType === "iceberg" ? ["append", "merge"] : ["append", "insert_overwrite"];
      if (!supportedStrategies.includes(configuredStrategy) && !options.renderIncrementalStrategySql) {
        throw new DbtError(`Athena ${athenaTableType} incremental strategy ${JSON.stringify(configuredStrategy)} is not supported`, {
          code: "UNSUPPORTED_INCREMENTAL_STRATEGY",
        });
      }
    }
    if (this.context.type === "athena" && ["merge", "delete+insert"].includes(configuredStrategy) && athenaTableType !== "iceberg") {
      throw new DbtError(`Athena ${configuredStrategy} incremental strategy requires table_type iceberg`, { code: "UNSUPPORTED_INCREMENTAL_STRATEGY" });
    }
    const customMicrobatchWithoutBatch =
      configuredStrategy === "microbatch" && options.microbatch === undefined && options.renderIncrementalStrategySql !== undefined;
    const incrementalPredicates = resolveIncrementalPredicates(options.modelConfig);
    if (this.context.type === "clickhouse" && !clickhouseInsertsOnly) {
      const clickhouseStrategies = ["append", "legacy", "delete+insert", "insert_overwrite", "microbatch"];
      if (!clickhouseStrategies.includes(configuredStrategy) && !options.renderIncrementalStrategySql) {
        throw new DbtError(`ClickHouse incremental strategy ${JSON.stringify(configuredStrategy)} is not supported`, {
          code: "UNSUPPORTED_INCREMENTAL_STRATEGY",
        });
      }
      if (!customMicrobatchWithoutBatch && ["legacy", "delete+insert", "microbatch"].includes(configuredStrategy) && !hasUniqueKey) {
        throw new DbtError(`ClickHouse ${configuredStrategy} strategy requires a non-empty unique_key`, { code: "INVALID_INCREMENTAL_CONFIG" });
      }
      if (!customMicrobatchWithoutBatch && ["delete+insert", "microbatch"].includes(configuredStrategy) && !this.context.clickhouseHasLightweightDeletes) {
        throw new DbtError(
          `ClickHouse ${configuredStrategy} requires lightweight deletes; enable use_lw_deletes in the profile or allow_experimental_lightweight_delete on the server`,
          { code: "UNSUPPORTED_INCREMENTAL_STRATEGY" },
        );
      }
      if (configuredStrategy === "insert_overwrite") {
        const partitionValue = options.modelConfig?.partitionBy ?? options.modelConfig?.partition_by;
        if (this.clickhouseSqlExpressions(partitionValue, "partition_by").length === 0) {
          throw new DbtError("ClickHouse insert_overwrite requires a non-empty partition_by", { code: "INVALID_INCREMENTAL_CONFIG" });
        }
        if (hasUniqueKey) throw new DbtError("ClickHouse insert_overwrite does not support unique_key", { code: "INVALID_INCREMENTAL_CONFIG" });
      }
    }
    if (
      this.context.type === "clickhouse" &&
      !clickhouseInsertsOnly &&
      !options.renderIncrementalStrategySql &&
      incrementalPredicates.length > 0 &&
      !["delete+insert", "microbatch"].includes(configuredStrategy)
    ) {
      throw new DbtError(`ClickHouse incremental_predicates are only supported with delete+insert or microbatch, not ${JSON.stringify(configuredStrategy)}`, {
        code: "INVALID_INCREMENTAL_CONFIG",
      });
    }
    if (configuredStrategy === "microbatch" && !customMicrobatchWithoutBatch) {
      if (!options.microbatch) throw new DbtError(`${this.context.type} microbatch execution requires a batch context`, { code: "INVALID_MICROBATCH_CONFIG" });
      if (this.context.type === "bigquery") {
        const partitionValue = options.modelConfig?.partitionBy ?? options.modelConfig?.partition_by;
        if (partitionValue === undefined) throw new DbtError("BigQuery microbatch requires partition_by", { code: "INVALID_INCREMENTAL_CONFIG" });
        const partition = mapping(partitionValue);
        const granularity = (stringValue(partition.granularity) ?? "day").toLowerCase();
        if (granularity !== options.modelConfig?.batchSize) {
          throw new DbtError(`BigQuery microbatch requires partition_by granularity ${JSON.stringify(options.modelConfig?.batchSize)} to match batch_size`, {
            code: "INVALID_INCREMENTAL_CONFIG",
          });
        }
        this.bigQueryPartitionExpression(partitionValue);
      } else if (this.context.type === "spark") {
        const partitionValue = options.modelConfig?.partitionBy ?? options.modelConfig?.partition_by;
        if (!(typeof partitionValue === "string" && partitionValue.trim().length > 0) && !(Array.isArray(partitionValue) && partitionValue.length > 0)) {
          throw new DbtError("Spark microbatch requires partition_by", { code: "INVALID_INCREMENTAL_CONFIG" });
        }
      } else if (this.context.type === "clickhouse") {
        if (!hasUniqueKey) throw new DbtError("ClickHouse microbatch requires a non-empty unique_key", { code: "INVALID_INCREMENTAL_CONFIG" });
        if (!this.context.clickhouseHasLightweightDeletes)
          throw new DbtError(
            "ClickHouse microbatch requires lightweight deletes; enable use_lw_deletes in the profile or allow_experimental_lightweight_delete on the server",
            { code: "UNSUPPORTED_INCREMENTAL_STRATEGY" },
          );
      } else if (!["databricks", "exasol", "redshift", "snowflake", "spark", "trino", "starburst"].includes(this.context.type)) {
        throw new DbtError(`${this.context.type} does not support the microbatch incremental strategy through the ADBC adapter`, {
          code: "UNSUPPORTED_INCREMENTAL_STRATEGY",
        });
      }
    } else if (options.microbatch && !(this.context.type === "clickhouse" && clickhouseInsertsOnly)) {
      throw new DbtError(`${this.context.type} batch context requires incremental_strategy='microbatch'`, { code: "INVALID_MICROBATCH_CONFIG" });
    }
    const microbatchQueryColumns = options.microbatch ? await this.context.getColumnsInQuery(sql, options.sqlHeader) : undefined;
    if (options.microbatch && !microbatchQueryColumns?.some((column) => column.name.toLowerCase() === options.microbatch!.eventTime.toLowerCase())) {
      throw new DbtError(`Microbatch event_time ${JSON.stringify(options.microbatch.eventTime)} must be returned by the model query`, {
        code: "INVALID_INCREMENTAL_CONFIG",
      });
    }
    const existing = await this.context.getRelationMetadata(options.relation);
    if (options.fullRefresh || !existing || existing.type !== "table") {
      await this.createTable(options.relation, sql, options.contract, options.modelConfig, options.sqlHeader);
      return;
    }
    const strategy =
      options.microbatch && !(this.context.type === "clickhouse" && clickhouseInsertsOnly)
        ? this.context.type === "bigquery"
          ? "insert_overwrite"
          : "delete+insert"
        : configuredStrategy;
    if (this.context.type === "bigquery" && !["merge", "insert_overwrite", "microbatch"].includes(strategy)) {
      throw new DbtError(`BigQuery incremental strategy ${JSON.stringify(strategy)} is not supported`, { code: "UNSUPPORTED_INCREMENTAL_STRATEGY" });
    }
    const allSourceColumns = await this.context.getColumnsInQuery(sql, options.sqlHeader);
    const ingestionPartitionField = this.bigQueryIngestionPartitionField(options.modelConfig);
    const ingestionPartitionColumn =
      ingestionPartitionField === undefined
        ? undefined
        : allSourceColumns.find((column) => column.name.toLowerCase() === ingestionPartitionField.toLowerCase());
    if (ingestionPartitionField !== undefined && !ingestionPartitionColumn) {
      throw new DbtError(`BigQuery ingestion partition field ${JSON.stringify(ingestionPartitionField)} is not returned by the model query`, {
        code: "INVALID_INCREMENTAL_CONFIG",
      });
    }
    const sourceColumns =
      ingestionPartitionField === undefined
        ? allSourceColumns
        : allSourceColumns.filter((column) => column.name.toLowerCase() !== ingestionPartitionField.toLowerCase());
    const targetColumns = await this.context.getColumnsInRelation(options.relation);
    if (
      options.microbatch &&
      this.bigQueryIngestionPartitionField(options.modelConfig)?.toLowerCase() !== options.microbatch.eventTime.toLowerCase() &&
      !targetColumns.some((column) => column.name.toLowerCase() === options.microbatch!.eventTime.toLowerCase())
    ) {
      throw new DbtError(`Microbatch event_time ${JSON.stringify(options.microbatch.eventTime)} does not exist in the target table`, {
        code: "INVALID_INCREMENTAL_CONFIG",
      });
    }
    const columns = await this.reconcileIncrementalColumns(
      options.relation,
      sourceColumns,
      targetColumns,
      options.onSchemaChange ?? "ignore",
      "",
      options.contract,
    );
    if (options.renderIncrementalStrategySql) {
      if (this.context.type === "bigquery" || this.context.type === "spark") {
        throw new DbtError(`${this.context.type} does not support custom incremental strategy macros`, { code: "UNSUPPORTED_INCREMENTAL_STRATEGY" });
      }
      const stageName = `__dbt_incremental_${randomUUID().replaceAll("-", "")}`;
      const quotedStageName = this.context.quote(stageName);
      const stageType = this.context.type === "databricks" ? "view" : "table";
      const createStageSql = stageType === "view" ? `CREATE TEMP VIEW ${quotedStageName} AS\n${sql}` : `CREATE TEMPORARY TABLE ${quotedStageName} AS\n${sql}`;
      await this.context.execute(withSqlHeader(options.sqlHeader, createStageSql));
      try {
        const customSql = await options.renderIncrementalStrategySql({
          targetRelation: options.relation,
          tempRelation: { identifier: stageName },
          ...(options.uniqueKey === undefined ? {} : { uniqueKey: options.uniqueKey }),
          destColumns: columns,
          incrementalPredicates,
          ...(options.microbatch === undefined ? {} : { microbatch: options.microbatch }),
        });
        await this.context.execute(customSql);
      } finally {
        await this.context.execute(`DROP ${stageType.toUpperCase()} IF EXISTS ${quotedStageName}`).catch(() => undefined);
      }
      return;
    }
    const mergeWithoutKey = strategy === "merge" && !hasUniqueKey && ["databricks", "redshift", "snowflake", "spark"].includes(this.context.type);
    const deleteInsertWithoutKeyFallback = this.context.type !== "clickhouse" && strategy === "delete+insert" && !hasUniqueKey && !options.microbatch;
    if (strategy === "append" || deleteInsertWithoutKeyFallback || mergeWithoutKey) {
      if (this.context.type === "athena") {
        await this.athenaWriteIncremental({
          relation: options.relation,
          sql,
          columns,
          ...(options.modelConfig ? { config: options.modelConfig } : {}),
          ...(options.sqlHeader ? { sqlHeader: options.sqlHeader } : {}),
          overwrite: false,
        });
        return;
      }
      const querySettings = this.context.type === "clickhouse" ? this.clickhouseQuerySettings(options.modelConfig) : "";
      await this.context.execute(
        withSqlHeader(
          options.sqlHeader,
          `INSERT INTO ${this.context.renderRelation(options.relation)} (${columns.map((column) => this.context.quote(column.name)).join(", ")})\nSELECT ${columns.map((column) => `dbt_source.${this.context.quote(column.name)}`).join(", ")} FROM (${sql}) AS dbt_source${querySettings}`,
        ),
      );
      return;
    }
    if (strategy === "insert_overwrite") {
      if (this.context.type === "clickhouse") await this.clickhouseInsertOverwrite(options.relation, sql, options.modelConfig, options.sqlHeader);
      else if (this.context.type === "athena") {
        await this.athenaWriteIncremental({
          relation: options.relation,
          sql,
          columns,
          ...(options.modelConfig ? { config: options.modelConfig } : {}),
          ...(options.sqlHeader ? { sqlHeader: options.sqlHeader } : {}),
          overwrite: true,
        });
      } else if (this.context.type === "bigquery") {
        await this.insertOverwriteBigQuery({
          relation: options.relation,
          sql,
          columns,
          ...(options.sqlHeader ? { sqlHeader: options.sqlHeader } : {}),
          ...(ingestionPartitionColumn ? { ingestionPartitionField: ingestionPartitionColumn.name } : {}),
          ...(options.modelConfig ? { modelConfig: options.modelConfig } : {}),
        });
      } else
        throw new DbtError(`${this.context.type} does not support insert_overwrite through the ADBC adapter`, { code: "UNSUPPORTED_INCREMENTAL_STRATEGY" });
      return;
    }
    if (options.microbatch) {
      const eventTime = options.microbatch.eventTime.trim();
      if (!eventTime || !columns.some((column) => column.name.toLowerCase() === eventTime.toLowerCase())) {
        throw new DbtError(`Microbatch event_time ${JSON.stringify(eventTime)} must be returned by the model query`, { code: "INVALID_INCREMENTAL_CONFIG" });
      }
      if (!targetColumns.some((column) => column.name.toLowerCase() === eventTime.toLowerCase())) {
        throw new DbtError(`Microbatch event_time ${JSON.stringify(eventTime)} does not exist in the target table`, { code: "INVALID_INCREMENTAL_CONFIG" });
      }
      const start = options.microbatch.eventTimeStart.replaceAll("'", "''");
      const end = options.microbatch.eventTimeEnd.replaceAll("'", "''");
      const relation = this.context.renderRelation(options.relation);
      const predicate = `${this.context.quote(eventTime)} >= '${start}' AND ${this.context.quote(eventTime)} < '${end}'`;
      const insertSql = `SELECT ${columns.map((column) => `dbt_source.${this.context.quote(column.name)}`).join(", ")} FROM (${sql}) AS dbt_source`;
      if (this.context.type === "databricks") {
        await this.context.execute(withSqlHeader(options.sqlHeader, `INSERT INTO ${relation} BY NAME REPLACE WHERE ${predicate}\n${insertSql}`));
        return;
      }
      if (this.context.type === "clickhouse") {
        const predicates = [...incrementalPredicates, `${this.context.quote(eventTime)} >= '${start}' AND ${this.context.quote(eventTime)} < '${end}'`];
        await this.clickhouseDeleteInsert(options.relation, sql, columns, normalizedKeys, predicates, options.modelConfig, options.sqlHeader);
        return;
      }
      const deleteSql = `DELETE FROM ${relation} WHERE ${predicate}`;
      const appendSql = `INSERT INTO ${relation} (${columns.map((column) => this.context.quote(column.name)).join(", ")})\n${insertSql}`;
      if (this.context.type === "redshift" || this.context.type === "snowflake") {
        await this.context.execute("BEGIN TRANSACTION");
        try {
          await this.context.execute(deleteSql);
          await this.context.execute(withSqlHeader(options.sqlHeader, appendSql));
          await this.context.execute("COMMIT");
        } catch (error) {
          await this.context.execute("ROLLBACK").catch(() => undefined);
          throw error;
        }
      } else {
        await this.context.execute(deleteSql);
        await this.context.execute(withSqlHeader(options.sqlHeader, appendSql));
      }
      return;
    }
    if (this.context.type === "clickhouse" && strategy === "legacy") {
      if (!hasUniqueKey || normalizedKeys.some((key) => !columns.some((column) => column.name.toLowerCase() === key.toLowerCase()))) {
        throw new DbtError("ClickHouse legacy incremental strategy requires unique_key columns returned by the model query", {
          code: "INVALID_INCREMENTAL_CONFIG",
        });
      }
      if (incrementalPredicates.length > 0)
        throw new DbtError("ClickHouse incremental_predicates are not supported with the legacy strategy", { code: "INVALID_INCREMENTAL_CONFIG" });
      await this.clickhouseLegacyIncremental(options.relation, sql, columns, normalizedKeys, options.modelConfig, options.sqlHeader);
      return;
    }
    if (this.context.type === "clickhouse" && strategy === "delete+insert") {
      if (!hasUniqueKey || normalizedKeys.some((key) => !columns.some((column) => column.name.toLowerCase() === key.toLowerCase()))) {
        throw new DbtError("ClickHouse delete+insert strategy requires unique_key columns returned by the model query", { code: "INVALID_INCREMENTAL_CONFIG" });
      }
      if (!this.context.clickhouseHasLightweightDeletes)
        throw new DbtError(
          "ClickHouse delete+insert requires lightweight deletes; enable use_lw_deletes in the profile or allow_experimental_lightweight_delete on the server",
          { code: "UNSUPPORTED_INCREMENTAL_STRATEGY" },
        );
      await this.clickhouseDeleteInsert(options.relation, sql, columns, normalizedKeys, incrementalPredicates, options.modelConfig, options.sqlHeader);
      return;
    }
    if (strategy !== "merge" && strategy !== "delete+insert")
      throw new DbtError(`${this.context.type} incremental strategy ${JSON.stringify(strategy)} is not supported`, {
        code: "UNSUPPORTED_INCREMENTAL_STRATEGY",
      });
    if (keys.length === 0 || keys.some((key) => !columns.some((column) => column.name === key))) {
      throw new DbtError(`Incremental strategy ${JSON.stringify(strategy)} requires unique_key columns returned by the model query`, {
        code: "INVALID_INCREMENTAL_CONFIG",
      });
    }
    const relation = this.context.renderRelation(options.relation);
    const condition = this.keyMatch(keys, "DBT_INTERNAL_DEST", "DBT_INTERNAL_SOURCE", options.nullSafeKeyEquality === true);
    const mergeCondition = [condition, ...incrementalPredicates.map((predicate) => `(${predicate})`)].join(" AND ");
    if (strategy === "merge") {
      if (this.context.type === "clickhouse")
        throw new DbtError("ClickHouse does not support the merge incremental strategy through the ADBC adapter", { code: "UNSUPPORTED_INCREMENTAL_STRATEGY" });
      const updateColumns = incrementalMergeUpdateColumns(
        columns.map((column) => column.name),
        options.modelConfig,
      );
      const matched =
        updateColumns.length > 0
          ? ` WHEN MATCHED THEN UPDATE SET ${updateColumns.map((column) => `${this.context.quote(column)} = DBT_INTERNAL_SOURCE.${this.context.quote(column)}`).join(", ")}`
          : "";
      const ingestionTimeMerge = this.context.type === "bigquery" && ingestionPartitionColumn !== undefined;
      const insertColumns = [...(ingestionTimeMerge ? ["_PARTITIONTIME"] : []), ...columns.map((column) => column.name)]
        .map((column) => this.context.quote(column))
        .join(", ");
      const values = [
        ...(ingestionTimeMerge ? ["DBT_INTERNAL_SOURCE._PARTITIONTIME"] : []),
        ...columns.map((column) => `DBT_INTERNAL_SOURCE.${this.context.quote(column.name)}`),
      ].join(", ");
      const sourceSql = ingestionTimeMerge
        ? `SELECT dbt_source.${this.context.quote(ingestionPartitionColumn.name)} AS _PARTITIONTIME, ${columns.map((column) => `dbt_source.${this.context.quote(column.name)}`).join(", ")} FROM (${sql}) AS dbt_source`
        : sql;
      const aliasKeyword = this.context.type === "exasol" ? "" : " AS";
      await this.context.execute(
        withSqlHeader(
          options.sqlHeader,
          `MERGE INTO ${relation}${aliasKeyword} DBT_INTERNAL_DEST USING (${sourceSql})${aliasKeyword} DBT_INTERNAL_SOURCE ON ${mergeCondition}${matched} WHEN NOT MATCHED THEN INSERT (${insertColumns}) VALUES (${values})`,
        ),
      );
      return;
    }
    if (this.context.type === "clickhouse")
      throw new DbtError("ClickHouse delete+insert strategy was not resolved before SQL generation", { code: "UNSUPPORTED_INCREMENTAL_STRATEGY" });
    const deletePredicates = incrementalPredicates.map((predicate) => `AND (${predicate})`).join(" ");
    const deleteAlias = this.context.type === "exasol" ? " DBT_INTERNAL_DEST" : " AS DBT_INTERNAL_DEST";
    await this.context.execute(
      withSqlHeader(
        options.sqlHeader,
        `DELETE FROM ${relation}${deleteAlias} WHERE EXISTS (SELECT 1 FROM (${sql}) AS DBT_INTERNAL_SOURCE WHERE ${condition}) ${deletePredicates}`.trim(),
      ),
    );
    await this.context.execute(
      withSqlHeader(
        options.sqlHeader,
        `INSERT INTO ${relation} (${columns.map((column) => this.context.quote(column.name)).join(", ")})\nSELECT ${columns.map((column) => `DBT_INTERNAL_SOURCE.${this.context.quote(column.name)}`).join(", ")} FROM (${sql}) AS DBT_INTERNAL_SOURCE`,
      ),
    );
  }

  private async createTable(relation: RelationParts, sql: string, contract?: DbtModelContract, modelConfig?: ModelConfig, sqlHeader?: string): Promise<void> {
    if (!contract) {
      await this.replaceTable(relation, sql, modelConfig, sqlHeader);
      return;
    }
    const queryColumns = await this.context.getColumnsInQuery(sql, sqlHeader);
    const expectedColumns = contract.columns.map((column) => column.name);
    if (
      queryColumns.length !== expectedColumns.length ||
      expectedColumns.some((name, index) => queryColumns[index]?.name.toLowerCase() !== name.toLowerCase())
    ) {
      throw new DbtError(`Model query columns do not match the enforced contract for ${relation.identifier}`, { code: "MODEL_CONTRACT_MISMATCH" });
    }
    const ingestionPartitionField = this.context.type === "bigquery" ? this.bigQueryIngestionPartitionField(modelConfig) : undefined;
    const ingestionPartitionColumn =
      ingestionPartitionField === undefined ? undefined : queryColumns.find((column) => column.name.toLowerCase() === ingestionPartitionField.toLowerCase());
    if (ingestionPartitionField !== undefined && !ingestionPartitionColumn) {
      throw new DbtError(`BigQuery ingestion partition field ${JSON.stringify(ingestionPartitionField)} is not returned by the model query`, {
        code: "INVALID_INCREMENTAL_CONFIG",
      });
    }
    const physicalContractColumns =
      ingestionPartitionField === undefined
        ? contract.columns
        : contract.columns.filter((column) => column.name.toLowerCase() !== ingestionPartitionField.toLowerCase());
    if (ingestionPartitionField !== undefined && physicalContractColumns.length === 0) {
      throw new DbtError("BigQuery ingestion-time partitioned tables require at least one stored model column", { code: "INVALID_INCREMENTAL_CONFIG" });
    }
    await this.context.dropRelation(relation, modelConfig);
    const tableContract =
      ingestionPartitionField === undefined
        ? contract
        : {
            ...contract,
            columns: physicalContractColumns,
          };
    const schema = renderContractTableSchema(this.context, tableContract);
    const snowflakeTableConfig = this.context.type === "snowflake" ? this.snowflakeIcebergConfig(modelConfig, relation) : undefined;
    const tableKind = snowflakeTableConfig === undefined ? "TABLE" : "ICEBERG TABLE";
    const tableConfig =
      snowflakeTableConfig ??
      (this.context.type === "bigquery"
        ? this.bigQueryTableConfig(modelConfig, relation)
        : this.context.type === "clickhouse"
          ? this.clickhouseTableConfig(modelConfig)
          : this.context.type === "databricks"
            ? await this.databricksTableConfig(modelConfig, relation)
            : this.context.type === "athena"
              ? ""
              : "");
    if (this.context.type === "athena") {
      const tableType = this.athenaTableType(modelConfig);
      const location = this.athenaTableLocation(relation, modelConfig);
      const partitionSpecs = this.athenaPartitionSpecs(modelConfig);
      const partitionColumns = this.athenaPartitionColumns(modelConfig);
      const partitionSet = new Set(partitionColumns.map((column) => column.toLowerCase()));
      if (tableType === "iceberg") {
        const partitioning =
          partitionSpecs.length > 0 ? ` PARTITIONED BY (${partitionSpecs.map((spec) => this.athenaIcebergPartitionExpression(spec)).join(", ")})` : "";
        await this.context.execute(
          `CREATE TABLE ${this.context.renderRelation(relation)} (${schema})${partitioning} LOCATION ${stringLiteral(location)} TBLPROPERTIES ('table_type' = 'ICEBERG')`,
        );
      } else {
        const dataColumns = contract.columns.filter((column) => !partitionSet.has(column.name.toLowerCase()));
        if (dataColumns.length === 0)
          throw new DbtError("Athena Hive contract tables require at least one non-partition column", { code: "INVALID_MODEL_CONFIG" });
        const partitionDefinitions = contract.columns
          .filter((column) => partitionSet.has(column.name.toLowerCase()))
          .map((column) => `${this.context.quote(column.name)} ${column.dataType.trim()}`);
        const dataDefinitions = dataColumns.map((column) => `${this.context.quote(column.name)} ${column.dataType.trim()}`);
        const partitioning = partitionDefinitions.length > 0 ? ` PARTITIONED BY (${partitionDefinitions.join(", ")})` : "";
        await this.context.execute(
          `CREATE EXTERNAL TABLE ${this.context.renderRelation(relation)} (${dataDefinitions.join(", ")})${partitioning} STORED AS PARQUET LOCATION ${stringLiteral(location)}`,
        );
      }
    } else {
      await this.context.execute(`CREATE ${tableKind} ${this.context.renderRelation(relation)} (${schema})${tableConfig}`);
    }
    if (ingestionPartitionField !== undefined) {
      const physicalColumns = physicalContractColumns.map((column) => ({ name: column.name, type: column.dataType }));
      await this.insertBigQueryIngestionRows(relation, sql, physicalColumns, ingestionPartitionColumn?.name ?? ingestionPartitionField, sqlHeader);
      return;
    }
    const querySettings = this.context.type === "clickhouse" ? this.clickhouseQuerySettings(modelConfig) : "";
    await this.context.execute(
      withSqlHeader(
        sqlHeader,
        `INSERT INTO ${this.context.renderRelation(relation)} (${expectedColumns.map((name) => this.context.quote(name)).join(", ")})\n${sql}${querySettings}`,
      ),
    );
    await this.applyExasolTableConfiguration(relation, modelConfig, contract);
  }

  private bigQueryIngestionPartitionField(modelConfig?: ModelConfig): string | undefined {
    if (this.context.type !== "bigquery") return undefined;
    const partitionValue = modelConfig?.partitionBy ?? modelConfig?.partition_by;
    const partition = mapping(partitionValue);
    if (partition.time_ingestion_partitioning !== true && partition.timeIngestionPartitioning !== true) return undefined;
    const field = stringValue(partition.field);
    if (!field) throw new DbtError("BigQuery ingestion-time partitioning requires partition_by.field", { code: "INVALID_INCREMENTAL_CONFIG" });
    const dataType = (stringValue(partition.data_type ?? partition.dataType) ?? "timestamp").toLowerCase();
    if (dataType !== "timestamp")
      throw new DbtError("BigQuery ingestion-time partitioning requires data_type timestamp", { code: "INVALID_INCREMENTAL_CONFIG" });
    return field;
  }

  private bigQueryPartitionExpression(partitionValue: unknown, qualifier?: string, useIngestionTimeColumn = false): string {
    const partition = mapping(partitionValue);
    const partitionField = typeof partitionValue === "string" ? partitionValue : stringValue(partition.field);
    if (!partitionField) throw new DbtError("BigQuery partition_by requires a field", { code: "INVALID_INCREMENTAL_CONFIG" });
    const ingestionTime = partition.time_ingestion_partitioning === true || partition.timeIngestionPartitioning === true;
    if (ingestionTime && (stringValue(partition.data_type ?? partition.dataType) ?? "timestamp").toLowerCase() !== "timestamp") {
      throw new DbtError("BigQuery ingestion-time partitioning requires data_type timestamp", { code: "INVALID_INCREMENTAL_CONFIG" });
    }
    const fieldName = ingestionTime && useIngestionTimeColumn ? "_PARTITIONTIME" : partitionField;
    const field = qualifier ? `${qualifier}.${this.context.quote(fieldName)}` : this.context.quote(fieldName);
    const dataType = (stringValue(partition.data_type ?? partition.dataType) ?? (ingestionTime ? "timestamp" : "date")).toLowerCase();
    if (dataType === "int64") {
      const range = mapping(partition.range);
      const start = Number(range.start);
      const end = Number(range.end);
      const interval = Number(range.interval);
      if (![start, end, interval].every(Number.isSafeInteger) || start >= end || interval <= 0) {
        throw new DbtError("BigQuery int64 partition_by requires integer range start, end, and interval values", { code: "INVALID_INCREMENTAL_CONFIG" });
      }
      return `RANGE_BUCKET(${field}, GENERATE_ARRAY(${start}, ${end}, ${interval}))`;
    }
    const functions: Record<string, string> = { date: "DATE_TRUNC", timestamp: "TIMESTAMP_TRUNC", datetime: "DATETIME_TRUNC" };
    const truncation = functions[dataType];
    if (!truncation) throw new DbtError(`BigQuery does not support partition data type ${JSON.stringify(dataType)}`, { code: "INVALID_INCREMENTAL_CONFIG" });
    const granularity = (stringValue(partition.granularity) ?? "day").toUpperCase();
    const validGranularities = dataType === "date" ? ["DAY", "MONTH", "YEAR"] : ["HOUR", "DAY", "MONTH", "YEAR"];
    if (!validGranularities.includes(granularity))
      throw new DbtError(`BigQuery does not support ${granularity.toLowerCase()} partition granularity for ${dataType}`, {
        code: "INVALID_INCREMENTAL_CONFIG",
      });
    return `${truncation}(${field}, ${granularity})`;
  }

  private bigQueryMaterializedViewConfig(modelConfig: ModelConfig): BigQueryMaterializedViewConfig {
    const config = mapping(modelConfig);
    const onConfigurationChangeValue = stringValue(config.on_configuration_change ?? config.onConfigurationChange) ?? "apply";
    const onConfigurationChange = onConfigurationChangeValue.trim().toLowerCase();
    if (onConfigurationChange !== "apply" && onConfigurationChange !== "continue" && onConfigurationChange !== "fail") {
      throw new DbtError("BigQuery materialized_view on_configuration_change must be apply, continue, or fail", { code: "INVALID_MODEL_CONFIG" });
    }

    const enableRefreshValue = config.enable_refresh ?? config.enableRefresh;
    if (enableRefreshValue !== undefined && typeof enableRefreshValue !== "boolean") {
      throw new DbtError("BigQuery materialized_view enable_refresh must be a boolean", { code: "INVALID_MODEL_CONFIG" });
    }
    const enableRefresh = enableRefreshValue !== false;
    let refreshIntervalMinutes: number | undefined;
    if (enableRefresh) {
      const refreshIntervalValue = config.refresh_interval_minutes ?? config.refreshIntervalMinutes;
      const refreshInterval = refreshIntervalValue === undefined ? 30 : Number(refreshIntervalValue);
      if (!Number.isFinite(refreshInterval) || refreshInterval < 1 || refreshInterval > 10080) {
        throw new DbtError("BigQuery materialized_view refresh_interval_minutes must be between 1 and 10080", { code: "INVALID_MODEL_CONFIG" });
      }
      refreshIntervalMinutes = refreshInterval;
    }

    let maxStaleness: BigQueryMaterializedViewConfig["maxStaleness"];
    const maxStalenessValue = config.max_staleness ?? config.maxStaleness;
    if (enableRefresh && maxStalenessValue !== undefined && maxStalenessValue !== null) {
      if (typeof maxStalenessValue !== "string") {
        throw new DbtError("BigQuery materialized_view max_staleness must be an INTERVAL string", { code: "INVALID_MODEL_CONFIG" });
      }
      const signature = bigQueryIntervalSignature(maxStalenessValue);
      if (signature === undefined) {
        throw new DbtError("BigQuery materialized_view max_staleness must be an INTERVAL literal", { code: "INVALID_MODEL_CONFIG" });
      }
      maxStaleness = {
        sql: maxStalenessValue.trim(),
        signature,
      };
    }

    let partitionBy: BigQueryMaterializedViewConfig["partitionBy"];
    const partitionValue = config.partition_by ?? config.partitionBy;
    if (partitionValue !== undefined && partitionValue !== null) {
      const partition = mapping(partitionValue);
      const ingestionPartitioning = partition.time_ingestion_partitioning ?? partition.timeIngestionPartitioning;
      if (ingestionPartitioning === true || partition.copy_partitions === true || partition.copyPartitions === true) {
        throw new DbtError("BigQuery materialized_view partition_by does not support ingestion-time partitioning or copy_partitions", {
          code: "INVALID_MODEL_CONFIG",
        });
      }
      const field = typeof partitionValue === "string" ? partitionValue.trim() : stringValue(partition.field)?.trim();
      if (!field) throw new DbtError("BigQuery materialized_view partition_by requires a field", { code: "INVALID_MODEL_CONFIG" });
      const dataType = (stringValue(partition.data_type ?? partition.dataType) ?? "date").toLowerCase();
      if (dataType === "int64") {
        const range = mapping(partition.range);
        const start = Number(range.start);
        const end = Number(range.end);
        const interval = Number(range.interval);
        if (![start, end, interval].every(Number.isSafeInteger) || start >= end || interval <= 0) {
          throw new DbtError("BigQuery materialized_view int64 partition_by requires integer range start, end, and interval values", {
            code: "INVALID_MODEL_CONFIG",
          });
        }
        partitionBy = {
          sql: this.bigQueryPartitionExpression(partitionValue),
          signature: JSON.stringify(["range", field.toLowerCase(), start, end, interval]),
        };
      } else {
        const granularity = (stringValue(partition.granularity) ?? "day").toUpperCase();
        partitionBy = {
          sql: this.bigQueryPartitionExpression(partitionValue),
          signature: JSON.stringify(["time", field.toLowerCase(), granularity]),
        };
      }
    }

    const clusterValue = config.cluster_by ?? config.clusterBy;
    if (clusterValue !== undefined && clusterValue !== null && typeof clusterValue !== "string" && !Array.isArray(clusterValue)) {
      throw new DbtError("BigQuery materialized_view cluster_by must be a field name or list of field names", { code: "INVALID_MODEL_CONFIG" });
    }
    if (Array.isArray(clusterValue) && clusterValue.some((field) => typeof field !== "string")) {
      throw new DbtError("BigQuery materialized_view cluster_by must contain only strings", { code: "INVALID_MODEL_CONFIG" });
    }
    const clusterBy = stringList(clusterValue).map((field) => field.trim());
    if (clusterBy.some((field) => field.length === 0) || clusterBy.length > 4) {
      throw new DbtError("BigQuery materialized_view cluster_by accepts up to four non-empty field names", { code: "INVALID_MODEL_CONFIG" });
    }

    if (config.description !== undefined && config.description !== null && typeof config.description !== "string") {
      throw new DbtError("BigQuery materialized_view description must be a string", { code: "INVALID_MODEL_CONFIG" });
    }
    const description = typeof config.description === "string" && config.description.length > 0 ? config.description : undefined;
    const hoursValue = config.hours_to_expiration ?? config.hoursToExpiration;
    let hoursToExpiration: number | undefined;
    if (hoursValue !== undefined && hoursValue !== null) {
      const hours = Number(hoursValue);
      if (!Number.isSafeInteger(hours) || hours < 0) {
        throw new DbtError("BigQuery materialized_view hours_to_expiration must be a non-negative integer", { code: "INVALID_MODEL_CONFIG" });
      }
      hoursToExpiration = hours;
    }
    const kmsKeyNameValue = config.kms_key_name ?? config.kmsKeyName;
    if (kmsKeyNameValue !== undefined && kmsKeyNameValue !== null && typeof kmsKeyNameValue !== "string") {
      throw new DbtError("BigQuery materialized_view kms_key_name must be a string", { code: "INVALID_MODEL_CONFIG" });
    }

    return {
      onConfigurationChange,
      enableRefresh,
      ...(refreshIntervalMinutes === undefined ? {} : { refreshIntervalMinutes }),
      ...(maxStaleness === undefined ? {} : { maxStaleness }),
      ...(partitionBy === undefined ? {} : { partitionBy }),
      clusterBy,
      ...(description === undefined ? {} : { description }),
      labels: stringMap(config.labels, "materialized_view labels"),
      resourceTags: stringMap(config.resource_tags ?? config.resourceTags, "materialized_view resource_tags"),
      ...(hoursToExpiration === undefined ? {} : { hoursToExpiration }),
      ...(typeof kmsKeyNameValue === "string" && kmsKeyNameValue.length > 0 ? { kmsKeyName: kmsKeyNameValue } : {}),
    };
  }

  private bigQueryMaterializedViewOptions(config: BigQueryMaterializedViewConfig, includeUnset = false): string[] {
    const options = [`enable_refresh=${String(config.enableRefresh).toUpperCase()}`];
    if (config.refreshIntervalMinutes !== undefined) options.push(`refresh_interval_minutes=${config.refreshIntervalMinutes}`);
    else if (includeUnset) options.push("refresh_interval_minutes=NULL");
    if (config.maxStaleness) options.push(`max_staleness=${config.maxStaleness.sql}`);
    else if (includeUnset) options.push("max_staleness=NULL");
    if (config.description !== undefined) options.push(`description=${stringLiteral(config.description)}`);
    else if (includeUnset) options.push("description=NULL");
    if (Object.keys(config.labels).length > 0) {
      options.push(
        `labels=[${Object.entries(config.labels)
          .map(([key, value]) => `(${stringLiteral(key)}, ${stringLiteral(value)})`)
          .join(", ")}]`,
      );
    } else if (includeUnset) options.push("labels=NULL");
    if (Object.keys(config.resourceTags).length > 0) {
      options.push(
        `tags=[${Object.entries(config.resourceTags)
          .map(([key, value]) => `(${stringLiteral(key)}, ${stringLiteral(value)})`)
          .join(", ")}]`,
      );
    } else if (includeUnset) options.push("tags=NULL");
    if (config.hoursToExpiration !== undefined) {
      options.push(`expiration_timestamp=TIMESTAMP_ADD(CURRENT_TIMESTAMP(), INTERVAL ${config.hoursToExpiration} HOUR)`);
    } else if (includeUnset) options.push("expiration_timestamp=NULL");
    if (config.kmsKeyName !== undefined) options.push(`kms_key_name=${stringLiteral(config.kmsKeyName)}`);
    else if (includeUnset) options.push("kms_key_name=NULL");
    return options;
  }

  private bigQueryMaterializedViewDdl(relation: RelationParts, sql: string, config: BigQueryMaterializedViewConfig): string {
    const partition = config.partitionBy ? ` PARTITION BY ${config.partitionBy.sql}` : "";
    const clustering = config.clusterBy.length > 0 ? ` CLUSTER BY ${config.clusterBy.map((field) => this.context.quote(field)).join(", ")}` : "";
    const options = this.bigQueryMaterializedViewOptions(config);
    return `CREATE MATERIALIZED VIEW ${this.context.renderRelation(relation)}${partition}${clustering} OPTIONS (${options.join(", ")}) AS\n${sql}`;
  }

  private async bigQueryMaterializedViewState(relation: RelationParts): Promise<Record<string, unknown>> {
    const project = relation.database ?? this.context.defaultDatabase();
    const dataset = relation.schema ?? this.context.defaultSchema();
    if (!project || !dataset) {
      throw new DbtError("BigQuery materialized_view requires a project and dataset", { code: "INVALID_MODEL_CONFIG" });
    }
    const url = `https://bigquery.googleapis.com/bigquery/v2/projects/${encodeURIComponent(project)}/datasets/${encodeURIComponent(dataset)}/tables/${encodeURIComponent(relation.identifier)}`;
    return this.context.bigQueryApiRequest(url);
  }

  private bigQueryMaterializedViewChanges(
    table: Record<string, unknown>,
    config: BigQueryMaterializedViewConfig,
  ): { changes: string[]; requiresReplacement: boolean; enableRefresh: boolean } {
    const materializedView = mapping(table.materializedView);
    const currentEnableRefresh = materializedView.enableRefresh !== false;
    const currentInterval = Number(materializedView.refreshIntervalMs ?? 1800000) / 60000;
    const changes: string[] = [];
    let requiresReplacement = false;
    if (config.enableRefresh !== currentEnableRefresh) changes.push("enable_refresh");
    if (config.enableRefresh && config.refreshIntervalMinutes !== currentInterval) changes.push("refresh_interval_minutes");
    if (config.enableRefresh && config.maxStaleness?.signature !== bigQueryIntervalSignature(stringValue(table.maxStaleness))) {
      changes.push("max_staleness");
    }
    if (stringValue(table.description) !== config.description) changes.push("description");
    if (JSON.stringify(sortedStringMap(table.labels)) !== JSON.stringify(sortedStringMap(config.labels))) changes.push("labels");
    if (JSON.stringify(sortedStringMap(table.resourceTags)) !== JSON.stringify(sortedStringMap(config.resourceTags))) changes.push("resource_tags");
    const encryption = mapping(table.encryptionConfiguration);
    if (stringValue(encryption.kmsKeyName) !== config.kmsKeyName) changes.push("kms_key_name");

    const timePartitioning = mapping(table.timePartitioning);
    const rangePartitioning = mapping(table.rangePartitioning);
    let currentPartitionSignature: string | undefined;
    if (Object.keys(rangePartitioning).length > 0) {
      const range = mapping(rangePartitioning.range);
      currentPartitionSignature = JSON.stringify([
        "range",
        (stringValue(rangePartitioning.field) ?? "").toLowerCase(),
        Number(range.start),
        Number(range.end),
        Number(range.interval),
      ]);
    } else if (Object.keys(timePartitioning).length > 0) {
      currentPartitionSignature = JSON.stringify([
        "time",
        (stringValue(timePartitioning.field) ?? "").toLowerCase(),
        (stringValue(timePartitioning.type) ?? "DAY").toUpperCase(),
      ]);
    }
    if (config.partitionBy?.signature !== currentPartitionSignature) {
      changes.push("partition_by");
      requiresReplacement = true;
    }

    const currentClusters = stringList(mapping(table.clustering).fields)
      .map((field) => field.toLowerCase())
      .sort();
    const desiredClusters = config.clusterBy.map((field) => field.toLowerCase()).sort();
    if (JSON.stringify(currentClusters) !== JSON.stringify(desiredClusters)) {
      changes.push("cluster_by");
      requiresReplacement = true;
    }

    const expirationTime = Number(table.expirationTime);
    if (config.hoursToExpiration === undefined) {
      if (Number.isFinite(expirationTime)) changes.push("hours_to_expiration");
    } else {
      const expirationHorizon = Date.now() + config.hoursToExpiration * 60 * 60 * 1000;
      if (!Number.isFinite(expirationTime) || expirationTime <= Date.now() || expirationTime > expirationHorizon + 60 * 60 * 1000) {
        changes.push("hours_to_expiration");
      }
    }

    return { changes, requiresReplacement, enableRefresh: currentEnableRefresh };
  }

  private async refreshBigQueryMaterializedView(relation: RelationParts): Promise<void> {
    const project = relation.database ?? this.context.defaultDatabase();
    const dataset = relation.schema ?? this.context.defaultSchema();
    if (!project || !dataset) {
      throw new DbtError("BigQuery materialized_view refresh requires a project and dataset", { code: "INVALID_MODEL_CONFIG" });
    }
    await this.context.execute(`CALL BQ.REFRESH_MATERIALIZED_VIEW(${stringLiteral(`${project}.${dataset}.${relation.identifier}`)})`);
  }

  private async createBigQueryMaterializedView(relation: RelationParts, sql: string, modelConfig: ModelConfig, fullRefresh: boolean): Promise<void> {
    const config = this.bigQueryMaterializedViewConfig(modelConfig);
    const existing = await this.context.getRelationMetadata(relation);
    if (existing && existing.type !== "materialized_view") {
      await this.context.dropRelation(relation, modelConfig);
    } else if (existing && fullRefresh) {
      await this.context.dropRelation(relation, modelConfig);
    } else if (existing) {
      const table = await this.bigQueryMaterializedViewState(relation);
      const { changes, requiresReplacement, enableRefresh } = this.bigQueryMaterializedViewChanges(table, config);
      if (changes.length > 0 && config.onConfigurationChange === "fail") {
        throw new DbtError(`Configuration changes detected for ${this.context.renderRelation(relation)}: ${changes.join(", ")}`, {
          code: "MATERIALIZED_VIEW_CONFIGURATION_CHANGED",
        });
      }
      if (changes.length > 0 && config.onConfigurationChange === "continue") {
        emitDbtWarning(
          "MaterializedViewConfigurationChange",
          `Configuration changes were identified and on_configuration_change was set to continue for ${this.context.renderRelation(relation)}.`,
        );
        if (!enableRefresh) await this.refreshBigQueryMaterializedView(relation);
        return;
      }
      if (changes.length > 0 && requiresReplacement) {
        await this.context.dropRelation(relation, modelConfig);
      } else if (changes.length > 0) {
        await this.context.execute(
          `ALTER MATERIALIZED VIEW ${this.context.renderRelation(relation)} SET OPTIONS (${this.bigQueryMaterializedViewOptions(config, true).join(", ")})`,
        );
        if (!config.enableRefresh) await this.refreshBigQueryMaterializedView(relation);
        return;
      } else {
        if (!enableRefresh) await this.refreshBigQueryMaterializedView(relation);
        return;
      }
    }

    await this.context.execute(this.bigQueryMaterializedViewDdl(relation, sql, config));
    if (!config.enableRefresh) await this.refreshBigQueryMaterializedView(relation);
  }

  bigQueryResourceTagsOption(config?: ModelConfig): string | undefined {
    const resourceTags = stringMap(config?.resource_tags ?? config?.resourceTags, "resource_tags");
    const entries = Object.entries(resourceTags);
    return entries.length > 0 ? `tags=[${entries.map(([key, value]) => `(${stringLiteral(key)}, ${stringLiteral(value)})`).join(", ")}]` : undefined;
  }

  private bigQueryTableConfig(modelConfig?: ModelConfig, relation?: RelationParts): string {
    const config = modelConfig ?? {};
    const tableFormat = (stringValue(config.table_format ?? config.tableFormat) ?? "").toLowerCase();
    if (tableFormat !== "" && tableFormat !== "default" && tableFormat !== "iceberg") {
      throw new DbtError(`BigQuery table_format ${JSON.stringify(tableFormat)} is not supported`, { code: "INVALID_MODEL_CONFIG" });
    }
    const lakehouseCatalog = stringValue(config.lakehouse_catalog ?? config.lakehouseCatalog);
    if (lakehouseCatalog && tableFormat !== "iceberg") {
      throw new DbtError("BigQuery lakehouse_catalog requires table_format iceberg", { code: "INVALID_MODEL_CONFIG" });
    }
    const partitionValue = config.partitionBy ?? config.partition_by;
    const partition = partitionValue === undefined ? "" : ` PARTITION BY ${this.bigQueryPartitionExpression(partitionValue, undefined, true)}`;
    const clusterValue = config.clusterBy ?? config.cluster_by;
    if (clusterValue !== undefined && typeof clusterValue !== "string" && !Array.isArray(clusterValue)) {
      throw new DbtError("BigQuery cluster_by must be a field name or list of field names", { code: "INVALID_MODEL_CONFIG" });
    }
    const clusters = stringList(clusterValue);
    if (clusters.some((field) => field.trim().length === 0) || clusters.length > 4) {
      throw new DbtError("BigQuery cluster_by accepts up to four non-empty field names", { code: "INVALID_MODEL_CONFIG" });
    }
    const clustering = clusters.length > 0 ? ` CLUSTER BY ${clusters.map((field) => this.context.quote(field)).join(", ")}` : "";
    const options: string[] = [];
    let connectionClause = "";
    if (tableFormat === "iceberg" && !lakehouseCatalog) {
      const fileFormat = (stringValue(config.file_format ?? config.fileFormat) ?? "parquet").toLowerCase();
      if (fileFormat !== "parquet") throw new DbtError("BigQuery Iceberg tables require file_format parquet", { code: "INVALID_MODEL_CONFIG" });
      const explicitStorageUri = stringValue(config.storage_uri ?? config.storageUri);
      const externalVolume = stringValue(config.external_volume ?? config.externalVolume);
      if (!explicitStorageUri && !externalVolume) {
        throw new DbtError("BigQuery Iceberg tables require external_volume or storage_uri", { code: "INVALID_MODEL_CONFIG" });
      }
      let storageUri = explicitStorageUri;
      if (!storageUri) {
        if (!relation) throw new DbtError("BigQuery Iceberg table location requires a model relation", { code: "INVALID_MODEL_CONFIG" });
        const root = stringValue(config.base_location_root ?? config.baseLocationRoot) ?? "_dbt";
        const subpath = stringValue(config.base_location_subpath ?? config.baseLocationSubpath);
        const trimSlashes = (value: string): string => value.replace(/^\/+|\/+$/g, "");
        const locationParts = [root, relation.schema ?? this.context.defaultSchema() ?? "main", relation.identifier, ...(subpath ? [subpath] : [])]
          .map(trimSlashes)
          .filter((value) => value.length > 0);
        storageUri = externalVolume!.replace(/\/+$/, "") + "/" + locationParts.join("/");
      }
      if (!storageUri.startsWith("gs://"))
        throw new DbtError("BigQuery Iceberg storage_uri must be a fully qualified gs:// URI", { code: "INVALID_MODEL_CONFIG" });
      options.push("file_format='PARQUET'");
      options.push("table_format='ICEBERG'");
      options.push(`storage_uri=${stringLiteral(storageUri)}`);
      const connectionId = stringValue(config.connection_id ?? config.connectionId);
      connectionClause = ` WITH CONNECTION ${connectionId && connectionId.toUpperCase() !== "DEFAULT" ? this.context.quote(connectionId) : "DEFAULT"}`;
    } else if (tableFormat === "iceberg" && lakehouseCatalog) {
      const invalidExternalSetting = ["storage_uri", "storageUri"].find((key) => config[key] !== undefined);
      if (invalidExternalSetting)
        throw new DbtError(`BigQuery Lakehouse Runtime Catalogs do not use ${invalidExternalSetting}`, { code: "INVALID_MODEL_CONFIG" });
    }
    const requirePartitionFilter = config.require_partition_filter ?? config.requirePartitionFilter;
    if (requirePartitionFilter !== undefined) {
      if (typeof requirePartitionFilter !== "boolean" || partitionValue === undefined) {
        throw new DbtError("BigQuery require_partition_filter requires a partitioned table and a boolean value", { code: "INVALID_MODEL_CONFIG" });
      }
      options.push(`require_partition_filter=${String(requirePartitionFilter).toUpperCase()}`);
    }
    const partitionExpiration = config.partition_expiration_days ?? config.partitionExpirationDays;
    if (partitionExpiration !== undefined) {
      const days = Number(partitionExpiration);
      const dataType = (stringValue(mapping(partitionValue).data_type ?? mapping(partitionValue).dataType) ?? "date").toLowerCase();
      if (partitionValue === undefined || dataType === "int64" || !Number.isFinite(days) || days < 0) {
        throw new DbtError("BigQuery partition_expiration_days requires a time-partitioned table and a non-negative number", { code: "INVALID_MODEL_CONFIG" });
      }
      options.push(`partition_expiration_days=${days}`);
    }
    const hoursToExpiration = config.hours_to_expiration ?? config.hoursToExpiration;
    if (hoursToExpiration !== undefined) {
      const hours = Number(hoursToExpiration);
      if (!Number.isSafeInteger(hours) || hours < 0)
        throw new DbtError("BigQuery hours_to_expiration must be a non-negative integer", { code: "INVALID_MODEL_CONFIG" });
      options.push(`expiration_timestamp=TIMESTAMP_ADD(CURRENT_TIMESTAMP(), INTERVAL ${hours} HOUR)`);
    }
    const description = stringValue(config.description);
    if (description) options.push(`description=${stringLiteral(description)}`);
    const kmsKeyName = stringValue(config.kms_key_name ?? config.kmsKeyName);
    if (kmsKeyName) options.push(`kms_key_name=${stringLiteral(kmsKeyName)}`);
    const labels = config.labels;
    if (labels !== undefined) {
      const value = labels;
      const entries = Object.entries(mapping(value));
      if (entries.some(([_key, entry]) => typeof entry !== "string")) {
        throw new DbtError("BigQuery labels values must be strings", { code: "INVALID_MODEL_CONFIG" });
      }
      if (entries.length > 0)
        options.push(`labels=[${entries.map(([key, entry]) => `(${stringLiteral(key)}, ${stringLiteral(entry as string)})`).join(", ")}]`);
    }
    const resourceTagsOption = this.bigQueryResourceTagsOption(config);
    if (resourceTagsOption) options.push(resourceTagsOption);
    const optionsClause = options.length > 0 || (tableFormat === "iceberg" && !!lakehouseCatalog) ? ` OPTIONS(${options.join(", ")})` : "";
    return `${partition}${clustering}${connectionClause}${optionsClause}`;
  }

  private snowflakeInteractiveTableConfig(modelConfig: ModelConfig, relation: RelationParts): SnowflakeInteractiveTableConfig {
    const configuredFormat = (stringValue(modelConfig.table_format ?? modelConfig.tableFormat) ?? "").trim().toLowerCase();
    if (configuredFormat === "iceberg") {
      throw new DbtError(`Snowflake interactive_table does not support table_format iceberg: ${relation.identifier}`, { code: "INVALID_MODEL_CONFIG" });
    }
    if (configuredFormat !== "" && configuredFormat !== "default") {
      throw new DbtError(`Snowflake interactive_table does not support table_format ${JSON.stringify(configuredFormat)}`, { code: "INVALID_MODEL_CONFIG" });
    }

    const transient = modelConfig.transient;
    if (transient !== undefined && transient !== null && typeof transient !== "boolean") {
      throw new DbtError("Snowflake interactive_table transient must be a boolean", { code: "INVALID_MODEL_CONFIG" });
    }
    if (transient === true) {
      throw new DbtError(`Snowflake interactive_table does not support transient: true: ${relation.identifier}`, { code: "INVALID_MODEL_CONFIG" });
    }

    const clusterValue = modelConfig.cluster_by ?? modelConfig.clusterBy;
    if (clusterValue !== undefined && clusterValue !== null && typeof clusterValue !== "string" && !Array.isArray(clusterValue)) {
      throw new DbtError("Snowflake interactive_table cluster_by must be a string or list of strings", { code: "INVALID_MODEL_CONFIG" });
    }
    if (Array.isArray(clusterValue) && clusterValue.some((entry) => typeof entry !== "string")) {
      throw new DbtError("Snowflake interactive_table cluster_by must contain only strings", { code: "INVALID_MODEL_CONFIG" });
    }
    const clusterBy = clusterValue === undefined || clusterValue === null ? [] : stringList(clusterValue).map((value) => value.trim());
    if (clusterBy.length === 0 || clusterBy.some((value) => value.length === 0)) {
      throw new DbtError(`Snowflake interactive_table requires non-empty cluster_by entries: ${relation.identifier}`, { code: "INVALID_MODEL_CONFIG" });
    }

    const targetLagValue = modelConfig.target_lag ?? modelConfig.targetLag;
    if (targetLagValue !== undefined && targetLagValue !== null && typeof targetLagValue !== "string") {
      throw new DbtError("Snowflake interactive_table target_lag must be a string", { code: "INVALID_MODEL_CONFIG" });
    }
    const targetLag = snowflakeInteractiveTargetLag(targetLagValue as string | undefined);
    const modelWarehouse = optionalSnowflakeConfigValue(modelConfig.snowflake_warehouse ?? modelConfig.snowflakeWarehouse);
    const refreshWarehouse = optionalSnowflakeConfigValue(modelConfig.refresh_warehouse ?? modelConfig.refreshWarehouse);
    const warehouseValue = refreshWarehouse ?? modelWarehouse;
    if (targetLag !== undefined && !warehouseValue?.trim()) {
      throw new DbtError(`Snowflake interactive_table target_lag requires refresh_warehouse or snowflake_warehouse: ${relation.identifier}`, {
        code: "INVALID_MODEL_CONFIG",
      });
    }
    const warehouse =
      targetLag === undefined || warehouseValue === undefined ? undefined : snowflakeWarehouseIdentifier(warehouseValue, "interactive table refresh warehouse");

    const initializationWarehouseValue = optionalSnowflakeConfigValue(
      modelConfig.snowflake_initialization_warehouse ?? modelConfig.snowflakeInitializationWarehouse,
    );
    const hasInitializationWarehouse = initializationWarehouseValue !== undefined;
    if (targetLag === undefined && hasInitializationWarehouse) {
      emitDbtWarning(
        "InteractiveTableInitializationWarehouse",
        "snowflake_initialization_warehouse is ignored on an interactive table without target_lag; it only applies when the table self-refreshes.",
      );
    }
    const initializationWarehouse =
      targetLag === undefined || !hasInitializationWarehouse
        ? undefined
        : snowflakeWarehouseIdentifier(initializationWarehouseValue!, "snowflake_initialization_warehouse");

    const onConfigurationChangeValue = stringValue(modelConfig.on_configuration_change ?? modelConfig.onConfigurationChange) ?? "apply";
    const onConfigurationChange = onConfigurationChangeValue.trim().toLowerCase();
    if (onConfigurationChange !== "apply" && onConfigurationChange !== "continue" && onConfigurationChange !== "fail") {
      throw new DbtError("Snowflake interactive_table on_configuration_change must be apply, continue, or fail", { code: "INVALID_MODEL_CONFIG" });
    }

    return {
      clusterBy,
      onConfigurationChange,
      ...(targetLag !== undefined ? { targetLag } : {}),
      ...(warehouse !== undefined ? { warehouse } : {}),
      ...(initializationWarehouse !== undefined ? { initializationWarehouse } : {}),
    };
  }

  private snowflakeDynamicTableConfig(modelConfig: ModelConfig, relation: RelationParts, defaultTransient: boolean): SnowflakeDynamicTableConfig {
    const configuredFormat = (stringValue(modelConfig.table_format ?? modelConfig.tableFormat) ?? "").trim().toLowerCase();
    if (configuredFormat !== "" && configuredFormat !== "default" && configuredFormat !== "iceberg") {
      throw new DbtError(`Snowflake dynamic_table does not support table_format ${JSON.stringify(configuredFormat)}`, { code: "INVALID_MODEL_CONFIG" });
    }
    const iceberg = configuredFormat === "iceberg";
    if (iceberg) {
      const catalogType = (stringValue(modelConfig.catalog_type ?? modelConfig.catalogType) ?? "horizon").toLowerCase();
      if (catalogType !== "horizon") {
        throw new DbtError("Snowflake dynamic Iceberg tables require the Horizon catalog", { code: "UNSUPPORTED_CATALOG_TYPE" });
      }
    }

    const targetLagValue = modelConfig.target_lag ?? modelConfig.targetLag;
    if (targetLagValue !== undefined && targetLagValue !== null && typeof targetLagValue !== "string") {
      throw new DbtError("Snowflake dynamic table target_lag must be a string", { code: "INVALID_MODEL_CONFIG" });
    }
    const targetLag = targetLagValue === undefined || targetLagValue === null ? undefined : snowflakeTargetLag(targetLagValue);
    const schedulerValue = stringValue(modelConfig.scheduler);
    const scheduler = schedulerValue === undefined ? (targetLag === undefined ? "DISABLE" : "ENABLE") : schedulerValue.trim().toUpperCase();
    if (scheduler !== "ENABLE" && scheduler !== "DISABLE") {
      throw new DbtError("Snowflake dynamic table scheduler must be ENABLE or DISABLE", { code: "INVALID_MODEL_CONFIG" });
    }
    if (scheduler === "ENABLE" && targetLag === undefined) {
      throw new DbtError("Snowflake dynamic tables with scheduler ENABLE require target_lag", { code: "INVALID_MODEL_CONFIG" });
    }
    if (scheduler === "DISABLE" && targetLag !== undefined) {
      throw new DbtError("Snowflake dynamic tables with scheduler DISABLE cannot set target_lag", { code: "INVALID_MODEL_CONFIG" });
    }

    const refreshWarehouse = stringValue(modelConfig.refresh_warehouse ?? modelConfig.refreshWarehouse);
    const modelWarehouse = stringValue(modelConfig.snowflake_warehouse ?? modelConfig.snowflakeWarehouse);
    const profileWarehouse = this.context.profile ? stringValue(this.context.profile.target.warehouse) : undefined;
    const warehouse = modelWarehouse ?? profileWarehouse ?? refreshWarehouse;
    const warehouseParameter = refreshWarehouse ?? warehouse;
    if (!warehouse || !warehouseParameter?.trim()) {
      throw new DbtError("Snowflake dynamic tables require a warehouse from snowflake_warehouse, refresh_warehouse, or the profile", {
        code: "INVALID_MODEL_CONFIG",
      });
    }
    const warehouseIdentifier = snowflakeWarehouseIdentifier(warehouseParameter, "dynamic table warehouse");
    const initializationWarehouseValue = stringValue(modelConfig.snowflake_initialization_warehouse ?? modelConfig.snowflakeInitializationWarehouse);
    const initializationWarehouse =
      initializationWarehouseValue === undefined ? undefined : snowflakeWarehouseIdentifier(initializationWarehouseValue, "snowflake_initialization_warehouse");

    const refreshModeValue = stringValue(modelConfig.refresh_mode ?? modelConfig.refreshMode) ?? "AUTO";
    const refreshMode = refreshModeValue.trim().toUpperCase();
    if (refreshMode !== "AUTO" && refreshMode !== "FULL" && refreshMode !== "INCREMENTAL") {
      throw new DbtError("Snowflake dynamic table refresh_mode must be AUTO, FULL, or INCREMENTAL", { code: "INVALID_MODEL_CONFIG" });
    }
    const initializeValue = stringValue(modelConfig.initialize) ?? "ON_CREATE";
    const initialize = initializeValue.trim().toUpperCase();
    if (initialize !== "ON_CREATE" && initialize !== "ON_SCHEDULE") {
      throw new DbtError("Snowflake dynamic table initialize must be ON_CREATE or ON_SCHEDULE", { code: "INVALID_MODEL_CONFIG" });
    }

    const clusterValue = modelConfig.cluster_by ?? modelConfig.clusterBy;
    if (clusterValue !== undefined && clusterValue !== null && typeof clusterValue !== "string" && !Array.isArray(clusterValue)) {
      throw new DbtError("Snowflake dynamic table cluster_by must be a string or list of strings", { code: "INVALID_MODEL_CONFIG" });
    }
    if (Array.isArray(clusterValue) && clusterValue.some((entry) => typeof entry !== "string")) {
      throw new DbtError("Snowflake dynamic table cluster_by must contain only strings", { code: "INVALID_MODEL_CONFIG" });
    }
    const clusterBy = clusterValue === undefined || clusterValue === null ? [] : stringList(clusterValue).map((value) => value.trim());
    if (clusterBy.some((value) => value.length === 0)) {
      throw new DbtError("Snowflake dynamic table cluster_by values must be non-empty", { code: "INVALID_MODEL_CONFIG" });
    }
    const immutableValue = stringValue(modelConfig.immutable_where ?? modelConfig.immutableWhere);
    const immutableWhere = immutableValue?.trim();
    if (immutableValue !== undefined && !immutableWhere) {
      throw new DbtError("Snowflake dynamic table immutable_where must be a non-empty expression", { code: "INVALID_MODEL_CONFIG" });
    }

    const transientValue = modelConfig.transient;
    if (transientValue !== undefined && transientValue !== null && typeof transientValue !== "boolean") {
      throw new DbtError("Snowflake dynamic table transient must be a boolean", { code: "INVALID_MODEL_CONFIG" });
    }
    const transientExplicit = transientValue !== undefined && transientValue !== null;
    if (iceberg && transientExplicit && transientValue === true) {
      throw new DbtError("Snowflake dynamic Iceberg tables cannot be transient", { code: "INVALID_MODEL_CONFIG" });
    }
    const transient = iceberg ? false : transientExplicit ? transientValue === true : defaultTransient;

    const copyGrantsValue = modelConfig.copy_grants ?? modelConfig.copyGrants;
    if (copyGrantsValue !== undefined && typeof copyGrantsValue !== "boolean") {
      throw new DbtError("Snowflake dynamic table copy_grants must be a boolean", { code: "INVALID_MODEL_CONFIG" });
    }
    const onConfigurationChangeValue = stringValue(modelConfig.on_configuration_change ?? modelConfig.onConfigurationChange) ?? "apply";
    const onConfigurationChange = onConfigurationChangeValue.trim().toLowerCase();
    if (onConfigurationChange !== "apply" && onConfigurationChange !== "continue" && onConfigurationChange !== "fail") {
      throw new DbtError("Snowflake dynamic table on_configuration_change must be apply, continue, or fail", { code: "INVALID_MODEL_CONFIG" });
    }

    let externalVolume: string | undefined;
    let baseLocation: string | undefined;
    let icebergVersion: number | undefined;
    if (iceberg) {
      externalVolume = stringValue(modelConfig.external_volume ?? modelConfig.externalVolume) ?? "SNOWFLAKE_MANAGED";
      icebergVersion =
        modelConfig.iceberg_version === undefined && modelConfig.icebergVersion === undefined
          ? 2
          : Number(modelConfig.iceberg_version ?? modelConfig.icebergVersion);
      if (!Number.isSafeInteger(icebergVersion) || (icebergVersion !== 2 && icebergVersion !== 3)) {
        throw new DbtError("Snowflake dynamic Iceberg iceberg_version must be 2 or 3", { code: "INVALID_MODEL_CONFIG" });
      }
      if (externalVolume.toUpperCase() !== "SNOWFLAKE_MANAGED") {
        const root = stringValue(modelConfig.base_location_root ?? modelConfig.baseLocationRoot) ?? "_dbt";
        const subpath = stringValue(modelConfig.base_location_subpath ?? modelConfig.baseLocationSubpath);
        const trimSlashes = (value: string): string => value.replace(/^\/+|\/+$/g, "");
        baseLocation = [root, relation.schema ?? this.context.defaultSchema() ?? "main", relation.identifier, ...(subpath ? [subpath] : [])]
          .map(trimSlashes)
          .filter((value) => value.length > 0)
          .join("/");
      }
    }

    const config: SnowflakeDynamicTableConfig = {
      iceberg,
      warehouse: warehouse.trim(),
      warehouseParameter: warehouseIdentifier,
      scheduler,
      refreshMode,
      initialize,
      transient,
      transientExplicit,
      copyGrants: copyGrantsValue === true,
      onConfigurationChange,
      ...(targetLag !== undefined ? { targetLag } : {}),
      ...(initializationWarehouse !== undefined ? { initializationWarehouse } : {}),
      ...(clusterBy.length > 0 ? { clusterBy } : {}),
      ...(immutableWhere !== undefined ? { immutableWhere } : {}),
      ...(externalVolume !== undefined ? { externalVolume } : {}),
      ...(baseLocation !== undefined ? { baseLocation } : {}),
      ...(icebergVersion !== undefined ? { icebergVersion } : {}),
    };
    return config;
  }

  private async snowflakeDynamicTableState(relation: RelationParts): Promise<SnowflakeDynamicTableState> {
    const database = relation.database ?? this.context.defaultDatabase();
    const schema = relation.schema ?? this.context.defaultSchema();
    if (!database || !schema) {
      throw new DbtError("Snowflake dynamic table state requires a database and schema", { code: "INVALID_MODEL_CONFIG" });
    }
    const result = await this.context.execute(
      `SHOW DYNAMIC TABLES IN SCHEMA ${this.context.quoteRelationPart(database, "database")}.${this.context.quoteRelationPart(schema, "schema")}`,
      { fetch: true },
    );
    const indexes = new Map(result.columns.map((column, index) => [column.toLowerCase(), index]));
    const field = (row: unknown[], ...names: string[]): unknown => {
      for (const name of names) {
        const index = indexes.get(name.toLowerCase());
        if (index !== undefined) return row[index];
      }
      return undefined;
    };
    const exactNameRow = result.rows.find((row) => String(field(row, "name") ?? "") === relation.identifier);
    const tableRow =
      exactNameRow ??
      (!this.context.relationPartIsQuoted("identifier")
        ? result.rows.find((row) => String(field(row, "name") ?? "").toLowerCase() === relation.identifier.toLowerCase())
        : undefined);
    if (!tableRow) {
      throw new DbtError(`Snowflake did not return dynamic table metadata for ${this.context.renderRelation(relation)}`, {
        code: "DYNAMIC_TABLE_METADATA_NOT_FOUND",
      });
    }
    const text = (...names: string[]): string | undefined => {
      const value = field(tableRow, ...names);
      if (value === undefined || value === null) return undefined;
      const converted = String(value).trim();
      return converted.length === 0 || converted.toLowerCase() === "none" ? undefined : converted;
    };
    const transientText = text("transient", "is_transient");
    const transient =
      transientText === undefined ? (text("kind")?.toLowerCase().includes("transient") ?? undefined) : /^(?:true|1|yes|y)$/i.test(transientText);
    const icebergVersionText = text("iceberg_version");
    const icebergVersion = icebergVersionText === undefined ? undefined : Number(icebergVersionText);
    const targetLag = text("target_lag");
    const warehouse = text("warehouse");
    const initializationWarehouse = text("initialization_warehouse");
    const scheduler = text("scheduler");
    const refreshMode = text("refresh_mode");
    const clusterBy = text("cluster_by");
    const immutableWhere = text("immutable_where");
    const externalVolume = text("external_volume");
    const baseLocation = text("base_location");
    return {
      ...(targetLag !== undefined ? { targetLag } : {}),
      ...(warehouse !== undefined ? { warehouse } : {}),
      ...(initializationWarehouse !== undefined ? { initializationWarehouse } : {}),
      initializationWarehouseKnown: indexes.has("initialization_warehouse"),
      ...(scheduler !== undefined ? { scheduler } : {}),
      ...(refreshMode !== undefined ? { refreshMode } : {}),
      ...(clusterBy !== undefined ? { clusterBy } : {}),
      ...(immutableWhere !== undefined ? { immutableWhere } : {}),
      ...(transient !== undefined ? { transient } : {}),
      transientKnown: transient !== undefined,
      ...(externalVolume !== undefined ? { externalVolume } : {}),
      externalVolumeKnown: indexes.has("external_volume"),
      ...(baseLocation !== undefined ? { baseLocation } : {}),
      baseLocationKnown: indexes.has("base_location"),
      icebergVersionKnown: indexes.has("iceberg_version"),
      ...(icebergVersion !== undefined && Number.isSafeInteger(icebergVersion) ? { icebergVersion } : {}),
    };
  }

  async snowflakeInteractiveTableRows(relation: Pick<RelationParts, "database" | "schema">): Promise<QueryResult> {
    const database = relation.database ?? this.context.defaultDatabase();
    const schema = relation.schema ?? this.context.defaultSchema();
    if (!database || !schema) {
      throw new DbtError("Snowflake interactive table state requires a database and schema", { code: "INVALID_MODEL_CONFIG" });
    }
    return this.context.execute(
      `SHOW INTERACTIVE TABLES IN SCHEMA ${this.context.quoteRelationPart(database, "database")}.${this.context.quoteRelationPart(schema, "schema")}`,
      {
        fetch: true,
      },
    );
  }

  private async withSnowflakeWarehouse<T>(warehouse: string | undefined, action: () => Promise<T>): Promise<T> {
    if (!warehouse) return action();
    const requestedWarehouse = snowflakeWarehouseIdentifier(warehouse, "snowflake_warehouse");
    const currentResult = await this.context.execute("SELECT CURRENT_WAREHOUSE()", { fetch: true });
    const currentWarehouse = stringValue(currentResult.rows[0]?.[0]);
    const changed = normalizeSnowflakeWarehouse(requestedWarehouse) !== normalizeSnowflakeWarehouse(currentWarehouse);
    if (changed) await this.context.execute(`USE WAREHOUSE ${requestedWarehouse}`);
    try {
      return await action();
    } finally {
      if (changed && currentWarehouse) await this.context.execute(`USE WAREHOUSE ${this.context.quote(currentWarehouse)}`);
    }
  }

  async snowflakeInteractiveTableState(relation: RelationParts): Promise<SnowflakeInteractiveTableState | null> {
    const result = await this.snowflakeInteractiveTableRows(relation);
    const indexes = new Map(result.columns.map((column, index) => [column.toLowerCase(), index]));
    const field = (row: unknown[], ...names: string[]): unknown => {
      for (const name of names) {
        const index = indexes.get(name.toLowerCase());
        if (index !== undefined) return row[index];
      }
      return undefined;
    };
    const exactNameRow = result.rows.find((row) => String(field(row, "name") ?? "") === relation.identifier);
    const tableRow =
      exactNameRow ??
      (!this.context.relationPartIsQuoted("identifier")
        ? result.rows.find((row) => String(field(row, "name") ?? "").toLowerCase() === relation.identifier.toLowerCase())
        : undefined);
    if (!tableRow) return null;
    const text = (...names: string[]): string | undefined => {
      const value = field(tableRow, ...names);
      if (value === undefined || value === null) return undefined;
      const converted = String(value).trim();
      return converted.length === 0 || converted.toLowerCase() === "none" ? undefined : converted;
    };
    const targetLag = text("target_lag");
    const refreshWarehouse = text("refresh_warehouse");
    const initializationWarehouse = text("initialization_warehouse");
    const clusterBy = text("cluster_by");
    return {
      ...(targetLag !== undefined ? { targetLag } : {}),
      ...(refreshWarehouse !== undefined ? { refreshWarehouse } : {}),
      ...(initializationWarehouse !== undefined ? { initializationWarehouse } : {}),
      ...(clusterBy !== undefined ? { clusterBy } : {}),
      refreshWarehouseKnown: indexes.has("refresh_warehouse"),
      initializationWarehouseKnown: indexes.has("initialization_warehouse"),
      clusterByKnown: indexes.has("cluster_by"),
    };
  }

  private async createSnowflakeDynamicTable(relation: RelationParts, sql: string, config: SnowflakeDynamicTableConfig, fullRefresh: boolean): Promise<void> {
    let metadata = await this.context.getRelationMetadata(relation);
    const mustDrop = metadata !== null && (metadata.type !== "dynamic_table" || (metadata.isIceberg === true) !== config.iceberg);
    if (mustDrop) {
      await this.context.dropRelation(relation);
      metadata = null;
    }

    let shouldCreate = metadata === null || (metadata.type === "dynamic_table" && fullRefresh);
    let replace = metadata?.type === "dynamic_table" && fullRefresh;
    if (metadata?.type === "dynamic_table" && !fullRefresh) {
      const current = await this.snowflakeDynamicTableState(relation);
      if (current.transient === undefined && metadata.isTransient !== undefined) {
        current.transient = metadata.isTransient;
        current.transientKnown = true;
      }
      const currentScheduler = current.scheduler?.toUpperCase() ?? (current.targetLag ? "ENABLE" : "DISABLE");
      const changes: string[] = [];
      let requiresReplacement = false;

      if (config.targetLag !== undefined && normalizeSnowflakeTargetLag(config.targetLag) !== normalizeSnowflakeTargetLag(current.targetLag)) {
        changes.push("target_lag");
      }
      if (normalizeSnowflakeWarehouse(config.warehouseParameter) !== normalizeSnowflakeWarehouse(current.warehouse)) {
        changes.push("warehouse");
      }
      if (
        current.initializationWarehouseKnown &&
        normalizeSnowflakeWarehouse(config.initializationWarehouse) !== normalizeSnowflakeWarehouse(current.initializationWarehouse)
      ) {
        changes.push("snowflake_initialization_warehouse");
      }
      if (config.refreshMode !== "AUTO" && config.refreshMode !== current.refreshMode?.toUpperCase()) {
        changes.push("refresh_mode");
        requiresReplacement = true;
      }
      if (config.scheduler !== currentScheduler) changes.push("scheduler");
      if (normalizeSnowflakeImmutableWhere(config.immutableWhere) !== normalizeSnowflakeImmutableWhere(current.immutableWhere)) {
        changes.push("immutable_where");
      }
      if (normalizeSnowflakeClusterBy(config.clusterBy?.join(", ")) !== normalizeSnowflakeClusterBy(current.clusterBy)) {
        changes.push("cluster_by");
      }
      if (config.transientExplicit && current.transientKnown && current.transient !== undefined && config.transient !== current.transient) {
        changes.push("transient");
        requiresReplacement = true;
      }
      if (
        config.iceberg &&
        current.externalVolumeKnown &&
        normalizeSnowflakeWarehouse(config.externalVolume) !== normalizeSnowflakeWarehouse(current.externalVolume)
      ) {
        changes.push("external_volume");
        requiresReplacement = true;
      }
      if (
        config.iceberg &&
        current.baseLocationKnown &&
        normalizeSnowflakeBaseLocation(config.baseLocation) !== normalizeSnowflakeBaseLocation(current.baseLocation)
      ) {
        changes.push("base_location");
        requiresReplacement = true;
      }
      if (config.iceberg && current.icebergVersionKnown && config.icebergVersion !== current.icebergVersion) {
        changes.push("iceberg_version");
        requiresReplacement = true;
      }

      if (changes.length > 0 && config.onConfigurationChange === "fail") {
        throw new DbtError(`Configuration changes detected for ${this.context.renderRelation(relation)}: ${changes.join(", ")}`, {
          code: "DYNAMIC_TABLE_CONFIGURATION_CHANGED",
        });
      }
      if (changes.length > 0 && config.onConfigurationChange === "apply") {
        if (requiresReplacement) {
          shouldCreate = true;
          replace = true;
        } else {
          await this.alterSnowflakeDynamicTable(relation, config, changes);
        }
      }
    }

    if (shouldCreate) {
      const relationName = this.context.renderRelation(relation);
      const createVerb = replace ? "CREATE OR REPLACE" : "CREATE";
      const tableType = config.iceberg ? "DYNAMIC ICEBERG TABLE" : `${config.transient ? "TRANSIENT " : ""}DYNAMIC TABLE`;
      const copyGrants = replace && config.copyGrants ? " COPY GRANTS" : "";
      const clauses: string[] = [];
      if (config.targetLag !== undefined) {
        clauses.push(`TARGET_LAG = ${config.targetLag === "DOWNSTREAM" ? "DOWNSTREAM" : stringLiteral(config.targetLag)}`);
      }
      clauses.push(`WAREHOUSE = ${config.warehouseParameter}`);
      if (config.initializationWarehouse) clauses.push(`INITIALIZATION_WAREHOUSE = ${config.initializationWarehouse}`);
      if (config.iceberg) {
        clauses.push(`EXTERNAL_VOLUME = ${stringLiteral(config.externalVolume ?? "SNOWFLAKE_MANAGED")}`);
        clauses.push("CATALOG = 'SNOWFLAKE'");
        if (config.baseLocation !== undefined) clauses.push(`BASE_LOCATION = ${stringLiteral(config.baseLocation)}`);
        clauses.push(`ICEBERG_VERSION = ${config.icebergVersion ?? 2}`);
      }
      clauses.push(`REFRESH_MODE = ${config.refreshMode}`);
      clauses.push(`INITIALIZE = ${config.initialize}`);
      clauses.push(`SCHEDULER = '${config.scheduler}'`);
      if (config.clusterBy?.length) clauses.push(`CLUSTER BY (${config.clusterBy.join(", ")})`);
      if (config.immutableWhere) clauses.push(`IMMUTABLE WHERE (${config.immutableWhere})`);
      await this.context.execute(`${createVerb} ${tableType} ${relationName}${copyGrants}\n  ${clauses.join("\n  ")}\nAS (\n${sql}\n)`);
    }

    if (config.scheduler === "DISABLE") {
      await this.context.execute(`ALTER DYNAMIC TABLE ${this.context.renderRelation(relation)} REFRESH`);
    }
  }

  private async alterSnowflakeDynamicTable(relation: RelationParts, config: SnowflakeDynamicTableConfig, changes: string[]): Promise<void> {
    const set: string[] = [];
    if (changes.includes("target_lag") && config.targetLag !== undefined) {
      set.push(`TARGET_LAG = ${config.targetLag === "DOWNSTREAM" ? "DOWNSTREAM" : stringLiteral(config.targetLag)}`);
    }
    if (changes.includes("scheduler")) set.push(`SCHEDULER = ${config.scheduler}`);
    if (changes.includes("warehouse")) set.push(`WAREHOUSE = ${config.warehouseParameter}`);
    if (changes.includes("snowflake_initialization_warehouse") && config.initializationWarehouse) {
      set.push(`INITIALIZATION_WAREHOUSE = ${config.initializationWarehouse}`);
    }
    if (set.length > 0) {
      await this.context.execute(`ALTER DYNAMIC TABLE ${this.context.renderRelation(relation)} SET ${set.join(", ")}`);
    }
    if (changes.includes("snowflake_initialization_warehouse") && !config.initializationWarehouse) {
      await this.context.execute(`ALTER DYNAMIC TABLE ${this.context.renderRelation(relation)} UNSET INITIALIZATION_WAREHOUSE`);
    }
    if (changes.includes("immutable_where")) {
      await this.context.execute(
        config.immutableWhere
          ? `ALTER DYNAMIC TABLE ${this.context.renderRelation(relation)} SET IMMUTABLE WHERE (${config.immutableWhere})`
          : `ALTER DYNAMIC TABLE ${this.context.renderRelation(relation)} UNSET IMMUTABLE WHERE`,
      );
    }
    if (changes.includes("cluster_by")) {
      await this.context.execute(
        config.clusterBy?.length
          ? `ALTER DYNAMIC TABLE ${this.context.renderRelation(relation)} CLUSTER BY (${config.clusterBy.join(", ")})`
          : `ALTER DYNAMIC TABLE ${this.context.renderRelation(relation)} DROP CLUSTERING KEY`,
      );
    }
  }

  private async createSnowflakeInteractiveTable(
    relation: RelationParts,
    sql: string,
    config: SnowflakeInteractiveTableConfig,
    fullRefresh: boolean,
  ): Promise<void> {
    let metadata = await this.context.getRelationMetadata(relation);
    if (metadata !== null && metadata.type !== "interactive_table") {
      await this.context.dropRelation(relation);
      metadata = null;
    }

    let shouldCreate = metadata === null || fullRefresh;
    let replace = metadata?.type === "interactive_table" && fullRefresh;
    if (metadata?.type === "interactive_table" && !fullRefresh) {
      const current = await this.snowflakeInteractiveTableState(relation);
      if (!current) {
        throw new DbtError(`Snowflake did not return interactive table metadata for ${this.context.renderRelation(relation)}`, {
          code: "INTERACTIVE_TABLE_METADATA_NOT_FOUND",
        });
      }
      const changes: string[] = [];
      let requiresReplacement = false;
      const targetLagChanged = normalizeSnowflakeTargetLag(config.targetLag) !== normalizeSnowflakeTargetLag(current.targetLag);
      if (targetLagChanged) {
        changes.push("target_lag");
        if (config.targetLag === undefined || current.targetLag === undefined) requiresReplacement = true;
      }
      if (current.clusterByKnown && normalizeSnowflakeClusterBy(config.clusterBy.join(", ")) !== normalizeSnowflakeClusterBy(current.clusterBy)) {
        changes.push("cluster_by");
        requiresReplacement = true;
      }
      if (config.targetLag !== undefined && current.targetLag !== undefined) {
        if (current.refreshWarehouseKnown && normalizeSnowflakeWarehouse(config.warehouse) !== normalizeSnowflakeWarehouse(current.refreshWarehouse)) {
          changes.push("refresh_warehouse");
        }
        if (
          current.initializationWarehouseKnown &&
          normalizeSnowflakeWarehouse(config.initializationWarehouse) !== normalizeSnowflakeWarehouse(current.initializationWarehouse)
        ) {
          changes.push("snowflake_initialization_warehouse");
        }
      }

      if (changes.length > 0 && config.onConfigurationChange === "fail") {
        throw new DbtError(`Configuration changes detected for ${this.context.renderRelation(relation)}: ${changes.join(", ")}`, {
          code: "INTERACTIVE_TABLE_CONFIGURATION_CHANGED",
        });
      }
      if (changes.length > 0 && config.onConfigurationChange === "continue") {
        emitDbtWarning(
          "InteractiveTableConfigurationChange",
          `Configuration changes were identified and on_configuration_change was set to continue for ${this.context.renderRelation(relation)}.`,
        );
      }
      if (changes.length > 0 && config.onConfigurationChange === "apply") {
        if (requiresReplacement) {
          shouldCreate = true;
          replace = true;
        } else {
          await this.alterSnowflakeInteractiveTable(relation, config, changes);
        }
      }
    }

    if (!shouldCreate) return;
    const clauses = [`CLUSTER BY (${config.clusterBy.join(", ")})`];
    if (config.targetLag !== undefined) {
      clauses.push(`TARGET_LAG = ${stringLiteral(config.targetLag)}`);
      clauses.push(`WAREHOUSE = ${config.warehouse}`);
      if (config.initializationWarehouse !== undefined) {
        clauses.push(`INITIALIZATION_WAREHOUSE = ${config.initializationWarehouse}`);
      }
    }
    const createVerb = replace ? "CREATE OR REPLACE" : "CREATE";
    await this.context.execute(`${createVerb} INTERACTIVE TABLE ${this.context.renderRelation(relation)}\n  ${clauses.join("\n  ")}\nAS (\n${sql}\n)`);
  }

  private async alterSnowflakeInteractiveTable(relation: RelationParts, config: SnowflakeInteractiveTableConfig, changes: string[]): Promise<void> {
    const set: string[] = [];
    if (changes.includes("target_lag") && config.targetLag !== undefined) {
      set.push(`TARGET_LAG = ${stringLiteral(config.targetLag)}`);
    }
    if (changes.includes("refresh_warehouse") && config.warehouse !== undefined) {
      set.push(`WAREHOUSE = ${config.warehouse}`);
    }
    if (changes.includes("snowflake_initialization_warehouse") && config.initializationWarehouse !== undefined) {
      set.push(`INITIALIZATION_WAREHOUSE = ${config.initializationWarehouse}`);
    }
    if (set.length > 0) {
      await this.context.execute(`ALTER INTERACTIVE TABLE ${this.context.renderRelation(relation)} SET ${set.join("\n  ")}`);
    }
    if (changes.includes("snowflake_initialization_warehouse") && config.initializationWarehouse === undefined) {
      await this.context.execute(`ALTER INTERACTIVE TABLE ${this.context.renderRelation(relation)} UNSET INITIALIZATION_WAREHOUSE`);
    }
  }

  private snowflakeIcebergConfig(modelConfig?: ModelConfig, relation?: RelationParts): string | undefined {
    const config = modelConfig ?? {};
    const tableFormat = (stringValue(config.table_format ?? config.tableFormat) ?? "").toLowerCase();
    if (tableFormat === "" || tableFormat === "default") return undefined;
    if (tableFormat !== "iceberg")
      throw new DbtError("Snowflake table_format " + JSON.stringify(tableFormat) + " is not supported", { code: "INVALID_MODEL_CONFIG" });
    const catalogType = (stringValue(config.catalog_type ?? config.catalogType) ?? "horizon").toLowerCase();
    if (catalogType !== "horizon") {
      const linkedDatabase = stringValue(config.catalog_database ?? config.catalogDatabase ?? config.catalog_linked_database ?? config.catalogLinkedDatabase);
      const supportedExternalTypes = new Set(["glue", "iceberg_rest", "biglake_metastore", "unity"]);
      if (!supportedExternalTypes.has(catalogType)) {
        throw new DbtError("Snowflake Iceberg catalog type " + JSON.stringify(catalogType) + " is not supported by this adapter", {
          code: "UNSUPPORTED_CATALOG_TYPE",
        });
      }
      if (!linkedDatabase) {
        throw new DbtError("Snowflake external Iceberg catalogs require catalog_database to name a catalog-linked database", {
          code: "INVALID_CATALOG_CONFIG",
        });
      }
      const linkedDatabaseType = stringValue(config.catalog_linked_database_type ?? config.catalogLinkedDatabaseType);
      if (linkedDatabaseType !== undefined && !["glue", "iceberg_rest"].includes(linkedDatabaseType.toLowerCase())) {
        throw new DbtError("Snowflake catalog_linked_database_type must be glue or iceberg_rest", { code: "INVALID_CATALOG_CONFIG" });
      }
      if (config.external_volume !== undefined || config.externalVolume !== undefined) {
        throw new DbtError("Snowflake external catalog-linked Iceberg tables use the catalog database's storage configuration", {
          code: "INVALID_MODEL_CONFIG",
        });
      }
      if (
        config.change_tracking !== undefined ||
        config.changeTracking !== undefined ||
        config.data_retention_time_in_days !== undefined ||
        config.dataRetentionTimeInDays !== undefined
      ) {
        throw new DbtError("Snowflake change_tracking and data_retention_time_in_days are not supported for catalog-linked Iceberg tables", {
          code: "INVALID_MODEL_CONFIG",
        });
      }
      const clauses: string[] = [];
      const autoRefresh = config.auto_refresh ?? config.autoRefresh;
      if (autoRefresh !== undefined) {
        if (typeof autoRefresh !== "boolean") throw new DbtError("Snowflake auto_refresh must be a boolean", { code: "INVALID_MODEL_CONFIG" });
        clauses.push("AUTO_REFRESH = " + String(autoRefresh).toUpperCase());
      }
      const maxExtensionValue = config.max_data_extension_time_in_days ?? config.maxDataExtensionTimeInDays;
      if (maxExtensionValue !== undefined) {
        const days = Number(maxExtensionValue);
        if (!Number.isSafeInteger(days) || days < 0 || days > 90) {
          throw new DbtError("Snowflake max_data_extension_time_in_days must be an integer between 0 and 90", { code: "INVALID_MODEL_CONFIG" });
        }
        clauses.push("MAX_DATA_EXTENSION_TIME_IN_DAYS = " + days);
      }
      const targetFileSize = stringValue(config.target_file_size ?? config.targetFileSize);
      if (targetFileSize !== undefined) {
        const size = targetFileSize.toUpperCase();
        if (!["AUTO", "16MB", "32MB", "64MB", "128MB"].includes(size)) {
          throw new DbtError("Snowflake target_file_size must be AUTO, 16MB, 32MB, 64MB, or 128MB", { code: "INVALID_MODEL_CONFIG" });
        }
        clauses.push("TARGET_FILE_SIZE = " + stringLiteral(size));
      }
      const baseLocationRoot = stringValue(config.base_location_root ?? config.baseLocationRoot);
      const baseLocationSubpath = stringValue(config.base_location_subpath ?? config.baseLocationSubpath);
      if (baseLocationRoot !== undefined || baseLocationSubpath !== undefined) {
        if (!relation) throw new DbtError("Snowflake Iceberg base_location requires a model relation", { code: "INVALID_MODEL_CONFIG" });
        const trimSlashes = (value: string): string => value.replace(/^\/+|\/+$/g, "");
        const baseLocation = [
          baseLocationRoot ?? "_dbt",
          relation.schema ?? this.context.defaultSchema() ?? "main",
          relation.identifier,
          ...(baseLocationSubpath ? [baseLocationSubpath] : []),
        ]
          .map(trimSlashes)
          .filter((value) => value.length > 0)
          .join("/");
        clauses.push("BASE_LOCATION = " + stringLiteral(baseLocation));
      }
      const icebergVersionValue = config.iceberg_version ?? config.icebergVersion;
      const icebergVersion = icebergVersionValue === undefined ? 2 : Number(icebergVersionValue);
      if (!Number.isSafeInteger(icebergVersion) || (icebergVersion !== 2 && icebergVersion !== 3)) {
        throw new DbtError("Snowflake iceberg_version must be 2 or 3", { code: "INVALID_MODEL_CONFIG" });
      }
      clauses.push("ICEBERG_VERSION = " + icebergVersion);
      const serializationPolicy = stringValue(config.storage_serialization_policy ?? config.storageSerializationPolicy);
      if (serializationPolicy !== undefined) {
        const policy = serializationPolicy.toUpperCase();
        if (policy !== "COMPATIBLE" && policy !== "OPTIMIZED") {
          throw new DbtError("Snowflake storage_serialization_policy must be COMPATIBLE or OPTIMIZED", { code: "INVALID_MODEL_CONFIG" });
        }
        clauses.push("STORAGE_SERIALIZATION_POLICY = " + policy);
      }
      const properties = mapping(config.table_properties ?? config.tableProperties);
      const propertyEntries = Object.entries(properties);
      if (
        propertyEntries.some(
          ([key, value]) => key.trim().length === 0 || !(typeof value === "string" || typeof value === "number" || typeof value === "boolean"),
        )
      ) {
        throw new DbtError("Snowflake table_properties must map non-empty names to scalar values", { code: "INVALID_MODEL_CONFIG" });
      }
      if (propertyEntries.length > 0) {
        clauses.push(
          "TABLE_PROPERTIES = (" + propertyEntries.map(([key, value]) => stringLiteral(key) + " = " + stringLiteral(String(value))).join(", ") + ")",
        );
      }
      return clauses.length > 0 ? " " + clauses.join(" ") : "";
    }
    const externalVolume = stringValue(config.external_volume ?? config.externalVolume) ?? "SNOWFLAKE_MANAGED";
    const clauses = ["EXTERNAL_VOLUME = " + stringLiteral(externalVolume), "CATALOG = 'SNOWFLAKE'"];
    if (externalVolume.toUpperCase() !== "SNOWFLAKE_MANAGED") {
      if (!relation) throw new DbtError("Snowflake Iceberg base_location requires a model relation", { code: "INVALID_MODEL_CONFIG" });
      const root = stringValue(config.base_location_root ?? config.baseLocationRoot) ?? "_dbt";
      const subpath = stringValue(config.base_location_subpath ?? config.baseLocationSubpath);
      const trimSlashes = (value: string): string => value.replace(/^\/+|\/+$/g, "");
      const location = [root, relation.schema ?? this.context.defaultSchema() ?? "main", relation.identifier, ...(subpath ? [subpath] : [])]
        .map(trimSlashes)
        .filter((value) => value.length > 0)
        .join("/");
      clauses.push("BASE_LOCATION = " + stringLiteral(location));
    }
    const icebergVersionValue = config.iceberg_version ?? config.icebergVersion;
    const icebergVersion = icebergVersionValue === undefined ? 2 : Number(icebergVersionValue);
    if (!Number.isSafeInteger(icebergVersion) || (icebergVersion !== 2 && icebergVersion !== 3)) {
      throw new DbtError("Snowflake iceberg_version must be 2 or 3", { code: "INVALID_MODEL_CONFIG" });
    }
    clauses.push("ICEBERG_VERSION = " + icebergVersion);
    const changeTracking = config.change_tracking ?? config.changeTracking;
    if (changeTracking !== undefined) {
      if (typeof changeTracking !== "boolean") throw new DbtError("Snowflake change_tracking must be a boolean", { code: "INVALID_MODEL_CONFIG" });
      clauses.push("CHANGE_TRACKING = " + String(changeTracking).toUpperCase());
    }
    for (const key of ["data_retention_time_in_days", "max_data_extension_time_in_days"] as const) {
      const value = config[key] ?? config[key === "data_retention_time_in_days" ? "dataRetentionTimeInDays" : "maxDataExtensionTimeInDays"];
      if (value === undefined) continue;
      const days = Number(value);
      if (!Number.isSafeInteger(days) || days < 0 || days > 90) {
        throw new DbtError("Snowflake " + key + " must be an integer between 0 and 90", { code: "INVALID_MODEL_CONFIG" });
      }
      clauses.push(key.toUpperCase() + " = " + days);
    }
    const serializationPolicy = stringValue(config.storage_serialization_policy ?? config.storageSerializationPolicy);
    if (serializationPolicy !== undefined) {
      const policy = serializationPolicy.toUpperCase();
      if (policy !== "COMPATIBLE" && policy !== "OPTIMIZED") {
        throw new DbtError("Snowflake storage_serialization_policy must be COMPATIBLE or OPTIMIZED", { code: "INVALID_MODEL_CONFIG" });
      }
      clauses.push("STORAGE_SERIALIZATION_POLICY = " + policy);
    }
    const targetFileSize = stringValue(config.target_file_size ?? config.targetFileSize);
    if (targetFileSize !== undefined) {
      const size = targetFileSize.toUpperCase();
      if (!["AUTO", "16MB", "32MB", "64MB", "128MB"].includes(size)) {
        throw new DbtError("Snowflake target_file_size must be AUTO, 16MB, 32MB, 64MB, or 128MB", { code: "INVALID_MODEL_CONFIG" });
      }
      clauses.push("TARGET_FILE_SIZE = " + stringLiteral(size));
    }
    const properties = mapping(config.table_properties ?? config.tableProperties);
    const propertyEntries = Object.entries(properties);
    if (
      propertyEntries.some(([key, value]) => key.trim().length === 0 || !(typeof value === "string" || typeof value === "number" || typeof value === "boolean"))
    ) {
      throw new DbtError("Snowflake table_properties must map non-empty names to scalar values", { code: "INVALID_MODEL_CONFIG" });
    }
    if (propertyEntries.length > 0) {
      clauses.push("TABLE_PROPERTIES = (" + propertyEntries.map(([key, value]) => stringLiteral(key) + " = " + stringLiteral(String(value))).join(", ") + ")");
    }
    return " " + clauses.join(" ");
  }

  private async requireDatabricksIcebergCapability(): Promise<void> {
    if (this.context.databricksIcebergCapabilityPromise) return this.context.databricksIcebergCapabilityPromise;
    const capabilityPromise = (async () => {
      let result: QueryResult;
      try {
        result = await this.context.execute("SELECT current_version().dbr_version AS dbr_version, current_version().dbsql_version AS dbsql_version", {
          fetch: true,
        });
      } catch (error) {
        throw new DbtError("Could not read the Databricks runtime version to check Iceberg support", {
          code: "DATABRICKS_CAPABILITY_CHECK_FAILED",
          cause: error,
        });
      }
      const dbrVersion = stringValue(result.rows[0]?.[0]);
      const dbsqlVersion = stringValue(result.rows[0]?.[1]);
      if (!dbrVersion && dbsqlVersion) return;
      const match = dbrVersion?.match(/^\s*(\d+)\.(\d+)/);
      const supported = match !== undefined && match !== null && (Number(match[1]) > 14 || (Number(match[1]) === 14 && Number(match[2]) >= 3));
      if (!supported) {
        const runtime = dbrVersion ? `DBR ${dbrVersion}` : "an unknown Databricks runtime";
        throw new DbtError(`Databricks Iceberg tables require DBR 14.3 or later or a Databricks SQL Warehouse; connected to ${runtime}`, {
          code: "UNSUPPORTED_DATABRICKS_CAPABILITY",
        });
      }
    })();
    this.context.databricksIcebergCapabilityPromise = capabilityPromise;
    try {
      await capabilityPromise;
    } catch (error) {
      if (this.context.databricksIcebergCapabilityPromise === capabilityPromise) this.context.databricksIcebergCapabilityPromise = undefined;
      throw error;
    }
  }

  private async databricksTableConfig(modelConfig?: ModelConfig, relation?: RelationParts): Promise<string> {
    const config = modelConfig ?? {};
    const tableFormat = (stringValue(config.table_format ?? config.tableFormat) ?? "").toLowerCase();
    if (tableFormat === "" || tableFormat === "default") return "";
    if (tableFormat !== "iceberg")
      throw new DbtError("Databricks table_format " + JSON.stringify(tableFormat) + " is not supported", { code: "INVALID_MODEL_CONFIG" });
    const useUniformValue = config.use_uniform ?? config.useUniform;
    if (useUniformValue !== undefined && typeof useUniformValue !== "boolean") {
      throw new DbtError("Databricks use_uniform must be a boolean", { code: "INVALID_MODEL_CONFIG" });
    }
    const useUniform = useUniformValue === undefined ? !this.projectBooleanFlag("use_managed_iceberg") : useUniformValue;
    if (!useUniform) {
      const catalog = relation?.database ?? this.context.defaultDatabase();
      if (!catalog || catalog.toLowerCase() === "hive_metastore") {
        throw new DbtError("Managed Iceberg tables require Unity Catalog; set use_managed_iceberg to false for Hive Metastore", {
          code: "INVALID_MODEL_CONFIG",
        });
      }
      const materialized = stringValue(config.materialized)?.toLowerCase();
      if (materialized && !["table", "incremental", "snapshot"].includes(materialized)) {
        throw new DbtError(`Managed Iceberg tables do not support ${JSON.stringify(materialized)} models`, { code: "INVALID_MODEL_CONFIG" });
      }
    }
    const locationRoot = stringValue(config.location_root ?? config.locationRoot);
    let locationClause = "";
    if (locationRoot) {
      if (!useUniform)
        throw new DbtError("Databricks location_root requires use_uniform true for Iceberg-compatible external tables", { code: "INVALID_MODEL_CONFIG" });
      if (!relation) throw new DbtError("Databricks location_root requires a model relation", { code: "INVALID_MODEL_CONFIG" });
      const includeFullName = config.include_full_name_in_path ?? config.includeFullNameInPath;
      if (includeFullName !== undefined && typeof includeFullName !== "boolean") {
        throw new DbtError("Databricks include_full_name_in_path must be a boolean", { code: "INVALID_MODEL_CONFIG" });
      }
      const pathParts = includeFullName === true ? [relation.database, relation.schema, relation.identifier] : [relation.identifier];
      const suffix = pathParts.filter((value): value is string => typeof value === "string" && value.length > 0).join("/");
      locationClause = " LOCATION " + stringLiteral(locationRoot.replace(/\/+$/, "") + "/" + suffix);
    }
    const properties = { ...mapping(config.tblproperties ?? config.tblProperties) };
    if (useUniform) {
      properties["delta.columnMapping.mode"] ??= "id";
      properties["delta.enableIcebergCompatV2"] ??= "true";
      properties["delta.universalFormat.enabledFormats"] ??= "iceberg";
    }
    const propertyEntries = Object.entries(properties);
    if (
      propertyEntries.some(([key, value]) => key.trim().length === 0 || !(typeof value === "string" || typeof value === "number" || typeof value === "boolean"))
    ) {
      throw new DbtError("Databricks tblproperties must map non-empty names to string, number, or boolean values", { code: "INVALID_MODEL_CONFIG" });
    }
    const propertyClause =
      propertyEntries.length > 0
        ? " TBLPROPERTIES (" + propertyEntries.map(([key, value]) => stringLiteral(key) + "=" + stringLiteral(String(value))).join(", ") + ")"
        : "";
    const tableConfig = " USING " + (useUniform ? "DELTA" : "ICEBERG") + propertyClause + locationClause;
    await this.requireDatabricksIcebergCapability();
    return tableConfig;
  }

  private async insertOverwriteBigQuery(options: {
    relation: RelationParts;
    sql: string;
    columns: DbtAdapterColumn[];
    sqlHeader?: string;
    ingestionPartitionField?: string;
    modelConfig?: ModelConfig;
  }): Promise<void> {
    const config = options.modelConfig ?? {};
    const partitionValue = config.partitionBy ?? config.partition_by;
    if (partitionValue === undefined) throw new DbtError("BigQuery insert_overwrite requires partition_by", { code: "INVALID_INCREMENTAL_CONFIG" });
    const staticPartitionsValue = config.partitions;
    const staticPartitions = Array.isArray(staticPartitionsValue) ? staticPartitionsValue : [];
    if (staticPartitions.some((value) => typeof value !== "string" || value.trim().length === 0)) {
      throw new DbtError("BigQuery insert_overwrite partitions must be non-empty SQL expressions", { code: "INVALID_INCREMENTAL_CONFIG" });
    }
    if (options.columns.length === 0)
      throw new DbtError("BigQuery insert_overwrite requires at least one model column", { code: "INVALID_INCREMENTAL_CONFIG" });
    const tempName = this.context.quote(`__dbt_overwrite_${randomUUID().replaceAll("-", "")}`);
    const ingestionPartitioning = options.ingestionPartitionField !== undefined;
    const targetPartition = this.bigQueryPartitionExpression(partitionValue, "dbt_target", ingestionPartitioning);
    const sourcePartition = this.bigQueryPartitionExpression(partitionValue, "dbt_source", ingestionPartitioning);
    const sourcePartitionField = ingestionPartitioning ? "_PARTITIONTIME" : (stringValue(mapping(partitionValue).field) ?? String(partitionValue));
    const sourcePartitionPredicate =
      staticPartitions.length > 0
        ? `${targetPartition} IN (${staticPartitions.join(", ")})`
        : `${targetPartition} IN (SELECT DISTINCT ${sourcePartition} FROM ${tempName} AS dbt_source WHERE dbt_source.${this.context.quote(sourcePartitionField)} IS NOT NULL)`;
    const target = this.context.renderRelation(options.relation);
    const destinationColumns = [...(ingestionPartitioning ? ["_PARTITIONTIME"] : []), ...options.columns.map((column) => column.name)];
    const insertColumns = destinationColumns.map((column) => this.context.quote(column)).join(", ");
    const insertValues = [
      ...(ingestionPartitioning ? ["dbt_source._PARTITIONTIME"] : []),
      ...options.columns.map((column) => `dbt_source.${this.context.quote(column.name)}`),
    ].join(", ");
    const tempSql = ingestionPartitioning
      ? `SELECT dbt_source.${this.context.quote(options.ingestionPartitionField ?? "")} AS _PARTITIONTIME, ${options.columns.map((column) => `dbt_source.${this.context.quote(column.name)}`).join(", ")} FROM (${options.sql}) AS dbt_source`
      : options.sql;
    const script =
      `CREATE TEMP TABLE ${tempName} AS\n${tempSql};\n` +
      `MERGE ${target} AS dbt_target USING ${tempName} AS dbt_source ON FALSE\n` +
      `WHEN NOT MATCHED THEN INSERT (${insertColumns}) VALUES (${insertValues})\n` +
      `WHEN NOT MATCHED BY SOURCE AND ${sourcePartitionPredicate} THEN DELETE;\n` +
      `DROP TABLE IF EXISTS ${tempName}`;
    await this.context.execute(withSqlHeader(options.sqlHeader, script));
  }

  private async replaceTable(relation: RelationParts, sql: string, modelConfig?: ModelConfig, sqlHeader?: string): Promise<void> {
    const ingestionPartitionField = this.bigQueryIngestionPartitionField(modelConfig);
    if (ingestionPartitionField !== undefined) {
      const columns = await this.context.getColumnsInQuery(sql, sqlHeader);
      const partitionColumn = columns.find((column) => column.name.toLowerCase() === ingestionPartitionField.toLowerCase());
      if (!partitionColumn)
        throw new DbtError(`BigQuery ingestion partition field ${JSON.stringify(ingestionPartitionField)} is not returned by the model query`, {
          code: "INVALID_INCREMENTAL_CONFIG",
        });
      const physicalColumns = columns.filter((column) => column.name.toLowerCase() !== ingestionPartitionField.toLowerCase());
      if (physicalColumns.length === 0)
        throw new DbtError("BigQuery ingestion-time partitioned tables require at least one stored model column", { code: "INVALID_INCREMENTAL_CONFIG" });
      const schema = physicalColumns.map((column) => `${this.context.quote(column.name)} ${column.type}`).join(", ");
      await this.context.dropRelation(relation);
      await this.context.execute(`CREATE TABLE ${this.context.renderRelation(relation)} (${schema})${this.bigQueryTableConfig(modelConfig, relation)}`);
      await this.insertBigQueryIngestionRows(relation, sql, physicalColumns, partitionColumn.name, sqlHeader);
      return;
    }
    if (this.context.type === "clickhouse") {
      await this.context.dropRelation(relation);
      await this.createClickhouseTableFromQuery(relation, sql, modelConfig, undefined, sqlHeader);
      return;
    }
    if (this.context.type === "athena") {
      await this.context.dropRelation(relation, modelConfig);
      const ctasSql = await this.athenaCtasQuery(sql, modelConfig, sqlHeader);
      await this.context.execute(
        withSqlHeader(sqlHeader, `CREATE TABLE ${this.context.renderRelation(relation)}${await this.athenaCtasOptions(relation, modelConfig)} AS\n${ctasSql}`),
      );
      return;
    }
    if (this.context.type === "snowflake") {
      const icebergConfig = this.snowflakeIcebergConfig(modelConfig, relation);
      if (icebergConfig !== undefined) {
        await this.context.dropRelation(relation);
        const catalogType = (stringValue(modelConfig?.catalog_type ?? modelConfig?.catalogType) ?? "horizon").toLowerCase();
        if (catalogType !== "horizon") {
          const columns = await this.context.getColumnsInQuery(sql, sqlHeader);
          if (columns.length === 0) throw new DbtError(`Model ${relation.identifier} returned no columns`, { code: "EMPTY_MODEL" });
          const definitions = columns.map((column) => `${this.context.quote(column.name)} ${column.type}`).join(", ");
          const columnNames = columns.map((column) => this.context.quote(column.name)).join(", ");
          await this.context.execute(`CREATE ICEBERG TABLE ${this.context.renderRelation(relation)} (${definitions})${icebergConfig}`);
          await this.context.execute(withSqlHeader(sqlHeader, `INSERT INTO ${this.context.renderRelation(relation)} (${columnNames})\n${sql}`));
          return;
        }
        await this.context.execute(withSqlHeader(sqlHeader, `CREATE ICEBERG TABLE ${this.context.renderRelation(relation)}${icebergConfig} AS\n${sql}`));
        return;
      }
    }
    await this.context.dropRelation(relation);
    const tableConfig =
      this.context.type === "bigquery"
        ? this.bigQueryTableConfig(modelConfig, relation)
        : this.context.type === "databricks"
          ? await this.databricksTableConfig(modelConfig, relation)
          : "";
    await this.context.execute(withSqlHeader(sqlHeader, `CREATE TABLE ${this.context.renderRelation(relation)}${tableConfig} AS\n${sql}`));
    await this.applyExasolTableConfiguration(relation, modelConfig);
  }

  private exasolConfigColumns(value: unknown, configName: string): string[] {
    if (value === undefined || value === null) return [];
    const candidates: unknown[] = Array.isArray(value) ? value : [value];
    if (candidates.some((candidate) => typeof candidate !== "string" || candidate.trim().length === 0)) {
      throw new DbtError(`Exasol ${configName} must be a column name or a list of column names`, { code: "INVALID_MODEL_CONFIG" });
    }
    const names = candidates as string[];
    const unique = new Set(names.map((name) => name.trim().toUpperCase()));
    if (unique.size !== names.length) throw new DbtError(`Exasol ${configName} cannot repeat a column`, { code: "INVALID_MODEL_CONFIG" });
    return names.map((name) => name.trim());
  }

  private async applyExasolTableConfiguration(relation: RelationParts, config?: ModelConfig, contract?: DbtModelContract): Promise<void> {
    if (this.context.type !== "exasol" || !config) return;
    const distribution = this.exasolConfigColumns(config.distribute_by_config ?? config.distributeByConfig, "distribute_by_config");
    const partitioning = this.exasolConfigColumns(config.partition_by_config ?? config.partitionByConfig, "partition_by_config");
    const configuredPrimaryKey = this.exasolConfigColumns(config.primary_key_config ?? config.primaryKeyConfig, "primary_key_config");
    if (distribution.length === 0 && partitioning.length === 0 && configuredPrimaryKey.length === 0) return;

    const columns = await this.context.getColumnsInRelation(relation);
    const resolveColumns = (names: string[], configName: string): string[] =>
      names.map((name) => {
        const actual = columns.find((column) => column.name.toUpperCase() === name.toUpperCase());
        if (!actual)
          throw new DbtError(`Exasol ${configName} column ${JSON.stringify(name)} is not present in ${relation.identifier}`, { code: "INVALID_MODEL_CONFIG" });
        return this.context.quote(actual.name);
      });
    const distributeColumns = resolveColumns(distribution, "distribute_by_config");
    const partitionColumns = resolveColumns(partitioning, "partition_by_config");
    const primaryKeyColumns = resolveColumns(configuredPrimaryKey, "primary_key_config");
    const table = this.context.renderRelation(relation);
    const physicalConfig: string[] = [];
    if (distributeColumns.length > 0) physicalConfig.push(`DISTRIBUTE BY ${distributeColumns.join(", ")}`);
    if (partitionColumns.length > 0) physicalConfig.push(`PARTITION BY ${partitionColumns.join(", ")}`);
    if (physicalConfig.length > 0) await this.context.execute(`ALTER TABLE ${table} ${physicalConfig.join(", ")}`);

    if (primaryKeyColumns.length > 0) {
      const contractPrimaryKey = [
        ...(contract?.constraints ?? []),
        ...(contract?.columns.flatMap((column) =>
          (column.constraints ?? [])
            .filter((constraint) => constraint.type === "primary_key")
            .map((constraint) => ({ ...constraint, columns: constraint.columns ?? [column.name] })),
        ) ?? []),
      ].find((constraint) => constraint.type === "primary_key");
      if (contractPrimaryKey) {
        const declared = (contractPrimaryKey.columns ?? []).map((name) => name.toUpperCase()).sort();
        const configured = configuredPrimaryKey.map((name) => name.toUpperCase()).sort();
        if (declared.join("\u0000") !== configured.join("\u0000")) {
          throw new DbtError("Exasol primary_key_config must match the primary key declared by the model contract", { code: "INVALID_MODEL_CONFIG" });
        }
      } else {
        await this.context.execute(`ALTER TABLE ${table} ADD PRIMARY KEY (${primaryKeyColumns.join(", ")})`);
      }
    }
  }

  private clickhouseSqlExpressions(value: unknown, name: string): string[] {
    if (value === undefined || value === null) return [];
    if (typeof value === "string") return value.trim().length > 0 ? [value.trim()] : [];
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
      throw new DbtError(`ClickHouse ${name} must be a SQL expression or a list of SQL expressions`, { code: "INVALID_MODEL_CONFIG" });
    }
    return value.map((entry: string) => entry.trim()).filter((entry: string) => entry.length > 0);
  }

  private clickhouseSettingsClause(value: unknown, name: string): string {
    if (value === undefined || value === null) return "";
    if (typeof value !== "object" || Array.isArray(value)) {
      throw new DbtError(`ClickHouse ${name} must be a mapping of setting names to values`, { code: "INVALID_MODEL_CONFIG" });
    }
    const entries = Object.entries(value as Record<string, unknown>);
    const renderValue = (entry: unknown): string => {
      if (typeof entry === "string") return entry.startsWith("'") ? entry : stringLiteral(entry);
      if (typeof entry === "number" || typeof entry === "boolean") return String(entry);
      if (Array.isArray(entry)) return `[${entry.map(renderValue).join(", ")}]`;
      throw new DbtError(`ClickHouse ${name} values must be strings, numbers, booleans, or lists`, { code: "INVALID_MODEL_CONFIG" });
    };
    if (entries.some(([key]) => key.trim().length === 0)) throw new DbtError(`ClickHouse ${name} keys must be non-empty`, { code: "INVALID_MODEL_CONFIG" });
    return entries.length > 0 ? ` SETTINGS ${entries.map(([key, entry]) => `${key}=${renderValue(entry)}`).join(", ")}` : "";
  }

  private clickhouseTableConfig(modelConfig?: ModelConfig): string {
    const config = modelConfig ?? {};
    const engineValue = config.engine;
    if (engineValue !== undefined && (typeof engineValue !== "string" || engineValue.trim().length === 0)) {
      throw new DbtError("ClickHouse engine must be a non-empty SQL expression", { code: "INVALID_MODEL_CONFIG" });
    }
    const engine = typeof engineValue === "string" ? engineValue.trim() : "MergeTree()";
    const orderBy = this.clickhouseSqlExpressions(config.orderBy ?? config.order_by, "order_by");
    const primaryKey = this.clickhouseSqlExpressions(config.primaryKey ?? config.primary_key, "primary_key");
    const partitionBy = this.clickhouseSqlExpressions(config.partitionBy ?? config.partition_by, "partition_by");
    const ttlValue = config.ttl;
    if (ttlValue !== undefined && typeof ttlValue !== "string") throw new DbtError("ClickHouse ttl must be a SQL expression", { code: "INVALID_MODEL_CONFIG" });
    const orderByEngines = ["HDFS", "MaterializedPostgreSQL", "S3", "EmbeddedRocksDB", "Hive"];
    const supportsOrderBy = engine.includes("MergeTree") || orderByEngines.includes(engine);
    const clauses = [`ENGINE = ${engine}`];
    if (supportsOrderBy) clauses.push(`ORDER BY (${orderBy.length > 0 ? orderBy.join(", ") : "tuple()"})`);
    if (primaryKey.length > 0)
      clauses.push(
        `PRIMARY KEY ${primaryKey.length === 1 && typeof (config.primaryKey ?? config.primary_key) === "string" ? primaryKey[0] : `(${primaryKey.join(", ")})`}`,
      );
    if (partitionBy.length > 0) clauses.push(`PARTITION BY (${partitionBy.join(", ")})`);
    if (typeof ttlValue === "string" && ttlValue.trim().length > 0) clauses.push(`TTL ${ttlValue.trim()}`);
    const tableSettings = this.clickhouseSettingsClause(config.settings, "settings");
    return ` ${clauses.join(" ")}${tableSettings}`;
  }

  private clickhouseViewSecurityClause(modelConfig?: ModelConfig): string {
    const configured = modelConfig?.sqlSecurity ?? modelConfig?.sql_security;
    if (configured === undefined || configured === null) return "";
    if (typeof configured !== "string") throw new DbtError("ClickHouse view sql_security must be definer or invoker", { code: "INVALID_MODEL_CONFIG" });
    const mode = configured.trim().toLowerCase();
    if (mode === "invoker") return "SQL SECURITY INVOKER";
    if (mode === "definer") {
      const definerValue = modelConfig?.definer;
      const definer = typeof definerValue === "string" ? definerValue.trim() : "";
      if (!definer) throw new DbtError("ClickHouse view sql_security=definer requires a non-empty definer", { code: "INVALID_MODEL_CONFIG" });
      return `DEFINER = ${definer} SQL SECURITY DEFINER`;
    }
    throw new DbtError("ClickHouse view sql_security must be definer or invoker", { code: "INVALID_MODEL_CONFIG" });
  }

  private async clickhouseIndexProjectionClauses(modelConfig?: ModelConfig): Promise<string[]> {
    const indexValue = modelConfig?.indexes;
    const projectionValue = modelConfig?.projections;
    const indexes = indexValue === undefined || indexValue === null ? [] : indexValue;
    const projections = projectionValue === undefined || projectionValue === null ? [] : projectionValue;
    if (!Array.isArray(indexes)) throw new DbtError("ClickHouse indexes must be a list of mappings", { code: "INVALID_MODEL_CONFIG" });
    if (!Array.isArray(projections)) throw new DbtError("ClickHouse projections must be a list of mappings", { code: "INVALID_MODEL_CONFIG" });

    const clauses: string[] = [];
    for (const [index, value] of indexes.entries()) {
      const item = mapping(value);
      const name = stringValue(item.name)?.trim();
      const definition = stringValue(item.definition)?.trim();
      if (!name || !definition)
        throw new DbtError(`ClickHouse index ${index + 1} requires non-empty name and definition values`, { code: "INVALID_MODEL_CONFIG" });
      clauses.push(`ADD INDEX ${this.context.quote(name)} ${definition}`);
    }

    const projectionNames = new Set<string>();
    const projectionDetails = projections.map((value, index) => {
      const item = mapping(value);
      const name = stringValue(item.name)?.trim();
      if (!name) throw new DbtError(`ClickHouse projection ${index + 1} requires a non-empty name`, { code: "INVALID_MODEL_CONFIG" });
      const nameKey = name.toLowerCase();
      if (projectionNames.has(nameKey))
        throw new DbtError(`ClickHouse projection ${JSON.stringify(name)} is configured more than once`, { code: "INVALID_MODEL_CONFIG" });
      projectionNames.add(nameKey);

      const queryValue = item.query;
      const query = typeof queryValue === "string" ? queryValue.trim() : "";
      if (queryValue !== undefined && queryValue !== null && typeof queryValue !== "string") {
        throw new DbtError(`ClickHouse projection ${JSON.stringify(name)} query must be a SQL expression`, { code: "INVALID_MODEL_CONFIG" });
      }
      const indexValue = item.index;
      const indexColumns =
        typeof indexValue === "string"
          ? [indexValue.trim()].filter(Boolean)
          : Array.isArray(indexValue) && indexValue.every((column) => typeof column === "string")
            ? indexValue.map((column: string) => column.trim()).filter(Boolean)
            : [];
      if (indexValue !== undefined && indexValue !== null && indexColumns.length === 0) {
        throw new DbtError(`ClickHouse projection ${JSON.stringify(name)} index must be a non-empty string or list of strings`, {
          code: "INVALID_MODEL_CONFIG",
        });
      }
      if (query && indexColumns.length > 0)
        throw new DbtError(`Projection ${JSON.stringify(name)} cannot specify both query and index`, { code: "INVALID_MODEL_CONFIG" });
      if (!query && indexColumns.length === 0)
        throw new DbtError(`Projection ${JSON.stringify(name)} must specify either query or index`, { code: "INVALID_MODEL_CONFIG" });
      return { name, query, indexColumns };
    });

    const serverVersion = projectionDetails.some((projection) => projection.indexColumns.length > 0) ? await this.clickhouseServerVersion() : undefined;
    for (const projection of projectionDetails) {
      const name = this.context.quote(projection.name);
      if (projection.query) {
        clauses.push(`ADD PROJECTION ${name} (${projection.query})`);
      } else {
        const columns = projection.indexColumns.join(", ");
        const indexExpression = projection.indexColumns.length > 1 ? `(${columns})` : columns;
        const basicProjectionSupported = this.clickhouseVersionAtLeast(serverVersion!, "26.1.1.1");
        clauses.push(
          basicProjectionSupported
            ? `ADD PROJECTION ${name} INDEX ${indexExpression} TYPE basic`
            : `ADD PROJECTION ${name} (SELECT _part_offset ORDER BY ${columns})`,
        );
      }
    }
    return clauses;
  }

  private async clickhouseServerVersion(): Promise<string> {
    if (!this.context.clickhouseServerVersionPromise) {
      this.context.clickhouseServerVersionPromise = this.context
        .execute("SELECT version()", { fetch: true })
        .then((result) => {
          const version = stringValue(result.rows[0]?.[0])?.trim();
          if (!version) throw new DbtError("ClickHouse did not return a server version", { code: "CLICKHOUSE_VERSION_UNAVAILABLE" });
          if (!/\d+(?:\.\d+){1,3}/.test(version))
            throw new DbtError(`Could not parse ClickHouse server version ${JSON.stringify(version)}`, { code: "CLICKHOUSE_VERSION_UNAVAILABLE" });
          return version;
        })
        .catch((error: unknown) => {
          this.context.clickhouseServerVersionPromise = undefined;
          throw error;
        });
    }
    return this.context.clickhouseServerVersionPromise;
  }

  private clickhouseVersionAtLeast(version: string, minimum: string): boolean {
    const parts = (value: string): number[] => {
      const match = /\d+(?:\.\d+){1,3}/.exec(value);
      if (!match) throw new DbtError(`Could not parse ClickHouse server version ${JSON.stringify(value)}`, { code: "CLICKHOUSE_VERSION_UNAVAILABLE" });
      return match[0].split(".").map((part) => Number(part));
    };
    const actual = parts(version);
    const expected = parts(minimum);
    for (let index = 0; index < Math.max(actual.length, expected.length); index += 1) {
      const actualPart = actual[index] ?? 0;
      const expectedPart = expected[index] ?? 0;
      if (actualPart !== expectedPart) return actualPart > expectedPart;
    }
    return true;
  }

  private clickhouseColumnOptions(column?: Pick<DbtModelContract["columns"][number], "codec" | "ttl">): string {
    if (!column) return "";
    let suffix = "";
    if (column.codec !== undefined) {
      if (!column.codec.trim()) throw new DbtError("ClickHouse column codec must be a non-empty expression", { code: "INVALID_MODEL_CONTRACT" });
      suffix += ` CODEC(${column.codec.trim()})`;
    }
    if (column.ttl !== undefined) {
      if (!column.ttl.trim()) throw new DbtError("ClickHouse column ttl must be a non-empty expression", { code: "INVALID_MODEL_CONTRACT" });
      suffix += ` TTL ${column.ttl.trim()}`;
    }
    return suffix;
  }

  clickhouseQuerySettings(modelConfig?: ModelConfig): string {
    return this.clickhouseSettingsClause(this.clickhouseEffectiveQuerySettings(modelConfig), "query_settings");
  }

  async clickhouseOnClusterClause(relation: RelationParts, modelConfig?: ModelConfig | Record<string, unknown>): Promise<string> {
    const target = this.context.profile?.target;
    const cluster = stringValue(target?.cluster)?.trim();
    if (!cluster || enabled(modelConfig?.disableOnCluster ?? modelConfig?.disable_on_cluster)) return "";
    const modelEngine = stringValue(modelConfig?.engine)?.trim();
    if (modelEngine && /^replicated\b/i.test(modelEngine)) return "";
    const configuredEngine = stringValue(target?.database_engine)?.trim();
    if (configuredEngine && /^replicated\b/i.test(configuredEngine)) return "";
    const database = relation.schema ?? this.context.defaultSchema();
    if (database) {
      let engine = this.context.clickhouseDatabaseEngineCache.get(database);
      if (!this.context.clickhouseDatabaseEngineCache.has(database)) {
        try {
          const result = await this.context.execute(`SELECT engine FROM system.databases WHERE name = ${stringLiteral(database)} LIMIT 1`, { fetch: true });
          engine = stringValue(result.rows[0]?.[0])?.trim() ?? null;
          this.context.clickhouseDatabaseEngineCache.set(database, engine);
        } catch {
          // Keep cluster DDL available when the current user cannot inspect system.databases.
        }
      }
      if (engine && /^replicated\b/i.test(engine)) return "";
    }
    return ` ON CLUSTER ${stringLiteral(cluster)}`;
  }

  private clickhouseDictionaryDdl(relation: RelationParts, sql: string, config: ModelConfig, clusterClause: string): string {
    const fieldsValue = config.fields;
    if (!Array.isArray(fieldsValue) || fieldsValue.length === 0) {
      throw new DbtError("ClickHouse dictionary fields must be a non-empty list of [name, data_type] pairs", { code: "INVALID_MODEL_CONFIG" });
    }
    const fields = fieldsValue.map((field, index) => {
      if (!Array.isArray(field) || field.length !== 2 || field.some((part) => typeof part !== "string" || part.trim().length === 0)) {
        throw new DbtError(`ClickHouse dictionary fields[${index}] must be a [name, data_type] pair of non-empty strings`, { code: "INVALID_MODEL_CONFIG" });
      }
      return `${field[0]!.trim()} ${field[1]!.trim()}`;
    });

    const primaryKeyValue = config.primary_key ?? config.primaryKey;
    let primaryKey = "";
    if (primaryKeyValue !== undefined && primaryKeyValue !== null) {
      if (typeof primaryKeyValue === "string") {
        const value = primaryKeyValue.trim();
        if (value) primaryKey = `PRIMARY KEY ${value}`;
      } else if (Array.isArray(primaryKeyValue) && primaryKeyValue.every((entry) => typeof entry === "string")) {
        const values = primaryKeyValue.map((entry: string) => entry.trim()).filter((entry: string) => entry.length > 0);
        if (values.length > 0) primaryKey = `PRIMARY KEY (${values.join(", ")})`;
      } else {
        throw new DbtError("ClickHouse dictionary primary_key must be a SQL expression or a list of SQL expressions", { code: "INVALID_MODEL_CONFIG" });
      }
    }

    const layout = stringValue(config.layout)?.trim();
    if (!layout) throw new DbtError("ClickHouse dictionary layout must be a non-empty SQL expression", { code: "INVALID_MODEL_CONFIG" });
    const sourceTypeValue = config.source_type ?? config.sourceType;
    const sourceType =
      sourceTypeValue === undefined || sourceTypeValue === null
        ? "clickhouse"
        : typeof sourceTypeValue === "string"
          ? sourceTypeValue.trim().toLowerCase()
          : "";
    if (sourceType !== "clickhouse" && sourceType !== "http") {
      throw new DbtError("ClickHouse dictionary source_type must be clickhouse or http", { code: "INVALID_MODEL_CONFIG" });
    }

    const source = sourceType === "http" ? this.clickhouseDictionaryHttpSource(config) : this.clickhouseDictionaryClickhouseSource(sql, config);
    const lifetime = this.clickhouseDictionaryClause(config.lifetime, "lifetime");
    const range = this.clickhouseDictionaryClause(config.range, "range");
    const sharedSettings =
      stringValue(this.context.profile?.target.database_engine)?.trim().toLowerCase() === "shared" ? " SETTINGS(select_sequential_consistency = 1)" : "";
    return [
      `CREATE OR REPLACE DICTIONARY ${this.context.renderRelation(relation)}${clusterClause} (`,
      `  ${fields.join(",\n  ")}`,
      ")",
      primaryKey,
      `SOURCE(${source})`,
      `LAYOUT(${layout})`,
      lifetime ? `LIFETIME(${lifetime})` : "",
      range ? `RANGE(${range})` : "",
      sharedSettings,
    ]
      .filter((part) => part.length > 0)
      .join("\n");
  }

  private clickhouseDictionaryHttpSource(config: ModelConfig): string {
    const url = stringValue(config.url)?.trim();
    const format = stringValue(config.format)?.trim();
    if (!url || !format) {
      throw new DbtError("ClickHouse HTTP dictionaries require non-empty url and format values", { code: "INVALID_MODEL_CONFIG" });
    }
    return `HTTP(URL ${stringLiteral(url)} FORMAT ${stringLiteral(format)})`;
  }

  private clickhouseDictionaryClickhouseSource(sql: string, config: ModelConfig): string {
    const overridesValue = config.connection_overrides ?? config.connectionOverrides;
    if (overridesValue !== undefined && overridesValue !== null && (typeof overridesValue !== "object" || Array.isArray(overridesValue))) {
      throw new DbtError("ClickHouse dictionary connection_overrides must be a mapping", { code: "INVALID_MODEL_CONFIG" });
    }
    const overrides = mapping(overridesValue);
    const keys = ["host", "port", "user", "password", "database"] as const;
    const unknownKeys = Object.keys(overrides).filter((key) => !keys.includes(key as (typeof keys)[number]));
    if (unknownKeys.length > 0) {
      throw new DbtError(`ClickHouse dictionary connection_overrides contains unsupported keys: ${unknownKeys.join(", ")}`, { code: "INVALID_MODEL_CONFIG" });
    }
    const target = this.context.profile?.target ?? {};
    const values: Record<(typeof keys)[number], string | undefined> = {
      host: stringValue(target.host),
      port: stringValue(target.port),
      user: stringValue(target.user),
      password: stringValue(target.password),
      database: stringValue(target.schema ?? target.database ?? this.context.profile?.schema),
    };
    for (const key of keys) {
      if (!Object.hasOwn(overrides, key)) continue;
      const override = overrides[key];
      if (typeof override !== "string" && typeof override !== "number") {
        throw new DbtError(`ClickHouse dictionary connection_overrides.${key} must be a string or number`, { code: "INVALID_MODEL_CONFIG" });
      }
      const rendered = String(override).trim();
      values[key] = rendered.length > 0 ? rendered : undefined;
    }
    if (values.port !== undefined && (!/^\d+$/.test(values.port) || Number(values.port) < 1 || Number(values.port) > 65535)) {
      throw new DbtError("ClickHouse dictionary connection_overrides.port must be an integer between 1 and 65535", { code: "INVALID_MODEL_CONFIG" });
    }
    const connection = [
      values.host ? `host ${stringLiteral(values.host)}` : "",
      values.port ? `port ${values.port}` : "",
      values.user ? `user ${stringLiteral(values.user)}` : "",
      values.password ? `password ${stringLiteral(values.password)}` : "",
      values.database ? `db ${stringLiteral(values.database)}` : "",
    ].filter((part) => part.length > 0);
    const tableValue = config.table;
    let sourceTable: string;
    if (tableValue !== undefined && tableValue !== null) {
      if (typeof tableValue !== "string" || tableValue.trim().length === 0) {
        throw new DbtError("ClickHouse dictionary table must be a non-empty string", { code: "INVALID_MODEL_CONFIG" });
      }
      sourceTable = `table ${stringLiteral(tableValue.trim())}`;
    } else {
      sourceTable = `query ${clickhouseDoubleQuotedString(sql)}`;
    }
    const updateFieldValue = config.update_field ?? config.updateField;
    let updateField = "";
    if (updateFieldValue !== undefined && updateFieldValue !== null) {
      if (typeof updateFieldValue !== "string" || updateFieldValue.trim().length === 0) {
        throw new DbtError("ClickHouse dictionary update_field must be a non-empty string", { code: "INVALID_MODEL_CONFIG" });
      }
      updateField = `update_field ${stringLiteral(updateFieldValue.trim())}`;
    }
    const updateLagValue = config.update_lag ?? config.updateLag;
    let updateLag = "";
    if (updateLagValue !== undefined && updateLagValue !== null) {
      const value = String(updateLagValue).trim();
      if (!/^\d+(?:\.\d+)?$/.test(value)) {
        throw new DbtError("ClickHouse dictionary update_lag must be a non-negative number of seconds", { code: "INVALID_MODEL_CONFIG" });
      }
      updateLag = `update_lag ${value}`;
    }
    return `CLICKHOUSE(${[...connection, sourceTable, updateField, updateLag].filter((part) => part.length > 0).join(" ")})`;
  }

  private clickhouseDictionaryClause(value: unknown, name: "lifetime" | "range"): string {
    if (value === undefined || value === null || value === false || value === "") return "";
    if (typeof value !== "string" && typeof value !== "number") {
      throw new DbtError(`ClickHouse dictionary ${name} must be a SQL expression`, { code: "INVALID_MODEL_CONFIG" });
    }
    const rendered = String(value).trim();
    return rendered.length > 0 ? rendered : "";
  }

  private clickhouseDistributedLocalRelation(relation: RelationParts): RelationParts {
    const target = this.context.profile?.target ?? {};
    const suffixValue = target.local_suffix ?? target.localSuffix;
    const prefixValue = target.local_db_prefix ?? target.localDbPrefix;
    if (suffixValue !== undefined && typeof suffixValue !== "string") {
      throw new DbtError("ClickHouse local_suffix must be a string", { code: "INVALID_PROFILE" });
    }
    if (prefixValue !== undefined && typeof prefixValue !== "string") {
      throw new DbtError("ClickHouse local_db_prefix must be a string", { code: "INVALID_PROFILE" });
    }
    const schema = relation.schema ?? this.context.defaultSchema() ?? "default";
    const localRelation = {
      ...relation,
      schema: `${prefixValue ?? ""}${schema}`,
      identifier: `${relation.identifier}${suffixValue ?? "_local"}`,
    };
    if (localRelation.schema === schema && localRelation.identifier === relation.identifier) {
      throw new DbtError("ClickHouse distributed local tables must use a different schema or local_suffix", { code: "INVALID_PROFILE" });
    }
    return localRelation;
  }

  private clickhouseEffectiveQuerySettings(modelConfig?: ModelConfig): Record<string, unknown> {
    const profileSettingsValue = this.context.profile?.target.custom_settings ?? this.context.profile?.target.customSettings;
    const modelSettingsValue = modelConfig?.querySettings ?? modelConfig?.query_settings;
    this.clickhouseSettingsClause(profileSettingsValue, "custom_settings");
    this.clickhouseSettingsClause(modelSettingsValue, "query_settings");
    const settings: Record<string, unknown> = {};
    for (const value of [mapping(profileSettingsValue), mapping(modelSettingsValue)]) {
      for (const [key, entry] of Object.entries(value)) {
        const existingKey = Object.keys(settings).find((candidate) => candidate.toLowerCase() === key.toLowerCase());
        if (existingKey) delete settings[existingKey];
        settings[key] = entry;
      }
    }
    if (
      stringValue(this.context.profile?.target.database_engine)?.trim().toLowerCase() === "shared" &&
      !Object.keys(settings).some((key) => key.toLowerCase() === "select_sequential_consistency")
    ) {
      settings.select_sequential_consistency = 1;
    }
    const distributedSyncKey = Object.keys(settings).find((key) => key.toLowerCase() === "insert_distributed_sync");
    if (distributedSyncKey && ["1", "true"].includes(String(settings[distributedSyncKey]).trim().toLowerCase())) {
      settings[distributedSyncKey] = 1;
    }
    return settings;
  }

  private async clickhouseRequireDistributedSettings(modelConfig?: ModelConfig): Promise<string> {
    const cluster = stringValue(this.context.profile?.target.cluster)?.trim();
    if (!cluster) {
      throw new DbtError("ClickHouse distributed materializations require cluster in the profile", { code: "INVALID_DISTRIBUTED_MATERIALIZATION" });
    }
    if (enabled(modelConfig?.disableOnCluster ?? modelConfig?.disable_on_cluster)) {
      throw new DbtError("ClickHouse distributed materializations cannot use disable_on_cluster", { code: "INVALID_DISTRIBUTED_MATERIALIZATION" });
    }
    const configuredSync = Object.entries(this.clickhouseEffectiveQuerySettings(modelConfig)).find(
      ([key]) => key.toLowerCase() === "insert_distributed_sync",
    )?.[1];
    const isEnabled = (value: unknown): boolean =>
      value === true || value === 1 || (typeof value === "string" && ["1", "true"].includes(value.trim().toLowerCase()));
    let syncEnabled = isEnabled(configuredSync);
    if (configuredSync === undefined) {
      try {
        const result = await this.context.execute("SELECT value FROM system.settings WHERE name = 'insert_distributed_sync' LIMIT 1", { fetch: true });
        syncEnabled = isEnabled(result.rows[0]?.[0]);
      } catch {
        syncEnabled = false;
      }
    }
    if (!syncEnabled) {
      throw new DbtError("ClickHouse distributed materializations require insert_distributed_sync=1 in the profile custom_settings or model query_settings", {
        code: "INVALID_DISTRIBUTED_MATERIALIZATION",
      });
    }
    return cluster;
  }

  private async clickhouseDistributedTableDdl(
    relation: RelationParts,
    localRelation: RelationParts,
    cluster: string,
    modelConfig?: ModelConfig,
  ): Promise<string> {
    const shardingValue = modelConfig?.sharding_key ?? modelConfig?.shardingKey;
    if (shardingValue !== undefined && shardingValue !== null && typeof shardingValue !== "string") {
      throw new DbtError("ClickHouse sharding_key must be a SQL expression", { code: "INVALID_MODEL_CONFIG" });
    }
    const sharding = typeof shardingValue === "string" && shardingValue.trim().length > 0 ? shardingValue.trim() : "rand()";
    const clusterClause = await this.clickhouseOnClusterClause(relation);
    return `CREATE OR REPLACE TABLE ${this.context.renderRelation(relation)}${clusterClause} AS ${this.context.renderRelation(localRelation)} ENGINE = Distributed(${stringLiteral(cluster)}, ${stringLiteral(localRelation.schema ?? "default")}, ${stringLiteral(localRelation.identifier)}, ${sharding})`;
  }

  private async clickhouseDropDistributedTable(relation: RelationParts, modelConfig?: ModelConfig): Promise<void> {
    const clusterClause = await this.clickhouseOnClusterClause(relation, modelConfig);
    await this.context.execute(`DROP TABLE IF EXISTS ${this.context.renderRelation(relation)}${clusterClause}`);
  }

  private async clickhouseRenameDistributedTable(from: RelationParts, to: RelationParts, modelConfig?: ModelConfig): Promise<void> {
    if ((from.schema ?? this.context.defaultSchema()) !== (to.schema ?? this.context.defaultSchema())) {
      throw new DbtError("ClickHouse distributed relation renames must stay in the same database", { code: "UNSUPPORTED_RELATION_RENAME" });
    }
    const clusterClause = await this.clickhouseOnClusterClause(from, modelConfig);
    await this.context.execute(`RENAME TABLE ${this.context.renderRelation(from)} TO ${this.context.renderRelation(to)}${clusterClause}`);
  }

  private async createClickhouseDistributedStage(options: {
    relation: RelationParts;
    localRelation: RelationParts;
    sql: string;
    cluster: string;
    modelConfig: ModelConfig;
    sqlHeader?: string;
    contract?: DbtModelContract;
  }): Promise<{ relation: RelationParts; localRelation: RelationParts; columns: DbtAdapterColumn[] }> {
    const localRelation = this.clickhouseTemporaryRelation(options.localRelation, "distributed_new_data");
    const relation = this.clickhouseTemporaryRelation(options.relation, "distributed_new_data");
    try {
      const localClusterClause = await this.clickhouseOnClusterClause(localRelation, options.modelConfig);
      const columns = await this.createClickhouseEmptyTableFromQuery(
        localRelation,
        options.sql,
        options.modelConfig,
        options.contract,
        options.sqlHeader,
        localClusterClause,
      );
      await this.context.execute(await this.clickhouseDistributedTableDdl(relation, localRelation, options.cluster, options.modelConfig));
      const columnList = columns.map((column) => this.context.quote(column.name)).join(", ");
      await this.context.execute(
        withSqlHeader(
          options.sqlHeader,
          `INSERT INTO ${this.context.renderRelation(relation)} (${columnList})\n${options.sql}${this.clickhouseQuerySettings(options.modelConfig)}`,
        ),
      );
      return { relation, localRelation, columns };
    } catch (error) {
      await this.clickhouseDropDistributedTable(relation).catch(() => undefined);
      await this.clickhouseDropDistributedTable(localRelation, options.modelConfig).catch(() => undefined);
      throw error;
    }
  }

  private async replaceClickhouseDistributedLocalTable(options: {
    relation: RelationParts;
    localRelation: RelationParts;
    stagedLocalRelation: RelationParts;
    cluster: string;
    modelConfig: ModelConfig;
  }): Promise<void> {
    const backup = this.clickhouseTemporaryRelation(options.localRelation, "distributed_backup");
    const existingLocal = await this.context.getRelationMetadata(options.localRelation);
    let existingMoved = false;
    let stagedMoved = false;
    try {
      if (existingLocal && existingLocal.type !== "table") {
        await this.context.dropRelation(options.localRelation, options.modelConfig);
      } else if (existingLocal) {
        await this.clickhouseRenameDistributedTable(options.localRelation, backup, options.modelConfig);
        existingMoved = true;
      }
      await this.clickhouseRenameDistributedTable(options.stagedLocalRelation, options.localRelation, options.modelConfig);
      stagedMoved = true;

      const existingProxy = await this.context.getRelationMetadata(options.relation);
      if (existingProxy && existingProxy.type !== "table") await this.context.dropRelation(options.relation);
      await this.context.execute(await this.clickhouseDistributedTableDdl(options.relation, options.localRelation, options.cluster, options.modelConfig));
      stagedMoved = false;
    } catch (error) {
      if (stagedMoved)
        await this.clickhouseRenameDistributedTable(options.localRelation, options.stagedLocalRelation, options.modelConfig).catch(() => undefined);
      if (existingMoved) await this.clickhouseRenameDistributedTable(backup, options.localRelation, options.modelConfig).catch(() => undefined);
      throw error;
    }
    if (existingMoved) await this.clickhouseDropDistributedTable(backup, options.modelConfig).catch(() => undefined);
  }

  private async createClickhouseDistributedTable(options: {
    relation: RelationParts;
    localRelation: RelationParts;
    sql: string;
    modelConfig: ModelConfig;
    cluster: string;
    sqlHeader?: string;
    contract?: DbtModelContract;
  }): Promise<void> {
    const staged = await this.createClickhouseDistributedStage(options);
    try {
      await this.replaceClickhouseDistributedLocalTable({
        relation: options.relation,
        localRelation: options.localRelation,
        stagedLocalRelation: staged.localRelation,
        cluster: options.cluster,
        modelConfig: options.modelConfig,
      });
    } finally {
      await this.clickhouseDropDistributedTable(staged.relation).catch(() => undefined);
      await this.clickhouseDropDistributedTable(staged.localRelation, options.modelConfig).catch(() => undefined);
    }
  }

  private async createClickhouseDistributedIncremental(options: {
    relation: RelationParts;
    localRelation: RelationParts;
    sql: string;
    modelConfig: ModelConfig;
    cluster: string;
    sqlHeader?: string;
    contract?: DbtModelContract;
    incrementalStrategy?: string;
    onSchemaChange?: string;
    uniqueKey?: string | string[];
    fullRefresh: boolean;
    renderIncrementalStrategySql?: DbtIncrementalStrategySqlRenderer;
  }): Promise<void> {
    if (options.renderIncrementalStrategySql) {
      throw new DbtError("ClickHouse distributed_incremental does not support custom incremental strategy macros", {
        code: "UNSUPPORTED_INCREMENTAL_STRATEGY",
      });
    }
    const rawKeys = typeof options.uniqueKey === "string" ? [options.uniqueKey] : (options.uniqueKey ?? []);
    const keys = rawKeys.map((key) => key.trim()).filter((key) => key.length > 0);
    const hasUniqueKey = keys.length > 0;
    const insertsOnly = enabled(options.modelConfig.insertsOnly ?? options.modelConfig.inserts_only);
    const defaultStrategy = hasUniqueKey ? (this.context.clickhouseUsesLightweightDeletes ? "delete_insert" : "legacy") : "append";
    const requested = options.incrementalStrategy ?? defaultStrategy;
    const normalized = requested === "default" ? defaultStrategy : requested.replaceAll("+", "_");
    const strategy = insertsOnly ? "append" : normalized;
    if (!["legacy", "append", "delete_insert", "insert_overwrite"].includes(strategy)) {
      throw new DbtError(`ClickHouse distributed_incremental strategy ${JSON.stringify(requested)} is not supported`, {
        code: "UNSUPPORTED_INCREMENTAL_STRATEGY",
      });
    }
    if (strategy === "legacy" && !hasUniqueKey) {
      throw new DbtError("ClickHouse distributed_incremental legacy strategy requires a non-empty unique_key", { code: "INVALID_INCREMENTAL_CONFIG" });
    }
    if (strategy === "delete_insert" && !hasUniqueKey) {
      throw new DbtError("ClickHouse distributed_incremental delete+insert strategy requires a non-empty unique_key", { code: "INVALID_INCREMENTAL_CONFIG" });
    }
    if (strategy === "delete_insert" && !this.context.clickhouseHasLightweightDeletes) {
      throw new DbtError(
        "ClickHouse distributed_incremental delete+insert requires lightweight deletes; enable use_lw_deletes in the profile or allow_experimental_lightweight_delete on the server",
        { code: "UNSUPPORTED_INCREMENTAL_STRATEGY" },
      );
    }
    const partitionValue = options.modelConfig.partitionBy ?? options.modelConfig.partition_by;
    if (strategy === "insert_overwrite") {
      if (this.clickhouseSqlExpressions(partitionValue, "partition_by").length === 0) {
        throw new DbtError("ClickHouse distributed_incremental insert_overwrite requires a non-empty partition_by", { code: "INVALID_INCREMENTAL_CONFIG" });
      }
      if (hasUniqueKey)
        throw new DbtError("ClickHouse distributed_incremental insert_overwrite does not support unique_key", { code: "INVALID_INCREMENTAL_CONFIG" });
    }

    const incrementalPredicates = resolveIncrementalPredicates(options.modelConfig);
    if (!insertsOnly && incrementalPredicates.length > 0 && strategy !== "delete_insert") {
      throw new DbtError(`ClickHouse distributed_incremental incremental_predicates are only supported with delete+insert, not ${JSON.stringify(strategy)}`, {
        code: "INVALID_INCREMENTAL_CONFIG",
      });
    }
    const schemaChangeValue = options.onSchemaChange ?? stringValue(options.modelConfig.onSchemaChange ?? options.modelConfig.on_schema_change) ?? "ignore";
    const schemaChange = schemaChangeValue.toLowerCase();
    if (!["ignore", "fail", "append_new_columns", "sync_all_columns"].includes(schemaChange)) {
      throw new DbtError(`clickhouse schema change mode ${JSON.stringify(schemaChange)} is not supported`, { code: "UNSUPPORTED_SCHEMA_CHANGE_MODE" });
    }

    const targetMetadata = await this.context.getRelationMetadata(options.relation);
    const localMetadata = await this.context.getRelationMetadata(options.localRelation);
    if (options.fullRefresh || targetMetadata?.type !== "table" || localMetadata?.type !== "table") {
      await this.createClickhouseDistributedTable(options);
      return;
    }

    const sourceColumns = await this.context.getColumnsInQuery(options.sql, options.sqlHeader);
    const targetColumns = await this.context.getColumnsInRelation(options.localRelation);
    const clusterClause = await this.clickhouseOnClusterClause(options.localRelation, options.modelConfig);
    const columns = await this.reconcileIncrementalColumns(options.localRelation, sourceColumns, targetColumns, schemaChange, clusterClause, options.contract);
    const reconciledTargetColumns = await this.context.getColumnsInRelation(options.localRelation);
    const schemaChanged =
      JSON.stringify(targetColumns.map((column) => [column.name.toLowerCase(), column.type.toLowerCase()]).sort()) !==
      JSON.stringify(reconciledTargetColumns.map((column) => [column.name.toLowerCase(), column.type.toLowerCase()]).sort());
    if (schemaChanged) {
      await this.context.execute(await this.clickhouseDistributedTableDdl(options.relation, options.localRelation, options.cluster, options.modelConfig));
    }
    if (["legacy", "delete_insert"].includes(strategy)) {
      for (const key of keys) {
        if (
          !columns.some((column) => column.name.toLowerCase() === key.toLowerCase()) ||
          !reconciledTargetColumns.some((column) => column.name.toLowerCase() === key.toLowerCase())
        ) {
          throw new DbtError(`ClickHouse distributed_incremental unique_key ${JSON.stringify(key)} must exist in the model query and target table`, {
            code: "INVALID_INCREMENTAL_CONFIG",
          });
        }
      }
    }
    if (strategy === "append") {
      const columnList = columns.map((column) => this.context.quote(column.name)).join(", ");
      const selectedColumns = columns.map((column) => `dbt_source.${this.context.quote(column.name)}`).join(", ");
      await this.context.execute(
        withSqlHeader(
          options.sqlHeader,
          `INSERT INTO ${this.context.renderRelation(options.relation)} (${columnList})\nSELECT ${selectedColumns} FROM (${options.sql}) AS dbt_source${this.clickhouseQuerySettings(options.modelConfig)}`,
        ),
      );
    } else if (strategy === "delete_insert") {
      await this.clickhouseDistributedDeleteInsert({ ...options, keys, columns, incrementalPredicates });
    } else if (strategy === "insert_overwrite") {
      await this.clickhouseDistributedInsertOverwrite(options);
    } else {
      await this.clickhouseDistributedLegacyIncremental({ ...options, keys, columns });
    }
  }

  private async clickhouseDistributedDeleteInsert(options: {
    relation: RelationParts;
    localRelation: RelationParts;
    sql: string;
    cluster: string;
    modelConfig: ModelConfig;
    sqlHeader?: string;
    contract?: DbtModelContract;
    keys: string[];
    columns: DbtAdapterColumn[];
    incrementalPredicates: string[];
  }): Promise<void> {
    const staged = await this.createClickhouseDistributedStage(options);
    try {
      const keyList = options.keys.map((key) => this.context.quote(key)).join(", ");
      const keyTuple = `(${keyList})`;
      const filters = options.incrementalPredicates.map((predicate) => `AND (${predicate})`).join(" ");
      const localClusterClause = await this.clickhouseOnClusterClause(options.localRelation, options.modelConfig);
      await this.context.execute(
        `DELETE FROM ${this.context.renderRelation(options.localRelation)}${localClusterClause} WHERE ${keyTuple} IN (SELECT ${keyList} FROM ${this.context.renderRelation(staged.relation)}) ${filters}${this.clickhouseQuerySettings(options.modelConfig)}`.trim(),
      );
      const columnList = options.columns.map((column) => this.context.quote(column.name)).join(", ");
      await this.context.execute(
        `INSERT INTO ${this.context.renderRelation(options.relation)} (${columnList})\nSELECT ${columnList} FROM ${this.context.renderRelation(staged.relation)}${this.clickhouseQuerySettings(options.modelConfig)}`,
      );
    } finally {
      await this.clickhouseDropDistributedTable(staged.relation).catch(() => undefined);
      await this.clickhouseDropDistributedTable(staged.localRelation, options.modelConfig).catch(() => undefined);
    }
  }

  private async clickhouseDistributedInsertOverwrite(options: {
    relation: RelationParts;
    localRelation: RelationParts;
    sql: string;
    cluster: string;
    modelConfig: ModelConfig;
    sqlHeader?: string;
    contract?: DbtModelContract;
  }): Promise<void> {
    const staged = await this.createClickhouseDistributedStage(options);
    try {
      const database = staged.localRelation.schema ?? this.context.defaultSchema() ?? "default";
      const partitions = await this.context.execute(
        `SELECT DISTINCT partition_id FROM cluster(${stringLiteral(options.cluster)}, system.parts) WHERE active AND database = ${stringLiteral(database)} AND table = ${stringLiteral(staged.localRelation.identifier)}`,
        { fetch: true },
      );
      const partitionIds = [
        ...new Set(
          partitions.rows
            .map((row) => row[0])
            .filter((value) => value !== null && value !== undefined)
            .map((value) => String(value)),
        ),
      ];
      const localClusterClause = await this.clickhouseOnClusterClause(options.localRelation, options.modelConfig);
      for (const partitionId of partitionIds) {
        await this.context.execute(
          `ALTER TABLE ${this.context.renderRelation(options.localRelation)}${localClusterClause} REPLACE PARTITION ID ${stringLiteral(partitionId)} FROM ${this.context.renderRelation(staged.localRelation)}${this.clickhouseQuerySettings(options.modelConfig)}`,
        );
      }
    } finally {
      await this.clickhouseDropDistributedTable(staged.relation).catch(() => undefined);
      await this.clickhouseDropDistributedTable(staged.localRelation, options.modelConfig).catch(() => undefined);
    }
  }

  private async clickhouseDistributedLegacyIncremental(options: {
    relation: RelationParts;
    localRelation: RelationParts;
    sql: string;
    cluster: string;
    modelConfig: ModelConfig;
    sqlHeader?: string;
    contract?: DbtModelContract;
    keys: string[];
    columns: DbtAdapterColumn[];
  }): Promise<void> {
    const staged = await this.createClickhouseDistributedStage(options);
    const intermediateLocal = this.clickhouseTemporaryRelation(options.localRelation, "distributed_intermediate");
    const intermediateProxy = this.clickhouseTemporaryRelation(options.relation, "distributed_intermediate");
    try {
      const clusterClause = await this.clickhouseOnClusterClause(intermediateLocal, options.modelConfig);
      await this.context.execute(
        `CREATE TABLE ${this.context.renderRelation(intermediateLocal)}${clusterClause} AS ${this.context.renderRelation(options.localRelation)}`,
      );
      await this.context.execute(await this.clickhouseDistributedTableDdl(intermediateProxy, intermediateLocal, options.cluster, options.modelConfig));
      const existingColumns = await this.context.getColumnsInRelation(options.localRelation);
      const existingColumnList = existingColumns.map((column) => this.context.quote(column.name)).join(", ");
      const newColumnList = options.columns.map((column) => this.context.quote(column.name)).join(", ");
      const keyList = options.keys.map((key) => this.context.quote(key)).join(", ");
      const keyTuple = `(${keyList})`;
      await this.context.execute(
        `INSERT INTO ${this.context.renderRelation(intermediateProxy)} (${existingColumnList})\nSELECT ${existingColumnList} FROM ${this.context.renderRelation(options.relation)} WHERE ${keyTuple} NOT IN (SELECT ${keyList} FROM ${this.context.renderRelation(staged.relation)})${this.clickhouseQuerySettings(options.modelConfig)}`,
      );
      await this.context.execute(
        `INSERT INTO ${this.context.renderRelation(intermediateProxy)} (${newColumnList})\nSELECT ${newColumnList} FROM ${this.context.renderRelation(staged.relation)}${this.clickhouseQuerySettings(options.modelConfig)}`,
      );
      await this.clickhouseDropDistributedTable(intermediateProxy).catch(() => undefined);
      await this.clickhouseDropDistributedTable(staged.relation).catch(() => undefined);
      await this.replaceClickhouseDistributedLocalTable({
        relation: options.relation,
        localRelation: options.localRelation,
        stagedLocalRelation: intermediateLocal,
        cluster: options.cluster,
        modelConfig: options.modelConfig,
      });
    } finally {
      await this.clickhouseDropDistributedTable(intermediateProxy).catch(() => undefined);
      await this.clickhouseDropDistributedTable(intermediateLocal, options.modelConfig).catch(() => undefined);
      await this.clickhouseDropDistributedTable(staged.relation).catch(() => undefined);
      await this.clickhouseDropDistributedTable(staged.localRelation, options.modelConfig).catch(() => undefined);
    }
  }

  async createClickhouseTableFromQuery(
    relation: RelationParts,
    sql: string,
    modelConfig?: ModelConfig,
    contract?: DbtModelContract,
    sqlHeader?: string,
  ): Promise<DbtAdapterColumn[]> {
    const columns = await this.createClickhouseEmptyTableFromQuery(relation, sql, modelConfig, contract, sqlHeader);
    const target = this.context.renderRelation(relation);
    const columnList = columns.map((column) => this.context.quote(column.name)).join(", ");
    const querySettings = this.clickhouseQuerySettings(modelConfig);
    await this.context.execute(withSqlHeader(sqlHeader, `INSERT INTO ${target} (${columnList})\n${sql}${querySettings}`));
    return columns;
  }

  private async createClickhouseEmptyTableFromQuery(
    relation: RelationParts,
    sql: string,
    modelConfig?: ModelConfig,
    contract?: DbtModelContract,
    sqlHeader?: string,
    clusterClause = "",
  ): Promise<DbtAdapterColumn[]> {
    const target = this.context.renderRelation(relation);
    const querySettings = this.clickhouseQuerySettings(modelConfig);
    if (contract) {
      const queryColumns = await this.context.getColumnsInQuery(sql, sqlHeader);
      const expectedColumns = contract.columns.map((column) => column.name);
      if (
        queryColumns.length !== expectedColumns.length ||
        expectedColumns.some((name, index) => queryColumns[index]?.name.toLowerCase() !== name.toLowerCase())
      ) {
        throw new DbtError(`Model query columns do not match the enforced contract for ${relation.identifier}`, { code: "MODEL_CONTRACT_MISMATCH" });
      }
      await this.context.execute(
        `CREATE TABLE ${target}${clusterClause} (${renderContractTableSchema(this.context, contract)})${this.clickhouseTableConfig(modelConfig)}`,
      );
    } else {
      await this.context.execute(
        withSqlHeader(sqlHeader, `CREATE TABLE ${target}${clusterClause}${this.clickhouseTableConfig(modelConfig)} EMPTY AS (\n${sql}\n)${querySettings}`),
      );
    }
    const indexProjectionClauses = await this.clickhouseIndexProjectionClauses(modelConfig);
    if (indexProjectionClauses.length > 0) {
      await this.context.execute(`ALTER TABLE ${target}${clusterClause}\n${indexProjectionClauses.join(",\n")}`);
    }
    const columns = await this.context.getColumnsInRelation(relation);
    if (columns.length === 0) throw new DbtError(`ClickHouse model ${relation.identifier} produced no table columns`, { code: "EMPTY_MODEL" });
    return columns;
  }

  private async createClickhouseMaterializedView(
    relation: RelationParts,
    sql: string,
    modelConfig: ModelConfig | undefined,
    fullRefresh: boolean | undefined,
    contract: DbtModelContract | undefined,
    onSchemaChange: string | undefined,
  ): Promise<void> {
    const config = modelConfig ?? {};
    const externalTarget = this.clickhouseMaterializedViewTarget(sql);
    const materializedViews = this.clickhouseMaterializedViewQueries(sql, externalTarget !== undefined);
    const refresh = this.clickhouseRefreshableConfig(config);
    const catchup = config.catchup === undefined ? true : config.catchup;
    if (typeof catchup !== "boolean") throw new DbtError("ClickHouse materialized_view catchup must be a boolean", { code: "INVALID_MODEL_CONFIG" });
    if (contract) await this.validateClickhouseMaterializedViewContract(materializedViews[0]!.sql, contract, relation);
    await this.validateClickhouseRefreshableDependencies(refresh);

    if (externalTarget) {
      await this.createClickhouseExternalMaterializedView(
        relation,
        externalTarget,
        materializedViews[0]!.sql,
        refresh,
        catchup,
        fullRefresh === true,
        config,
        contract,
      );
      return;
    }

    const existingTarget = await this.context.getRelationMetadata(relation);
    if (existingTarget && existingTarget.type !== "table") {
      throw new DbtError(`ClickHouse materialized_view target ${relation.identifier} must be a table`, { code: "INVALID_MATERIALIZATION_STATE" });
    }
    if (!existingTarget || fullRefresh === true) {
      await this.replaceClickhouseMaterializedViewTarget(relation, materializedViews, refresh, catchup, config, contract, existingTarget !== null);
      return;
    }

    const schemaMode = onSchemaChange ?? stringValue(config.onSchemaChange ?? config.on_schema_change) ?? "ignore";
    if (schemaMode !== "ignore") {
      const sourceColumns = await this.context.getColumnsInQuery(materializedViews[0]!.sql);
      const targetColumns = await this.context.getColumnsInRelation(relation);
      await this.reconcileIncrementalColumns(relation, sourceColumns, targetColumns, schemaMode, "", contract);
    }
    for (const view of materializedViews) {
      const viewRelation = { ...relation, identifier: `${relation.identifier}_${view.name}` };
      const definition = await this.clickhouseMaterializedViewDefinition(viewRelation);
      if (!definition) {
        const metadata = await this.context.getRelationMetadata(viewRelation);
        if (metadata)
          throw new DbtError(`ClickHouse materialized view relation ${viewRelation.identifier} already exists as ${metadata.type}`, {
            code: "INVALID_MATERIALIZATION_STATE",
          });
        await this.createClickhouseMaterializedViewRelation(viewRelation, relation, view.sql, refresh, false, config);
      } else {
        await this.updateClickhouseMaterializedView(viewRelation, relation, view.sql, definition, refresh, config);
      }
    }
  }

  clickhouseMaterializedViewTarget(sql: string): RelationParts | undefined {
    const match = /^[ \t]*--[ \t]*materialization_target_table:[ \t]*(.+?)[ \t]*$/gim.exec(sql);
    if (!match) return undefined;
    const parts = this.clickhouseQualifiedIdentifierParts((match[1] ?? "").replace(/;\s*$/, ""));
    if (parts.length === 2) return { schema: parts[0]!, identifier: parts[1]! };
    if (parts.length === 3) return { database: parts[0]!, schema: parts[1]!, identifier: parts[2]! };
    throw new DbtError(`ClickHouse materialization_target_table must use schema.table or database.schema.table, got ${JSON.stringify(match[1])}`, {
      code: "INVALID_MODEL_CONFIG",
    });
  }

  private clickhouseQualifiedIdentifierParts(value: string): string[] {
    const parts: string[] = [];
    let index = 0;
    while (index < value.length) {
      while (/\s/.test(value[index] ?? "")) index += 1;
      if (index >= value.length) break;
      const quote = value[index] === "`" || value[index] === '"' ? value[index] : undefined;
      let part = "";
      if (quote) {
        index += 1;
        let closed = false;
        while (index < value.length) {
          const character = value[index]!;
          if (character === quote) {
            if (value[index + 1] === quote) {
              part += quote;
              index += 2;
              continue;
            }
            index += 1;
            closed = true;
            break;
          }
          part += character;
          index += 1;
        }
        if (!closed) throw new DbtError(`Invalid ClickHouse relation ${JSON.stringify(value)}`, { code: "INVALID_MODEL_CONFIG" });
      } else {
        const start = index;
        while (index < value.length && value[index] !== ".") index += 1;
        part = value.slice(start, index).trim();
      }
      if (!part) throw new DbtError(`Invalid ClickHouse relation ${JSON.stringify(value)}`, { code: "INVALID_MODEL_CONFIG" });
      parts.push(part);
      while (/\s/.test(value[index] ?? "")) index += 1;
      if (index < value.length) {
        if (value[index] !== ".") throw new DbtError(`Invalid ClickHouse relation ${JSON.stringify(value)}`, { code: "INVALID_MODEL_CONFIG" });
        index += 1;
      }
    }
    return parts;
  }

  clickhouseMaterializedViewQueries(sql: string, externalTarget: boolean): Array<{ name: string; sql: string }> {
    const source = cleanSql(externalTarget ? sql.replace(/^[ \t]*--[ \t]*materialization_target_table:[^\r\n]*\r?\n?/gim, "") : sql);
    if (externalTarget) {
      if (!source) throw new DbtError("ClickHouse materialized_view compiled to an empty query", { code: "EMPTY_MODEL" });
      return [{ name: "mv", sql: source }];
    }
    const markers = [...source.matchAll(/--\s*([^:\s]+):begin\b([\s\S]*?)--\s*([^:\s]+):end\b/g)];
    const beginCount = [...source.matchAll(/--\s*[^:\s]+:begin\b/g)].length;
    const endCount = [...source.matchAll(/--\s*[^:\s]+:end\b/g)].length;
    if (beginCount !== endCount || markers.length !== beginCount) {
      throw new DbtError("ClickHouse materialized_view markers must have matching --name:begin and --name:end comments", { code: "INVALID_MODEL_SQL" });
    }
    if (markers.length === 0) return [{ name: "mv", sql: source }];

    const firstMarkerIndex = markers[0]!.index ?? 0;
    const prefix = source.slice(0, firstMarkerIndex).trim();
    const cteMatch = /^(?:--[^\r\n]*\r?\n\s*)*(with\b[\s\S]*)$/i.exec(prefix);
    const leadingCtes = cteMatch?.[1]?.trim() ?? "";
    const ephemeralCtes = leadingCtes.includes("__dbt__cte__") ? leadingCtes : "";
    const modelCtes = leadingCtes && !ephemeralCtes ? leadingCtes : "";
    const seen = new Set<string>();
    return markers.map((marker) => {
      const name = marker[1] ?? "";
      if (name !== marker[3])
        throw new DbtError(`ClickHouse materialized_view marker ${JSON.stringify(name)} has a mismatched end marker`, { code: "INVALID_MODEL_SQL" });
      if (seen.has(name)) throw new DbtError(`ClickHouse materialized_view marker ${JSON.stringify(name)} is duplicated`, { code: "INVALID_MODEL_SQL" });
      seen.add(name);
      let viewSql = cleanSql(marker[2] ?? "");
      const sharedCtes = ephemeralCtes || modelCtes;
      if (sharedCtes && !viewSql.includes(sharedCtes)) {
        if (/^with\b/i.test(viewSql)) {
          const reason = ephemeralCtes ? "injected ephemeral models" : "model-level CTEs";
          const code = ephemeralCtes ? "UNSUPPORTED_EPHEMERAL_MATERIALIZATION" : "INVALID_MODEL_SQL";
          throw new DbtError(`ClickHouse materialized_view ${name} cannot combine ${reason} with its own WITH clause`, { code });
        }
        viewSql = `${sharedCtes}\n${viewSql}`;
      }
      if (!viewSql) throw new DbtError(`ClickHouse materialized_view marker ${JSON.stringify(name)} has an empty query`, { code: "EMPTY_MODEL" });
      return { name, sql: viewSql };
    });
  }

  private clickhouseRefreshableConfig(config: ModelConfig): {
    enabled: boolean;
    clause: string;
    append: boolean;
    dependencies: string[];
    validateDependencies: boolean;
  } {
    const value = config.refreshable;
    if (value === undefined || value === null || value === false)
      return { enabled: false, clause: "", append: false, dependencies: [], validateDependencies: false };
    if (typeof value !== "object" || Array.isArray(value)) {
      throw new DbtError("ClickHouse refreshable must be a mapping with an interval", { code: "INVALID_MODEL_CONFIG" });
    }
    const refreshable = value as Record<string, unknown>;
    const interval = typeof refreshable.interval === "string" ? refreshable.interval.trim() : "";
    if (!interval) throw new DbtError("ClickHouse refreshable.interval must be a non-empty refresh schedule", { code: "INVALID_MODEL_CONFIG" });
    const randomize =
      refreshable.randomize === undefined || refreshable.randomize === null
        ? ""
        : typeof refreshable.randomize === "string"
          ? refreshable.randomize.trim()
          : "";
    if (refreshable.randomize !== undefined && refreshable.randomize !== null && !randomize) {
      throw new DbtError("ClickHouse refreshable.randomize must be a SQL interval expression", { code: "INVALID_MODEL_CONFIG" });
    }
    const dependencyValue = refreshable.depends_on;
    const dependencies =
      typeof dependencyValue === "string"
        ? [dependencyValue.trim()]
        : Array.isArray(dependencyValue) && dependencyValue.every((entry) => typeof entry === "string")
          ? dependencyValue.map((entry: string) => entry.trim())
          : dependencyValue === undefined || dependencyValue === null
            ? []
            : [];
    if (
      dependencyValue !== undefined &&
      dependencyValue !== null &&
      !(typeof dependencyValue === "string" || (Array.isArray(dependencyValue) && dependencyValue.every((entry) => typeof entry === "string")))
    ) {
      throw new DbtError("ClickHouse refreshable.depends_on must be a relation or list of relations", { code: "INVALID_MODEL_CONFIG" });
    }
    if (dependencies.some((dependency) => dependency.length === 0))
      throw new DbtError("ClickHouse refreshable.depends_on entries must be non-empty", { code: "INVALID_MODEL_CONFIG" });
    for (const [key, entry] of [
      ["append", refreshable.append],
      ["depends_on_validation", refreshable.depends_on_validation],
    ] as const) {
      if (entry !== undefined && typeof entry !== "boolean")
        throw new DbtError(`ClickHouse refreshable.${key} must be a boolean`, { code: "INVALID_MODEL_CONFIG" });
    }
    const append = refreshable.append === true;
    const validateDependencies = refreshable.depends_on_validation === true;
    const clauses = [`REFRESH ${interval}`];
    if (randomize) clauses.push(`RANDOMIZE FOR ${randomize}`);
    if (dependencies.length > 0) clauses.push(`DEPENDS ON ${dependencies.join(", ")}`);
    if (append) clauses.push("APPEND");
    return { enabled: true, clause: clauses.join(" "), append, dependencies, validateDependencies };
  }

  private async validateClickhouseMaterializedViewContract(sql: string, contract: DbtModelContract, relation: RelationParts): Promise<void> {
    const queryColumns = await this.context.getColumnsInQuery(sql);
    const expectedColumns = contract.columns.map((column) => column.name);
    if (
      queryColumns.length !== expectedColumns.length ||
      expectedColumns.some((name, index) => queryColumns[index]?.name.toLowerCase() !== name.toLowerCase())
    ) {
      throw new DbtError(`Model query columns do not match the enforced contract for ${relation.identifier}`, { code: "MODEL_CONTRACT_MISMATCH" });
    }
  }

  private async validateClickhouseRefreshableDependencies(refresh: { enabled: boolean; dependencies: string[]; validateDependencies: boolean }): Promise<void> {
    if (!refresh.enabled || !refresh.validateDependencies) return;
    for (const dependency of refresh.dependencies) {
      const parts = this.clickhouseQualifiedIdentifierParts(dependency);
      if (parts.length !== 2 && parts.length !== 3) {
        throw new DbtError(`ClickHouse refreshable dependency ${JSON.stringify(dependency)} must use schema.view or database.schema.view`, {
          code: "INVALID_MODEL_CONFIG",
        });
      }
      const relation: RelationParts =
        parts.length === 2 ? { schema: parts[0]!, identifier: parts[1]! } : { database: parts[0]!, schema: parts[1]!, identifier: parts[2]! };
      const definition = await this.clickhouseMaterializedViewDefinition(relation);
      const header = definition?.slice(0, definition.search(/\bTO\b/i)) ?? "";
      if (!definition || !/\bREFRESH\b/i.test(header)) {
        throw new DbtError(`ClickHouse refreshable dependency ${JSON.stringify(dependency)} is not an existing refreshable materialized view`, {
          code: "INVALID_MODEL_CONFIG",
        });
      }
    }
  }

  private async replaceClickhouseMaterializedViewTarget(
    relation: RelationParts,
    views: Array<{ name: string; sql: string }>,
    refresh: { enabled: boolean; clause: string; append: boolean },
    catchup: boolean,
    config: ModelConfig,
    contract: DbtModelContract | undefined,
    replaceExisting: boolean,
  ): Promise<void> {
    const firstView = views[0];
    if (!firstView) throw new DbtError(`ClickHouse materialized_view ${relation.identifier} has no queries`, { code: "EMPTY_MODEL" });
    if (!replaceExisting) {
      try {
        if (catchup) await this.createClickhouseTableFromQuery(relation, firstView.sql, config, contract);
        else await this.createClickhouseEmptyTableFromQuery(relation, firstView.sql, config, contract);
        for (const view of views) {
          const viewRelation = { ...relation, identifier: `${relation.identifier}_${view.name}` };
          await this.createClickhouseMaterializedViewRelation(viewRelation, relation, view.sql, refresh, catchup, config);
        }
      } catch (error) {
        for (const view of views)
          await this.dropClickhouseMaterializedView({ ...relation, identifier: `${relation.identifier}_${view.name}` }).catch(() => undefined);
        await this.context.dropRelation(relation).catch(() => undefined);
        throw error;
      }
      return;
    }

    const staged = this.clickhouseTemporaryRelation(relation, "mv_target");
    const backup = this.clickhouseTemporaryRelation(relation, "mv_backup");
    const oldDefinitions = new Map<string, string>();
    for (const view of views) {
      const viewRelation = { ...relation, identifier: `${relation.identifier}_${view.name}` };
      const definition = await this.clickhouseMaterializedViewDefinition(viewRelation);
      if (definition) oldDefinitions.set(viewRelation.identifier, definition);
    }
    let targetBackedUp = false;
    let stagedPromoted = false;
    const droppedViews: RelationParts[] = [];
    try {
      if (catchup) await this.createClickhouseTableFromQuery(staged, firstView.sql, config, contract);
      else await this.createClickhouseEmptyTableFromQuery(staged, firstView.sql, config, contract);
      for (const view of views) {
        const viewRelation = { ...relation, identifier: `${relation.identifier}_${view.name}` };
        await this.dropClickhouseMaterializedView(viewRelation);
        droppedViews.push(viewRelation);
      }
      await this.context.renameRelation(relation, backup);
      targetBackedUp = true;
      await this.context.renameRelation(staged, relation);
      stagedPromoted = true;
      for (const view of views) {
        await this.createClickhouseMaterializedViewRelation(
          { ...relation, identifier: `${relation.identifier}_${view.name}` },
          relation,
          view.sql,
          refresh,
          catchup,
          config,
        );
      }
      await this.context.dropRelation(backup);
    } catch (error) {
      for (const view of droppedViews) await this.dropClickhouseMaterializedView(view).catch(() => undefined);
      if (stagedPromoted) await this.context.dropRelation(relation).catch(() => undefined);
      if (targetBackedUp) await this.context.renameRelation(backup, relation).catch(() => undefined);
      for (const view of droppedViews) {
        const definition = oldDefinitions.get(view.identifier);
        if (definition) await this.context.execute(definition).catch(() => undefined);
      }
      throw error;
    } finally {
      await this.context.dropRelation(staged).catch(() => undefined);
    }
  }

  private async createClickhouseExternalMaterializedView(
    relation: RelationParts,
    target: RelationParts,
    sql: string,
    refresh: { enabled: boolean; clause: string; append: boolean },
    catchup: boolean,
    fullRefresh: boolean,
    config: ModelConfig,
    contract: DbtModelContract | undefined,
  ): Promise<void> {
    const targetMetadata = await this.context.getRelationMetadata(target);
    if (targetMetadata?.type !== "table") {
      throw new DbtError(`ClickHouse materialized_view target ${this.context.renderRelation(target)} must exist as a table before this model runs`, {
        code: "INVALID_MATERIALIZATION_STATE",
      });
    }
    const existingMetadata = await this.context.getRelationMetadata(relation);
    if (existingMetadata && existingMetadata.type !== "materialized_view") {
      throw new DbtError(`ClickHouse external materialized view ${relation.identifier} already exists as ${existingMetadata.type}`, {
        code: "INVALID_MATERIALIZATION_STATE",
      });
    }
    const definition = existingMetadata ? await this.clickhouseMaterializedViewDefinition(relation) : undefined;
    if (existingMetadata && !definition && !fullRefresh) {
      throw new DbtError(`Could not read the existing ClickHouse materialized view definition for ${relation.identifier}`, {
        code: "INVALID_MATERIALIZATION_STATE",
      });
    }
    if (definition && !fullRefresh) {
      const existingTarget = this.clickhouseMaterializedViewTargetFromDefinition(definition);
      if (!existingTarget || !this.clickhouseSameRelation(existingTarget, target)) {
        throw new DbtError(
          `ClickHouse materialized view ${relation.identifier} already writes to a different target table; run with --full-refresh to change its target`,
          { code: "INVALID_MATERIALIZATION_STATE" },
        );
      }
      await this.updateClickhouseMaterializedView(relation, target, sql, definition, refresh, config);
      return;
    }

    if (existingMetadata) await this.dropClickhouseMaterializedView(relation);
    let created = false;
    try {
      if (catchup && refresh.enabled) await this.insertClickhouseMaterializedViewCatchup(target, sql, config, contract);
      await this.createClickhouseMaterializedViewRelation(relation, target, sql, refresh, catchup, config);
      created = true;
      if (catchup && !refresh.enabled) await this.insertClickhouseMaterializedViewCatchup(target, sql, config, contract);
    } catch (error) {
      if (created) await this.dropClickhouseMaterializedView(relation).catch(() => undefined);
      if (definition) await this.context.execute(definition).catch(() => undefined);
      throw error;
    }
  }

  private async insertClickhouseMaterializedViewCatchup(target: RelationParts, sql: string, config: ModelConfig, contract?: DbtModelContract): Promise<void> {
    const columns = await this.context.getColumnsInQuery(sql);
    if (columns.length === 0) throw new DbtError("ClickHouse materialized_view catchup query produced no columns", { code: "EMPTY_MODEL" });
    if (contract) {
      const expectedColumns = contract.columns.map((column) => column.name);
      if (columns.length !== expectedColumns.length || expectedColumns.some((name, index) => columns[index]?.name.toLowerCase() !== name.toLowerCase())) {
        throw new DbtError(`Model query columns do not match the enforced contract for ${target.identifier}`, { code: "MODEL_CONTRACT_MISMATCH" });
      }
    }
    const targetColumns = await this.context.getColumnsInRelation(target);
    const targetNames = new Set(targetColumns.map((column) => column.name.toLowerCase()));
    const missing = columns.filter((column) => !targetNames.has(column.name.toLowerCase()));
    if (missing.length > 0)
      throw new DbtError(`ClickHouse materialized_view target ${target.identifier} is missing columns ${missing.map((column) => column.name).join(", ")}`, {
        code: "INVALID_MATERIALIZATION_STATE",
      });
    const selected = columns.map((column) => this.context.quote(column.name)).join(", ");
    await this.context.execute(`INSERT INTO ${this.context.renderRelation(target)} (${selected})\n${sql}${this.clickhouseQuerySettings(config)}`);
  }

  private async createClickhouseMaterializedViewRelation(
    relation: RelationParts,
    target: RelationParts,
    sql: string,
    refresh: { enabled: boolean; clause: string; append: boolean },
    createWithEmpty: boolean,
    config: ModelConfig,
  ): Promise<void> {
    const refreshClause = refresh.clause ? ` ${refresh.clause}` : "";
    const empty = createWithEmpty && refresh.enabled ? " EMPTY" : "";
    await this.context.execute(
      `CREATE MATERIALIZED VIEW IF NOT EXISTS ${this.context.renderRelation(relation)}${refreshClause} TO ${this.context.renderRelation(target)}${empty} AS\n${sql}${this.clickhouseQuerySettings(config)}`,
    );
  }

  private async updateClickhouseMaterializedView(
    relation: RelationParts,
    target: RelationParts,
    sql: string,
    definition: string,
    refresh: { enabled: boolean; clause: string; append: boolean },
    config: ModelConfig,
  ): Promise<void> {
    const header = definition.slice(0, definition.search(/\bTO\b/i));
    const wasRefreshable = /\bREFRESH\b/i.test(header);
    if (wasRefreshable !== refresh.enabled) {
      throw new DbtError(`ClickHouse materialized view ${relation.identifier} cannot change between refreshable and regular modes without --full-refresh`, {
        code: "INVALID_MATERIALIZATION_STATE",
      });
    }
    if (refresh.enabled && /\bAPPEND\b/i.test(header) !== refresh.append) {
      throw new DbtError(`ClickHouse materialized view ${relation.identifier} cannot change its APPEND mode without --full-refresh`, {
        code: "INVALID_MATERIALIZATION_STATE",
      });
    }
    const existingTarget = this.clickhouseMaterializedViewTargetFromDefinition(definition);
    if (!existingTarget || !this.clickhouseSameRelation(existingTarget, target)) {
      throw new DbtError(
        `ClickHouse materialized view ${relation.identifier} already writes to a different target table; run with --full-refresh to change its target`,
        { code: "INVALID_MATERIALIZATION_STATE" },
      );
    }
    if (refresh.enabled) await this.context.execute(`ALTER TABLE ${this.context.renderRelation(relation)} MODIFY ${refresh.clause}`);
    await this.context.execute(`ALTER TABLE ${this.context.renderRelation(relation)} MODIFY QUERY\n${sql}${this.clickhouseQuerySettings(config)}`);
  }

  private async clickhouseMaterializedViewDefinition(relation: RelationParts): Promise<string | undefined> {
    const database = relation.schema ?? relation.database ?? this.context.defaultSchema() ?? this.context.defaultDatabase() ?? "default";
    const result = await this.context.execute(
      `SELECT create_table_query FROM system.tables WHERE database = ${stringLiteral(database)} AND name = ${stringLiteral(relation.identifier)} AND engine = 'MaterializedView' LIMIT 1`,
      { fetch: true },
    );
    const definition = result.rows[0]?.[0];
    return typeof definition === "string" && definition.length > 0 ? definition : undefined;
  }

  private clickhouseMaterializedViewTargetFromDefinition(definition: string): RelationParts | undefined {
    const relationPattern = '(?:`(?:``|[^`])+`|"(?:""|[^"])+"|[A-Za-z0-9_$-]+)';
    const match = new RegExp(`\\bTO\\s+(${relationPattern}(?:\\s*\\.\\s*${relationPattern}){0,2})(?=\\s+(?:EMPTY\\b|AS\\b))`, "i").exec(definition);
    if (!match) return undefined;
    const parts = this.clickhouseQualifiedIdentifierParts(match[1] ?? "");
    if (parts.length === 2) return { schema: parts[0]!, identifier: parts[1]! };
    if (parts.length === 3) return { database: parts[0]!, schema: parts[1]!, identifier: parts[2]! };
    return undefined;
  }

  private clickhouseSameRelation(left: RelationParts, right: RelationParts): boolean {
    const leftSchema = left.schema ?? left.database ?? this.context.defaultSchema() ?? this.context.defaultDatabase() ?? "default";
    const rightSchema = right.schema ?? right.database ?? this.context.defaultSchema() ?? this.context.defaultDatabase() ?? "default";
    return leftSchema === rightSchema && left.identifier === right.identifier;
  }

  private async createClickhouseManagedMaterializedViewTargetTable(options: {
    relation: RelationParts;
    sql: string;
    modelConfig: ModelConfig;
    sqlHeader?: string;
    contract?: DbtModelContract;
    fullRefresh: boolean;
    managedViews: Array<{ schema: string; name: string }>;
  }): Promise<boolean> {
    const managedViews = await this.clickhouseManagedMaterializedViewsForTarget(options.relation, options.managedViews);
    if (managedViews.length === 0) return false;

    const config = options.modelConfig;
    if (options.fullRefresh) {
      const repopulate = config.repopulate_from_mvs_on_full_refresh ?? config.repopulateFromMvsOnFullRefresh;
      if (repopulate !== undefined && typeof repopulate !== "boolean") {
        throw new DbtError("ClickHouse repopulate_from_mvs_on_full_refresh must be a boolean", { code: "INVALID_MODEL_CONFIG" });
      }
      if (repopulate === true) {
        await this.repopulateClickhouseManagedMaterializedViewTarget({
          relation: options.relation,
          sql: options.sql,
          modelConfig: options.modelConfig,
          ...(options.sqlHeader ? { sqlHeader: options.sqlHeader } : {}),
          ...(options.contract ? { contract: options.contract } : {}),
          managedViews,
        });
        return true;
      }
      return false;
    }

    const configuredSchemaChange = config.mv_on_schema_change ?? config.mvOnSchemaChange;
    if (configuredSchemaChange !== undefined && typeof configuredSchemaChange !== "string") {
      throw new DbtError("ClickHouse mv_on_schema_change must be a string", { code: "INVALID_MODEL_CONFIG" });
    }
    const schemaChange = (configuredSchemaChange ?? "fail").trim().toLowerCase();
    if (!["ignore", "fail", "append_new_columns", "sync_all_columns"].includes(schemaChange)) {
      throw new DbtError(`ClickHouse mv_on_schema_change ${JSON.stringify(schemaChange)} is not supported`, { code: "UNSUPPORTED_SCHEMA_CHANGE_MODE" });
    }
    if (schemaChange !== "ignore") {
      const sourceColumns = await this.context.getColumnsInQuery(options.sql, options.sqlHeader);
      const targetColumns = await this.context.getColumnsInRelation(options.relation);
      const clusterClause = await this.clickhouseOnClusterClause(options.relation, config);
      await this.reconcileIncrementalColumns(
        options.relation,
        sourceColumns,
        targetColumns,
        schemaChange,
        clusterClause,
        options.contract,
        "ClickHouse table model",
      );
    }
    return true;
  }

  private async clickhouseManagedMaterializedViewsForTarget(
    relation: RelationParts,
    managedViews: Array<{ schema: string; name: string }>,
  ): Promise<Array<{ name: string; sql?: string }>> {
    const database = relation.schema ?? relation.database ?? this.context.defaultSchema() ?? this.context.defaultDatabase() ?? "default";
    const managedNames = new Set(managedViews.filter((view) => view.schema === database).map((view) => view.name));
    if (managedNames.size === 0) return [];
    const result = await this.context.execute(
      `SELECT name, as_select, create_table_query FROM system.tables WHERE database = ${stringLiteral(database)} AND engine = 'MaterializedView'`,
      { fetch: true },
    );
    return result.rows.flatMap((row) => {
      const name = stringValue(row[0]);
      const definition = stringValue(row[2]);
      if (!name || !managedNames.has(name) || !definition) return [];
      const target = this.clickhouseMaterializedViewTargetFromDefinition(definition);
      if (!target || !this.clickhouseSameRelation(target, relation)) return [];
      const sql = stringValue(row[1])?.trim() || this.clickhouseMaterializedViewSelectFromDefinition(definition);
      return [{ name, ...(sql ? { sql } : {}) }];
    });
  }

  private clickhouseMaterializedViewSelectFromDefinition(definition: string): string | undefined {
    const match = /\bAS\s+((?:SELECT|WITH)\b[\s\S]*)$/i.exec(definition);
    const sql = match?.[1] ? cleanSql(match[1]) : "";
    return sql || undefined;
  }

  private async repopulateClickhouseManagedMaterializedViewTarget(options: {
    relation: RelationParts;
    sql: string;
    modelConfig: ModelConfig;
    sqlHeader?: string;
    contract?: DbtModelContract;
    managedViews: Array<{ name: string; sql?: string }>;
  }): Promise<void> {
    const staged = this.clickhouseTemporaryRelation(options.relation, "mv_repopulate");
    const backup = this.clickhouseTemporaryRelation(options.relation, "mv_backup");
    const supportsExchange = await this.clickhouseSupportsAtomicTableExchange(options.relation);
    let targetMovedToBackup = false;
    try {
      await this.createClickhouseTableFromQuery(staged, options.sql, options.modelConfig, options.contract, options.sqlHeader);
      const stagedColumns = await this.context.getColumnsInRelation(staged);
      const stagedColumnNames = new Set(stagedColumns.map((column) => column.name.toLowerCase()));
      for (const view of options.managedViews) {
        if (!view.sql) {
          throw new DbtError(`Could not read the SELECT query for ClickHouse materialized view ${view.name}`, { code: "INVALID_MATERIALIZATION_STATE" });
        }
        const viewColumns = await this.context.getColumnsInQuery(view.sql);
        if (viewColumns.length === 0) {
          throw new DbtError(`ClickHouse materialized view ${view.name} produced no columns`, { code: "EMPTY_MODEL" });
        }
        const missingColumns = viewColumns.filter((column) => !stagedColumnNames.has(column.name.toLowerCase()));
        if (missingColumns.length > 0) {
          throw new DbtError(
            `ClickHouse materialized view ${view.name} returns columns missing from ${options.relation.identifier}: ${missingColumns.map((column) => column.name).join(", ")}`,
            { code: "INVALID_MATERIALIZATION_STATE" },
          );
        }
        const columnList = viewColumns.map((column) => this.context.quote(column.name)).join(", ");
        await this.context.execute(
          `INSERT INTO ${this.context.renderRelation(staged)} (${columnList})\n${view.sql}${this.clickhouseQuerySettings(options.modelConfig)}`,
        );
      }

      if (supportsExchange) {
        await this.context.execute(`EXCHANGE TABLES ${this.context.renderRelation(options.relation)} AND ${this.context.renderRelation(staged)}`);
      } else {
        await this.context.renameRelation(options.relation, backup);
        targetMovedToBackup = true;
        await this.context.renameRelation(staged, options.relation);
        targetMovedToBackup = false;
        await this.dropClickhouseTable(backup).catch(() => undefined);
      }
    } catch (error) {
      if (targetMovedToBackup) {
        try {
          await this.context.renameRelation(backup, options.relation);
          targetMovedToBackup = false;
        } catch {
          // Keep the backup available for recovery.
        }
      }
      throw error;
    } finally {
      await this.dropClickhouseTable(staged).catch(() => undefined);
      if (!targetMovedToBackup) await this.dropClickhouseTable(backup).catch(() => undefined);
    }
  }

  private async clickhouseSupportsAtomicTableExchange(relation: RelationParts): Promise<boolean> {
    const database = relation.schema ?? relation.database ?? this.context.defaultSchema() ?? this.context.defaultDatabase() ?? "default";
    let engine = this.context.clickhouseDatabaseEngineCache.get(database);
    if (!this.context.clickhouseDatabaseEngineCache.has(database)) {
      try {
        const result = await this.context.execute(`SELECT engine FROM system.databases WHERE name = ${stringLiteral(database)} LIMIT 1`, { fetch: true });
        engine = stringValue(result.rows[0]?.[0])?.trim() ?? null;
        this.context.clickhouseDatabaseEngineCache.set(database, engine);
      } catch {
        engine = null;
      }
    }
    engine ??= stringValue(this.context.profile?.target.database_engine ?? this.context.profile?.target.databaseEngine)?.trim() ?? null;
    return engine !== null && ["atomic", "replicated", "shared"].includes(engine.toLowerCase());
  }

  private async dropClickhouseMaterializedView(relation: RelationParts): Promise<void> {
    try {
      await this.context.execute(`DROP VIEW IF EXISTS ${this.context.renderRelation(relation)}`);
    } catch {
      await this.context.execute(`DROP TABLE IF EXISTS ${this.context.renderRelation(relation)}`);
    }
  }

  clickhouseTemporaryRelation(relation: RelationParts, purpose: string): RelationParts {
    const identifier = `${relation.identifier.slice(0, 128)}__dbt_${purpose}_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    return { ...relation, identifier };
  }

  async dropClickhouseTable(relation: RelationParts): Promise<void> {
    await this.context.execute(`DROP TABLE IF EXISTS ${this.context.renderRelation(relation)}`);
  }

  private async clickhouseDeleteInsert(
    relation: RelationParts,
    sql: string,
    columns: DbtAdapterColumn[],
    keys: string[],
    predicates: string[],
    modelConfig?: ModelConfig,
    sqlHeader?: string,
  ): Promise<void> {
    const staged = this.clickhouseTemporaryRelation(relation, "new_data");
    const target = this.context.renderRelation(relation);
    const source = this.context.renderRelation(staged);
    const keyTuple = `(${keys.map((key) => this.context.quote(key)).join(", ")})`;
    const keyPredicate = `${keyTuple} IN (SELECT ${keys.map((key) => this.context.quote(key)).join(", ")} FROM ${source})`;
    const filters = predicates.map((predicate) => `AND (${predicate})`).join(" ");
    const destinationColumns = columns.map((column) => this.context.quote(column.name)).join(", ");
    const querySettings = this.clickhouseQuerySettings(modelConfig);
    try {
      await this.createClickhouseTableFromQuery(staged, sql, modelConfig, undefined, sqlHeader);
      await this.context.execute(`DELETE FROM ${target} WHERE ${keyPredicate} ${filters}${querySettings}`.trim());
      await this.context.execute(`INSERT INTO ${target} (${destinationColumns})\nSELECT ${destinationColumns} FROM ${source}${querySettings}`);
    } finally {
      await this.dropClickhouseTable(staged).catch(() => undefined);
    }
  }

  private async clickhouseInsertOverwrite(relation: RelationParts, sql: string, modelConfig?: ModelConfig, sqlHeader?: string): Promise<void> {
    const staged = this.clickhouseTemporaryRelation(relation, "new_data");
    const source = this.context.renderRelation(staged);
    const querySettings = this.clickhouseQuerySettings(modelConfig);
    try {
      await this.createClickhouseTableFromQuery(staged, sql, modelConfig, undefined, sqlHeader);
      const partitionResult = await this.context.execute(`SELECT _partition_id FROM ${source} GROUP BY _partition_id`, { fetch: true });
      const partitionIds = [
        ...new Set(
          partitionResult.rows
            .map((row) => row[0])
            .filter((value) => value !== null && value !== undefined)
            .map((value) => String(value)),
        ),
      ];
      if (partitionIds.length > 0) {
        const replacements = partitionIds.map((partitionId) => `REPLACE PARTITION ID ${stringLiteral(partitionId)} FROM ${source}`).join(", ");
        await this.context.execute(`ALTER TABLE ${this.context.renderRelation(relation)} ${replacements}${querySettings}`);
      }
    } finally {
      await this.dropClickhouseTable(staged).catch(() => undefined);
    }
  }

  private async clickhouseLegacyIncremental(
    relation: RelationParts,
    sql: string,
    columns: DbtAdapterColumn[],
    keys: string[],
    modelConfig?: ModelConfig,
    sqlHeader?: string,
  ): Promise<void> {
    const staged = this.clickhouseTemporaryRelation(relation, "new_data");
    const intermediate = this.clickhouseTemporaryRelation(relation, "intermediate");
    const backup = this.clickhouseTemporaryRelation(relation, "backup");
    const target = this.context.renderRelation(relation);
    const source = this.context.renderRelation(staged);
    const intermediateName = this.context.renderRelation(intermediate);
    const keyTuple = `(${keys.map((key) => this.context.quote(key)).join(", ")})`;
    const querySettings = this.clickhouseQuerySettings(modelConfig);
    let targetMovedToBackup = false;
    let preserveBackup = false;
    try {
      await this.createClickhouseTableFromQuery(staged, sql, modelConfig, undefined, sqlHeader);
      await this.context.execute(`CREATE TABLE ${intermediateName} AS ${target}`);
      const targetColumns = await this.context.getColumnsInRelation(relation);
      const existingColumnList = targetColumns.map((column) => this.context.quote(column.name)).join(", ");
      const newColumnList = columns.map((column) => this.context.quote(column.name)).join(", ");
      if (targetColumns.length === 0 || columns.length === 0)
        throw new DbtError(`ClickHouse incremental model ${relation.identifier} has no columns to copy`, { code: "INCREMENTAL_SCHEMA_CHANGED" });
      await this.context.execute(
        `INSERT INTO ${intermediateName} (${existingColumnList})\nSELECT ${existingColumnList} FROM ${target} WHERE ${keyTuple} NOT IN (SELECT ${keys.map((key) => this.context.quote(key)).join(", ")} FROM ${source})${querySettings}`,
      );
      await this.context.execute(`INSERT INTO ${intermediateName} (${newColumnList})\nSELECT ${newColumnList} FROM ${source}${querySettings}`);

      const database = relation.schema ?? this.context.defaultSchema() ?? relation.database ?? this.context.defaultDatabase() ?? "default";
      let atomicDatabase = false;
      try {
        const metadata = await this.context.execute(`SELECT engine FROM system.databases WHERE name = ${stringLiteral(database)} LIMIT 1`, { fetch: true });
        atomicDatabase = String(metadata.rows[0]?.[0] ?? "").toLowerCase() === "atomic";
      } catch {
        atomicDatabase = false;
      }
      if (atomicDatabase) {
        await this.context.execute(`EXCHANGE TABLES ${target} AND ${intermediateName}`);
      } else {
        await this.context.renameRelation(relation, backup);
        targetMovedToBackup = true;
        try {
          await this.context.renameRelation(intermediate, relation);
          targetMovedToBackup = false;
        } catch (error) {
          try {
            await this.context.renameRelation(backup, relation);
            targetMovedToBackup = false;
          } catch {
            preserveBackup = true;
          }
          throw error;
        }
      }
    } finally {
      await this.dropClickhouseTable(staged).catch(() => undefined);
      await this.dropClickhouseTable(intermediate).catch(() => undefined);
      if (!preserveBackup && !targetMovedToBackup) await this.dropClickhouseTable(backup).catch(() => undefined);
    }
  }

  private async insertBigQueryIngestionRows(
    relation: RelationParts,
    sql: string,
    columns: DbtAdapterColumn[],
    partitionField: string,
    sqlHeader?: string,
  ): Promise<void> {
    const destinationColumns = ["_PARTITIONTIME", ...columns.map((column) => column.name)];
    const selectedColumns = [
      `dbt_source.${this.context.quote(partitionField)} AS _PARTITIONTIME`,
      ...columns.map((column) => `dbt_source.${this.context.quote(column.name)}`),
    ];
    const source = `SELECT ${selectedColumns.join(", ")} FROM (${sql}) AS dbt_source`;
    await this.context.execute(
      withSqlHeader(
        sqlHeader,
        `INSERT INTO ${this.context.renderRelation(relation)} (${destinationColumns.map((column) => this.context.quote(column)).join(", ")})\n${source}`,
      ),
    );
  }

  private async reconcileIncrementalColumns(
    relation: RelationParts,
    sourceColumns: DbtAdapterColumn[],
    targetColumns: DbtAdapterColumn[],
    schemaChange: string,
    clusterClause = "",
    contract?: DbtModelContract,
    resourceLabel = "Incremental model",
  ): Promise<DbtAdapterColumn[]> {
    if (!["ignore", "fail", "append_new_columns", "sync_all_columns"].includes(schemaChange)) {
      throw new DbtError(`${this.context.type} schema change mode ${JSON.stringify(schemaChange)} is not supported`, {
        code: "UNSUPPORTED_SCHEMA_CHANGE_MODE",
      });
    }
    const sourceByName = new Map(sourceColumns.map((column) => [column.name, column]));
    const targetByName = new Map(targetColumns.map((column) => [column.name, column]));
    const newColumns = sourceColumns.filter((column) => !targetByName.has(column.name));
    const removedColumns = targetColumns.filter((column) => !sourceByName.has(column.name));
    const changedTypes = sourceColumns.filter(
      (column) => targetByName.has(column.name) && targetByName.get(column.name)?.type.toLowerCase() !== column.type.toLowerCase(),
    );
    if (schemaChange === "fail" && (newColumns.length > 0 || removedColumns.length > 0 || changedTypes.length > 0)) {
      throw new DbtError(`${resourceLabel} ${relation.identifier} has a changed column set`, { code: "INCREMENTAL_SCHEMA_CHANGED" });
    }
    if ((schemaChange === "append_new_columns" || schemaChange === "sync_all_columns") && newColumns.length > 0) {
      const table = this.context.renderRelation(relation);
      if (this.context.type === "databricks" || this.context.type === "spark") {
        const definitions = newColumns.map((column) => `${this.context.quote(column.name)} ${column.type}`).join(", ");
        await this.context.execute(`ALTER TABLE ${table}${clusterClause} ADD COLUMNS (${definitions})`);
      } else {
        for (const column of newColumns) {
          const contractColumn = contract?.columns.find((candidate) => candidate.name.toLowerCase() === column.name.toLowerCase());
          const dataType = this.context.type === "clickhouse" && contractColumn?.dataType ? contractColumn.dataType : column.type;
          const columnOptions = this.context.type === "clickhouse" ? this.clickhouseColumnOptions(contractColumn) : "";
          await this.context.execute(`ALTER TABLE ${table}${clusterClause} ADD COLUMN ${this.context.quote(column.name)} ${dataType}${columnOptions}`);
        }
      }
    }
    if (schemaChange === "sync_all_columns") {
      for (const column of changedTypes) {
        const contractColumn = contract?.columns.find((candidate) => candidate.name.toLowerCase() === column.name.toLowerCase());
        const dataType = this.context.type === "clickhouse" && contractColumn?.dataType ? contractColumn.dataType : column.type;
        const columnOptions = this.context.type === "clickhouse" ? this.clickhouseColumnOptions(contractColumn) : "";
        await this.alterColumnType(relation, column.name, dataType, clusterClause, columnOptions);
      }
      for (const column of removedColumns)
        await this.context.execute(`ALTER TABLE ${this.context.renderRelation(relation)}${clusterClause} DROP COLUMN ${this.context.quote(column.name)}`);
    }
    const targetNames = new Set(
      (schemaChange === "append_new_columns" || schemaChange === "sync_all_columns" ? sourceColumns : targetColumns).map((column) => column.name),
    );
    const selectedColumns = sourceColumns.filter((column) => targetNames.has(column.name));
    if (selectedColumns.length === 0)
      throw new DbtError(`${resourceLabel} ${relation.identifier} has no shared columns with its existing table`, { code: "INCREMENTAL_SCHEMA_CHANGED" });
    return selectedColumns;
  }

  async alterColumnType(relation: RelationParts, column: string, type: string, clusterClause = "", columnOptions = ""): Promise<void> {
    const table = this.context.renderRelation(relation);
    const name = this.context.quote(column);
    if (this.context.type === "bigquery" || this.context.type === "snowflake")
      await this.context.execute(`ALTER TABLE ${table} ALTER COLUMN ${name} SET DATA TYPE ${type}`);
    else if (this.context.type === "clickhouse")
      await this.context.execute(`ALTER TABLE ${table}${clusterClause} MODIFY COLUMN ${name} ${type}${columnOptions}`);
    else if (this.context.type === "exasol") await this.context.execute(`ALTER TABLE ${table} MODIFY COLUMN ${this.context.quote(column)} ${type}`);
    else await this.context.execute(`ALTER TABLE ${table} ALTER COLUMN ${name} TYPE ${type}`);
  }

  keyMatch(keys: string[], target: string, source: string, nullSafe = false): string {
    return keys
      .map((key) => {
        const left = `${target}.${this.context.quote(key)}`;
        const right = `${source}.${this.context.quote(key)}`;
        return nullSafe ? `(${left} = ${right} OR (${left} IS NULL AND ${right} IS NULL))` : `${left} = ${right}`;
      })
      .join(" AND ");
  }
}
