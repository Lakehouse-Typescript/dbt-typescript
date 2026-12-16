import { DbtError } from "../core/errors.js";
import type { DbtNode, DbtRef } from "../core/types.js";
import type { DiscoveredProject } from "./discover.js";
import { selectRefCandidates } from "./ref-resolution.js";

function matchesFor(source: string, expression: RegExp): string[][] {
  const matches: string[][] = [];
  for (const match of source.matchAll(expression)) matches.push(match.slice(1).map((value) => value ?? ""));
  return matches;
}

function resolveModel(
  name: string,
  packageName: string | undefined,
  preferredPackage: string,
  nodes: DbtNode[],
  discovered: DiscoveredProject,
  version?: string | number,
): DbtNode | undefined {
  const candidates = nodes.filter((node) => ["model", "seed", "snapshot"].includes(node.resourceType) && node.name === name);
  const selected = selectRefCandidates(candidates, discovered.project, preferredPackage, packageName);
  if (version !== undefined) return selected.find((node) => node.version !== undefined && String(node.version) === String(version));
  return (
    selected.find((node) => node.version === undefined) ??
    selected.find((node) => node.version !== undefined && String(node.version) === String(node.latestVersion))
  );
}

export function resolveDependencies(discovered: DiscoveredProject): void {
  const nodesByName = discovered.nodes;
  const sourcesByName = discovered.sourceDefinitions;
  const refExpression = /\bref\s*\(\s*(['"])([^'"]+)\1\s*(?:,\s*(['"])([^'"]+)\3\s*)?(?:,\s*(?:version|v)\s*=\s*(?:(\d+(?:\.\d+)?)|(['"])([^'"]+)\6))?\s*\)/g;
  const sourceExpression = /\bsource\s*\(\s*(['"])([^'"]+)\1\s*,\s*(['"])([^'"]+)\3\s*\)/g;

  for (const node of nodesByName) {
    const refs = matchesFor(node.rawCode, refExpression);
    const sources = matchesFor(node.rawCode, sourceExpression);
    for (const [, firstValue, , secondValue, numericVersion, , stringVersion] of refs) {
      const first = firstValue ?? "";
      const second = secondValue ?? "";
      if (!first) continue;
      const packageName = second ? first : undefined;
      const modelName = second || first;
      const requestedVersion = numericVersion ? Number(numericVersion) : stringVersion || undefined;
      const resolved = resolveModel(modelName, packageName, node.packageName, nodesByName, discovered, requestedVersion);
      if (!resolved)
        throw new DbtError(
          `Model ${node.name} references unknown${requestedVersion === undefined ? "" : ` version ${JSON.stringify(requestedVersion)} of`} model ${packageName ? `${packageName}.` : ""}${modelName}`,
          { code: "REF_NOT_FOUND", filePath: node.originalFilePath },
        );
      const ref: DbtRef = packageName
        ? requestedVersion === undefined
          ? [modelName, packageName]
          : [modelName, packageName, requestedVersion]
        : requestedVersion === undefined
          ? [modelName]
          : [modelName, undefined, requestedVersion];
      if (!node.refs.some((entry) => JSON.stringify(entry) === JSON.stringify(ref))) node.refs.push(ref);
      if (!node.dependsOn.includes(resolved.uniqueId)) node.dependsOn.push(resolved.uniqueId);
    }

    for (const [, sourceNameValue, , tableNameValue] of sources) {
      const sourceName = sourceNameValue ?? "";
      const tableName = tableNameValue ?? "";
      if (!sourceName || !tableName) continue;
      const definition = sourcesByName.get(`${node.packageName}.${sourceName}.${tableName}`);
      if (!definition)
        throw new DbtError(`Model ${node.name} references unknown source ${sourceName}.${tableName}`, {
          code: "SOURCE_NOT_FOUND",
          filePath: node.originalFilePath,
        });
      const sourceNodeId = `source.${node.packageName}.${sourceName}.${tableName}`;
      if (!node.sources.some(([existingSource, existingTable]) => existingSource === sourceName && existingTable === tableName)) {
        node.sources.push([sourceName, tableName]);
      }
      if (!node.dependsOn.includes(sourceNodeId)) node.dependsOn.push(sourceNodeId);
    }
  }
}
