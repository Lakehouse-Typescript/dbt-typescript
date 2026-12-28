import type { DbtSyncConfig } from "./schema-refresh-interval.js";

export type ResourceType = "model" | "seed" | "snapshot" | "analysis" | "function" | "operation" | "test" | "macro";

export type DbtRef = [string] | [string, string] | [string, undefined, string | number] | [string, string, string | number];

export type Materialization = "view" | "table" | "incremental" | "ephemeral" | "materialized_view" | "streaming_table" | string;
export type StaticAnalysisMode = "baseline" | "strict" | "off";
export type DbtSchemaOrigin = "analysis" | "local" | "remote";
export type UnitTestCompute = "local" | "remote";

export interface LatestVersionPointerConfig {
  enabled?: boolean;
  alias?: string;
  [key: string]: unknown;
}

export interface ModelConfig {
  materialized?: Materialization;
  staticAnalysis?: StaticAnalysisMode;
  compute?: UnitTestCompute;
  schemaOrigin?: DbtSchemaOrigin;
  schemaOriginConfigKey?: "schema_origin" | "static_analysis_config";
  schema?: string;
  alias?: string;
  database?: string | null;
  enabled?: boolean;
  latestVersionPointer?: LatestVersionPointerConfig;
  eventTime?: string;
  reservation?: string;
  batchSize?: "hour" | "day" | "month" | "year" | string;
  concurrentBatches?: boolean;
  begin?: string | Date;
  lookback?: number;
  mergeUpdateColumns?: string[];
  mergeExcludeColumns?: string[];
  incrementalPredicates?: string | string[];
  tags?: string[];
  meta?: Record<string, unknown>;
  grants?: Record<string, string | string[]>;
  persistDocs?: { relation?: boolean; columns?: boolean };
  state?: Record<string, unknown>;
  sync?: DbtSyncConfig;
  fullRefresh?: boolean;
  [key: string]: unknown;
}

export interface ColumnProperty {
  name: string;
  description?: string;
  quote?: boolean;
  dataType?: string;
  codec?: string;
  ttl?: string;
  constraints?: DbtConstraint[];
  granularity?: string;
  entity?: Record<string, unknown>;
  dimension?: Record<string, unknown>;
  tests: Array<string | Record<string, unknown>>;
  meta?: Record<string, unknown>;
}

export interface TimeSpineCustomGranularity {
  name: string;
  columnName: string;
}

export interface TimeSpineConfig {
  standardGranularityColumn: string;
  customGranularities: TimeSpineCustomGranularity[];
}

export interface DbtConstraint {
  type: string;
  name?: string;
  expression?: string;
  columns?: string[];
  to?: string;
  toColumns?: string[];
  toRelation?: RelationParts;
  toUniqueId?: string;
  [key: string]: unknown;
}

export type DbtModelConstraintSupport = "enforced" | "unenforced" | "unsupported";

export interface DbtModelContract {
  aliasTypes: boolean;
  columns: Array<{ name: string; dataType: string; codec?: string; ttl?: string; constraints?: DbtConstraint[] }>;
  constraints?: DbtConstraint[];
}

export interface DbtFunctionArgument {
  name: string;
  dataType: string;
  description?: string;
  defaultValue?: string | number | boolean;
}

export interface DbtFunctionMetadata {
  language: "sql" | "python" | "javascript";
  type: "scalar" | "aggregate";
  volatility?: "deterministic" | "stable" | "non-deterministic";
  arguments: DbtFunctionArgument[];
  returns: { dataType: string; description?: string };
}

export interface DbtFunctionOverload {
  definedIn: string;
  path: string;
  originalFilePath: string;
  rawCode: string;
  compiledCode?: string;
  metadata: DbtFunctionMetadata;
}

export interface GenericTestMetadata {
  name: string;
  kwargs: Record<string, unknown>;
  namespace?: string;
  attachedNode: string;
  columnName?: string;
}

export type UnitTestFixtureFormat = "dict" | "csv" | "sql";

export interface UnitTestFixture {
  input?: string;
  format?: UnitTestFixtureFormat;
  rows?: unknown;
  fixture?: string;
}

export interface UnitTestVersions {
  include?: Array<string | number>;
  exclude?: Array<string | number>;
}

