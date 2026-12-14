#!/usr/bin/env node
import { asDbtError } from "./core/errors.js";
import { parseArguments } from "./cli/arguments.js";
import { runCommand } from "./cli/commands.js";
import { runMetricFlowCommand } from "./metricflow/cli.js";
import { runSnowflakeAnalyticsCommand } from "./snowflake/cli.js";
import { loadLocalEnvironmentFile } from "./config/environment.js";
import { redactDbtSecretValues } from "./config/environment.js";

try {
  await loadLocalEnvironmentFile();
  const invokedAsMetricFlow = /(?:^|[/\\])mf(?:\.cmd)?$/i.test(process.argv[1] ?? "");
  const commandArguments = process.argv.slice(2);
  const metricFlowSubcommand = commandArguments[0] === "mf" || commandArguments[0] === "sl";
  const status = invokedAsMetricFlow
    ? await runMetricFlowCommand(commandArguments)
    : metricFlowSubcommand
      ? await runMetricFlowCommand(commandArguments.slice(1))
    : commandArguments[0] === "snowflake-analytics"
      ? await runSnowflakeAnalyticsCommand(commandArguments.slice(1))
    : commandArguments[0] === "snowflake" && commandArguments[1] === "analytics"
      ? await runSnowflakeAnalyticsCommand(commandArguments.slice(2))
      : await runCommand(parseArguments(commandArguments));
  process.exitCode = status;
} catch (error) {
  const dbtError = asDbtError(error);
  console.error(`Error [${dbtError.code}]: ${redactDbtSecretValues(dbtError.message)}`);
  process.exitCode = 2;
}
