import { createReadStream } from "node:fs";
import { DbtError } from "../core/errors.js";

function escapedToken(input: string, index: number, quote: string, escape: string): string | undefined {
  if (!input.startsWith(escape, index)) return undefined;
  const next = index + escape.length;
  if (input.startsWith(quote, next)) return quote;
  if (escape !== quote && input.startsWith(escape, next)) return escape;
  return undefined;
}

export function parseSeedCsvRows(source: string, delimiter: string, quote: string, escape: string): string[][] {
  if (!delimiter || !quote || !escape) throw new DbtError("Seed delimiter, quote, and escape values must be non-empty", { code: "INVALID_SEED_CSV" });
  const input = source.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let rowStarted = false;

  for (let index = 0; index < input.length; ) {
    const character = input[index] ?? "";
    const next = input[index + 1] ?? "";
    if (quoted) {
      const token = escapedToken(input, index, quote, escape);
      if (token !== undefined) {
        field += token;
        index += escape.length + token.length;
      } else if (input.startsWith(quote, index)) {
        quoted = false;
        index += quote.length;
      } else {
        field += character;
        index += 1;
      }
      continue;
    }

    if (character !== "\n" && character !== "\r") rowStarted = true;
    if (field.length === 0 && input.startsWith(quote, index)) {
      quoted = true;
      index += quote.length;
    } else if (input.startsWith(delimiter, index)) {
      row.push(field);
      field = "";
      index += delimiter.length;
    } else if (character === "\n" || character === "\r") {
      row.push(field);
      field = "";
      if (rowStarted) rows.push(row);
      row = [];
      rowStarted = false;
      index += character === "\r" && next === "\n" ? 2 : 1;
    } else {
      field += character;
      index += 1;
    }
  }

  if (quoted) throw new DbtError("Seed CSV contains an unclosed quoted field", { code: "INVALID_SEED_CSV" });
  if (rowStarted || field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

export function trimTrailingEmptySeedColumns(rows: string[][], hasHeader: boolean): boolean {
  if (!hasHeader || rows.length === 0) return false;
  const header = rows[0] ?? [];
  let changed = false;
  while (header.length > 0 && header.at(-1) === "") {
    header.pop();
    changed = true;
  }
  const columnCount = header.length;
  for (const row of rows.slice(1)) {
    while (row.length > columnCount && row.at(-1) === "") {
      row.pop();
      changed = true;
    }
  }
  return changed;
}

export async function seedCsvNeedsNormalization(filePath: string, delimiter: string, quote: string, escape: string): Promise<boolean> {
  if (!delimiter || !quote || !escape) return false;
  const stream = createReadStream(filePath, { encoding: "utf8" });
  const maxTokenLength = Math.max(delimiter.length, escape.length * 2, escape.length + quote.length, 2);
  let buffered = "";
  let index = 0;
  let quoted = false;
  let fieldHasContent = false;
  let rowStarted = false;
  let rowFields: boolean[] = [];
  let rowIndex = 0;
  let expectedColumns = 0;
  let needsNormalization = false;

  const finishRow = (): void => {
    if (!rowStarted) return;
    rowFields.push(!fieldHasContent);
    let length = rowFields.length;
    if (rowIndex === 0) {
      while (length > 0 && rowFields[length - 1]) {
        length -= 1;
        needsNormalization = true;
      }
      expectedColumns = length;
    } else {
      while (length > expectedColumns && rowFields[length - 1]) {
        length -= 1;
        needsNormalization = true;
      }
    }
    rowIndex += 1;
    rowFields = [];
    fieldHasContent = false;
    rowStarted = false;
  };

  const consume = (final: boolean): void => {
    const limit = final ? buffered.length : Math.max(0, buffered.length - maxTokenLength);
    while (index < limit) {
      const character = buffered[index] ?? "";
      const next = buffered[index + 1] ?? "";
      if (quoted) {
        const token = escapedToken(buffered, index, quote, escape);
        if (token !== undefined) {
          fieldHasContent = true;
          index += escape.length + token.length;
        } else if (buffered.startsWith(quote, index)) {
          quoted = false;
          index += quote.length;
        } else {
          fieldHasContent = true;
          index += 1;
        }
        continue;
      }

      if (character !== "\n" && character !== "\r") rowStarted = true;
      if (!fieldHasContent && buffered.startsWith(quote, index)) {
        quoted = true;
        index += quote.length;
      } else if (buffered.startsWith(delimiter, index)) {
        rowFields.push(!fieldHasContent);
        fieldHasContent = false;
        index += delimiter.length;
      } else if (character === "\n" || character === "\r") {
        finishRow();
        index += character === "\r" && next === "\n" ? 2 : 1;
      } else {
        fieldHasContent = true;
        index += 1;
      }
    }
  };

  let firstChunk = true;
  for await (const chunk of stream) {
    buffered += firstChunk ? String(chunk).replace(/^\uFEFF/, "") : String(chunk);
    firstChunk = false;
    consume(false);
    buffered = buffered.slice(index);
    index = 0;
  }
  consume(true);
  if (!quoted) finishRow();
  return needsNormalization;
}

function csvField(value: string, delimiter: string, quote: string, escape: string): string {
  // A value ending in "|" would merge with the start of a "||" delimiter.
  const needsDelimiterQuotes = delimiter.length === 1 ? value.includes(delimiter) : (value + delimiter).indexOf(delimiter) < value.length;
  if (!needsDelimiterQuotes && !value.includes(quote) && !value.includes(escape) && !/[\r\n]/.test(value) && value.trim() === value) return value;
  const literal = escape === quote ? value : value.replaceAll(escape, () => escape + escape);
  const escaped = literal.replaceAll(quote, () => escape + quote);
  return `${quote}${escaped}${quote}`;
}

function serializeSeedCsvRows(rows: string[][], source: string, delimiter: string, quote: string, escape: string): string {
  const lineEnding = source.includes("\r\n") ? "\r\n" : source.includes("\r") ? "\r" : "\n";
  const body = rows
    .map((row) => {
      if (row.length === 1 && row[0] === "") return quote + quote;
      return row.map((field) => csvField(field, delimiter, quote, escape)).join(delimiter);
    })
    .join(lineEnding);
  return source.endsWith("\n") || source.endsWith("\r") ? body + lineEnding : body;
}

export function serializeSeedCsvTable(rows: string[][], delimiter: string, quote: string, escape: string): string {
  if (!delimiter || !quote || !escape) throw new DbtError("Seed delimiter, quote, and escape values must be non-empty", { code: "INVALID_SEED_CSV" });
  return serializeSeedCsvRows(rows, "\n", delimiter, quote, escape);
}

export function normalizeSeedCsv(source: string, delimiter: string, quote: string, escape: string): string | undefined {
  if (!delimiter || !quote || !escape) return undefined;
  const rows = parseSeedCsvRows(source, delimiter, quote, escape);
  if (!trimTrailingEmptySeedColumns(rows, true)) return undefined;
  return serializeSeedCsvRows(rows, source, delimiter, quote, escape);
}