export interface UnitTestDefinition {
  name: string;
  uniqueId: string;
  resourceType: "unit_test";
  packageName: string;
  path: string;
  originalFilePath: string;
  rootPath: string;
  fqn: string[];
  tags: string[];
  testType: "unit";
  modelName: string;
  modelUniqueId: string;
  version?: string | number;
  versions?: UnitTestVersions;
  given: UnitTestFixture[];
  expect: UnitTestFixture;
  overrides?: Record<string, unknown>;
  config: ModelConfig;
  description: string;
  dependsOn: string[];
}

export type ExposureType = "dashboard" | "notebook" | "analysis" | "ml" | "application";

export interface ExposureRef {
  name: string;
  packageName?: string;
  version?: string | number;
}

export interface ExposureDefinition {
  name: string;
  uniqueId: string;
  resourceType: "exposure";
  packageName: string;
  path: string;
  originalFilePath: string;
  rootPath: string;
  fqn: string[];
  type: ExposureType;
  owner: { name?: string; email?: string | string[]; [key: string]: unknown };
  description: string;
  label?: string;
  maturity?: "low" | "medium" | "high";
  url?: string;
  tags: string[];
  meta: Record<string, unknown>;
  config: ModelConfig;
  refs: ExposureRef[];
  sources: Array<[string, string]>;
  metrics: Array<[string, string?]>;
  dependsOn: string[];
}

export interface GroupDefinition {
  name: string;
  uniqueId: string;
  packageName: string;
  path: string;
  originalFilePath: string;
  owner: { name?: string; email?: string | string[]; [key: string]: unknown };
  description?: string;
  meta: Record<string, unknown>;
}

export interface SemanticModelDefinition {
  name: string;
  uniqueId: string;
  resourceType: "semantic_model";
  packageName: string;
  path: string;
  originalFilePath: string;
  rootPath: string;
  fqn: string[];
  modelName: string;
  modelPackageName: string;
  modelVersion?: string | number;
  modelUniqueId: string;
  description: string;
  label?: string;
  primaryEntity?: string;
  aggTimeDimension?: string;
  defaults?: Record<string, unknown>;
  entities: Array<Record<string, unknown>>;
  measures: Array<Record<string, unknown>>;
  dimensions: Array<Record<string, unknown>>;
  config: ModelConfig;
  tags: string[];
  meta: Record<string, unknown>;
  enabled: boolean;
  dependsOn: string[];
}

export interface MetricDefinition {
  name: string;
  uniqueId: string;
  resourceType: "metric";
  packageName: string;
  path: string;
  originalFilePath: string;
  rootPath: string;
  fqn: string[];
  type: string;
  description: string;
  label?: string;
  semanticModelName?: string;
  semanticModelPackageName?: string;
  aggTimeDimension?: string;
  definition: Record<string, unknown>;
  config: ModelConfig;
  tags: string[];
  meta: Record<string, unknown>;
  enabled: boolean;
  dependencyNames: Array<{ kind: "metric" | "measure"; name: string }>;
  dependsOn: string[];
}

export interface SavedQueryExportDefinition {
  name: string;
  config: Record<string, unknown>;
}

export interface SavedQueryDefinition {
  name: string;
  uniqueId: string;
  resourceType: "saved_query";
  packageName: string;
  path: string;
  originalFilePath: string;
  rootPath: string;
  fqn: string[];
  description: string;
  label?: string;
  queryParams: Record<string, unknown>;
  metricNames: string[];
  exports: SavedQueryExportDefinition[];
  config: ModelConfig;
  tags: string[];
  meta: Record<string, unknown>;
  enabled: boolean;
  dependsOn: string[];
}

export interface CheckDefinition {
  name: string;
  uniqueId: string;
  resourceType: "check";
  packageName: string;
  path: string;
  originalFilePath: string;
  rootPath: string;
  fqn: string[];
  description: string;
  rawCode: string;
  config: ModelConfig;
  tags: string[];
  meta: Record<string, unknown>;
  enabled: boolean;
  dependsOn: string[];
  checksum: { name: "sha256"; checksum: string };
}

export interface SourceDefinition {
  name: string;
  tableName: string;
  identifier: string;
  database: string | null;
  schema: string;
  databaseExplicit?: boolean;
  schemaExplicit?: boolean;
  quoting?: DbtSourceQuoting;
  sourceDescription?: string;
  sourceMeta?: Record<string, unknown>;
  external?: Record<string, unknown> | null;
  description?: string;
  freshness?: Record<string, unknown>;
  loadedAtField?: string;
  loadedAtQuery?: string;
  eventTime?: string;
  columns: ColumnProperty[];
  tags: string[];
  meta?: Record<string, unknown>;
  tests?: Array<string | Record<string, unknown>>;
  originalFilePath: string;
}

