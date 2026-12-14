import type { RelationParts } from "./types.js";

export function relationCacheKey(parts: RelationParts): string {
  return JSON.stringify([parts.database ?? null, parts.schema ?? null, parts.identifier]);
}
