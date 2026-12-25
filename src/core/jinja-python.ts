import nunjucks from "nunjucks";

const tupleMarker = Symbol("jinja tuple");
type JinjaTuple = unknown[] & { [tupleMarker]?: true };

function mapping(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function jinjaTuple(values: unknown[]): unknown[] {
  Object.defineProperty(values, tupleMarker, { value: true });
  return values;
}

function isTuple(value: unknown): value is JinjaTuple {
  return Array.isArray(value) && (value as JinjaTuple)[tupleMarker] === true;
}

function iterable(value: unknown): unknown[] {
  if (typeof value === "string") return Array.from(value);
  if (value instanceof Map) return [...value.keys()];
  if (mapping(value)) return Object.keys(value);
  if (value !== null && value !== undefined && typeof (value as { [Symbol.iterator]?: unknown })[Symbol.iterator] === "function") {
    return [...(value as Iterable<unknown>)];
  }
  throw new TypeError("Expected an iterable");
}

function quote(value: string): string {
  const delimiter = value.includes("'") && !value.includes('"') ? '"' : "'";
  return (
    delimiter +
    value
      .replaceAll("\\", "\\\\")
      .replaceAll(delimiter, "\\" + delimiter)
      .replaceAll("\n", "\\n")
      .replaceAll("\r", "\\r")
      .replaceAll("\t", "\\t") +
    delimiter
  );
}

function representation(value: unknown, active = new Set<object>()): string {
  if (typeof value === "string") return quote(value);
  if (value === undefined) return "Undefined";
  if (value === null) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "number" && Object.is(value, -0)) return "-0.0";
  if (typeof value !== "object") return String(value);
  if (active.has(value)) return "...";
  active.add(value);
  try {
    if (Array.isArray(value)) {
      const contents = value.map((item) => representation(item, active)).join(", ");
      return isTuple(value) ? "(" + contents + (value.length === 1 ? "," : "") + ")" : "[" + contents + "]";
    }
    if (value instanceof Set) {
      return value.size ? "{" + [...value].map((item) => representation(item, active)).join(", ") + "}" : "set()";
    }
    const entries = value instanceof Map ? [...value.entries()] : mapping(value) ? Object.entries(value) : undefined;
    if (entries) {
      return "{" + entries.map(([key, item]) => representation(key, active) + ": " + representation(item, active)).join(", ") + "}";
    }
    return String(value);
  } finally {
    active.delete(value);
  }
}

export function jinjaPythonText(value: unknown, float = false): unknown {
  if (value instanceof nunjucks.runtime.SafeString) return value;
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value) || value instanceof Map || value instanceof Set || mapping(value) || value === null || typeof value === "boolean")
    return representation(value);
  if (typeof value === "number" && Object.is(value, -0)) return "-0.0";
  if (float && typeof value === "number" && Number.isInteger(value) && Math.abs(value) < 1e16) return value.toFixed(1);
  return value;
}

export function jinjaPythonLookup(value: unknown, key: unknown): unknown {
  if (value === null || value === undefined) return undefined;
  if ((typeof value === "string" || Array.isArray(value)) && typeof key === "number" && Number.isInteger(key)) {
    const items = typeof value === "string" ? Array.from(value) : value;
    return items[key < 0 ? items.length + key : key];
  }
  if (typeof key === "string" && (mapping(value) || value instanceof Map)) {
    const entries = () => (value instanceof Map ? [...value.entries()] : Object.entries(value));
    const has = (item: unknown) => (value instanceof Map ? value.has(item) : typeof item === "string" && Object.hasOwn(value, item));
    const get = (item: unknown) => (value instanceof Map ? value.get(item) : value[String(item)]);
    if (has(key)) {
      const result = get(key);
      return typeof result === "function" ? result.bind(value) : result;
    }
    switch (key) {
      case "items":
        return () => entries().map((entry) => jinjaTuple(entry));
      case "keys":
        return () => entries().map(([name]) => name);
      case "values":
        return () => entries().map(([, item]) => item);
      case "get":
        return (item: unknown, fallback: unknown = null) => (has(item) ? get(item) : fallback);
      case "copy":
        return () => (value instanceof Map ? new Map(value) : { ...value });
      case "update":
        return (other: unknown) => {
          const additions = other instanceof Map ? [...other.entries()] : mapping(other) ? Object.entries(other) : iterable(other);
          for (const entry of additions) {
            if (!Array.isArray(entry) || entry.length !== 2) throw new TypeError("Expected key and value pairs");
            if (value instanceof Map) value.set(entry[0], entry[1]);
            else Object.defineProperty(value, String(entry[0]), { value: entry[1], enumerable: true, writable: true, configurable: true });
          }
          return null;
        };
    }
  }
  if (typeof value === "string" && typeof key === "string") {
    switch (key) {
      case "upper":
        return () => value.toUpperCase();
      case "lower":
        return () => value.toLowerCase();
      case "strip":
        return (chars?: string) => stripCharacters(value, chars, true, true);
      case "lstrip":
        return (chars?: string) => stripCharacters(value, chars, true, false);
      case "rstrip":
        return (chars?: string) => stripCharacters(value, chars, false, true);
      case "startswith":
        return (prefix: string | string[]) => (Array.isArray(prefix) ? prefix.some((item) => value.startsWith(item)) : value.startsWith(prefix));
      case "endswith":
        return (suffix: string | string[]) => (Array.isArray(suffix) ? suffix.some((item) => value.endsWith(item)) : value.endsWith(suffix));
      case "join":
        return (items: unknown) => {
          const parts = iterable(items);
          if (!parts.every((item) => typeof item === "string")) throw new TypeError("Expected strings for join");
          return parts.join(value);
        };
      case "split":
        return (separator?: string | null) =>
          separator === undefined || separator === null ? value.trim().split(/\s+/u).filter(Boolean) : value.split(separator);
      case "replace":
        return (old: string, replacement: string, count = -1) => {
          if (count < 0) return value.replaceAll(old, replacement);
          let result = value;
          let offset = 0;
          for (let index = 0; index < count; index += 1) {
            const position = result.indexOf(old, offset);
            if (position < 0) break;
            result = result.slice(0, position) + replacement + result.slice(position + old.length);
            offset = position + replacement.length + Number(old.length === 0);
          }
          return result;
        };
    }
  }
  if (Array.isArray(value) && key === "extend")
    return (items: unknown) => {
      value.push(...iterable(items));
      return null;
    };
  const runtime = (
    nunjucks as unknown as {
      runtime: { memberLookup(object: unknown, key: unknown): unknown };
    }
  ).runtime;
  return runtime.memberLookup(value, key);
}