export interface DbtSourceQuoting {
  database?: boolean;
  schema?: boolean;
  identifier?: boolean;
}

export interface DbtNode {
  name: string;
  uniqueId: string;
  resourceType: ResourceType;
  adapter?: string;
  effectivePropagationTarget?: string;
  canonicalRelationAdapter?: "bigquery" | "databricks";
  packageName: string;
  path: string;
  originalFilePath: string;
  rootPath: string;
  fqn: string[];
  database: string | null;
  schema: string;
  alias: string;
  rawCode: string;
  compiledCode?: string;
  config: ModelConfig;
  unrenderedConfig?: ModelConfig;
  version?: string | number;
  latestVersion?: string | number;
  versionOrder?: "numeric" | "lexical";
  deprecationDate?: string;
  testConfigBase?: ModelConfig;
  testConfigOverrides?: ModelConfig;
  unrenderedTests?: {
    tests: Array<string | Record<string, unknown>>;
    columns: Record<string, Array<string | Record<string, unknown>>>;
  };
  groupUniqueId?: string;
  tests?: Array<string | Record<string, unknown>>;
  testMetadata?: GenericTestMetadata;
  functionMetadata?: DbtFunctionMetadata;
  functionOverloads?: DbtFunctionOverload[];
  functionRefs?: Array<[string, string?]>;
  dependsOn: string[];
  refs: DbtRef[];
  sources: Array<[string, string]>;
  description: string;
  columns: ColumnProperty[];
  inferredColumns?: Array<{ name: string; dataType: string }>;
  columnLineage?: Array<{
    parentNodeUniqueId: string;
    parentColumnName: string;
    childNodeUniqueId: string;
    childColumnName: string;
  }>;
  constraints?: DbtConstraint[];
  timeSpine?: TimeSpineConfig;
  tags: string[];
  checksum: { name: "sha256" | "none"; checksum: string };
  buildPath?: string;
  language: "sql" | "csv" | "python" | "javascript";
  testType?: "generic" | "singular";
}

export interface DbtSourceNode extends Omit<DbtNode, "resourceType" | "rawCode" | "config" | "refs" | "sources" | "checksum" | "language"> {
  resourceType: "source";
  sourceName: string;
  sourceDescription?: string;
  sourceMeta?: Record<string, unknown>;
  external?: Record<string, unknown> | null;
  identifier: string;
  databaseExplicit?: boolean;
  schemaExplicit?: boolean;
  quoting?: DbtSourceQuoting;
  unrenderedDatabase?: string | null;
  unrenderedSchema?: string | null;
  loader?: string;
  loadedAtField?: string;
  loadedAtQuery?: string;
  freshness?: Record<string, unknown>;
  config: ModelConfig;
}

export interface DbtProjectConfig {
  name: string;
  version: string;
  configVersion: number;
  profile?: string;
  modelPaths: string[];
  seedPaths: string[];
  testPaths: string[];
  macroPaths: string[];
  analysisPaths: string[];
  snapshotPaths: string[];
  functionPaths: string[];
  checkPaths: string[];
  docsPaths: string[];
  osiPaths: string[];
  assetPaths: string[];
  skillPaths: string[];
  targetPath: string;
  sync?: DbtSyncConfig;
  packagesInstallPath: string;
  cleanTargets: string[];
  requireDbtVersion?: string[];
  vars: Record<string, unknown>;
  modelConfig: Record<string, unknown>;
  macroConfig: Record<string, unknown>;
  analysisConfig: Record<string, unknown>;
  seedConfig: Record<string, unknown>;
  snapshotConfig: Record<string, unknown>;
  functionConfig: Record<string, unknown>;
  checkConfig: Record<string, unknown>;
  savedQueryConfig: Record<string, unknown>;
  quoting: Record<string, boolean | null>;
  adapterQuoting: Record<string, Record<string, boolean | null>>;
  dispatch: Array<{ macroNamespace: string; searchOrder: string[] }>;
  usedEnvVars: string[];
  raw: Record<string, unknown>;
  unrendered?: Record<string, unknown>;
}

export interface DbtProject {
  root: string;
  configPath: string;
  config: DbtProjectConfig;
  configuredTargetPath?: string;
}

export interface DbtCatalogDefinition {
  name: string;
  type: string;
  tableFormat: string;
  config: Record<string, Record<string, unknown>>;
  originalFilePath: string;
}

