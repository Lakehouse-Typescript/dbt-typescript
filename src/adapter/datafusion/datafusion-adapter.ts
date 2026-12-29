import { AsyncLocalStorage } from "node:async_hooks";
import { type DataFrame, SessionContext } from "datafusion-typescript";
import { typeToString } from "datafusion-typescript/arrow";
import { MemorySchema, MemTable, type Statement, TableRef, ViewTable } from "datafusion-typescript/engine";
import { DbtError } from "../../core/errors.js";
import type { DbtAdapter, DbtCachedRelation, DbtProfile, QueryResult, RelationParts } from "../../core/types.js";
import { columns, incremental, incrementalKeys, keyedUpdates, type Model, readSeed, type Seed, validateColumns } from "./models.js";
import { queryResult } from "./result.js";
import type { DataFusionStore } from "./store.js";
import { ManagedViews, qualify, quote } from "./views.js";

function readStatement(statement: Statement): boolean {
  if (statement.k === "explain") return readStatement(statement.statement);
  if (statement.k === "query") {
    const { body } = statement.query;
    return body.k !== "dml" && (body.k !== "select" || body.into === null);
  }
  return statement.k.startsWith("show") || statement.k === "describe" || statement.k === "describeQuery";
}

const sessions = new AsyncLocalStorage<SessionContext>();

/** Run dbt against the caller's tables and leave the resulting models in that session. */
export function withDataFusion<T>(session: SessionContext, action: () => T): T {
  return sessions.run(session, action);
}

export class DataFusionAdapter implements DbtAdapter {
  readonly type = "datafusion";
  readonly maxConcurrentNodes = 1;
  readonly maxConcurrentNodeLimit = 1;
  readonly autoBeginTransactions = false;
  private active: SessionContext | undefined;
  private store: DataFusionStore | undefined;
  private views: ManagedViews | undefined;
  private database = "datafusion";
  private schema = "public";

  constructor(private readonly injected: SessionContext | undefined = sessions.getStore()) {}

  private get session(): SessionContext {
    if (!this.active) throw new DbtError("Connect the DataFusion adapter first", { code: "ADAPTER_NOT_CONNECTED" });
    return this.active;
  }

