import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  beginCliLogging,
  dbtConsole,
  configureCliLogging,
  finishCliTelemetry,
  getCliInvocationId,
  getCliInvocationStartedAt,
  writeConsoleLog,
  writeDbtLog,
} from "../dist/core/logging.js";
import { DbtTelemetrySession } from "../dist/core/telemetry.js";

test("resolves logging settings from flags, environment, project, user and profile", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-log-settings-"));
  const keys = [
    "DBT_ENGINE_LOG_FORMAT",
    "DBT_ENGINE_LOG_LEVEL",
    "DBT_ENGINE_LOG_FORMAT_FILE",
    "DBT_ENGINE_LOG_LEVEL_FILE",
    "DBT_ENGINE_DEBUG",
    "DBT_ENGINE_QUIET",
  ];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const stdout = process.stdout.write;
  const output = [];
  try {
    for (const key of keys) delete process.env[key];
    process.stdout.write = (value) => {
      output.push(String(value));
      return true;
    };
    for (const [environment, options, json, visible] of [
      [{}, { projectFlags: { LOG_FORMAT: "json", log_level: "info" }, userSettingsFlags: { log_format: "text" } }, true, true],
      [{ DBT_ENGINE_LOG_FORMAT: "json" }, { projectFlags: { log_format: "text" } }, true, true],
      [{ DBT_ENGINE_LOG_FORMAT: "json" }, { logFormat: "text" }, false, true],
      [{}, { userSettingsFlags: { log_format: "json" }, profileConfig: { log_format: "text" } }, true, true],
      [{}, { profileConfig: { log_format: "json", quiet: true } }, true, false],
      [{ DBT_ENGINE_DEBUG: "true" }, { logFormat: "text" }, false, true],
      [{ DBT_ENGINE_QUIET: "true" }, { projectFlags: { quiet: false } }, false, false],
    ]) {
      for (const key of keys) delete process.env[key];
      Object.assign(process.env, environment);
      const restore = beginCliLogging({ projectRoot: root, sendAnonymousUsageStats: false });
      try {
        configureCliLogging({ projectRoot: root, useColors: false, ...options });
        output.length = 0;
        writeConsoleLog("message", environment.DBT_ENGINE_DEBUG ? "debug" : "info");
        assert.equal(output.length > 0, visible, JSON.stringify(options));
        if (visible) assert.equal(output[0].startsWith("{"), json, JSON.stringify(options));
      } finally {
        restore();
      }
    }
    const restore = beginCliLogging({
      projectRoot: root,
      logPath: path.join(root, "absolute"),
      logLevelFile: "trace",
      logFormatFile: "json",
      sendAnonymousUsageStats: false,
    });
    try {
      writeDbtLog("file only", "debug");
    } finally {
      restore();
    }
    assert.equal(JSON.parse((await readFile(path.join(root, "absolute", "dbt.log"), "utf8")).trim()).data.msg, "file only");
  } finally {
    process.stdout.write = stdout;
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("routes console and file logs using configured levels and formats", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-logging-"));
  const stdout = process.stdout.write;
  const stderr = process.stderr.write;
  const output = [];
  const errors = [];
  const restore = beginCliLogging({ projectRoot: root, logPath: "logs", sendAnonymousUsageStats: false });
  process.stdout.write = (value) => {
    output.push(String(value));
    return true;
  };
  process.stderr.write = (value) => {
    errors.push(String(value));
    return true;
  };
  try {
    assert.ok(getCliInvocationId());
    assert.ok(getCliInvocationStartedAt() instanceof Date);
    configureCliLogging({ projectRoot: root, logFormat: "json", logFormatFile: "json", logLevel: "warn", logLevelFile: "trace", useColors: false });
    dbtConsole.log("hidden on console");
    dbtConsole.debug("debug record");
    dbtConsole.warn("warning %s", "message");
    dbtConsole.error("error message");
    assert.equal(output.length, 0);
    assert.deepEqual(
      errors.map((line) => JSON.parse(line).info.level),
      ["warn", "error"],
    );
    configureCliLogging({
      projectRoot: root,
      logFormat: "text",
      logFormatFile: "text",
      logLevel: "debug",
      logLevelFile: "info",
      useColors: true,
      useColorsFile: false,
      quiet: false,
    });
    dbtConsole.debug("color message");
    dbtConsole.info("plain file message");
    assert.match(output[0], /\x1b\[90mcolor message/);
    configureCliLogging({ projectRoot: root, quiet: true, logLevel: "debug", logLevelFile: "none" });
    dbtConsole.warn("quiet warning");
    dbtConsole.error("visible error");
    assert.equal(errors.at(-1).includes("visible error"), true);
    assert.equal(
      errors.some((line) => line.includes("quiet warning")),
      false,
    );
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
    restore();
  }
  try {
    const lines = (await readFile(path.join(root, "logs", "dbt.log"), "utf8")).trim().split("\n");
    assert.equal(JSON.parse(lines[0]).data.msg, "hidden on console");
    assert.equal(JSON.parse(lines[1]).data.msg, "debug record");
    assert.match(lines.at(-1), /\[INFO\] plain file message/);
    assert.doesNotMatch(lines.at(-1), /\x1b/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resolves console and file color environment values", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-log-colors-"));
  const keys = ["DBT_ENGINE_USE_COLORS", "DBT_ENGINE_USE_COLORS_FILE"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const stderr = process.stderr.write;
  const output = [];
  process.stderr.write = (value) => {
    output.push(String(value));
    return true;
  };
  try {
    for (const [consoleColor, fileColor, consoleExpected, fileExpected] of [
      ["yes", "no", true, false],
      ["0", "true", false, true],
      ["invalid", "invalid", true, true],
    ]) {
      process.env[keys[0]] = consoleColor;
      process.env[keys[1]] = fileColor;
      const restore = beginCliLogging({ projectRoot: root, logPath: consoleColor, sendAnonymousUsageStats: false });
      try {
        output.length = 0;
        writeConsoleLog("color", "warn");
        writeDbtLog("color", "warn");
      } finally {
        restore();
      }
      assert.equal(output.join("").includes("\u001b["), consoleExpected);
      const file = await readFile(path.join(root, consoleColor, "dbt.log"), "utf8");
      assert.equal(file.includes("\u001b["), fileExpected);
    }
  } finally {
    process.stderr.write = stderr;
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("reports telemetry completion failures and redacts secrets", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-log-telemetry-"));
  const keys = ["DO_NOT_TRACK", "VORTEX_DEV_MODE", "DBT_ENV_SECRET_TEST_LOGGING"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.DO_NOT_TRACK = "false";
  process.env.VORTEX_DEV_MODE = "false";
  process.env.DBT_ENV_SECRET_TEST_LOGGING = "sensitive-log-value";
  const warnings = [];
  t.mock.method(process.stderr, "write", (value) => {
    warnings.push(String(value));
    return true;
  });
  let failure;
  t.mock.method(globalThis, "fetch", async () => {
    throw failure;
  });
  t.mock.method(DbtTelemetrySession.prototype, "finish", async () => {
    throw failure;
  });
  try {
    for (failure of [new Error("sensitive-log-value"), "sensitive-log-value"]) {
      const restore = beginCliLogging({ projectRoot: root, sendAnonymousUsageStats: true });
      try {
        warnings.length = 0;
        await finishCliTelemetry(1);
        assert.match(warnings[0], /Could not send anonymous usage events: \*\*\*\*\*/);
        assert.match(warnings[1], /Could not finish telemetry export: \*\*\*\*\*/);
        assert.doesNotMatch(warnings.join(""), /sensitive-log-value/);
      } finally {
        restore();
      }
    }
  } finally {
    t.mock.restoreAll();
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("resolves debug and quiet settings through environment and project layers", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-log-precedence-"));
  const keys = ["DBT_ENGINE_DEBUG", "DBT_ENGINE_QUIET", "DBT_ENGINE_LOG_LEVEL", "DBT_ENGINE_LOG_FORMAT"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const stdout = process.stdout.write;
  const stderr = process.stderr.write;
  const output = [];
  const errors = [];
  process.stdout.write = (value) => {
    output.push(String(value));
    return true;
  };
  process.stderr.write = (value) => {
    errors.push(String(value));
    return true;
  };

  const debugCases = [
    [{ DBT_ENGINE_DEBUG: "false" }, { projectFlags: { debug: true } }, false],
    [{ DBT_ENGINE_DEBUG: "invalid" }, { projectFlags: { debug: true } }, true],
    [{ DBT_ENGINE_DEBUG: "invalid" }, { projectFlags: { debug: false } }, false],
    [{ DBT_ENGINE_DEBUG: "invalid" }, { userSettingsFlags: { debug: true } }, true],
    [{ DBT_ENGINE_DEBUG: "invalid" }, { userSettingsFlags: { debug: false } }, false],
    [{ DBT_ENGINE_DEBUG: "invalid" }, { profileConfig: { debug: true } }, true],
    [{ DBT_ENGINE_DEBUG: "invalid" }, { profileConfig: { debug: false } }, false],
    [{ DBT_ENGINE_DEBUG: "false" }, { debug: true, projectFlags: { debug: false } }, true],
    [{ DBT_ENGINE_DEBUG: "invalid" }, {}, false],
  ];
  const quietCases = [
    [{ DBT_ENGINE_QUIET: "true" }, {}, false],
    [{ DBT_ENGINE_QUIET: "false" }, {}, true],
    [{}, { projectFlags: { quiet: true } }, false],
    [{}, { userSettingsFlags: { quiet: false } }, true],
    [{}, { profileConfig: { quiet: true } }, false],
    [{ DBT_ENGINE_QUIET: "true" }, { quiet: false }, true],
    [{}, {}, true],
  ];

  try {
    for (const key of keys) delete process.env[key];
    configureCliLogging({ projectRoot: root });

    for (const [environment, options, visible] of debugCases) {
      for (const key of keys) delete process.env[key];
      Object.assign(process.env, environment);
      const restore = beginCliLogging({ projectRoot: root, sendAnonymousUsageStats: false, useColors: false });
      try {
        configureCliLogging({ projectRoot: root, useColors: false, ...options });
        output.length = 0;
        writeConsoleLog("debug precedence", "debug");
        assert.equal(output.length > 0, visible, JSON.stringify({ environment, options }));
      } finally {
        restore();
      }
    }

    for (const [environment, options, visible] of quietCases) {
      for (const key of keys) delete process.env[key];
      Object.assign(process.env, environment);
      const restore = beginCliLogging({ projectRoot: root, sendAnonymousUsageStats: false, useColors: false });
      try {
        configureCliLogging({ projectRoot: root, useColors: false, ...options });
        output.length = 0;
        writeConsoleLog("quiet precedence", "info");
        assert.equal(output.length > 0, visible, JSON.stringify({ environment, options }));
        output.length = 0;
        errors.length = 0;
        writeConsoleLog("errors remain visible", "error");
        assert.equal(errors.length, 1);
      } finally {
        restore();
      }
    }
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("uses cwd defaults and text files when the console format is OTEL", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-log-defaults-"));
  const previousCwd = process.cwd();
  const keys = ["DBT_ENGINE_LOG_FORMAT", "DBT_ENGINE_LOG_FORMAT_FILE", "DBT_ENGINE_LOG_LEVEL", "DBT_ENGINE_LOG_LEVEL_FILE"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  try {
    for (const key of keys) delete process.env[key];
    configureCliLogging({ projectRoot: root });
    process.chdir(root);
    process.env.DBT_ENGINE_LOG_FORMAT_FILE = "json";
    writeDbtLog("without active logging", "info");
    const defaultRecord = JSON.parse((await readFile(path.join(root, "logs", "dbt.log"), "utf8")).trim());
    assert.equal(defaultRecord.data.msg, "without active logging");
    assert.equal(defaultRecord.info.invocation_id, "");

    delete process.env.DBT_ENGINE_LOG_FORMAT_FILE;
    const restore = beginCliLogging({
      projectRoot: root,
      logFormat: "otel",
      logPath: "otel-logs",
      logLevelFile: "trace",
      targetPath: "target",
      otelFileName: "events.jsonl",
      sendAnonymousUsageStats: false,
      useColorsFile: false,
    });
    try {
      writeDbtLog("otel console format", "info");
    } finally {
      restore();
    }
    assert.match(await readFile(path.join(root, "otel-logs", "dbt.log"), "utf8"), /\[INFO\] otel console format/);
    assert.equal((await readFile(path.join(root, "otel-logs", "events.jsonl"), "utf8")).includes("SpanStart"), true);
  } finally {
    process.chdir(previousCwd);
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    await rm(root, { recursive: true, force: true });
  }
});
