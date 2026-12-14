export class DbtError extends Error {
  readonly code: string;
  readonly filePath?: string;

  constructor(message: string, options: { code?: string; filePath?: string; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "DbtError";
    this.code = options.code ?? "DBT_ERROR";
    if (options.filePath !== undefined) this.filePath = options.filePath;
  }
}

export function asDbtError(error: unknown, context?: string): DbtError {
  if (error instanceof DbtError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new DbtError(context ? `${context}: ${message}` : message, { cause: error });
}