  async connect(profile: DbtProfile) {
    if (this.active) throw new DbtError("This DataFusion adapter already has an active session", { code: "INVALID_PROFILE" });
    const path = profile.path && profile.path !== ":memory:" ? profile.path : undefined;
    if (this.injected && path) throw new DbtError("Use path: ':memory:' with a shared DataFusion session", { code: "INVALID_PROFILE" });
    this.database = profile.database ?? "datafusion";
    this.schema = profile.schema;
    this.active =
      this.injected ??
      new SessionContext({ settings: { "catalog.default_catalog": this.database, "catalog.default_schema": this.schema, "catalog.information_schema": true } });
    this.views = new ManagedViews(this.session);
    try {
      await this.createSchema(this.schema);
      if (path) {
        const { DataFusionStore } = await import("./store.js");
        this.store = await DataFusionStore.open(path, this.session);
        const definitions = new Map<string, string>();
        for (const { name, frame, sql } of await this.store.load()) {
          const ref = TableRef.parse(name);
          await this.ensureSchema(ref.catalog!, ref.schema!);
          if (frame) this.session.register(name, frame);
          else if (sql !== undefined) definitions.set(name, sql);
        }
        await this.views.restore(definitions);
      }
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  [Symbol.asyncDispose]() {
    return this.close();
  }

  async close() {
    const session = this.active;
    this.active = undefined;
    this.views = undefined;
    try {
      if (!this.injected) await session?.close();
    } finally {
      this.store?.close();
      this.store = undefined;
    }
  }

  quote = quote;
  renderRelation(relation: RelationParts) {
    return qualify(relation.database ?? this.database, relation.schema ?? this.schema, relation.identifier);
  }

  private async ensureSchema(database: string, schema: string) {
    const catalog = this.session.state.catalog(database);
    if (catalog.schema(schema)) return;
    if (!catalog.registerSchema) throw new DbtError("This DataFusion catalog is read-only", { code: "INVALID_PROFILE" });
    catalog.registerSchema(schema, new MemorySchema());
  }

  async createSchema(schema: string) {
    await this.ensureSchema(this.database, schema);
  }

  async dropSchema(schema: string) {
    const catalog = this.session.state.catalog(this.database);
    if (!catalog.schema(schema)) return;
    if (!catalog.deregisterSchema) throw new DbtError("This DataFusion catalog is read-only", { code: "INVALID_PROFILE" });
    const names = (await this.listRelationsInSchema({ schema })).map((relation) => this.renderRelation(relation));
    this.views!.checkDrop(names);
    await this.store?.drop(names);
    catalog.deregisterSchema(schema, true);
    this.views!.forget(names);
  }

  private async provider(relation: RelationParts) {
    const schema = this.session.state.catalogs.get(relation.database ?? this.database)?.schema(relation.schema ?? this.schema);
    return schema?.table(relation.identifier);
  }

  async getRelationMetadata(relation: RelationParts) {
    const provider = await this.provider(relation);
    return provider ? { type: provider.type === "view" ? "view" : "table" } : null;
  }

  async listRelationsInSchema({ database, schema }: Pick<RelationParts, "database" | "schema">): Promise<DbtCachedRelation[]> {
    const db = database ?? this.database;
    const namespace = schema ?? this.schema;
    const provider = this.session.state.catalogs.get(db)?.schema(namespace);
    const result: DbtCachedRelation[] = [];
    if (provider)
      for (const identifier of await provider.tableNames()) {
        const relation = { database: db, schema: namespace, identifier };
        const metadata = await this.getRelationMetadata(relation);
        if (metadata) result.push({ ...relation, ...metadata });
      }
    return result;
  }

  async relationExists(relation: RelationParts) {
    return !!(await this.provider(relation));
  }

  async getColumnsInRelation(relation: RelationParts) {
    const provider = await this.provider(relation);
    return provider?.schema.fields.map(({ name, type }) => ({ name, type: typeToString(type) })) ?? [];
  }

  async getColumnsInQuery(sql: string, sqlHeader?: string) {
    if (sqlHeader) await this.execute(sqlHeader);
    return columns(await this.query(sql));
  }

  async dropRelation(relation: RelationParts) {
    if (!(await this.relationExists(relation))) return;
    const name = this.renderRelation(relation);
    this.views!.checkDrop([name]);
    await this.store?.drop([name]);
    this.session.deregister(name);
    this.views!.forget([name]);
  }

  async renameRelation(from: RelationParts, to: RelationParts) {
    const source = this.renderRelation(from),
      target = this.renderRelation(to);
    const provider = await this.provider(from);
    if (!provider || (await this.relationExists(to))) throw new DbtError(`Cannot rename ${source} to ${target}`, { code: "INVALID_MODEL_CONFIG" });
    this.views!.checkDrop([source]);
    await this.ensureSchema(to.database ?? this.database, to.schema ?? this.schema);
    await this.store?.rename(source, target);
    this.session.register(target, provider);
    this.session.deregister(source);
    this.views!.rename(source, target);
  }

  async expandTargetColumnTypes(_from: RelationParts, _to: RelationParts) {
    // Arrow strings and binary columns have variable width.
  }

  async createSnapshot(_options: Parameters<DbtAdapter["createSnapshot"]>[0]) {
    throw new DbtError("Choose a table, view or incremental model for DataFusion", { code: "UNSUPPORTED_MATERIALIZATION" });
  }

  async execute(sql: string, options: { fetch?: boolean } = {}): Promise<QueryResult> {
    if (this.store) {
      const writes = this.session.state.parse(sql).some((statement) => !readStatement(statement));
      if (writes) throw new DbtError("Use dbt materializations for writes to a persistent DataFusion catalog", { code: "UNSUPPORTED_MATERIALIZATION" });
    }
    return queryResult(await this.session.script(sql), options.fetch === true);
  }

  private async query(sql: string) {
    const statements = this.session.state.parse(sql);
    if (statements.length !== 1 || statements[0]?.k !== "query" || !readStatement(statements[0]))
      throw new DbtError("A DataFusion model requires one SELECT query", { code: "INVALID_MODEL_CONFIG" });
    const frame = await this.session.sql(sql);
    validateColumns(frame);
    return frame;
  }

  private async publish(relation: RelationParts, frame: DataFrame, sql?: string) {
    await this.ensureSchema(relation.database ?? this.database, relation.schema ?? this.schema);
    const name = this.renderRelation(relation);
    const views = this.views!;
    if (sql !== undefined) {
      await views.replace(
        name,
        new ViewTable(frame.plan, sql),
        async () => {
          await this.store?.save(name, sql);
        },
        { sql, frame },
      );
      return;
    }
    if (this.store) {
      await this.store.save(name, frame, (stored, commit) => {
        if (stored.plan.kind !== "tableScan") throw new DbtError("Expected a DataFusion Arrow table", { code: "INVALID_MODEL_CONFIG" });
        return views.replace(name, stored.plan.source, commit);
      });
    } else {
      await views.replace(name, new MemTable(frame.schema, [await frame.collect()]));
    }
  }

  async createModel(options: Model) {
    const { materialized, sql, relation } = options;
    if (!["table", "view", "incremental"].includes(materialized) || options.contractEnforced) {
      throw new DbtError("DataFusion supports tables, views and incremental models with inferred schemas", { code: "UNSUPPORTED_MATERIALIZATION" });
    }
    if (options.sqlHeader) await this.execute(options.sqlHeader);
    let frame = await this.query(sql);
    if (materialized === "incremental") {
      const keys = incrementalKeys(options, frame);
      if (!options.fullRefresh && (await this.getRelationMetadata(relation))?.type === "table") {
        frame = await incremental(await this.session.table(this.renderRelation(relation)), frame, keys, options);
      } else if (options.incrementalStrategy === "merge") {
        frame = await keyedUpdates(frame, keys, options);
      }
    }
    await this.publish(relation, frame, materialized === "view" ? sql : undefined);
  }

  async loadSeed(options: Seed) {
    const frame = await readSeed(this.session, options);
    validateColumns(frame);
    await this.publish(options.relation, frame);
  }
}
