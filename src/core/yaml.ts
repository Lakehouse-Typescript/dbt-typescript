import { DbtError } from "./errors.js";

class RecursiveYamlAnchorError extends Error {}

function assertAcyclicYamlValue(value: unknown, active: WeakSet<object>, visited: WeakSet<object>): void {
  if (typeof value !== "object" || value === null) return;
  if (active.has(value)) throw new RecursiveYamlAnchorError();
  if (visited.has(value)) return;
  active.add(value);
  if (Array.isArray(value)) {
    for (const entry of value) assertAcyclicYamlValue(entry, active, visited);
  } else if (value instanceof Map) {
    for (const [key, entry] of value) {
      assertAcyclicYamlValue(key, active, visited);
      assertAcyclicYamlValue(entry, active, visited);
    }
  } else if (value instanceof Set) {
    for (const entry of value) assertAcyclicYamlValue(entry, active, visited);
  } else {
    for (const entry of Object.values(value)) assertAcyclicYamlValue(entry, active, visited);
  }
  active.delete(value);
  visited.add(value);
}

export function yamlToJS<T>(convert: () => T, options: { code: string; filePath?: string }): T {
  try {
    const value = convert();
    assertAcyclicYamlValue(value, new WeakSet(), new WeakSet());
    return value;
  } catch (error) {
    const message =
      error instanceof RecursiveYamlAnchorError
        ? "Recursive YAML anchors are not supported"
        : error instanceof RangeError
          ? "YAML parsing exceeded the recursion limit; recursive anchors are not supported"
          : error instanceof Error
            ? error.message
            : String(error);
    throw new DbtError(message, {
      code: options.code,
      ...(options.filePath === undefined ? {} : { filePath: options.filePath }),
      cause: error,
    });
  }
}
