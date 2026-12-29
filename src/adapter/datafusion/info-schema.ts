import path from "node:path";
import { col, type DataFrame, DataType, Field, Schema, SessionContext } from "datafusion-typescript";
import type { ViewDefinition } from "../../project/info-schema.js";

const history = new Set(["invocations", "run_results", "freshness", "adapter_queries"]);

function valueOf(value: unknown, type: string): unknown {
  if (value == null) return null;
  if (type === "JSON") return JSON.stringify(value) ?? "null";
  if (type === "VARCHAR[]") return Array.isArray(value) ? value.map(String) : [];
  if (type === "BOOLEAN") return value === true || value === "true";
  if (type === "INTEGER") return Number.isSafeInteger(Number(value)) ? Number(value) : null;
  if (type === "DOUBLE") return Number.isFinite(Number(value)) ? Number(value) : null;
  if (type === "TIMESTAMP") return String(value);
  return typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
}

function fieldType(type: string, values: unknown[]): DataType {
  if (type === "VARCHAR[]") return DataType.List(DataType.Utf8);
  if (type === "BOOLEAN") return DataType.Boolean;
  if (type === "DOUBLE") return DataType.Float64;
  if (type === "TIMESTAMP") return DataType.Timestamp("Microsecond");
  if (type === "INTEGER") {
    return values.some((value) => typeof value === "number" && (value < -2147483648 || value > 2147483647)) ? DataType.Int64 : DataType.Int32;
  }
  return DataType.Utf8;
}

function frameFor(session: SessionContext, view: ViewDefinition, columnType: (name: string) => string): DataFrame {
  const columns: Record<string, unknown[]> = {};
  const fields = view.columns.map((name) => {
    const type = view.columnTypes?.[name] ?? columnType(name);
    const values = view.rows.map((row) => valueOf(row[name], type));
    columns[name] = values;
    return new Field(name, fieldType(type, values));
  });
  return session.fromColumns(columns, new Schema(fields));
}

export async function writeDataFusionInformationSchema(
  directory: string,
  namespaces: Array<[string, Map<string, ViewDefinition>]>,
  columnType: (name: string) => string,
  existing: ReadonlySet<string>,
  invocationId?: string,
): Promise<void> {
  const session = new SessionContext();
  try {
    for (const [namespace, views] of namespaces) {
      for (const [name, view] of views) {
        const artifact = `${namespace}.${name}.parquet`;
        const output = path.join(directory, artifact);
        let frame: DataFrame;
        if (namespace === "dbt_rt" && name === "run_results_latest") {
          const results = await session.readParquet(path.join(directory, "dbt_rt.run_results.parquet"));
          frame = results.distinctOn(["unique_id"], () => [col("created_at").desc({ nulls: "last" }), col("invocation_id").desc()]);
        } else {
          frame = frameFor(session, view, columnType);
          if (namespace === "dbt_rt" && history.has(name) && existing.has(artifact) && invocationId !== undefined) {
            let prior = await session.readParquet(output);
            // Earlier artifacts inferred some elapsed times as fixed-scale decimals.
            const doubles = frame.schema.fields.filter(
              ({ name, type }) => type.kind === "Float64" && prior.schema.field(name)?.type.kind.startsWith("Decimal"),
            );
            if (doubles.length) prior = prior.withColumns(() => Object.fromEntries(doubles.map(({ name, type }) => [name, col(name).cast(type)])));
            frame = prior.filter(col("invocation_id").isDistinctFrom(invocationId)).unionByName(frame);
          }
        }
        // The local Parquet sink stages its output until the full query succeeds.
        await frame.writeParquet(output);
      }
    }
  } finally {
    await session.close();
  }
}
