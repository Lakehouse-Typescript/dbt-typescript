#!/usr/bin/env node
import { asDbtError } from "./core/errors.js";
import { parseArguments } from "./cli/arguments.js";
import { dbtName, isMetricFlowExecutablePath, mfName } from "./cli/command-name.js";
import { runCliCommand } from "./cli/commands.js";
import { runMetricFlowCommand } from "./metricflow/cli.js";
import { runSnowflakeAnalyticsCommand } from "./snowflake/cli.js";
import { loadLocalEnvironmentFile } from "./config/environment.js";
import { redactDbtSecretValues } from "./config/environment.js";

const invokedAsMetricFlow = isMetricFlowExecutablePath(process.argv[1]);
const commandArguments = process.argv.slice(2);
const metricFlowSubcommand = commandArguments[0] === "mf" || commandArguments[0] === "sl";

try {
  await loadLocalEnvironmentFile();
  const status = invokedAsMetricFlow
    ? await runMetricFlowCommand(commandArguments)
    : metricFlowSubcommand
      ? await runMetricFlowCommand(commandArguments.slice(1))
      : commandArguments[0] === "snowflake" && commandArguments[1] === "analytics"
        ? await runSnowflakeAnalyticsCommand(commandArguments.slice(2))
        : await runCliCommand(parseArguments(commandArguments));
  process.exitCode = status;
} catch (error) {
  const dbtError = asDbtError(error);
  const command = invokedAsMetricFlow ? mfName : metricFlowSubcommand ? `${dbtName} ${commandArguments[0]}` : dbtName;
  const hint = dbtError.code === "CLI_USAGE" ? `\nRun ${command} --help for usage.` : "";
  console.error(`Error [${dbtError.code}]: ${redactDbtSecretValues(dbtError.message + hint)}`);
  process.exitCode = 2;
}
