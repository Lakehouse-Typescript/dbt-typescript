import { DbtError } from "../core/errors.js";

export function validateSemanticModelName(name: string, filePath: string, code = "INVALID_SEMANTIC_MODEL"): void {
  if (name.includes("__")) {
    throw new DbtError(`Semantic model name ${JSON.stringify(name)} cannot contain double underscores`, { code, filePath });
  }
}