function stripCharacters(value: string, chars: string | undefined, left: boolean, right: boolean): string {
  if (chars === undefined) return left && right ? value.trim() : left ? value.trimStart() : value.trimEnd();
  const allowed = new Set(Array.from(chars));
  const points = Array.from(value);
  let start = 0;
  let end = points.length;
  while (left && start < end && allowed.has(points[start]!)) start += 1;
  while (right && end > start && allowed.has(points[end - 1]!)) end -= 1;
  return points.slice(start, end).join("");
}

export function jinjaPythonModulo(left: unknown, right: unknown): unknown {
  if (typeof left === "number" && typeof right === "number") {
    if (right === 0) throw new RangeError("Modulo by zero");
    const remainder = left % right;
    return remainder !== 0 && remainder < 0 !== right < 0 ? remainder + right : remainder;
  }
  if (typeof left === "bigint" && typeof right === "bigint") {
    const remainder = left % right;
    return remainder !== 0n && remainder < 0n !== right < 0n ? remainder + right : remainder;
  }
  if (typeof left !== "string") throw new TypeError("Unsupported modulo operands");
  const positional = isTuple(right) ? [...right] : [right];
  let index = 0;
  const formatted = left.replace(
    /%(?:\(([^)]+)\))?([-+ #0]*)(\d+)?(?:\.(\d+))?([diouxXeEfFgGcrsa%])/gu,
    (_match, name: string | undefined, flags: string, widthText: string | undefined, precisionText: string | undefined, kind: string) => {
      if (kind === "%") return "%";
      let value: unknown;
      if (name !== undefined) {
        if (right instanceof Map && right.has(name)) value = right.get(name);
        else if (mapping(right) && Object.hasOwn(right, name)) value = right[name];
        else throw new TypeError("Missing format key " + name);
      } else {
        if (index >= positional.length) throw new TypeError("Not enough format arguments");
        value = positional[index++];
      }
      const width = Number(widthText ?? 0);
      const precision = precisionText === undefined ? undefined : Number(precisionText);
      if (width > 10000 || (precision !== undefined && precision > 100)) throw new RangeError("Format width or precision is too large");
      let result: string;
      if (kind === "s" || kind === "r" || kind === "a") {
        result = kind === "s" ? String(jinjaPythonText(value)) : representation(value);
        if (precision !== undefined) result = Array.from(result).slice(0, precision).join("");
      } else if (kind === "c") {
        result = typeof value === "number" ? String.fromCodePoint(value) : String(value);
      } else {
        if (typeof value !== "number" && typeof value !== "bigint") throw new TypeError("Expected a numeric format argument");
        if ("diouxX".includes(kind)) {
          const number = typeof value === "bigint" ? value : BigInt(Math.trunc(value));
          const radix = kind === "o" ? 8 : kind === "x" || kind === "X" ? 16 : 10;
          result = (number < 0n ? "-" : "") + (number < 0n ? -number : number).toString(radix);
          if (kind === "X") result = result.toUpperCase();
        } else {
          const number = Number(value);
          const digits = precision ?? 6;
          result =
            kind.toLowerCase() === "f"
              ? number.toFixed(digits)
              : kind.toLowerCase() === "e"
                ? number.toExponential(digits)
                : number.toPrecision(Math.max(1, digits));
          if (kind === kind.toUpperCase()) result = result.toUpperCase();
        }
        if (!result.startsWith("-") && flags.includes("+")) result = "+" + result;
      }
      return flags.includes("-") ? result.padEnd(width) : result.padStart(width, flags.includes("0") ? "0" : " ");
    },
  );
  if (index < positional.length && !left.includes("%(")) throw new TypeError("Unused format arguments");
  return formatted;
}
