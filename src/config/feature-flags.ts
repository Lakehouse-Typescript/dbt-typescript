import { AsyncLocalStorage } from "node:async_hooks";

export type FeatureFlagName = "git_deps_fast_path" | "require_ref_searches_node_package_before_root" | "latest_version_pointer_enabled_by_default";

interface FeatureFlagDefinition {
  name: FeatureFlagName;
  stage: "internal" | "behavior";
  default: boolean;
  legacyEnvironment?: string;
}

interface Assignment {
  name: string;
  value: boolean;
}

const FEATURE_ENVIRONMENT = "DBT_ENGINE_FEATURES";
const definitions: readonly FeatureFlagDefinition[] = [
  { name: "git_deps_fast_path", stage: "internal", default: false, legacyEnvironment: "DBT_DEPS_GIT_FAST_PATH" },
  {
    name: "require_ref_searches_node_package_before_root",
    stage: "behavior",
    default: true,
    legacyEnvironment: "DBT_ENGINE_REQUIRE_REF_SEARCHES_NODE_PACKAGE_BEFORE_ROOT",
  },
  {
    name: "latest_version_pointer_enabled_by_default",
    stage: "behavior",
    default: true,
    legacyEnvironment: "DBT_LATEST_VERSION_POINTER_ENABLED_BY_DEFAULT",
  },
];

const context = new AsyncLocalStorage<FeatureFlagSnapshot>();

function normalizeName(name: string): string {
  return name.trim().toLowerCase().replaceAll("-", "_");
}

function parseBoolean(value: string): boolean | undefined {
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on", "t", "y"].includes(normalized)) return true;
  if (["0", "false", "no", "off", "f", "n"].includes(normalized)) return false;
  return undefined;
}

function parseAssignments(specs: Iterable<string>, origin: string, warnings: string[]): Assignment[] {
  const assignments: Assignment[] = [];
  for (const rawSpec of specs) {
    const spec = rawSpec.trim();
    if (!spec) continue;
    const separator = spec.indexOf("=");
    const rawName = separator < 0 ? spec : spec.slice(0, separator);
    const rawValue = separator < 0 ? "true" : spec.slice(separator + 1);
    const value = parseBoolean(rawValue);
    if (value === undefined) {
      warnings.push(`Ignoring feature setting '${spec}' from ${origin}: value must be a boolean (1/0, true/false, yes/no, on/off)`);
      continue;
    }
    const name = normalizeName(rawName);
    if (!name) {
      warnings.push(`Ignoring feature setting '${spec}' from ${origin}: missing flag name`);
      continue;
    }
    assignments.push({ name, value });
  }
  return assignments;
}

function lastMatch(assignments: readonly Assignment[], name: string): boolean | undefined {
  for (let index = assignments.length - 1; index >= 0; index -= 1) {
    const assignment = assignments[index];
    if (assignment?.name === name) return assignment.value;
  }
  return undefined;
}

function projectValue(flags: Record<string, unknown> | undefined, name: string): boolean | undefined {
  const value = flags?.[name];
  return typeof value === "boolean" ? value : undefined;
}

export class FeatureFlagSnapshot {
  readonly warnings: string[] = [];
  private readonly cli: Assignment[];
  private readonly environment: Assignment[];
  private readonly userSettings: Assignment[];
  private readonly legacyEnvironment = new Map<string, boolean>();

  constructor(cliSpecs: readonly string[] = [], userSettingsFlags: Record<string, unknown> = {}, env: NodeJS.ProcessEnv = process.env) {
    this.cli = parseAssignments(cliSpecs, "--feature", this.warnings);
    this.environment = parseAssignments((env[FEATURE_ENVIRONMENT] ?? "").split(","), FEATURE_ENVIRONMENT, this.warnings);
    this.userSettings = Object.entries(userSettingsFlags)
      .filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean")
      .map(([name, value]) => ({ name: normalizeName(name), value }));

    for (const definition of definitions) {
      if (!definition.legacyEnvironment) continue;
      const value = env[definition.legacyEnvironment];
      if (value === undefined) continue;
      const parsed = parseBoolean(value);
      if (parsed !== undefined) this.legacyEnvironment.set(definition.name, parsed);
    }

    for (const [assignments, origin] of [
      [this.cli, "--feature"],
      [this.environment, FEATURE_ENVIRONMENT],
    ] as const) {
      for (const assignment of assignments) {
        if (!definitions.some((definition) => definition.name === assignment.name)) {
          this.warnings.push(`Unknown feature flag '${assignment.name}' in ${origin}; it has no effect`);
        }
      }
    }
  }

  resolve(name: FeatureFlagName, projectFlags?: Record<string, unknown>): boolean {
    const definition = definitions.find((candidate) => candidate.name === name)!;
    return (
      lastMatch(this.cli, name) ??
      lastMatch(this.environment, name) ??
      this.legacyEnvironment.get(name) ??
      (definition.stage === "behavior" ? projectValue(projectFlags, name) : undefined) ??
      lastMatch(this.userSettings, name) ??
      definition.default
    );
  }
}

export function currentFeatureFlags(): FeatureFlagSnapshot {
  return context.getStore() ?? new FeatureFlagSnapshot();
}

export function resolveFeatureFlag(name: FeatureFlagName, projectFlags?: Record<string, unknown>): boolean {
  return currentFeatureFlags().resolve(name, projectFlags);
}

export function withFeatureFlagSnapshot<T>(snapshot: FeatureFlagSnapshot, action: () => Promise<T>): Promise<T> {
  return context.run(snapshot, action);
}
