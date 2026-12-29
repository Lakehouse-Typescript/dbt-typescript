import { createRequire } from "node:module";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DbtError } from "../core/errors.js";
import type { DbtAdapter, DbtProfile, DbtProject } from "../core/types.js";
import { DuckDbAdapter } from "./duckdb/duckdb-adapter.js";
import { PostgresAdapter } from "./postgres/postgres-adapter.js";
import { SalesforceData360Adapter } from "./salesforce/salesforce-adapter.js";

export type DbtAdapterFactory = (profile: DbtProfile) => DbtAdapter | Promise<DbtAdapter>;

export function configureAdapterProjectFlags(adapter: DbtAdapter, project: DbtProject, userSettingsFlags?: Readonly<Record<string, unknown>>): void {
  const rawFlags = project.config.raw.flags;
  const projectFlags = typeof rawFlags === "object" && rawFlags !== null && !Array.isArray(rawFlags) ? (rawFlags as Record<string, unknown>) : {};
  adapter.setProjectFlags?.(projectFlags, userSettingsFlags);
}

const factories = new Map<string, DbtAdapterFactory>([
  [
    "datafusion",
    async () => {
      try {
        const { DataFusionAdapter } = await import("./datafusion/datafusion-adapter.js");
        return new DataFusionAdapter();
      } catch (cause) {
        if (missingAdapterPackage(cause, "datafusion-typescript")) {
          throw new DbtError("Install datafusion-typescript to use DataFusion", { code: "MISSING_ADAPTER_DEPENDENCY", cause });
        }
        throw cause;
      }
    },
  ],
  ["duckdb", () => new DuckDbAdapter()],
  ["postgres", () => new PostgresAdapter()],
  ["salesforce", () => new SalesforceData360Adapter()],
]);
export const ADBC_ADAPTER_TYPES = [
  "athena",
  "bigquery",
  "clickhouse",
  "databricks",
  "exasol",
  "lakecompute",
  "redshift",
  "snowflake",
  "spark",
  "trino",
  "starburst",
] as const;
export const ADBC_DRIVER_NAMES = [
  ...new Set(ADBC_ADAPTER_TYPES.map((adapterType) => (adapterType === "starburst" ? "trino" : adapterType === "lakecompute" ? "dbt" : adapterType))),
];
for (const adapterType of ADBC_ADAPTER_TYPES) {
  factories.set(adapterType, async () => {
    const { AdbcAdapter } = await import("./adbc/adbc-adapter.js");
    return new AdbcAdapter(adapterType);
  });
}
const adapterMethods = [
  "connect",
  "close",
  "execute",
  "quote",
  "renderRelation",
  "relationExists",
  "getRelationMetadata",
  "getColumnsInRelation",
  "createSchema",
  "dropSchema",
  "dropRelation",
  "renameRelation",
  "expandTargetColumnTypes",
  "createModel",
  "createSnapshot",
  "loadSeed",
] as const;

function normalizedType(adapterType: string): string {
  const normalized = adapterType.trim().toLowerCase();
  if (!/^[a-z][a-z0-9_]*$/.test(normalized)) throw new DbtError(`Invalid adapter type ${JSON.stringify(adapterType)}`, { code: "INVALID_ADAPTER_TYPE" });
  return normalized;
}

function validateAdapter(value: unknown, adapterType: string): DbtAdapter {
  if (typeof value !== "object" || value === null) {
    throw new DbtError(`Adapter ${JSON.stringify(adapterType)} did not create an adapter instance`, { code: "INVALID_ADAPTER" });
  }
  const adapter = value as Partial<DbtAdapter>;
  if (typeof adapter.type !== "string" || normalizedType(adapter.type) !== adapterType) {
    throw new DbtError(`Adapter instance type must be ${JSON.stringify(adapterType)}`, { code: "INVALID_ADAPTER" });
  }
  for (const method of adapterMethods) {
    if (typeof adapter[method] !== "function")
      throw new DbtError(`Adapter ${JSON.stringify(adapterType)} does not implement ${method}()`, { code: "INVALID_ADAPTER" });
  }
  return adapter as DbtAdapter;
}

