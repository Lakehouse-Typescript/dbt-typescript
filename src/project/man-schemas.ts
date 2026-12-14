import { PROJECT_CONFIG_KEYS } from "../config/project.js";
import { CATALOG_TYPES } from "./catalogs.js";
import { PROPERTY_YAML_TOP_LEVEL_KEYS } from "./discover.js";
import { PACKAGE_SOURCE_KEYS } from "./package-manager.js";

type JsonSchema = Record<string, unknown>;

const stringSchema: JsonSchema = { type: "string" };
const nonEmptyStringSchema: JsonSchema = { type: "string", minLength: 1 };
const openObjectSchema: JsonSchema = { type: "object", additionalProperties: true };
const stringArraySchema: JsonSchema = { type: "array", items: stringSchema };
const selectorValueSchema: JsonSchema = { anyOf: [stringSchema, { type: "boolean" }, { type: "number" }] };
const selectorDefinitionRef: JsonSchema = { $ref: "#/definitions/SelectorDefinition" };

function recursiveSelectorListSchema(options: { minItems?: number } = {}): JsonSchema {
  return {
    type: "array",
    items: selectorDefinitionRef,
    ...(options.minItems === undefined ? {} : { minItems: options.minItems }),
  };
}

const selectorCompositeSchema = objectSchema(
  {
    union: recursiveSelectorListSchema(),
    intersection: recursiveSelectorListSchema({ minItems: 1 }),
    exclude: { anyOf: [recursiveSelectorListSchema(), { type: "null" }] },
  },
  { additionalProperties: false },
);
const selectorMethodSchema = objectSchema(
  {
    method: nonEmptyStringSchema,
    value: selectorValueSchema,
    children: { anyOf: [{ type: "boolean" }, stringSchema] },
    parents: { anyOf: [{ type: "boolean" }, stringSchema] },
    childrens_parents: { anyOf: [{ type: "boolean" }, stringSchema] },
    children_depth: { anyOf: [{ type: "integer", minimum: 0 }, stringSchema, { type: "null" }] },
    parents_depth: { anyOf: [{ type: "integer", minimum: 0 }, stringSchema, { type: "null" }] },
    indirect_selection: { anyOf: [{ enum: ["eager", "cautious", "buildable", "empty"] }, { type: "null" }] },
    exclude: { anyOf: [recursiveSelectorListSchema(), { type: "null" }] },
  },
  { required: ["method", "value"], additionalProperties: false },
);
const selectorExcludeSchema = objectSchema(
  { exclude: recursiveSelectorListSchema() },
  {
    required: ["exclude"],
    additionalProperties: false,
  },
);
const selectorMethodKeySchema: JsonSchema = {
  type: "object",
  minProperties: 1,
  maxProperties: 1,
  patternProperties: {
    "^(?!union$|intersection$|exclude$|method$|value$|children$|parents$|childrens_parents$|children_depth$|parents_depth$|indirect_selection$)[A-Za-z_][A-Za-z0-9_.-]*$":
      selectorValueSchema,
  },
  additionalProperties: false,
};
const selectorDefinitions: Record<string, JsonSchema> = {
  SelectorDefinition: {
    oneOf: [stringSchema, recursiveSelectorListSchema(), { $ref: "#/definitions/SelectorExpr" }],
  },
  SelectorExpr: {
    oneOf: [{ $ref: "#/definitions/SelectorComposite" }, { $ref: "#/definitions/SelectorAtom" }],
  },
  SelectorComposite: selectorCompositeSchema,
  SelectorAtom: {
    oneOf: [{ $ref: "#/definitions/SelectorMethod" }, { $ref: "#/definitions/SelectorExclude" }, { $ref: "#/definitions/SelectorMethodKey" }],
  },
  SelectorMethod: selectorMethodSchema,
  SelectorExclude: selectorExcludeSchema,
  SelectorMethodKey: selectorMethodKeySchema,
};

function objectSchema(properties: Record<string, JsonSchema>, options: { required?: string[]; additionalProperties?: boolean | JsonSchema } = {}): JsonSchema {
  return {
    type: "object",
    properties,
    ...(options.required?.length ? { required: options.required } : {}),
    additionalProperties: options.additionalProperties ?? false,
  };
}

function mapSchema(additionalProperties: JsonSchema): JsonSchema {
  return { type: "object", additionalProperties };
}

function arraySchema(items: JsonSchema): JsonSchema {
  return { type: "array", items };
}

