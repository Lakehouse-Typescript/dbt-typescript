import type { DataFrame, LogicalPlan, SessionContext, TableProvider } from "datafusion-typescript";
import { nodes, TableRef, ViewTable } from "datafusion-typescript/engine";
import { DbtError } from "../../core/errors.js";

export const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
export const qualify = (catalog: string, schema: string, table: string) => [catalog, schema, table].map(quote).join(".");

interface View {
  sql: string;
  plan: LogicalPlan;
  inputs: Set<string>;
}

// DataFusion plans capture table providers. Keep the graph for the lifetime of the
// session so a later, selective dbt run can refresh just the affected plans.
const sessions = new WeakMap<SessionContext, Map<string, View>>();

export class ManagedViews {
  private readonly views: Map<string, View>;

  constructor(private readonly session: SessionContext) {
    this.views = sessions.get(session) ?? new Map();
    sessions.set(session, this.views);
  }

  private inputs(frame: DataFrame): Set<string> {
    const names = new Set<string>();
    // DataFusion inlines each view plan under its SQL alias. Object identity
    // distinguishes the actual view from a CTE or alias with the same name.
    const plans = new Map([...this.views].map(([name, view]) => [view.plan, name]));
    nodes.visitPlan(frame.plan, (node) => {
      const direct = plans.get(node);
      if (direct) {
        names.add(direct);
        return false;
      }
      if (node.kind !== "tableScan") return;
      const ref = this.session.state.resolve(node.table);
      names.add(qualify(ref.catalog!, ref.schema!, ref.table));
    });
    return names;
  }

  private downstream(name: string): string[] {
    const consumers = new Map<string, string[]>();
    for (const [view, { inputs }] of this.views)
      for (const input of inputs) {
        const list = consumers.get(input);
        if (list) list.push(view);
        else consumers.set(input, [view]);
      }
    const seen = new Set<string>();
    const order: string[] = [];
    const visit = (key: string) => {
      if (seen.has(key)) return;
      seen.add(key);
      for (const view of consumers.get(key) ?? []) visit(view);
      if (key !== name) order.push(key);
    };
    visit(name);
    return order.reverse();
  }

  checkDrop(names: string[]) {
    const removed = new Set(names);
    for (const [view, { inputs }] of this.views) {
      if (!removed.has(view) && names.some((name) => inputs.has(name))) {
        throw new DbtError(`Drop or rebuild dependent view ${view} first`, { code: "INVALID_MODEL_CONFIG" });
      }
    }
  }

  forget(names: string[]) {
    for (const name of names) this.views.delete(name);
  }

  rename(from: string, to: string) {
    const view = this.views.get(from);
    if (view) {
      this.views.delete(from);
      this.views.set(to, view);
    }
  }

  async restore(definitions: Map<string, string>) {
    // A rebuilt view may appear after its children in storage.
    const pending = new Map(definitions);
    while (pending.size) {
      const before = pending.size;
      let failure: unknown;
      for (const [name, sql] of pending) {
        try {
          const frame = await this.session.sql(sql);
          this.session.register(name, new ViewTable(frame.plan, sql));
          this.views.set(name, { sql, plan: frame.plan, inputs: this.inputs(frame) });
          pending.delete(name);
        } catch (error) {
          failure = error;
        }
      }
      if (pending.size === before) throw failure;
    }
  }

  async replace(name: string, provider: TableProvider, commit?: () => void | Promise<void>, view?: { sql: string; frame: DataFrame }) {
    const downstream = this.downstream(name);
    const inputs = view && this.inputs(view.frame);
    if (inputs && [name, ...downstream].some((key) => inputs.has(key)))
      throw new DbtError(`Circular DataFusion view ${name}`, { code: "INVALID_MODEL_CONFIG" });
    const previous = new Map<string, TableProvider | undefined>();
    const replace = async (key: string, value: TableProvider) => {
      const ref = TableRef.parse(key);
      previous.set(key, await this.session.state.schema(ref).table(ref.table));
      this.session.register(key, value);
    };
    const rebound = new Map<string, LogicalPlan>();
    let done = false;
    try {
      await replace(name, provider);
      for (const key of downstream) {
        const { sql } = this.views.get(key)!;
        const frame = await this.session.sql(sql);
        await replace(key, new ViewTable(frame.plan, sql));
        rebound.set(key, frame.plan);
      }
      await commit?.();
      for (const [key, plan] of rebound) this.views.get(key)!.plan = plan;
      if (view && inputs) this.views.set(name, { sql: view.sql, plan: view.frame.plan, inputs });
      else this.views.delete(name);
      done = true;
    } finally {
      if (!done)
        for (const [key, old] of previous) {
          if (old) this.session.register(key, old);
          else this.session.deregister(key);
        }
    }
  }
}
