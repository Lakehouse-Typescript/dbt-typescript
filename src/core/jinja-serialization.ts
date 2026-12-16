import { DbtError } from "./errors.js";

interface JinjaTojsonContext {
  code: string;
  filePath?: string;
}

function addDefaultJsonSpacing(value: string): string {
  let output = "";
  let inString = false;
  let escaped = false;
  for (const character of value) {
    output += character;
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
    } else if (character === '"') inString = true;
    else if (character === "," || character === ":") output += " ";
  }
  return output;
}

function escapeJsonStringNonAscii(value: string): string {
  let output = "";
  let inString = false;
  let escaped = false;
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (inString && codePoint > 0x7f) {
      if (codePoint <= 0xffff) output += `\\u${codePoint.toString(16).padStart(4, "0")}`;
      else {
        const adjusted = codePoint - 0x10000;
        const high = 0xd800 + (adjusted >> 10);
        const low = 0xdc00 + (adjusted & 0x3ff);
        output += `\\u${high.toString(16)}\\u${low.toString(16)}`;
      }
      continue;
    }
    output += character;
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
    } else if (character === '"') inString = true;
  }
  return output;
}

function htmlSafeJson(value: string): string {
  return value.replace(
    /[<>&'\u2028\u2029]/g,
    (character) =>
      ({
        "<": "\\u003c",
        ">": "\\u003e",
        "&": "\\u0026",
        "'": "\\u0027",
        "\u2028": "\\u2028",
        "\u2029": "\\u2029",
      })[character] ?? character,
  );
}

export function jinjaTojsonFilter(value: unknown, arguments_: unknown[], context: JinjaTojsonContext): string {
  const fail = (message: string, cause?: unknown): never => {
    throw new DbtError(message, {
      code: context.code,
      ...(context.filePath === undefined ? {} : { filePath: context.filePath }),
      ...(cause === undefined ? {} : { cause }),
    });
  };

  const lastArgument = arguments_.at(-1);
  const hasKeywords = typeof lastArgument === "object" && lastArgument !== null && !Array.isArray(lastArgument) && Object.hasOwn(lastArgument, "__keywords");
  const positional = hasKeywords ? arguments_.slice(0, -1) : arguments_;
  const keywords = hasKeywords ? (lastArgument as Record<string, unknown>) : {};
  if (positional.length > 1) fail("tojson filter accepts indent");
  const unexpectedOption = Object.keys(keywords).find((key) => key !== "__keywords" && key !== "indent");
  if (unexpectedOption) fail(`tojson filter does not accept ${JSON.stringify(unexpectedOption)}`);
  if (positional.length > 0 && Object.hasOwn(keywords, "indent")) fail("tojson filter received indent more than once");

  const indentValue = positional.length > 0 ? positional[0] : keywords.indent;
  if (
    indentValue !== undefined &&
    indentValue !== null &&
    typeof indentValue !== "string" &&
    (typeof indentValue !== "number" || !Number.isInteger(indentValue))
  ) {
    fail("tojson filter indent must be an integer or string");
  }
  const indent: string | number | undefined = typeof indentValue === "string" || typeof indentValue === "number" ? indentValue : undefined;

  let serialized: string | undefined;
  try {
    const unwrapString = (_key: string, entry: unknown): unknown => (entry instanceof String ? String(entry) : entry);
    serialized = indent === undefined ? JSON.stringify(value, unwrapString) : JSON.stringify(value, unwrapString, "x");
  } catch (error) {
    fail("tojson filter could not serialize value as JSON", error);
  }
  if (typeof serialized !== "string") return fail("tojson filter could not serialize value as JSON");
  serialized = escapeJsonStringNonAscii(serialized);
  if (indent === undefined) serialized = addDefaultJsonSpacing(serialized);
  else {
    const indentUnit = typeof indent === "number" ? " ".repeat(Math.max(0, indent)) : indent;
    serialized = serialized.replace(/\n(x+)/g, (_match, marker: string) => `\n${indentUnit.repeat(marker.length)}`);
  }
  return htmlSafeJson(serialized);
}