export function registerAdapter(adapterType: string, factory: DbtAdapterFactory, options: { replace?: boolean } = {}): void {
  const normalized = normalizedType(adapterType);
  if (typeof factory !== "function") throw new DbtError("Adapter factory must be a function", { code: "INVALID_ADAPTER_FACTORY" });
  if (factories.has(normalized) && !options.replace) {
    throw new DbtError(`Adapter ${JSON.stringify(normalized)} is already registered`, { code: "ADAPTER_ALREADY_REGISTERED" });
  }
  factories.set(normalized, factory);
}

function configuredAdapterPackage(profile: DbtProfile): string | undefined {
  const configured = profile.target["adapter-package"] ?? profile.target.adapter_package ?? process.env.DBT_ADAPTER_PACKAGE;
  return typeof configured === "string" && configured.trim().length > 0 ? configured.trim() : undefined;
}

function missingAdapterPackage(error: unknown, packageName: string): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { code?: unknown; message?: unknown };
  return (
    (candidate.code === "ERR_MODULE_NOT_FOUND" || candidate.code === "MODULE_NOT_FOUND") &&
    typeof candidate.message === "string" &&
    candidate.message.includes(packageName)
  );
}

export async function findAdapterProfileTemplateFile(adapterType: string, baseDirectory = process.cwd()): Promise<string | undefined> {
  const normalized = normalizedType(adapterType);
  const packageName = process.env.DBT_ADAPTER_PACKAGE?.trim() || `dbt-ts-adapter-${normalized}`;
  const resolver = createRequire(path.join(path.resolve(baseDirectory), "__dbt_adapter_template_resolver__.cjs"));
  let modulePath: string;
  try {
    modulePath = resolver.resolve(packageName);
  } catch (error) {
    if (missingAdapterPackage(error, packageName)) return undefined;
    throw error;
  }

  let packageRoot: string | undefined;
  let directory = path.dirname(modulePath);
  for (;;) {
    try {
      const packageJson = JSON.parse(await readFile(path.join(directory, "package.json"), "utf8")) as { name?: unknown };
      if (packageJson.name === packageName) {
        packageRoot = directory;
        break;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") throw error;
    }
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  if (!packageRoot) return undefined;

  const filePath = path.join(packageRoot, "dbt", "include", normalized, "profile_template.yml");
  try {
    await access(filePath);
    return filePath;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function loadAdapterFactory(profile: DbtProfile, baseDirectory: string): Promise<DbtAdapterFactory | undefined> {
  const adapterType = normalizedType(profile.adapterType);
  const packageOverride = configuredAdapterPackage(profile);
  const existing = factories.get(adapterType);
  if (existing && !packageOverride) return existing;

  const packageName = packageOverride ?? `dbt-ts-adapter-${adapterType}`;
  const resolver = createRequire(path.join(path.resolve(baseDirectory), "__dbt_adapter_resolver__.cjs"));
  let packagePath: string;
  try {
    packagePath = resolver.resolve(packageName);
  } catch (error) {
    if (missingAdapterPackage(error, packageName)) return undefined;
    throw error;
  }
  const module = (await import(pathToFileURL(packagePath).href)) as Record<string, unknown>;

  const registered = factories.get(adapterType);
  if (registered && registered !== existing) return registered;
  const exportedFactory =
    module.createAdapter ??
    (typeof module.default === "object" && module.default !== null
      ? (module.default as Record<string, unknown>).createAdapter
      : typeof module.default === "function"
        ? module.default
        : undefined);
  if (typeof exportedFactory !== "function") {
    throw new DbtError(`Adapter package ${JSON.stringify(packageName)} must export createAdapter(profile)`, { code: "INVALID_ADAPTER_PACKAGE" });
  }
  return (candidate) => (exportedFactory as (profile: DbtProfile) => DbtAdapter | Promise<DbtAdapter>)(candidate);
}

export async function createAdapterForProfile(
  profile: DbtProfile,
  options: {
    baseDirectory?: string;
    project?: DbtProject;
    userSettingsFlags?: Readonly<Record<string, unknown>>;
  } = {},
): Promise<DbtAdapter | undefined> {
  const adapterType = normalizedType(profile.adapterType);
  const factory = await loadAdapterFactory(profile, options.baseDirectory ?? process.cwd());
  if (!factory) return undefined;
  const adapter = validateAdapter(await factory(profile), adapterType);
  if (options.project) {
    configureAdapterProjectFlags(adapter, options.project, options.userSettingsFlags);
  }
  return adapter;
}
