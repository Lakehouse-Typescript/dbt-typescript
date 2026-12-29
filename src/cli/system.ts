import { writeOutput } from "../core/output.js";
import { dbtConsole } from "../core/logging.js";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { ADBC_DRIVER_NAMES } from "../adapter/registry.js";
import { DbtError } from "../core/errors.js";
import { redactDbtSecretValues } from "../config/environment.js";
import { installDbtCdnAdbcDriver, isDbtCdnAdbcDriverName } from "../adapter/adbc/driver-installer.js";

const execFile = promisify(execFileCallback);

export async function runSystemCommand(positionals: string[]): Promise<number> {
  if (positionals[0] !== "install-drivers" || positionals.length !== 1) {
    throw new DbtError("Use `system install-drivers` to install the supported ADBC drivers", { code: "CLI_USAGE" });
  }

  const installed = new Set<string>();
  const communityDrivers: string[] = [];
  for (const driver of ADBC_DRIVER_NAMES) {
    if (!isDbtCdnAdbcDriverName(driver)) {
      communityDrivers.push(driver);
      continue;
    }
    dbtConsole.log(`Installing ${driver} ADBC driver`);
    try {
      const driverPath = await installDbtCdnAdbcDriver(driver);
      installed.add(driver);
      dbtConsole.log(`Cached ${driver} ADBC driver at ${pathRelativeToHome(driverPath)}`);
    } catch (error) {
      if (error instanceof DbtError && error.code === "ADBC_DRIVER_PLATFORM_UNSUPPORTED") {
        communityDrivers.push(driver);
        continue;
      }
      throw error;
    }
  }

  let installerMissing = false;
  for (const driver of communityDrivers) {
    dbtConsole.log(`Installing ${driver} ADBC driver`);
    const driverArgs = ["install", driver];
    try {
      const result = await execFile("dbc", driverArgs, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
      if (result.stdout.trim()) writeOutput("stdout", `${redactDbtSecretValues(result.stdout.trimEnd())}\n`);
      if (result.stderr.trim()) writeOutput("stderr", `${redactDbtSecretValues(result.stderr.trimEnd())}\n`);
      installed.add(driver);
    } catch (error) {
      const code = typeof error === "object" && error !== null ? (error as NodeJS.ErrnoException).code : undefined;
      if (code === "ENOENT") {
        installerMissing = true;
        break;
      }
      const details = redactDbtSecretValues(error instanceof Error ? error.message : String(error));
      throw new DbtError(`Could not install the ${driver} ADBC driver: ${details}`, { code: "ADBC_DRIVER_INSTALL_FAILED", cause: error });
    }
  }

  dbtConsole.log(`Ready ${installed.size} ADBC drivers`);
  const remainingDrivers = communityDrivers.filter((driver) => !installed.has(driver));
  if (remainingDrivers.length > 0) {
    const command = `dbc install ${remainingDrivers.join(" ")}`;
    dbtConsole.log(installerMissing ? `Community ADBC drivers are available with ${command}` : `Install remaining ADBC drivers with ${command}`);
  }
  return 0;
}

function pathRelativeToHome(filePath: string): string {
  const homeDirectory = process.env.HOME ?? process.env.USERPROFILE;
  return homeDirectory && filePath.startsWith(`${homeDirectory}/`) ? `~/${filePath.slice(homeDirectory.length + 1)}` : filePath;
}
