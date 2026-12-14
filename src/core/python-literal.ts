import { lookupPythonUnicodeName } from "./python-unicode-names.js";

export interface ParsedPythonLiteral {
  parsed: boolean;
  value?: unknown;
}

export class PythonTuple extends Array<unknown> {
  constructor(values: readonly unknown[] = []) {
    super();
    this.push(...values);
    Object.freeze(this);
  }

  override toString(): string {
    const values = Array.from(this, pythonLiteralString);
    return `(${values.join(", ")}${values.length === 1 ? "," : ""})`;
  }
}

export class PythonBytes extends Uint8Array {
  constructor(values: Iterable<number> = []) {
    super(Array.from(values, (value) => value & 0xff));
  }

  override toString(): string {
    const value = Array.from(this, (byte) => {
      if (byte === 9) return "\\t";
      if (byte === 10) return "\\n";
      if (byte === 13) return "\\r";
      if (byte === 92) return "\\\\";
      if (byte === 39) return "\\'";
      return byte >= 32 && byte <= 126 ? String.fromCharCode(byte) : `\\x${byte.toString(16).padStart(2, "0")}`;
    }).join("");
    return `b'${value}'`;
  }
}

export class PythonComplex {
  constructor(
    readonly real: number,
    readonly imag: number,
  ) {
    Object.freeze(this);
  }

  toString(): string {
    if (this.real === 0) return `${this.imag}j`;
    const sign = this.imag < 0 ? "-" : "+";
    return `(${this.real}${sign}${Math.abs(this.imag)}j)`;
  }
}

export class PythonEllipsis {
  toString(): string {
    return "Ellipsis";
  }
}

export const PYTHON_ELLIPSIS = Object.freeze(new PythonEllipsis());

function pythonNumberKey(value: number | bigint): string {
  if (typeof value === "bigint") return value.toString();
  if (!Number.isFinite(value)) throw new TypeError("Python numeric keys must be finite");
  return Number.isInteger(value) ? BigInt(value).toString() : value.toString();
}

