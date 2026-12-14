import { AsyncLocalStorage } from "node:async_hooks";
import { getCliInvocationId, getCliInvocationStartedAt } from "../core/logging.js";
import { DbtError } from "../core/errors.js";
import { DBT_VERSION } from "../core/version.js";
import type { DbtAdapter, DbtAdapterQuery, DbtNode, DbtProfile, DbtProject, DbtQueryCommentRuntime, DbtSourceNode } from "../core/types.js";
import { TemplateRenderer } from "../compiler/renderer.js";
import type { DiscoveredProject } from "./discover.js";

interface QueryCommentContext {
  comment: string | null;
  labels?: Record<string, string>;
  reservation?: string;
  uniqueId: string | null;
}

interface QueryCommentOptions {
  project: DbtProject;
  discovered: DiscoveredProject;
  profile?: DbtProfile;
  adapter?: DbtAdapter;
  variables?: Record<string, unknown>;
}

interface QueryCommentDefinition {
  enabled: boolean;
  template?: string;
  append: boolean;
  jobLabel: boolean;
}

type QueryCommentNode = DbtNode | DbtSourceNode;

const runtimes = new WeakMap<DbtAdapter, QueryCommentRuntime>();
const projectRuntimes = new Map<string, QueryCommentRuntime>();
const instrumentedAdapters = new WeakSet<DbtAdapter>();

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function definition(value: unknown, adapterType: string | undefined): QueryCommentDefinition {
  if (value === null) return { enabled: false, append: false, jobLabel: false };
  if (value === undefined) return { enabled: true, append: adapterType === "snowflake", jobLabel: false };
  if (typeof value === "string") {
    return value.trim().length === 0
      ? { enabled: false, append: false, jobLabel: false }
      : { enabled: true, template: value, append: false, jobLabel: false };
  }
  if (!isMapping(value)) throw new DbtError("query-comment must be a string, null, or a mapping", { code: "INVALID_PROJECT_CONFIG" });
  const comment = value.comment;
  if (typeof comment === "string" && comment.trim().length === 0) {
    return { enabled: false, append: value.append === true, jobLabel: value["job-label"] === true };
  }
  return {
    enabled: true,
    ...(typeof comment === "string" ? { template: comment } : {}),
    append: value.append === true,
    jobLabel: value["job-label"] === true
  };
}

function internalNode(project: DbtProject, profile?: DbtProfile): DbtNode {
  return {
    name: "internal",
    uniqueId: "internal",
    resourceType: "model",
    packageName: project.config.name,
    path: "",
    originalFilePath: project.configPath,
    rootPath: project.root,
    fqn: [project.config.name, "internal"],
    database: profile?.database ?? null,
    schema: profile?.schema ?? "main",
    alias: "internal",
    rawCode: "",
    config: {},
    dependsOn: [],
    refs: [],
    sources: [],
    description: "",
    columns: [],
    tags: [],
    checksum: { name: "sha256", checksum: "" },
    language: "sql"
  };
}

function renderableNode(node: QueryCommentNode | null, project: DbtProject, profile?: DbtProfile): DbtNode {
  if (!node) return internalNode(project, profile);
  if ("rawCode" in node) return node;
  return {
    ...node,
    rawCode: "",
    refs: [],
    sources: [],
    checksum: { name: "sha256", checksum: "" },
    language: "sql"
  } as unknown as DbtNode;
}

function labelValue(value: unknown): string {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value) ?? String(value);
}

function commentLabels(comment: string | null, node: QueryCommentNode | null): Record<string, string> | undefined {
  const labels: Record<string, string> = {};
  if (comment) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(comment) as unknown;
    } catch {}
    if (isMapping(parsed)) {
      for (const [key, value] of Object.entries(parsed)) labels[key] = labelValue(value);
    } else {
      labels.query_comment = comment;
    }
  }
  const resourceLabels = node?.config.labels;
  if (isMapping(resourceLabels)) {
    for (const [key, value] of Object.entries(resourceLabels)) labels[key] = labelValue(value);
  }
  return Object.keys(labels).length > 0 ? labels : undefined;
}

