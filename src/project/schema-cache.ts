import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { DbtAdapterColumn, DbtRelationCache, DbtRelationMetadata, DbtProject, DbtProfile } from "../core/types.js";

const SCHEMA_CACHE_VERSION = 1;

interface CachedValue<T> {
  value: T;
  cachedAt: number;
}

interface PersistedSchemaCache {
  version: typeof SCHEMA_CACHE_VERSION;
  identity: string;
  entries: Record<
    string,
    {
      metadata?: CachedValue<DbtRelationMetadata | null>;
      columns?: CachedValue<DbtAdapterColumn[]>;
    }
  >;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCachedValue<T>(value: unknown, validate: (candidate: unknown) => candidate is T): value is CachedValue<T> {
  return isRecord(value) && typeof value.cachedAt === "number" && Number.isFinite(value.cachedAt) && validate(value.value);
}

function isMetadata(value: unknown): value is DbtRelationMetadata | null {
  return (
    value === null ||
    (isRecord(value) &&
      typeof value.type === "string" &&
      (value.isIceberg === undefined || typeof value.isIceberg === "boolean") &&
      (value.isTransient === undefined || typeof value.isTransient === "boolean"))
  );
}

function isColumns(value: unknown): value is DbtAdapterColumn[] {
  return Array.isArray(value) && value.every((column) => isRecord(column) && typeof column.name === "string" && typeof column.type === "string");
}

function cacheIdentity(project: DbtProject, profile: DbtProfile | undefined, adapterType: string): string {
  return JSON.stringify([path.resolve(project.root), profile?.profileName ?? "", profile?.targetName ?? "", adapterType]);
}

function cachePath(project: DbtProject, identity: string): string {
  const key = createHash("sha256").update(identity).digest("hex").slice(0, 20);
  return path.resolve(project.root, project.config.targetPath, "private", "metadata", "warehouse", "schemas", `dbt-typescript-${key}.json`);
}

function isExpired(cachedAt: number, interval: number | undefined, now: number): boolean {
  return interval !== undefined && Math.max(0, now - cachedAt) >= interval;
}

export async function loadSchemaCache(
  project: DbtProject,
  profile: DbtProfile | undefined,
  adapterType: string,
  relationCache: DbtRelationCache,
  refreshIntervals: ReadonlyMap<string, number>,
): Promise<void> {
  const identity = cacheIdentity(project, profile, adapterType);
  let raw: string;
  try {
    raw = await readFile(cachePath(project, identity), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  if (!isRecord(parsed) || parsed.version !== SCHEMA_CACHE_VERSION || parsed.identity !== identity || !isRecord(parsed.entries)) return;

  const metadataTimestamps = (relationCache.metadataCachedAt ??= new Map());
  const columnsTimestamps = (relationCache.columnsCachedAt ??= new Map());
  const now = Date.now();
  for (const [key, entryValue] of Object.entries(parsed.entries)) {
    if (!isRecord(entryValue)) continue;
    const interval = refreshIntervals.get(key);
    const metadata = entryValue.metadata;
    if (isCachedValue(metadata, isMetadata) && !isExpired(metadata.cachedAt, interval, now)) {
      relationCache.metadata.set(key, metadata.value);
      metadataTimestamps.set(key, metadata.cachedAt);
    }
    const columns = entryValue.columns;
    if (isCachedValue(columns, isColumns) && !isExpired(columns.cachedAt, interval, now)) {
      relationCache.columns.set(key, columns.value);
      columnsTimestamps.set(key, columns.cachedAt);
    }
  }
}

export async function saveSchemaCache(
  project: DbtProject,
  profile: DbtProfile | undefined,
  adapterType: string,
  relationCache: DbtRelationCache,
): Promise<void> {
  const identity = cacheIdentity(project, profile, adapterType);
  const entries: PersistedSchemaCache["entries"] = {};
  const metadataTimestamps = relationCache.metadataCachedAt ?? new Map<string, number>();
  const columnsTimestamps = relationCache.columnsCachedAt ?? new Map<string, number>();
  for (const [key, value] of relationCache.metadata) {
    entries[key] ??= {};
    entries[key]!.metadata = { value, cachedAt: metadataTimestamps.get(key) ?? Date.now() };
  }
  for (const [key, value] of relationCache.columns) {
    entries[key] ??= {};
    entries[key]!.columns = { value, cachedAt: columnsTimestamps.get(key) ?? Date.now() };
  }
  const output: PersistedSchemaCache = { version: SCHEMA_CACHE_VERSION, identity, entries };
  const filePath = cachePath(project, identity);
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
  await writeFile(temporaryPath, `${JSON.stringify(output)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(temporaryPath, filePath);
}
