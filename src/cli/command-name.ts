export function isMetricFlowExecutablePath(executablePath: string | undefined): boolean {
  return /(?:^|[/\\])mf(?:-(?:ts|typescript))?(?:\.cmd|\.js)?$/i.test(executablePath ?? "");
}

const invokedName = process.argv[1]?.split(/[\\/]/).pop();
export const dbtName = invokedName === "dbt-ts" || invokedName === "dbt-typescript" ? invokedName : "dbt";
export const mfName = invokedName === "mf-ts" || invokedName === "mf-typescript" ? invokedName : "mf";
