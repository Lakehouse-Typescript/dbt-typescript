import { DbtError } from "../core/errors.js";

export interface ManageStateOptions {
  manageState?: boolean;
  noManageState?: boolean;
  projectFlags?: Record<string, unknown>;
  userSettingsFlags?: Record<string, unknown>;
  environment?: NodeJS.ProcessEnv;
  defaultEnabled?: boolean;
}

function parseManageStateEnvironment(value: string | undefined): boolean | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  switch (value.trim().toLowerCase()) {
    case "1":
    case "true":
    case "t":
    case "yes":
    case "y":
    case "on":
      return true;
    case "0":
    case "false":
    case "f":
    case "no":
    case "n":
    case "off":
      return false;
    default:
      throw new DbtError(`Invalid value for DBT_ENGINE_MANAGE_STATE: ${JSON.stringify(value)}. Expected a boolean.`, { code: "CLI_USAGE" });
  }
}

export function resolveManageStateEnabled(options: ManageStateOptions): boolean {
  const environmentValue = parseManageStateEnvironment((options.environment ?? process.env).DBT_ENGINE_MANAGE_STATE);
  if (options.noManageState) return false;
  if (options.manageState) return true;

  const configuredValue =
    typeof options.projectFlags?.manage_state === "boolean"
      ? options.projectFlags.manage_state
      : typeof options.userSettingsFlags?.manage_state === "boolean"
        ? options.userSettingsFlags.manage_state
        : undefined;
  if (configuredValue === false) return false;
  return environmentValue ?? configuredValue ?? options.defaultEnabled ?? false;
}
