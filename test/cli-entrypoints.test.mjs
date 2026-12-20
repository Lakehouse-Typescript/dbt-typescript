import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DBT_VERSION } from "../dist/core/version.js";

const execFile = promisify(execFileCallback);
const entry = (name) => fileURLToPath(new URL(`../dist/${name}.js`, import.meta.url));

test("routes CLI entry points and reports usage errors", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "dbt-entrypoints-"));
  try {
    for (const [file, args, expected] of [
      ["cli", ["--version"], new RegExp(`dbt ${DBT_VERSION.replaceAll(".", "\\.")}`)],
      ["cli", ["mf", "--help"], /MetricFlow/],
      ["cli", ["sl", "--help"], /MetricFlow/],
      ["cli", ["snowflake", "analytics", "--help"], /Snowflake Analytics/],
      ["snowflake-cli", ["--version"], /Snowflake Analytics/],
    ]) {
      const { stdout } = await execFile(process.execPath, [entry(file), ...args], { cwd });
      assert.match(stdout, expected, args.join(" "));
    }
    for (const [file, argument] of [
      ["cli", "--unknown-flag"],
      ["snowflake-cli", "unknown-command"],
    ]) {
      await assert.rejects(
        execFile(process.execPath, [entry(file), argument], { cwd }),
        (error) => error.code === 2 && /Error \[CLI_USAGE\]/.test(error.stderr),
      );
    }
    await assert.rejects(
      execFile(process.execPath, [entry("snowflake-cli"), "warehouse-usage", "--start-time", "2026-01-01T99:99Z", "--end-time", "2026-01-02", "--compile"], {
        cwd,
      }),
      (error) => error.code === 1 && /INVALID_SNOWFLAKE_ANALYTICS_RANGE/.test(error.stderr),
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("redacts secrets when executable entry points report errors", async (t) => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "dbt-entrypoint-errors-"));
  const previous = { cwd: process.cwd(), argv: process.argv, exitCode: process.exitCode, secret: process.env.DBT_ENV_SECRET_TEST };
  const errors = [];
  const report = t.mock.method(console, "error", (message) => errors.push(message));
  try {
    process.chdir(cwd);
    process.env.DBT_ENV_SECRET_TEST = "sentinel-secret";
    for (const [file, argument] of [
      ["cli", "--invalid-sentinel-secret"],
      ["snowflake-cli", "invalid-sentinel-secret"],
    ]) {
      process.argv = [process.execPath, file, argument];
      await import(new URL(`../dist/${file}.js?error-reporting`, import.meta.url));
      assert.equal(process.exitCode, 2);
      assert.match(errors.at(-1), /Error \[CLI_USAGE\].*\*{5}/);
      assert.doesNotMatch(errors.at(-1), /sentinel-secret/);
    }
  } finally {
    report.mock.restore();
    process.chdir(previous.cwd);
    process.argv = previous.argv;
    process.exitCode = previous.exitCode;
    if (previous.secret === undefined) delete process.env.DBT_ENV_SECRET_TEST;
    else process.env.DBT_ENV_SECRET_TEST = previous.secret;
    await rm(cwd, { recursive: true, force: true });
  }
});
