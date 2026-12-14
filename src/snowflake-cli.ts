#!/usr/bin/env node
import { asDbtError } from "./core/errors.js";
import { loadLocalEnvironmentFile, redactDbtSecretValues } from "./config/environment.js";
import { runSnowflakeAnalyticsCommand } from "./snowflake/cli.js";

try {
  await loadLocalEnvironmentFile();
  process.exitCode = await runSnowflakeAnalyticsCommand(process.argv.slice(2));
} catch (error) {
  const dbtError = asDbtError(error);
  console.error(`Error [${dbtError.code}]: ${redactDbtSecretValues(dbtError.message)}`);
  process.exitCode = dbtError.code === "CLI_USAGE" ? 2 : 1;
}
