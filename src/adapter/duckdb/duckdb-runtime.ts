import type { DuckDBInstance } from "@duckdb/node-api";
import { DbtError } from "../../core/errors.js";

export async function createDuckDbInstance(
  ...args: Parameters<typeof DuckDBInstance.create>
): Promise<DuckDBInstance> {
  let duckdb: typeof import("@duckdb/node-api");
  try {
    duckdb = await import("@duckdb/node-api");
  } catch (error) {
    const failure = error as NodeJS.ErrnoException;
    if (failure.code === "ERR_MODULE_NOT_FOUND" && failure.message.includes("@duckdb/node-api")) {
      throw new DbtError("Install @duckdb/node-api to use DuckDB", { code: "MISSING_ADAPTER_DEPENDENCY", cause: error });
    }
    throw error;
  }
  return duckdb.DuckDBInstance.create(...args);
}