function pythonHashKey(value: unknown): string {
  if (value === null) return "none";
  if (typeof value === "boolean") return `number:${value ? 1 : 0}`;
  if (typeof value === "number" || typeof value === "bigint") return `number:${pythonNumberKey(value)}`;
  if (typeof value === "string") return `string:${JSON.stringify(value)}`;
  if (value === PYTHON_ELLIPSIS) return "ellipsis";
  if (value instanceof PythonBytes) return `bytes:${Array.from(value, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  if (value instanceof PythonComplex) {
    if (value.imag === 0) return `number:${pythonNumberKey(value.real)}`;
    return `complex:${pythonNumberKey(value.real)}:${pythonNumberKey(value.imag)}`;
  }
  if (value instanceof PythonTuple) return `tuple:${JSON.stringify(Array.from(value, pythonHashKey))}`;
  throw new TypeError("Python set members and dictionary keys must be hashable");
}

export class PythonSet extends Set<unknown> {
  private readonly valuesByKey = new Map<string, unknown>();

  constructor(values: Iterable<unknown> = []) {
    super();
    for (const value of values) this.add(value);
  }

  override add(value: unknown): this {
    const key = pythonHashKey(value);
    if (!this.valuesByKey.has(key)) {
      this.valuesByKey.set(key, value);
      super.add(value);
    }
    return this;
  }

  override has(value: unknown): boolean {
    return this.valuesByKey.has(pythonHashKey(value));
  }

  override delete(value: unknown): boolean {
    const key = pythonHashKey(value);
    if (!this.valuesByKey.has(key)) return false;
    const storedValue = this.valuesByKey.get(key);
    this.valuesByKey.delete(key);
    return super.delete(storedValue);
  }

  override clear(): void {
    this.valuesByKey.clear();
    super.clear();
  }
}

export class PythonDictionary extends Map<unknown, unknown> {
  private readonly entriesByKey = new Map<string, [unknown, unknown]>();

  constructor(entries: Iterable<readonly [unknown, unknown]> = []) {
    super();
    for (const [key, value] of entries) this.set(key, value);
  }

  override set(key: unknown, value: unknown): this {
    const hashedKey = pythonHashKey(key);
    const existing = this.entriesByKey.get(hashedKey);
    if (existing) existing[1] = value;
    else {
      this.entriesByKey.set(hashedKey, [key, value]);
      super.set(hashedKey, true);
    }
    return this;
  }

  override get(key: unknown): unknown {
    return this.entriesByKey.get(pythonHashKey(key))?.[1];
  }

  override has(key: unknown): boolean {
    return this.entriesByKey.has(pythonHashKey(key));
  }

  override delete(key: unknown): boolean {
    const hashedKey = pythonHashKey(key);
    if (!this.entriesByKey.delete(hashedKey)) return false;
    return super.delete(hashedKey);
  }

  override clear(): void {
    this.entriesByKey.clear();
    super.clear();
  }

  override *entries(): MapIterator<[unknown, unknown]> {
    for (const [key, value] of this.entriesByKey.values()) yield [key, value];
  }

  override *keys(): MapIterator<unknown> {
    for (const [key] of this.entriesByKey.values()) yield key;
  }

  override *values(): MapIterator<unknown> {
    for (const [, value] of this.entriesByKey.values()) yield value;
  }

  override [Symbol.iterator](): MapIterator<[unknown, unknown]> {
    return this.entries();
  }

  override forEach(callbackfn: (value: unknown, key: unknown, map: Map<unknown, unknown>) => void, thisArg?: unknown): void {
    for (const [key, value] of this.entriesByKey.values()) callbackfn.call(thisArg, value, key, this);
  }
}

function pythonLiteralString(value: unknown): string {
  if (typeof value === "string") {
    const escaped = value.replaceAll("\\", "\\\\").replaceAll("'", "\\'").replaceAll("\n", "\\n").replaceAll("\r", "\\r").replaceAll("\t", "\\t");
    return `'${escaped}'`;
  }
  if (value === null) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  if (value === PYTHON_ELLIPSIS) return "Ellipsis";
  if (value instanceof PythonTuple || value instanceof PythonBytes || value instanceof PythonComplex) return String(value);
  if (Array.isArray(value)) return `[${value.map(pythonLiteralString).join(", ")}]`;
  if (value instanceof Set) return value.size === 0 ? "set()" : `{${[...value].map(pythonLiteralString).join(", ")}}`;
  if (value instanceof Map) return `{${[...value].map(([key, entry]) => `${pythonLiteralString(key)}: ${pythonLiteralString(entry)}`).join(", ")}}`;
  if (typeof value === "object" && value !== null) {
    return `{${Object.entries(value)
      .map(([key, entry]) => `${pythonLiteralString(key)}: ${pythonLiteralString(entry)}`)
      .join(", ")}}`;
  }
  return String(value);
}

export function pythonBooleanValue(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  const parsed = parsePythonLiteral(String(value).trim());
  return parsed.parsed && typeof parsed.value === "boolean" ? parsed.value : undefined;
}

export function pythonNumberValue(value: unknown): number | bigint | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "bigint") return value;
  const parsed = parsePythonLiteral(String(value).trim());
  return parsed.parsed && (typeof parsed.value === "bigint" || (typeof parsed.value === "number" && Number.isFinite(parsed.value))) ? parsed.value : undefined;
}

export function parsePythonLiteral(source: string): ParsedPythonLiteral {
  let index = 0;
  const skipWhitespace = (): void => {
    while (/\s/.test(source[index] ?? "")) index += 1;
  };
  const readString = (raw: boolean, bytes: boolean): string => {
    const quote = source[index];
    if (quote !== "'" && quote !== '"') throw new Error("Expected a string literal");
    const triple = source.slice(index, index + 3) === quote.repeat(3);
    index += triple ? 3 : 1;
    let value = "";
    while (index < source.length) {
      if (source.slice(index, index + (triple ? 3 : 1)) === quote.repeat(triple ? 3 : 1)) {
        index += triple ? 3 : 1;
        return value;
      }
      const character = source[index] ?? "";
      index += 1;
      if (character === "\\") {
        const escaped = source[index] ?? "";
        if (!escaped) throw new Error("Unterminated string escape");
        index += 1;
        if (raw) {
          value += `\\${escaped}`;
          continue;
        }
        if (escaped === "\n") continue;
        if (escaped === "\r") {
          if (source[index] === "\n") index += 1;
          continue;
        }
        if (bytes && (escaped === "u" || escaped === "U" || escaped === "N")) {
          value += `\\${escaped}`;
          continue;
        }
        if (escaped === "N") {
          if (source[index] !== "{") throw new Error("Malformed Unicode name escape");
          const closingBrace = source.indexOf("}", index + 1);
          if (closingBrace < 0) throw new Error("Malformed Unicode name escape");
          const namedValue = lookupPythonUnicodeName(source.slice(index + 1, closingBrace));
          if (namedValue === undefined) throw new Error("Unknown Unicode character name");
          value += namedValue;
          index = closingBrace + 1;
          continue;
        }
        const simpleEscapes: Record<string, string> = {
          a: "\x07",
          b: "\b",
          f: "\f",
          n: "\n",
          r: "\r",
          t: "\t",
          v: "\x0b",
          "\\": "\\",
          "'": "'",
          '"': '"',
        };
        if (Object.hasOwn(simpleEscapes, escaped)) {
          value += simpleEscapes[escaped];
          continue;
        }
        if (escaped === "x" || escaped === "u" || escaped === "U") {
          const width = escaped === "x" ? 2 : escaped === "u" ? 4 : 8;
          const digits = source.slice(index, index + width);
          if (digits.length !== width || !/^[\da-fA-F]+$/.test(digits)) throw new Error("Invalid unicode escape");
          const point = Number.parseInt(digits, 16);
          if (point > 0x10ffff) throw new Error("Invalid unicode code point");
          value += String.fromCodePoint(point);
          index += width;
          continue;
        }
        if (/[0-7]/.test(escaped)) {
          let digits = escaped;
          while (digits.length < 3 && /[0-7]/.test(source[index] ?? "")) {
            digits += source[index] ?? "";
            index += 1;
          }
          value += String.fromCodePoint(Number.parseInt(digits, 8));
          continue;
        }
        value += `\\${escaped}`;
        continue;
      }
      if (!triple && (character === "\n" || character === "\r")) throw new Error("Newline in string literal");
      if (bytes && character.codePointAt(0)! > 0x7f) throw new Error("Non-ASCII character in bytes literal");
      value += character;
    }
    throw new Error("Unterminated string literal");
  };
  const isPythonStringStart = (): boolean => {
    if (source[index] === "'" || source[index] === '"') return true;
    let end = index;
    while (/[rRuUbB]/.test(source[end] ?? "")) end += 1;
    const prefix = source.slice(index, end).toLowerCase();
    return ["r", "u", "b", "br", "rb"].includes(prefix) && (source[end] === "'" || source[end] === '"');
  };
  const readStringToken = (): { kind: "text"; value: string } | { kind: "bytes"; value: PythonBytes } => {
    let end = index;
    while (/[rRuUbB]/.test(source[end] ?? "")) end += 1;
    const prefix = source.slice(index, end).toLowerCase();
    const hasQuote = source[end] === "'" || source[end] === '"';
    if (!hasQuote || (prefix !== "" && !["r", "u", "b", "br", "rb"].includes(prefix))) {
      throw new Error("Invalid string prefix");
    }
    index = end;
    const value = readString(prefix.includes("r"), prefix.includes("b"));
    if (!prefix.includes("b")) return { kind: "text", value };
    return { kind: "bytes", value: new PythonBytes(Array.from(value, (character) => character.codePointAt(0)!)) };
  };
  const readStringLiterals = (): string | PythonBytes => {
    const first = readStringToken();
    const parts = [first.value];
    while (true) {
      const previous = index;
      skipWhitespace();
      if (!isPythonStringStart()) {
        index = previous;
        break;
      }
      const next = readStringToken();
      if (next.kind !== first.kind) throw new Error("Cannot mix bytes and text literals");
      parts.push(next.value);
    }
    if (first.kind === "text") return (parts as string[]).join("");
    return new PythonBytes((parts as PythonBytes[]).flatMap((part) => Array.from(part)));
  };
  const readNumber = (): number | bigint | PythonComplex => {
    const remainder = source.slice(index);
    const match = remainder.match(
      /^[+-]?(?:0[xX][\da-fA-F](?:_?[\da-fA-F])*|0[oO][0-7](?:_?[0-7])*|0[bB][01](?:_?[01])*|(?:(?:0|[1-9](?:_?\d)*)(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?)/,
    );
    if (!match) throw new Error("Invalid number literal");
    const token = match[0];
    const following = remainder[token.length] ?? "";
    const imaginarySuffix = following === "j" || following === "J";
    if (/[\w.]/.test(following) && !imaginarySuffix) throw new Error("Invalid number literal");
    const normalized = token.replaceAll("_", "");
    const isRadixInteger = /^[-+]?(?:0[xX]|0[oO]|0[bB])/.test(normalized);
    if (imaginarySuffix) {
      if (isRadixInteger) throw new Error("Invalid complex literal");
      const imaginary = Number(normalized);
      if (!Number.isFinite(imaginary)) throw new Error("Invalid complex literal");
      index += token.length + 1;
      return new PythonComplex(0, imaginary);
    }
    index += token.length;
    if (!isRadixInteger && /[.eE]/.test(normalized)) {
      const number = Number(normalized);
      if (!Number.isFinite(number)) throw new Error("Invalid number literal");
      return number;
    }
    const sign = normalized.startsWith("-") ? -1n : 1n;
    const unsigned = normalized.replace(/^[+-]/, "");
    const integer = BigInt(unsigned) * sign;
    return integer <= BigInt(Number.MAX_SAFE_INTEGER) && integer >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(integer) : integer;
  };
  const readNumericValue = (): number | bigint | PythonComplex => {
    const first = readNumber();
    if (first instanceof PythonComplex) return first;
    const firstEnd = index;
    skipWhitespace();
    const operator = source[index];
    if (operator !== "+" && operator !== "-") return first;
    index += 1;
    skipWhitespace();
    try {
      const second = readNumber();
      if (second instanceof PythonComplex) {
        const real = Number(first);
        if (!Number.isFinite(real)) throw new Error("Invalid complex literal");
        return new PythonComplex(real, operator === "-" ? -second.imag : second.imag);
      }
    } catch {}
    index = firstEnd;
    return first;
  };
  const parseValue = (): unknown => {
    skipWhitespace();
    const character = source[index] ?? "";
    if (isPythonStringStart()) return readStringLiterals();
    if (character === "[") return parseSequence("[", "]", false);
    if (character === "(") return parseSequence("(", ")", true);
    if (character === "{") return parseMappingOrSet();
    if (source.startsWith("set()", index)) {
      index += 5;
      return new PythonSet();
    }
    for (const [name, value] of [
      ["True", true],
      ["False", false],
      ["None", null],
    ] as const) {
      if (source.startsWith(name, index) && !/[\w]/.test(source[index + name.length] ?? "")) {
        index += name.length;
        return value;
      }
    }
    if (source.startsWith("...", index)) {
      index += 3;
      return PYTHON_ELLIPSIS;
    }
    return readNumericValue();
  };
  const parseSequence = (open: string, close: string, tuple: boolean): unknown => {
    if (source[index] !== open) throw new Error("Invalid sequence literal");
    index += 1;
    skipWhitespace();
    if (source[index] === close) {
      index += 1;
      return tuple ? new PythonTuple() : [];
    }
    const values: unknown[] = [];
    let hasComma = false;
    while (index < source.length) {
      values.push(parseValue());
      skipWhitespace();
      if (source[index] === close) {
        index += 1;
        if (!tuple) return values;
        return values.length === 1 && !hasComma ? values[0] : new PythonTuple(values);
      }
      if (source[index] !== ",") throw new Error("Invalid sequence separator");
      hasComma = true;
      index += 1;
      skipWhitespace();
      if (source[index] === close) {
        index += 1;
        return tuple ? new PythonTuple(values) : values;
      }
    }
    throw new Error("Unterminated sequence literal");
  };
  const parseMappingOrSet = (): unknown => {
    index += 1;
    skipWhitespace();
    if (source[index] === "}") {
      index += 1;
      return {};
    }
    const first = parseValue();
    skipWhitespace();
    if (source[index] === ":") {
      const entries: Array<[unknown, unknown]> = [[first, parseMappingValue()]];
      while (true) {
        skipWhitespace();
        if (source[index] === "}") {
          index += 1;
          return pythonMapping(entries);
        }
        if (source[index] !== ",") throw new Error("Invalid mapping separator");
        index += 1;
        skipWhitespace();
        if (source[index] === "}") {
          index += 1;
          return pythonMapping(entries);
        }
        const key = parseValue();
        skipWhitespace();
        if (source[index] !== ":") throw new Error("Invalid mapping entry");
        entries.push([key, parseMappingValue()]);
      }
    }
    const result = new PythonSet([first]);
    while (true) {
      skipWhitespace();
      if (source[index] === "}") {
        index += 1;
        return result;
      }
      if (source[index] !== ",") throw new Error("Invalid set separator");
      index += 1;
      skipWhitespace();
      if (source[index] === "}") {
        index += 1;
        return result;
      }
      result.add(parseValue());
    }
  };
  const parseMappingValue = (): unknown => {
    index += 1;
    return parseValue();
  };
  const pythonMapping = (entries: Array<[unknown, unknown]>): unknown => {
    if (entries.every(([key]) => typeof key === "string")) {
      const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (const [key, value] of entries) result[key as string] = value;
      return result;
    }
    return new PythonDictionary(entries);
  };
  try {
    const value = parseValue();
    skipWhitespace();
    return index === source.length ? { parsed: true, value } : { parsed: false };
  } catch {
    return { parsed: false };
  }
}
