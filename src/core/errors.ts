import { DbtError } from "../error-definitions.js";
export { DbtError } from "../error-definitions.js";

export function asDbtError(error: unknown, context?: string): DbtError {
  if (error instanceof DbtError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new DbtError(context ? `${context}: ${message}` : message, { cause: error });
}
