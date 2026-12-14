import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseDocument } from "yaml";
import { DbtError } from "../core/errors.js";
import { yamlToJS } from "../core/yaml.js";
import { validateDbtFlags } from "./project.js";

type Mapping = Record<string, unknown>;

function asMapping(value: unknown, description: string, filePath: string): Mapping {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new DbtError(`${description} must be a YAML mapping`, { code: "INVALID_USER_SETTINGS", filePath });
  }
  return value as Mapping;
}

export async function loadUserSettingsFlags(): Promise<Record<string, unknown>> {
  const filePath = path.join(os.homedir(), ".dbt", "user_settings.yml");
  let source: string;
  try {
    source = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }

  const document = parseDocument(source, { uniqueKeys: true, prettyErrors: true });
  if (document.errors.length > 0) {
    throw new DbtError(document.errors.map((error) => error.message).join("\n"), { code: "INVALID_USER_SETTINGS", filePath });
  }
  const settings = asMapping(yamlToJS(() => document.toJS(), { code: "INVALID_USER_SETTINGS", filePath }) ?? {}, "user_settings.yml", filePath);
  const unexpected = Object.keys(settings).find((key) => key !== "flags");
  if (unexpected) {
    throw new DbtError(`user_settings.yml has unknown key ${JSON.stringify(unexpected)}`, { code: "INVALID_USER_SETTINGS", filePath });
  }
  if (settings.flags === undefined) return {};
  const flags = asMapping(settings.flags, "user_settings.yml flags", filePath);
  validateDbtFlags(flags, filePath, {}, false, { sourceName: "user_settings.yml", errorCode: "INVALID_USER_SETTINGS" });
  return flags;
}