export class QueryCommentRuntime implements DbtQueryCommentRuntime {
  readonly append: boolean;
  readonly jobLabelEnabled: boolean;
  private readonly context = new AsyncLocalStorage<QueryCommentContext>();
  private readonly fallbackComment: string | null;
  private readonly fallbackLabels: Record<string, string> | undefined;
  private readonly renderComment: (node: QueryCommentNode | null, threadId?: string) => string | null;
  private readonly queryRecords: DbtAdapterQuery[] = [];
  private readonly queryIndexes = new Map<string, number>();

  constructor(options: QueryCommentOptions) {
    const configured = definition(options.project.config.raw["query-comment"], options.profile?.adapterType);
    this.append = configured.append;
    this.jobLabelEnabled = configured.jobLabel && options.profile?.adapterType === "bigquery";
    if (!configured.enabled) {
      this.fallbackComment = null;
      this.fallbackLabels = undefined;
      this.renderComment = () => null;
      return;
    }
    const invocationId = getCliInvocationId() ?? process.env.DBT_INVOCATION_ID ?? "";
    const invocationStartedAt = getCliInvocationStartedAt() ?? new Date();
    this.renderComment = (node, threadId) => {
      if (configured.template === undefined) {
        return JSON.stringify({
          app: "dbt",
          dbt_version: DBT_VERSION,
          profile_name: options.profile?.profileName ?? "",
          target_name: options.profile?.targetName ?? "",
          node_id: node?.uniqueId ?? "internal"
        });
      }
      const contextNode = renderableNode(node, options.project, options.profile);
      const renderer = new TemplateRenderer({
        discovered: options.discovered,
        ...(options.adapter ? { adapter: options.adapter } : {}),
        ...(options.profile ? { profile: options.profile } : {}),
        ...(options.variables ? { variables: options.variables } : {}),
        invocationId,
        invocationStartedAt,
        ...(threadId === undefined ? {} : { threadId }),
        execute: false,
        which: "run",
        queryCommentMode: true
      });
      const rendered = renderer.render(contextNode, configured.template, node ? undefined : { node: null, model: null }, false, true, true);
      const value = rendered.nativeReturnValue;
      const text = value === undefined ? rendered.sql.trim()
        : typeof value === "string" ? value
          : JSON.stringify(value) ?? String(value);
      return text.trim().length > 0 ? text.trim() : null;
    };
    this.fallbackComment = this.renderComment(null);
    this.fallbackLabels = this.jobLabelEnabled ? commentLabels(this.fallbackComment, null) : undefined;
  }

  async run<T>(node: QueryCommentNode | null, threadId: string | undefined, action: () => Promise<T>): Promise<T> {
    const comment = this.renderComment(node, threadId);
    const labels = this.jobLabelEnabled ? commentLabels(comment, node) : undefined;
    const reservation = node?.config.reservation;
    return this.context.run({
      comment,
      uniqueId: node?.uniqueId ?? null,
      ...(labels ? { labels } : {}),
      ...(typeof reservation === "string" && reservation.trim().length > 0 ? { reservation: reservation.trim() } : {})
    }, action);
  }

  async trackAdapterQuery<T>(sql: string, execute: () => Promise<T>): Promise<T> {
    const record = this.startQueryRecord(sql);
    try {
      const result = await execute();
      this.finishQueryRecord(record, result);
      return result;
    } catch (error) {
      this.finishQueryRecord(record, undefined, error);
      throw error;
    }
  }

  adapterQueries(): DbtAdapterQuery[] {
    return [...this.queryRecords];
  }

