import { access } from "node:fs/promises";

const DBT_METADATA_ENV_PREFIX = "DBT_ENV_CUSTOM_ENV_";
const DBT_SECRET_ENV_PREFIX = "DBT_ENV_SECRET";

export function isDbtSecretEnvironmentVariable(name: string): boolean {
  return name.startsWith(DBT_SECRET_ENV_PREFIX);
}

function dbtSecretEnvironmentValues(environment: NodeJS.ProcessEnv): string[] {
  return [
    ...new Set(
      Object.entries(environment)
        .filter(([name, value]) => isDbtSecretEnvironmentVariable(name) && value !== undefined && value.length > 0)
        .map(([, value]) => value!),
    ),
  ].sort((left, right) => right.length - left.length);
}

export function redactDbtSecretValues(message: string, environment: NodeJS.ProcessEnv = process.env): string {
  return dbtSecretEnvironmentValues(environment).reduce((current, secret) => current.split(secret).join("*****"), message);
}

export function redactDbtSecretData(value: unknown, environment: NodeJS.ProcessEnv = process.env): unknown {
  const secrets = dbtSecretEnvironmentValues(environment);
  const redactString = (value: string): string => secrets.reduce((current, secret) => current.split(secret).join("*****"), value);
  const redact = (entry: unknown): unknown => {
    if (typeof entry === "string") return redactString(entry);
    if (Array.isArray(entry)) return entry.map(redact);
    if (typeof entry === "object" && entry !== null) {
      const prototype = Object.getPrototypeOf(entry);
      if (prototype !== Object.prototype && prototype !== null) return entry;
      return Object.fromEntries(Object.entries(entry).map(([key, nested]) => [redactString(key), redact(nested)]));
    }
    return entry;
  };
  return redact(value);
}

export function dbtMetadataEnvs(environment: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return Object.fromEntries(
    Object.entries(environment)
      .filter(([name, value]) => name.startsWith(DBT_METADATA_ENV_PREFIX) && value !== undefined)
      .map(([name, value]) => [name.slice(DBT_METADATA_ENV_PREFIX.length), value!]),
  );
}

export async function loadLocalEnvironmentFile(): Promise<void> {
  try {
    await access(".env");
    process.loadEnvFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
