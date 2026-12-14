import type { DbtProject } from "../core/types.js";
import { resolveFeatureFlag } from "../config/feature-flags.js";

export function selectRefCandidates<T extends { packageName: string }>(
  candidates: readonly T[],
  project: DbtProject,
  nodePackageName: string,
  requestedPackageName?: string
): T[] {
  if (requestedPackageName !== undefined) {
    return candidates.filter((candidate) => candidate.packageName === requestedPackageName);
  }

  const rawFlags = project.config.raw.flags;
  const projectFlags = typeof rawFlags === "object" && rawFlags !== null && !Array.isArray(rawFlags)
    ? rawFlags as Record<string, unknown>
    : {};
  const searchNodePackageFirst = resolveFeatureFlag("require_ref_searches_node_package_before_root", projectFlags);
  const packageOrder = [...new Set(searchNodePackageFirst
    ? [nodePackageName, project.config.name]
    : [project.config.name, nodePackageName])];
  for (const packageName of packageOrder) {
    const matches = candidates.filter((candidate) => candidate.packageName === packageName);
    if (matches.length > 0) return matches;
  }
  return [...candidates];
}