export interface DbtProfile {
  profileName: string;
  targetName: string;
  adapterType: string;
  allowClones?: boolean;
  defaultAdapterType?: string;
  adapters?: Record<string, DbtProfileAdapter>;
  schema: string;
  profilesPath?: string;
  globalConfig?: Record<string, unknown>;
  database?: string | null;
  path?: string;
  threads: number;
  credentials: Record<string, unknown>;
  target: Record<string, unknown>;
}

export interface DbtProfileConnection {
  name: string;
  target: Record<string, unknown>;
  schema: string;
  database?: string | null;
  path?: string;
  threads: number;
}

export interface DbtProfileAdapter {
  connections: DbtProfileConnection[];
  defaultConnection: number;
}

export interface DbtQueryCommentRuntime {
  decorate(sql: string): string;
  trackAdapterQuery?<T>(sql: string, execute: () => Promise<T>): Promise<T>;
  readonly jobLabelEnabled?: boolean;
  jobLabelsForCurrentQuery?(): Record<string, string> | undefined;
  jobReservationForCurrentQuery?(): string | undefined;
}

export interface ManifestMetadata {
  dbt_schema_version: string;
  dbt_version: string;
  generated_at: string;
  invocation_id: string;
  invocation_started_at: string;
  project_name: string;
  project_id: string;
  env: Record<string, string>;
  adapter_type?: string | null;
  quoting: Record<string, boolean | null>;
  [key: string]: unknown;
}

export interface DbtManifest {
  metadata: ManifestMetadata;
  nodes: Record<string, Record<string, unknown>>;
  sources: Record<string, Record<string, unknown>>;
  macros: Record<string, unknown>;
  docs: Record<string, unknown>;
  exposures: Record<string, unknown>;
  metrics: Record<string, unknown>;
  groups: Record<string, unknown>;
  selectors: Record<string, unknown>;
  disabled: Record<string, Record<string, unknown>[]>;
  parent_map: Record<string, string[]>;
  child_map: Record<string, string[]>;
  group_map: Record<string, string[]>;
  saved_queries: Record<string, unknown>;
  semantic_models: Record<string, unknown>;
  unit_tests: Record<string, unknown>;
  functions?: Record<string, unknown>;
}

export interface RelationParts {
  database?: string | null;
  schema?: string;
  identifier: string;
}

export interface DeferredRelation {
  relation: RelationParts;
  relationName?: string;
  type?: string | null;
  name?: string;
  packageName?: string;
  description?: string;
  compiledCode?: string | null;
  meta?: Record<string, unknown>;
  tags?: string[];
  config?: Record<string, unknown>;
}

export interface DbtAdapterColumn {
  name: string;
  type: string;
}

export interface DbtIncrementalStrategyContext {
  targetRelation: RelationParts;
  tempRelation: RelationParts;
  uniqueKey?: string | string[];
  destColumns: DbtAdapterColumn[];
  incrementalPredicates: string[];
  microbatch?: DbtMicrobatchExecution;
}

export type DbtIncrementalStrategySqlRenderer = (context: DbtIncrementalStrategyContext) => Promise<string>;

export interface DbtRelationMetadata {
  type: string;
  isIceberg?: boolean;
  isTransient?: boolean;
}

export interface DbtCachedRelation extends RelationParts, DbtRelationMetadata {}

export interface DbtRelationCache {
  metadata: Map<string, DbtRelationMetadata | null>;
  columns: Map<string, DbtAdapterColumn[]>;
  metadataCachedAt?: Map<string, number>;
  columnsCachedAt?: Map<string, number>;
}

export interface SnapshotOptions {
  relation: RelationParts;
  sql: string;
  config: ModelConfig;
  nullSafeKeyEquality?: boolean;
}

export interface PythonModelOptions {
  relation: RelationParts;
  outputRelation?: RelationParts;
  modelPath?: string;
  modelSourcePath?: string;
  modelUniqueId?: string;
  modelPackageName?: string;
  modelInvocationId?: string;
  flightName?: string;
  code: string;
  config: ModelConfig;
  refs: Record<string, string>;
  sources: Record<string, string>;
  isIncremental: boolean;
}

export interface DbtMicrobatchExecution {
  id: string;
  index: number;
  total: number;
  eventTime: string;
  eventTimeStart: string;
  eventTimeEnd: string;
}

export interface DbtSampleWindow {
  eventTimeStart: string;
  eventTimeEnd: string;
}

export interface QueryResult {
  columns: string[];
  columnTypes?: string[];
  rows: unknown[][];
  rowCount: number;
  queryId?: string | null;
  rowsAffected?: number | null;
  bytesScanned?: number | null;
  queryCost?: number | null;
}

