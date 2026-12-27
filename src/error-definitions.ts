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

/** Match DbtError and optionally narrow its code. */
export function isDbtError<Value extends DbtError["code"]>(error: unknown, code: Value, ...others: Value[]): error is DbtError & { readonly code: Value };
export function isDbtError(error: unknown, ...codes: DbtError["code"][]): error is DbtError;
export function isDbtError(error: unknown, ...codes: DbtError["code"][]): error is DbtError {
  return error instanceof DbtError && (codes.length === 0 || codes.includes(error.code));
}
