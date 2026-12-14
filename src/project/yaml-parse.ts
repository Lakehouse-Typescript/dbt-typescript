import { parseDocument } from "yaml";
import { DbtError } from "../core/errors.js";
import { yamlToJS } from "../core/yaml.js";

export interface PropertyYamlFileInput {
  filePath: string;
  source: string;
  rawSource?: string;
}

export interface ParsedPropertyYaml {
  value?: unknown;
  unrenderedValue: Record<string, unknown> | undefined;
  error?: SerializedPropertyYamlError;
}

export interface SerializedPropertyYamlError {
  message: string;
  code: string;
  filePath?: string;
}

export function parsePropertyYaml(source: string, filePath: string): unknown {
  const document = parseDocument(source, { uniqueKeys: true, prettyErrors: true });
  if (document.errors.length > 0) {
    throw new DbtError(document.errors.map((error) => error.message).join("\n"), { code: "INVALID_PROPERTY_YAML", filePath });
  }
  return yamlToJS(() => document.toJS(), { code: "INVALID_PROPERTY_YAML", filePath });
}

export function parseUnrenderedPropertyYaml(source: string): Record<string, unknown> | undefined {
  const expressions: string[] = [];
  let masked = source.replace(/\{\{[\s\S]*?\}\}/g, (expression) => {
    const marker = `__DBT_UNRENDERED_JINJA_${expressions.length}__`;
    expressions.push(expression);
    return marker;
  });
  masked = masked
    .replace(/\{%[\s\S]*?%\}/g, (tag) => tag.replace(/[^\r\n]/g, " "))
    .replace(/\{#[\s\S]*?#\}/g, (comment) => comment.replace(/[^\r\n]/g, " "));
  try {
    const document = parseDocument(masked, { uniqueKeys: false, prettyErrors: true });
    if (document.errors.length > 0) return undefined;
    const parsed: unknown = yamlToJS(() => document.toJS(), { code: "INVALID_PROPERTY_YAML" });
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    const restore = (value: unknown): unknown => {
      if (typeof value === "string") {
        return expressions.reduce((result, expression, index) => result.replaceAll(`__DBT_UNRENDERED_JINJA_${index}__`, () => expression), value);
      }
      if (Array.isArray(value)) return value.map(restore);
      if (typeof value === "object" && value !== null && !(value instanceof Date)) {
        return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, restore(entry)]));
      }
      return value;
    };
    return restore(parsed) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}
