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
