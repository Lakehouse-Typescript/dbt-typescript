import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { beginCliLogging } from "../dist/core/logging.js";
import { writeJinjaLog } from "../dist/core/jinja-logging.js";

test("writes redacted Jinja info and debug records with optional stdout output", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-jinja-log-"));
  const originalSecret = process.env.DBT_ENV_SECRET_JINJA_LOG_TEST;
  const originalWrite = process.stdout.write;
  const output = [];
  process.env.DBT_ENV_SECRET_JINJA_LOG_TEST = "jinja-secret-value";
  const restoreLogging = beginCliLogging({
    projectRoot: root,
    logPath: path.join(root, "logs"),
    logFormatFile: "json",
    logLevelFile: "trace",
    logLevel: "none",
    sendAnonymousUsageStats: false,
    useColorsFile: false,
  });
  process.stdout.write = (value) => {
    output.push(String(value));
    return true;
  };
  try {
    writeJinjaLog(root, "info: jinja-secret-value", true, false);
    writeJinjaLog(root, "debug: jinja-secret-value", false, true);
    writeJinjaLog(root, "always: jinja-secret-value", false, true, true);
  } finally {
    process.stdout.write = originalWrite;
    restoreLogging();
    if (originalSecret === undefined) delete process.env.DBT_ENV_SECRET_JINJA_LOG_TEST;
    else process.env.DBT_ENV_SECRET_JINJA_LOG_TEST = originalSecret;
  }
  try {
    assert.deepEqual(output, ["always: *****\n"]);
    const contents = await readFile(path.join(root, "logs", "dbt.log"), "utf8");
    assert.equal(contents.split("\n").filter(Boolean).length, 3);
    assert.match(contents, /JinjaLogInfo/);
    assert.match(contents, /JinjaLogDebug/);
    assert.match(contents, /info: \*\*\*\*\*/);
    assert.match(contents, /debug: \*\*\*\*\*/);
    assert.match(contents, /always: \*\*\*\*\*/);
    assert.doesNotMatch(contents, /jinja-secret-value/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