  private startQueryRecord(sql: string): DbtAdapterQuery {
    const uniqueId = this.context.getStore()?.uniqueId ?? null;
    const indexKey = uniqueId ?? "";
    const queryIndex = (this.queryIndexes.get(indexKey) ?? 0) + 1;
    this.queryIndexes.set(indexKey, queryIndex);
    const record: DbtAdapterQuery = {
      uniqueId,
      queryIndex,
      querySql: sql,
      startedAt: new Date(),
      completedAt: new Date()
    };
    this.queryRecords.push(record);
    return record;
  }

  private finishQueryRecord(record: DbtAdapterQuery, result?: unknown, error?: unknown): void {
    const resultFields = typeof result === "object" && result !== null
      ? result as Record<string, unknown>
      : undefined;
    const queryId = resultFields?.queryId;
    if (typeof queryId === "string" || queryId === null) record.queryId = queryId;
    const rowsAffected = resultFields?.rowsAffected ?? resultFields?.rowCount;
    if (typeof rowsAffected === "number" || rowsAffected === null) record.rowsAffected = rowsAffected;
    const bytesScanned = resultFields?.bytesScanned;
    if (typeof bytesScanned === "number" || bytesScanned === null) record.bytesScanned = bytesScanned;
    const queryCost = resultFields?.queryCost;
    if (typeof queryCost === "number" || queryCost === null) record.queryCost = queryCost;
    const errorMessage = error === undefined ? undefined : error instanceof Error ? error.message : String(error);
    if (errorMessage !== undefined) record.errorMessage = errorMessage;
    record.completedAt = new Date();
  }

  jobLabelsForCurrentQuery(): Record<string, string> | undefined {
    const context = this.context.getStore();
    return context ? context.labels : this.fallbackLabels;
  }

  jobReservationForCurrentQuery(): string | undefined {
    return this.context.getStore()?.reservation;
  }

  decorate(sql: string): string {
    const context = this.context.getStore();
    const comment = context ? context.comment : this.fallbackComment;
    if (comment === null || comment.trim().length === 0) return sql;
    if (comment.includes("*/")) {
      throw new DbtError("The rendered query-comment cannot contain a closing block-comment delimiter", { code: "INVALID_QUERY_COMMENT" });
    }
    const block = `/* ${comment} */`;
    return this.append ? `${sql.trimEnd()}\n${block}` : `${block}\n${sql}`;
  }
}

export function installQueryCommentRuntime(adapter: DbtAdapter | undefined, runtime: QueryCommentRuntime): void {
  if (!adapter) return;
  runtimes.set(adapter, runtime);
  if (adapter.setQueryCommentRuntime) adapter.setQueryCommentRuntime(runtime);
  if (adapter.tracksAdapterQueriesAtConnection !== true && !instrumentedAdapters.has(adapter)) {
    const execute = adapter.execute.bind(adapter);
    adapter.execute = (sql, options) => {
      const activeRuntime = runtimes.get(adapter);
      if (!activeRuntime) return execute(sql, options);
      const query = adapter.setQueryCommentRuntime ? sql : activeRuntime.decorate(sql);
      return activeRuntime.trackAdapterQuery(sql, () => execute(query, options));
    };
    instrumentedAdapters.add(adapter);
  }
}

export function registerProjectQueryCommentRuntime(projectRoot: string, runtime: QueryCommentRuntime): void {
  projectRuntimes.set(projectRoot, runtime);
}

export function installRegisteredQueryCommentRuntime(adapter: DbtAdapter | undefined, projectRoot: string): void {
  const runtime = projectRuntimes.get(projectRoot);
  if (adapter && runtime) installQueryCommentRuntime(adapter, runtime);
}

export function projectAdapterQueries(projectRoot: string): DbtAdapterQuery[] {
  return projectRuntimes.get(projectRoot)?.adapterQueries() ?? [];
}

export function withQueryCommentContext<T>(
  adapter: DbtAdapter,
  node: DbtNode | DbtSourceNode | null,
  threadId: string | undefined,
  action: () => Promise<T>
): Promise<T> {
  return runtimes.get(adapter)?.run(node, threadId, action) ?? action();
}