const selectorFileSchema: JsonSchema = {
  $schema: "http://json-schema.org/draft-07/schema#",
  title: "SelectorFile",
  ...objectSchema(
    {
      version: { anyOf: [{ type: "number" }, stringSchema, { type: "null" }] },
      selectors: arraySchema(
        objectSchema(
          {
            name: nonEmptyStringSchema,
            definition: selectorDefinitionRef,
            default: { anyOf: [{ type: "boolean" }, stringSchema, { type: "null" }] },
            description: { anyOf: [stringSchema, { type: "null" }] },
          },
          { required: ["name", "definition"], additionalProperties: false },
        ),
      ),
    },
    { required: ["selectors"] },
  ),
  definitions: selectorDefinitions,
};

const projectPathKeys = new Set([
  "model-paths",
  "seed-paths",
  "data-paths",
  "test-paths",
  "analysis-paths",
  "macro-paths",
  "snapshot-paths",
  "docs-paths",
  "asset-paths",
  "function-paths",
  "osi-paths",
  "check-paths",
  "skill-paths",
  "clean-targets",
]);
const projectStringKeys = new Set(["name", "version", "profile", "log-path", "packages-install-path", "target-path"]);
const projectFlexibleKeys = new Set([
  "models",
  "seeds",
  "snapshots",
  "analyses",
  "exposures",
  "metrics",
  "semantic-models",
  "saved-queries",
  "skills",
  "sources",
  "checks",
  "tests",
  "data_tests",
  "unit_tests",
  "macros",
  "functions",
  "adapters",
  "dbt-cloud",
  "vars",
  "info_schema",
  "dispatch",
  "on-run-start",
  "on-run-end",
  "restrict-access",
]);

const projectProperties: Record<string, JsonSchema> = {};
for (const key of PROJECT_CONFIG_KEYS) {
  if (projectPathKeys.has(key)) projectProperties[key] = stringArraySchema;
  else if (projectStringKeys.has(key)) projectProperties[key] = stringSchema;
  else if (key === "config-version") projectProperties[key] = { type: "integer", minimum: 2, maximum: 3 };
  else if (key === "require-dbt-version") projectProperties[key] = { anyOf: [stringSchema, stringArraySchema] };
  else if (key === "flags") projectProperties[key] = mapSchema({ anyOf: [{ type: "boolean" }, stringSchema, { type: "integer" }] });
  else if (key === "quoting") projectProperties[key] = mapSchema({ anyOf: [{ type: "boolean" }, { type: "null" }] });
  else if (key === "query-comment") projectProperties[key] = { anyOf: [stringSchema, openObjectSchema] };
  else if (key === "sync") projectProperties[key] = openObjectSchema;
  else if (key === "clean-targets") projectProperties[key] = stringArraySchema;
  else if (projectFlexibleKeys.has(key)) projectProperties[key] = openObjectSchema;
  else projectProperties[key] = {};
}
const projectSchema = objectSchema(projectProperties, { required: ["name"] });

const connectionSchema = objectSchema(
  {
    type: nonEmptyStringSchema,
    schema: stringSchema,
    dataset: stringSchema,
    threads: { type: "integer", minimum: 0 },
    name: nonEmptyStringSchema,
    default: { type: "boolean" },
  },
  { required: ["type"], additionalProperties: true },
);
const profileSchema = mapSchema(
  objectSchema(
    {
      target: stringSchema,
      outputs: mapSchema({ anyOf: [connectionSchema, arraySchema(connectionSchema)] }),
      config: objectSchema(
        {
          partial_parse: { type: "boolean" },
          printer_width: { type: "integer" },
          send_anonymous_usage_stats: { type: "boolean" },
          use_colors: { type: "boolean" },
          log_path: stringSchema,
          log_format: { enum: ["default", "text", "json", "otel"] },
          log_format_file: { enum: ["default", "text", "json"] },
          log_level: { enum: ["debug", "info", "warn", "error", "none"] },
          log_level_file: { enum: ["debug", "info", "warn", "error", "none"] },
        },
        { additionalProperties: true },
      ),
    },
    { required: ["outputs"], additionalProperties: true },
  ),
);

const propertyEntrySchema = objectSchema(
  {
    name: nonEmptyStringSchema,
    description: stringSchema,
    columns: arraySchema(
      objectSchema(
        {
          name: nonEmptyStringSchema,
          description: stringSchema,
          data_type: stringSchema,
          tests: arraySchema({ anyOf: [stringSchema, openObjectSchema] }),
          meta: openObjectSchema,
        },
        { required: ["name"], additionalProperties: true },
      ),
    ),
    config: openObjectSchema,
    meta: openObjectSchema,
  },
  { additionalProperties: true },
);
const propertyProperties: Record<string, JsonSchema> = {};
for (const key of PROPERTY_YAML_TOP_LEVEL_KEYS) {
  if (key === "version") propertyProperties[key] = { const: 2 };
  else if (key === "anchors") propertyProperties[key] = mapSchema({});
  else propertyProperties[key] = arraySchema(propertyEntrySchema);
}
const propertiesSchema = objectSchema(propertyProperties);

