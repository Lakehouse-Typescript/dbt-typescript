function integerColumnType(columnType: string | undefined): boolean {
  const normalized = columnType?.toUpperCase().replaceAll(" ", "") ?? "";
  return /^(?:U?TINYINT|U?SMALLINT|U?INT|U?INTEGER|U?BIGINT|U?HUGEINT|INT(?:2|4|8|16|32|64|128)?|UINT(?:8|16|32|64|128)|SERIAL(?:2|4|8)?|BIGSERIAL|OID)$/.test(
    normalized,
  );
}

function normalizeQueryValue(value: unknown, columnType: string | undefined, json: boolean): unknown {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "bigint") {
    if (json) return value.toString();
    const numericValue = Number(value);
    return Number.isSafeInteger(numericValue) ? numericValue : value.toString();
  }
  if (!json && typeof value === "string" && integerColumnType(columnType) && /^[-+]?\d+$/.test(value)) {
    const numericValue = Number(value);
    if (Number.isSafeInteger(numericValue)) return numericValue;
  }
  return value;
}

function queryRows(columns: string[], rows: unknown[][], columnTypes: string[] | undefined, json: boolean): Array<Record<string, unknown>> {
  return rows.map((row) => Object.fromEntries(columns.map((column, index) => [column, normalizeQueryValue(row[index], columnTypes?.[index], json)])));
}

export function queryRowsForTable(columns: string[], rows: unknown[][], columnTypes?: string[]): Array<Record<string, unknown>> {
  return queryRows(columns, rows, columnTypes, false);
}

export function queryRowsForJson(columns: string[], rows: unknown[][], columnTypes?: string[]): Array<Record<string, unknown>> {
  return queryRows(columns, rows, columnTypes, true);
}
