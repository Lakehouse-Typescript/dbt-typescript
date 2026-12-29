import type { DataFrame } from "datafusion-typescript";
import { vectorValues } from "datafusion-typescript/arrow";
import { columns } from "./models.js";

export async function queryResult(frame: DataFrame, fetch = true) {
  const rows: unknown[][] = [];
  let rowCount = 0;
  for await (const batch of frame.batches()) {
    if (fetch) {
      const vectors = batch.columns.map((vector) => vectorValues(vector, { integers: "bigint", dates: "string" }));
      for (let i = 0; i < batch.numRows; i++) rows.push(vectors.map((values) => values[i]));
    }
    rowCount += batch.numRows;
  }
  return { columns: [...frame.columns], columnTypes: columns(frame).map((c) => c.type), rows, rowCount };
}