function packageSourceSchema(source: (typeof PACKAGE_SOURCE_KEYS)[number]): JsonSchema {
  const properties: Record<string, JsonSchema> = {
    [source]: nonEmptyStringSchema,
    revision: nonEmptyStringSchema,
    subdirectory: nonEmptyStringSchema,
    "warn-unpinned": { type: "boolean" },
    provider: stringSchema,
    name: nonEmptyStringSchema,
  };
  if (source === "package") {
    properties.version = { anyOf: [stringSchema, { type: "number" }, stringArraySchema] };
    properties.install_prerelease = { type: "boolean" };
  }
  return objectSchema(properties, { required: source === "package" ? [source, "version"] : [source], additionalProperties: true });
}
const packageSpecSchema: JsonSchema = { oneOf: PACKAGE_SOURCE_KEYS.map(packageSourceSchema) };
const packagesSchema = objectSchema({ packages: arraySchema(packageSpecSchema) }, { required: ["packages"] });

const catalogConfigSchema = mapSchema(openObjectSchema);
const catalogsSchema = objectSchema(
  {
    catalogs: arraySchema(
      objectSchema(
        {
          name: nonEmptyStringSchema,
          type: { enum: [...CATALOG_TYPES] },
          table_format: nonEmptyStringSchema,
          config: catalogConfigSchema,
        },
        { required: ["name", "type", "table_format"], additionalProperties: false },
      ),
    ),
  },
  { required: ["catalogs"] },
);

const telemetrySchema = objectSchema(
  {
    record_type: { enum: ["SpanStart", "SpanEnd", "LogRecord"] },
    trace_id: nonEmptyStringSchema,
    span_id: nonEmptyStringSchema,
    parent_span_id: stringSchema,
    span_name: stringSchema,
    start_time_unix_nano: stringSchema,
    end_time_unix_nano: stringSchema,
    time_unix_nano: stringSchema,
    severity_text: stringSchema,
    event_type: stringSchema,
    attributes: openObjectSchema,
  },
  { required: ["record_type", "trace_id", "span_id", "attributes"] },
);

export const DBT_MAN_SCHEMA_NAMES = ["selector", "schema", "project", "profile", "dbt_cloud", "packages", "dependencies", "telemetry", "catalogs"] as const;

export type DbtManSchemaName = (typeof DBT_MAN_SCHEMA_NAMES)[number];

const SCHEMAS: Record<DbtManSchemaName, JsonSchema> = {
  selector: selectorFileSchema,
  schema: propertiesSchema,
  project: projectSchema,
  profile: profileSchema,
  dbt_cloud: openObjectSchema,
  packages: packagesSchema,
  dependencies: packagesSchema,
  telemetry: telemetrySchema,
  catalogs: catalogsSchema,
};

function withJinjaValues(schema: JsonSchema, root = false): JsonSchema {
  const copy = structuredClone(schema);
  for (const key of ["properties", "patternProperties", "definitions"] as const) {
    const value = copy[key];
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      copy[key] = Object.fromEntries(
        Object.entries(value).map(([name, child]) => [
          name,
          typeof child === "object" && child !== null && !Array.isArray(child) ? withJinjaValues(child as JsonSchema) : child,
        ]),
      );
    }
  }
  for (const key of ["items", "additionalProperties"] as const) {
    const value = copy[key];
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      copy[key] = withJinjaValues(value as JsonSchema);
    }
  }
  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    const value = copy[key];
    if (Array.isArray(value))
      copy[key] = value.map((child) => (typeof child === "object" && child !== null && !Array.isArray(child) ? withJinjaValues(child as JsonSchema) : child));
  }
  if (
    root ||
    copy.type === "string" ||
    (Array.isArray(copy.type) && copy.type.includes("string")) ||
    (Array.isArray(copy.anyOf) && (copy.anyOf as JsonSchema[]).some((child) => child.type === "string"))
  ) {
    return copy;
  }
  return { anyOf: [copy, stringSchema] };
}

export function getDbtManSchema(name: string, preTransformation = false): JsonSchema | undefined {
  if (!Object.hasOwn(SCHEMAS, name)) return undefined;
  const schema = SCHEMAS[name as DbtManSchemaName];
  return preTransformation ? withJinjaValues(schema, true) : structuredClone(schema);
}
