import { DbtError } from "../core/errors.js";

export type GrantsConfig = Record<string, string[]>;

function asGranteeList(value: unknown, privilege: string): string[] {
  const grantees = typeof value === "string" ? [value] : value;
  if (!Array.isArray(grantees) || grantees.some((grantee) => typeof grantee !== "string" || grantee.trim().length === 0)) {
    throw new DbtError(`grants for ${JSON.stringify(privilege)} must be a grantee name or a list of grantee names`, { code: "INVALID_GRANTS_CONFIG" });
  }
  return grantees as string[];
}

export function mergeGrantsConfig(base: unknown, override: unknown): GrantsConfig | undefined {
  if (override === undefined) {
    if (base === undefined) return undefined;
    return mergeGrantsConfig(undefined, base);
  }

  if (typeof override !== "object" || override === null || Array.isArray(override)) {
    throw new DbtError("grants must be a mapping of privileges to grantee names", { code: "INVALID_GRANTS_CONFIG" });
  }

  const merged = base === undefined ? {} : mergeGrantsConfig(undefined, base) ?? {};
  for (const [rawPrivilege, rawGrantees] of Object.entries(override as Record<string, unknown>)) {
    const append = rawPrivilege.startsWith("+");
    const privilege = append ? rawPrivilege.slice(1) : rawPrivilege;
    if (privilege.trim().length === 0) {
      throw new DbtError("grants privilege names must be non-empty strings", { code: "INVALID_GRANTS_CONFIG" });
    }
    const grantees = asGranteeList(rawGrantees, privilege);
    merged[privilege] = append
      ? [...new Set([...(merged[privilege] ?? []), ...grantees])]
      : grantees;
  }
  return merged;
}
