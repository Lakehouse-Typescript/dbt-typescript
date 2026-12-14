import { writeCliOutput, writeConsoleLog, writeDbtLog } from "./logging.js";
import { redactDbtSecretValues } from "../config/environment.js";

export function writeJinjaLog(projectRoot: string, message: string, info: boolean, toStdout: boolean, alwaysOutput = false): void {
  const safeMessage = redactDbtSecretValues(message);
  const level = info ? "info" : "debug";
  const name = info ? "JinjaLogInfo" : "JinjaLogDebug";
  writeDbtLog(safeMessage, level, projectRoot, name);
  if (toStdout) {
    if (alwaysOutput) writeCliOutput(safeMessage);
    else writeConsoleLog(safeMessage, level, name);
  }
}
