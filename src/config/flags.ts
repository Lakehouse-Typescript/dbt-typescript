type FlagMap = Record<string, unknown>;

function flags(value: unknown): FlagMap {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as FlagMap
    : {};
}

export function resolveWriteJsonFlag(options: {
  runtimeValue?: unknown;
  projectFlags?: unknown;
  userSettingsFlags?: unknown;
  profileConfig?: unknown;
}): boolean {
  const candidates = [
    options.runtimeValue,
    flags(options.projectFlags).write_json,
    flags(options.userSettingsFlags).write_json,
    flags(options.profileConfig).write_json
  ];
  return candidates.find((value): value is boolean => typeof value === "boolean") ?? true;
}
