import {
  AddLFTagsToResourceCommand,
  GetResourceLFTagsCommand,
  RemoveLFTagsFromResourceCommand,
  type LakeFormationClient,
  type LFTagPair,
  type Resource,
  type GetResourceLFTagsCommandOutput,
} from "@aws-sdk/client-lakeformation";
import { DbtError } from "../../core/errors.js";

interface LakeFormationTagConfig {
  enabled: boolean;
  tags: Record<string, string>;
  tagsColumns: Record<string, Record<string, string[]>>;
  inheritedTags: Set<string>;
}

type ConfigErrorCode = "INVALID_MODEL_CONFIG" | "INVALID_PROFILE";

function mapping(value: unknown, description: string, filePath?: string, code: ConfigErrorCode = "INVALID_MODEL_CONFIG"): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new DbtError(`${description} must be a mapping`, { code, ...(filePath ? { filePath } : {}) });
  }
  return value as Record<string, unknown>;
}

function stringMap(value: unknown, description: string, filePath?: string, code: ConfigErrorCode = "INVALID_MODEL_CONFIG"): Record<string, string> {
  if (value === undefined || value === null) return {};
  const entries = mapping(value, description, filePath, code);
  const result = Object.create(null) as Record<string, string>;
  for (const [key, entry] of Object.entries(entries)) {
    if (typeof entry !== "string") {
      throw new DbtError(`${description} values must be strings`, { code, ...(filePath ? { filePath } : {}) });
    }
    result[key] = entry;
  }
  return result;
}

function parseTagConfig(value: unknown, filePath: string): LakeFormationTagConfig {
  const input = mapping(value, "lf_tags_config", filePath);
  const enabled = input.enabled === undefined ? false : input.enabled;
  if (typeof enabled !== "boolean") {
    throw new DbtError("lf_tags_config.enabled must be a boolean", { code: "INVALID_MODEL_CONFIG", filePath });
  }

  const tags = stringMap(input.tags, "lf_tags_config.tags", filePath);
  const tagsColumns = Object.create(null) as Record<string, Record<string, string[]>>;
  if (input.tags_columns !== undefined && input.tags_columns !== null) {
    for (const [tagKey, rawTagValues] of Object.entries(mapping(input.tags_columns, "lf_tags_config.tags_columns", filePath))) {
      const tagValues = mapping(rawTagValues, `lf_tags_config.tags_columns.${tagKey}`, filePath);
      tagsColumns[tagKey] = Object.create(null) as Record<string, string[]>;
      for (const [tagValue, rawColumns] of Object.entries(tagValues)) {
        if (!Array.isArray(rawColumns) || rawColumns.some((column) => typeof column !== "string")) {
          throw new DbtError(`lf_tags_config.tags_columns.${tagKey}.${tagValue} must be a list of column names`, { code: "INVALID_MODEL_CONFIG", filePath });
        }
        tagsColumns[tagKey]![tagValue] = rawColumns as string[];
      }
    }
  }

  const rawInheritedTags = input.inherited_tags ?? [];
  if (!Array.isArray(rawInheritedTags) || rawInheritedTags.some((tag) => typeof tag !== "string")) {
    throw new DbtError("lf_tags_config.inherited_tags must be a list of tag keys", { code: "INVALID_MODEL_CONFIG", filePath });
  }

  return { enabled, tags, tagsColumns, inheritedTags: new Set(rawInheritedTags as string[]) };
}

function tagPairs(tags: Record<string, string>): LFTagPair[] {
  return Object.entries(tags).map(([TagKey, TagValue]) => ({ TagKey, TagValues: [TagValue] }));
}

function assertNoFailures(
  failures:
    | Array<{
        LFTag?: { TagKey?: string | undefined } | undefined;
        Error?: { ErrorMessage?: string | undefined } | undefined;
      }>
    | undefined,
  operation: string,
  resourceName: string,
  filePath?: string,
): void {
  if (!failures?.length) return;
  const details = failures.map((failure) => [failure.LFTag?.TagKey, failure.Error?.ErrorMessage].filter(Boolean).join(": ")).join("; ");
  throw new DbtError(`Could not ${operation} Lake Formation tags on ${resourceName}${details ? `: ${details}` : ""}`, {
    code: "ATHENA_LF_TAGS_FAILED",
    ...(filePath ? { filePath } : {}),
  });
}

function tableColumnTagGroups(
  columns: Array<{ Name?: string | undefined; LFTags?: LFTagPair[] | undefined }> | undefined,
  inheritedTags: Set<string>,
): Map<string, Map<string, Set<string>>> {
  const groups = new Map<string, Map<string, Set<string>>>();
  for (const column of columns ?? []) {
    if (!column.Name) continue;
    for (const tag of column.LFTags ?? []) {
      if (!tag.TagKey || inheritedTags.has(tag.TagKey)) continue;
      for (const value of tag.TagValues ?? []) {
        let columnsByValue = groups.get(tag.TagKey);
        if (!columnsByValue) {
          columnsByValue = new Map();
          groups.set(tag.TagKey, columnsByValue);
        }
        let names = columnsByValue.get(value);
        if (!names) {
          names = new Set();
          columnsByValue.set(value, names);
        }
        names.add(column.Name);
      }
    }
  }
  return groups;
}

