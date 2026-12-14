export function isMetricFlowExecutablePath(executablePath: string | undefined): boolean {
  return /(?:^|[/\\])mf(?:-typescript)?(?:\.cmd)?$/i.test(executablePath ?? "");
}