export interface DbtAdapterQuery {
  uniqueId: string | null;
  queryIndex: number;
  querySql: string;
  queryId?: string | null;
  rowsAffected?: number | null;
  bytesScanned?: number | null;
  queryCost?: number | null;
  errorMessage?: string | null;
  startedAt: Date;
  completedAt: Date;
}

export type DbtProjectFlagType = "boolean" | "string" | "string-list" | "integer" | "mapping" | "indirect-selection";

export interface DbtAdapter {
  readonly type: string;
  readonly tracksAdapterQueriesAtConnection?: boolean;
  readonly projectFlagTypes?: Readonly<Record<string, DbtProjectFlagType>>;
  readonly maxConcurrentNodes?: number;
  readonly maxConcurrentNodeLimit?: number;
  readonly supportsMicrobatchConcurrency?: boolean;
  readonly maxConcurrentMicrobatches?: number;
  readonly autoBeginTransactions?: boolean;
  autoBeginTransactionsForRelation?(relation: RelationParts): boolean;
  readonly supportsIncrementalContracts?: boolean;
  readonly supportsModelConstraints?: boolean;
  getModelConstraintSupport?(constraintType: string): DbtModelConstraintSupport;
  connect(profile: DbtProfile, catalogs?: readonly DbtCatalogDefinition[]): Promise<void>;
  close(): Promise<void>;
  setQueryCommentRuntime?(runtime: DbtQueryCommentRuntime): void;
  withExecutionContext?<T>(action: () => Promise<T>): Promise<T>;
  withMicrobatchExecutionContext?<T>(action: () => Promise<T>): Promise<T>;
  cancelActiveQuery?(): Promise<boolean>;
  beginTransaction?(): Promise<void>;
  commitTransaction?(): Promise<void>;
  rollbackTransaction?(): Promise<void>;
  beginTransactionForRelation?(relation: RelationParts): Promise<void>;
  commitTransactionForRelation?(relation: RelationParts): Promise<void>;
  rollbackTransactionForRelation?(relation: RelationParts): Promise<void>;
  execute(sql: string, options?: { fetch?: boolean }): Promise<QueryResult>;
  quote(identifier: string): string;
  setProjectQuotingPolicy?(policy: Readonly<Record<string, boolean | null>>): void;
  renderRelation(relation: RelationParts): string;
  renderEventTimePredicate?(quotedColumn: string, window: DbtSampleWindow): string;
  relationExists(relation: RelationParts): Promise<boolean>;
  getRelationMetadata(relation: RelationParts): Promise<DbtRelationMetadata | null>;
  setProjectFlags?(projectFlags: Readonly<Record<string, unknown>>, userSettingsFlags?: Readonly<Record<string, unknown>>): void;
  persistResourceDocs?(options: { relation: RelationParts; node: DbtNode; project: Pick<DbtProjectConfig, "name" | "version"> }): Promise<string[]>;
  applyResourceLakeFormationTags?(options: { relation: RelationParts; config: unknown; filePath: string }): Promise<void>;
  getRelationLastModifiedAt?(relation: RelationParts): Promise<Date | string | number | null>;
  listRelationsInSchema?(schema: Pick<RelationParts, "database" | "schema">): Promise<DbtCachedRelation[]>;
  getColumnsInRelation(relation: RelationParts): Promise<DbtAdapterColumn[]>;
  getColumnsInQuery?(sql: string, sqlHeader?: string): Promise<DbtAdapterColumn[]>;
  getModelContractQuery?(materialized: string, sql: string): string;
  createSchema(schema: string): Promise<void>;
  dropSchema(schema: string): Promise<void>;
  dropRelation(relation: RelationParts): Promise<void>;
  renameRelation(from: RelationParts, to: RelationParts): Promise<void>;
  expandTargetColumnTypes(from: RelationParts, to: RelationParts): Promise<void>;
  createModel(options: {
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
  }): Promise<void>;
  createPythonModel?(options: PythonModelOptions): Promise<void>;
  createFunction?(options: { relation: RelationParts; body: string; metadata: DbtFunctionMetadata; config?: ModelConfig; description?: string }): Promise<void>;
  createSnapshot(options: SnapshotOptions): Promise<void>;
  loadSeed(options: { relation: RelationParts; filePath: string; config?: ModelConfig; empty?: boolean; fullRefresh?: boolean }): Promise<void>;
}
