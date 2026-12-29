import { withRunnerOptions, type DbtRunnerOptions } from "../core/output.js";
import { asDbtError, type DbtError } from "../core/errors.js";
import { loadLocalEnvironmentFile } from "../config/environment.js";
import type { CliArguments } from "./arguments.js";
import { parseArguments } from "./arguments.js";
import { runCommand } from "./commands.js";
import { runMetricFlowCommand } from "../metricflow/cli.js";
import { captureRunResults, type RunResultEntry } from "../project/run-results.js";
import type { CatalogArtifact } from "../project/catalog.js";

export interface DbtRunnerResult {
  success: boolean;
  exitCode: number;
  result?: RunResultEntry[];
  catalog?: CatalogArtifact;
  exception?: DbtError;
}

function isCliArguments(value: readonly string[] | CliArguments): value is CliArguments {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function runDbtCommand(
  argumentsOrCli: readonly string[] | CliArguments,
  overrides: Partial<CliArguments> = {},
  options: DbtRunnerOptions = {},
): Promise<number> {
  return withRunnerOptions(options, () => invokeCommand(argumentsOrCli, overrides));
}

async function invokeCommand(argumentsOrCli: readonly string[] | CliArguments, overrides: Partial<CliArguments>): Promise<number> {
  await loadLocalEnvironmentFile();
  if (!isCliArguments(argumentsOrCli)) {
    const commandLine = [...argumentsOrCli];
    if (commandLine[0] === "mf" || commandLine[0] === "sl") {
      return runMetricFlowCommand(commandLine.slice(1));
    }
  }
  const cliArguments: CliArguments = isCliArguments(argumentsOrCli)
    ? { ...argumentsOrCli, positional: [...argumentsOrCli.positional] }
    : parseArguments([...argumentsOrCli]);
  Object.assign(cliArguments, overrides);
  if (overrides.positional) cliArguments.positional = [...overrides.positional];
  return runCommand(cliArguments);
}

export class DbtRunner {
  constructor(private readonly options: DbtRunnerOptions = {}) {}

  async invoke(argumentsOrCli: readonly string[] | CliArguments, overrides: Partial<CliArguments> = {}): Promise<DbtRunnerResult> {
    const invocation = await captureRunResults(() => runDbtCommand(argumentsOrCli, overrides, this.options));
    if (!invocation.success) {
      const exception = asDbtError(invocation.error);
      return {
        success: false,
        exitCode: 2,
        exception,
      };
    }
    return {
      success: invocation.value === 0,
      exitCode: invocation.value,
      ...(invocation.results === undefined ? {} : { result: invocation.results }),
      ...(invocation.catalog === undefined ? {} : { catalog: invocation.catalog }),
    };
  }
}