export async function applyLakeFormationTags(options: {
  client: LakeFormationClient;
  databaseName: string;
  tableName: string;
  catalogId?: string;
  config: unknown;
  filePath: string;
}): Promise<void> {
  const { client, databaseName, tableName, catalogId, filePath } = options;
  const config = parseTagConfig(options.config, filePath);
  if (!config.enabled) return;

  const resourceName = `${databaseName}.${tableName}`;
  const tableResource: Resource = { Table: { DatabaseName: databaseName, Name: tableName } };
  let existing: GetResourceLFTagsCommandOutput;
  try {
    existing = await client.send(
      new GetResourceLFTagsCommand({
        Resource: tableResource,
        ...(catalogId ? { CatalogId: catalogId } : {}),
      }),
    );
  } catch (error) {
    throw new DbtError(`Could not read Lake Formation tags on ${resourceName}`, { code: "ATHENA_LF_TAGS_FAILED", filePath, cause: error });
  }

  for (const [tagKey, tagValues] of tableColumnTagGroups(existing.LFTagsOnColumns, config.inheritedTags)) {
    for (const [tagValue, columns] of tagValues) {
      try {
        const result = await client.send(
          new RemoveLFTagsFromResourceCommand({
            Resource: { TableWithColumns: { DatabaseName: databaseName, Name: tableName, ColumnNames: [...columns] } },
            LFTags: [{ TagKey: tagKey, TagValues: [tagValue] }],
            ...(catalogId ? { CatalogId: catalogId } : {}),
          }),
        );
        assertNoFailures(result.Failures, "remove", resourceName, filePath);
      } catch (error) {
        if (error instanceof DbtError) throw error;
        throw new DbtError(`Could not remove Lake Formation column tags on ${resourceName}`, { code: "ATHENA_LF_TAGS_FAILED", filePath, cause: error });
      }
    }
  }

  const staleTableTags = (existing.LFTagsOnTable ?? [])
    .filter((tag) => tag.TagKey && tag.TagValues?.length && !Object.hasOwn(config.tags, tag.TagKey) && !config.inheritedTags.has(tag.TagKey))
    .map((tag) => ({ TagKey: tag.TagKey!, TagValues: tag.TagValues ?? [] }));
  if (staleTableTags.length > 0) {
    try {
      const result = await client.send(
        new RemoveLFTagsFromResourceCommand({
          Resource: tableResource,
          LFTags: staleTableTags,
          ...(catalogId ? { CatalogId: catalogId } : {}),
        }),
      );
      assertNoFailures(result.Failures, "remove", resourceName, filePath);
    } catch (error) {
      if (error instanceof DbtError) throw error;
      throw new DbtError(`Could not remove Lake Formation table tags on ${resourceName}`, { code: "ATHENA_LF_TAGS_FAILED", filePath, cause: error });
    }
  }

  const tableTags = tagPairs(config.tags);
  if (tableTags.length > 0) {
    try {
      const result = await client.send(
        new AddLFTagsToResourceCommand({
          Resource: tableResource,
          LFTags: tableTags,
          ...(catalogId ? { CatalogId: catalogId } : {}),
        }),
      );
      assertNoFailures(result.Failures, "add", resourceName, filePath);
    } catch (error) {
      if (error instanceof DbtError) throw error;
      throw new DbtError(`Could not add Lake Formation table tags on ${resourceName}`, { code: "ATHENA_LF_TAGS_FAILED", filePath, cause: error });
    }
  }

  for (const [tagKey, values] of Object.entries(config.tagsColumns)) {
    for (const [tagValue, columns] of Object.entries(values)) {
      if (columns.length === 0) continue;
      try {
        const result = await client.send(
          new AddLFTagsToResourceCommand({
            Resource: { TableWithColumns: { DatabaseName: databaseName, Name: tableName, ColumnNames: columns } },
            LFTags: [{ TagKey: tagKey, TagValues: [tagValue] }],
            ...(catalogId ? { CatalogId: catalogId } : {}),
          }),
        );
        assertNoFailures(result.Failures, "add", resourceName, filePath);
      } catch (error) {
        if (error instanceof DbtError) throw error;
        throw new DbtError(`Could not add Lake Formation column tags on ${resourceName}`, { code: "ATHENA_LF_TAGS_FAILED", filePath, cause: error });
      }
    }
  }
}

export async function addLakeFormationDatabaseTags(options: {
  client: LakeFormationClient;
  databaseName: string;
  catalogId?: string;
  tags: unknown;
}): Promise<void> {
  const tags = stringMap(options.tags, "lf_tags_database", undefined, "INVALID_PROFILE");
  const pairs = tagPairs(tags);
  if (pairs.length === 0) return;
  try {
    const result = await options.client.send(
      new AddLFTagsToResourceCommand({
        Resource: { Database: { Name: options.databaseName } },
        LFTags: pairs,
        ...(options.catalogId ? { CatalogId: options.catalogId } : {}),
      }),
    );
    assertNoFailures(result.Failures, "add", options.databaseName);
  } catch (error) {
    if (error instanceof DbtError) throw error;
    throw new DbtError(`Could not add Lake Formation tags to database ${options.databaseName}`, { code: "ATHENA_LF_TAGS_FAILED", cause: error });
  }
}
