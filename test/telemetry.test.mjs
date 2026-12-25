import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DbtTelemetrySession, createInvocationId, createOtlpEndpoint } from "../dist/core/telemetry.js";
import {
  beginAnonymousUsageTelemetry,
  configureAnonymousUsageTelemetry,
  finishAnonymousUsageTelemetry,
  recordAnonymousUsageResource,
} from "../dist/core/anonymous-telemetry.js";

async function workspace(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-telemetry-test-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function environment(values, run) {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    await run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("writes spans and logs to a moved telemetry file and Parquet", async () =>
  workspace(async (root) => {
    const session = new DbtTelemetrySession({
      projectRoot: root,
      invocationId: "not-a-uuid",
      command: "run",
      otelFileName: "events.jsonl",
      otelParquetFileName: "events.parquet",
    });
    assert.equal(session.hasLogExport, true);
    session.configure({ logPath: "new-logs" });
    const span = session.startSpan("model", { count: 2 }, { parentSpanId: session.invocationSpan.spanId, startTime: "2025-01-01T00:00:00Z" });
    session.endSpan(span, { endTime: "2025-01-01T00:00:01Z", attributes: { done: true }, outcome: "error" });
    session.endSpan(span);
    session.log("finished", "warn", "RunFinished", { console: false, export: true });
    await session.finish(1);
    const records = (await readFile(path.join(root, "new-logs/events.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
    assert.deepEqual(
      records.map((record) => record.record_type),
      ["SpanStart", "SpanStart", "SpanEnd", "LogRecord", "SpanEnd"],
    );
    assert.equal(records[2].parent_span_id, session.invocationSpan.spanId);
    assert.equal(records[2].attributes.done, true);
    assert.equal(records[3].severity_text, "WARN");
    assert.equal(records[4].attributes.exit_code, 1);
    const parquet = await readFile(path.join(root, "target/metadata/events.parquet"));
    assert.equal(parquet.subarray(0, 4).toString(), "PAR1");
    assert.equal(parquet.subarray(-4).toString(), "PAR1");
  }));

test("exports OTLP logs and spans with headers and retries", async () =>
  workspace(async (root) => {
    await environment(
      {
        OTEL_EXPORTER_OTLP_ENDPOINT: "https://example.test/base",
        OTEL_EXPORTER_OTLP_HEADERS: "token=hello%20world",
        OTEL_EXPORTER_OTLP_LOGS_HEADERS: "scope=logs",
        OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "https://example.test/custom/logs",
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: undefined,
      },
      async () => {
        const original = globalThis.fetch;
        const requests = [];
        globalThis.fetch = async (url, options) => {
          requests.push({ url, options, body: JSON.parse(options.body) });
          return requests.length === 1 ? new Response("", { status: 429, headers: { "retry-after": "0" } }) : new Response("", { status: 200 });
        };
        try {
          const session = new DbtTelemetrySession({
            projectRoot: root,
            invocationId: "0123456789abcdef0123456789abcdef",
            command: "build",
            otlpEndpoint: createOtlpEndpoint(),
          });
          const span = session.startSpan("child", { number: 1.5, list: [null, true, 3, { key: "value" }] });
          session.endSpan(span, { outcome: "error" });
          session.log("bad", "error", "Failure", { console: false, export: true });
          await session.finish(1);
          assert.equal(requests.length, 3);
          assert.equal(requests[0].url, "https://example.test/custom/logs");
          assert.equal(requests[0].options.headers.token, "hello world");
          assert.equal(requests[0].options.headers.scope, "logs");
          assert.equal(requests[1].body.resourceLogs[0].scopeLogs[0].logRecords[0].severityNumber, 17);
          assert.equal(requests[2].url, "https://example.test/base/v1/traces");
          const spans = requests[2].body.resourceSpans[0].scopeSpans[0].spans;
          assert.equal(spans[0].status.code, "STATUS_CODE_ERROR");
          assert.equal(spans[1].status.code, "STATUS_CODE_ERROR");
          assert.equal(spans[1].traceId, "0123456789abcdef0123456789abcdef");
        } finally {
          globalThis.fetch = original;
        }
      },
    );
  }));

test("reports permanent OTLP export errors without failing the invocation", async () =>
  workspace(async (root) => {
    const originalFetch = globalThis.fetch;
    const originalWrite = process.stderr.write;
    const warnings = [];
    globalThis.fetch = async () => new Response("", { status: 400 });
    process.stderr.write = (value) => {
      warnings.push(String(value));
      return true;
    };
    try {
      const session = new DbtTelemetrySession({ projectRoot: root, invocationId: "test", command: "run", otlpEndpoint: "https://example.test/v1/traces" });
      await session.finish(0);
    } finally {
      globalThis.fetch = originalFetch;
      process.stderr.write = originalWrite;
    }
    assert.match(warnings.join(""), /Could not export telemetry.*HTTP 400/);
  }));

test("honors OTLP retry dates and falls back for invalid headers and network errors", async (t) =>
  workspace(async (root) => {
    const nativeTimeout = globalThis.setTimeout;
    const delays = [];
    const requests = [];
    t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
      if (delay === 1000) return nativeTimeout(callback, delay, ...args);
      delays.push(delay);
      return nativeTimeout(callback, 0, ...args);
    });
    t.mock.method(globalThis, "fetch", async (url) => {
      requests.push(url);
      switch (requests.length) {
        case 1:
          return new Response("", { status: 429, headers: { "retry-after": "Wed, 01 Jan 2020 00:00:00 GMT" } });
        case 2:
          return new Response("", { status: 503, headers: { "retry-after": "invalid" } });
        case 4:
          throw new Error("Connection reset");
        case 5:
          return new Response("", { status: 503, headers: { "retry-after": "10" } });
        default:
          return new Response("", { status: 200 });
      }
    });
    const session = new DbtTelemetrySession({
      projectRoot: root,
      invocationId: "retry-test",
      command: "run",
      otlpEndpoint: "https://example.test",
    });
    session.log("debug", "debug", "Debug", { console: false, export: true });
    session.log("warning", "warning", "Warning", { console: false, export: true });
    await session.finish(0);
    assert.deepEqual(requests, [...Array(3).fill("https://example.test/v1/logs"), ...Array(3).fill("https://example.test/v1/traces")]);
    assert.deepEqual(delays, [0, 400, 200, 3000]);
  }));

test("flushes full OTLP batches and reports exhausted retries", async (t) =>
  workspace(async (root) => {
    const requests = [];
    const warnings = [];
    t.mock.method(process.stderr, "write", (value) => {
      warnings.push(String(value));
      return true;
    });
    t.mock.method(globalThis, "fetch", async (url, options) => {
      requests.push([url, JSON.parse(options.body)]);
      return new Response("", { status: url.endsWith("/logs") && requests.length <= 3 ? 503 : 200, headers: { "retry-after": "0" } });
    });
    const session = new DbtTelemetrySession({
      projectRoot: root,
      invocationId: "0123456789abcdef0123456789abcdef",
      command: "run",
      otlpEndpoint: "https://example.test/v1/traces",
    });
    for (let index = 0; index < 65; index++) session.log(`message ${index}`, "info", "Batch", { console: false, export: true });
    await session.finish(0);
    assert.equal(requests.filter(([url]) => url.endsWith("/logs")).length, 4);
    assert.equal(requests[0][1].resourceLogs[0].scopeLogs[0].logRecords.length, 64);
    assert.match(warnings.join(""), /Could not export telemetry.*HTTP 503/);
  }));

test("flushes scheduled exports and writes Parquet without a telemetry log file", async (t) =>
  workspace(async (root) => {
    const nativeTimeout = globalThis.setTimeout;
    let flush;
    const requests = [];
    t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
      if (delay !== 1000) return nativeTimeout(callback, delay, ...args);
      flush = callback;
      return nativeTimeout(() => {}, 60_000);
    });
    t.mock.method(globalThis, "fetch", async (url, options) => {
      requests.push([url, JSON.parse(options.body)]);
      return new Response("", { status: 200 });
    });
    const session = new DbtTelemetrySession({
      projectRoot: root,
      invocationId: "0123456789abcdef0123456789abcdef",
      command: "run",
      otelParquetFileName: "events.parquet",
      otlpEndpoint: "https://example.test/v1/traces",
    });
    session.log("scheduled", "info", "Scheduled", { console: false, export: true });
    assert.equal(typeof flush, "function");
    flush();
    await session.finish(0);
    assert.ok(requests.some(([url]) => url.endsWith("/v1/logs")));
    assert.ok(requests.some(([url]) => url.endsWith("/v1/traces")));
    const parquet = await readFile(path.join(root, "target/metadata/events.parquet"));
    assert.equal(parquet.subarray(0, 4).toString(), "PAR1");
  }));

test("records anonymous usage locally and honors opt out", async () =>
  workspace(async (root) => {
    const output = path.join(root, "events.jsonl");
    await writeFile(path.join(root, "profiles.yml"), "{}\n");
    await environment(
      { VORTEX_DEV_MODE: "true", VORTEX_DEV_MODE_OUTPUT_PATH: output, DO_NOT_TRACK: undefined, DBT_ENGINE_SEND_ANONYMOUS_USAGE_STATS: undefined },
      async () => {
        const options = {
          invocationId: "invocation",
          command: "run",
          projectRoot: root,
          profilesDirectory: root,
          invocationStartedAt: new Date("2025-01-01T00:00:00Z"),
          sendAnonymousUsageStats: true,
        };
        let restore = beginAnonymousUsageTelemetry(options);
        try {
          configureAnonymousUsageTelemetry({ projectName: "shop" });
          recordAnonymousUsageResource({ uniqueId: "model.shop.orders", status: "success", executionTime: 0.2, compiledCode: "SELECT 1", skipped: false });
          await finishAnonymousUsageTelemetry(0);
          await finishAnonymousUsageTelemetry(0);
        } finally {
          restore();
        }
        const events = (await readFile(output, "utf8")).trim().split("\n").map(JSON.parse);
        assert.equal(events.length, 4);
        assert.equal(events[0].message.progress, "start");
        assert.equal(events[2].message.run_status, "SUCCESS");
        assert.equal(events[3].message.node_count, 1);
        assert.match(await readFile(path.join(root, ".user.yml"), "utf8"), /id:/);
        await environment({ DO_NOT_TRACK: "1" }, async () => {
          restore = beginAnonymousUsageTelemetry({ ...options, sendAnonymousUsageStats: true });
          try {
            recordAnonymousUsageResource({ uniqueId: "model.shop.x", status: "error", executionTime: 0, compiledCode: null, skipped: true });
            await finishAnonymousUsageTelemetry(1);
          } finally {
            restore();
          }
        });
        assert.equal((await readFile(output, "utf8")).trim().split("\n").length, 4);
      },
    );
  }));

test("resolves invocation IDs and optional export endpoints", async () => {
  await environment({ DBT_INVOCATION_ID: " fixed ", OTEL_EXPORTER_OTLP_ENDPOINT: "  " }, async () => {
    assert.equal(createInvocationId(), "fixed");
    assert.equal(createOtlpEndpoint(), undefined);
  });
  await environment({ DBT_INVOCATION_ID: undefined }, async () => assert.match(createInvocationId(), /^[0-9a-f-]{36}$/));
});

test("applies anonymous usage settings in precedence order", async () =>
  workspace(async (root) => {
    const cases = [
      [{}, {}, {}, false],
      [{}, { sendAnonymousUsageStats: true }, {}, true],
      [{ DBT_ENGINE_SEND_ANONYMOUS_USAGE_STATS: "yes" }, {}, {}, true],
      [{}, {}, { projectFlags: { send_anonymous_usage_stats: true } }, true],
      [{ DBT_ENGINE_SEND_ANONYMOUS_USAGE_STATS: "OFF" }, {}, { projectFlags: { send_anonymous_usage_stats: true } }, false],
      [{ DBT_ENGINE_SEND_ANONYMOUS_USAGE_STATS: "yes" }, { sendAnonymousUsageStats: false }, {}, false],
      [{ DBT_ENGINE_SEND_ANONYMOUS_USAGE_STATS: "unknown" }, {}, { projectFlags: { SEND_ANONYMOUS_USAGE_STATS: false } }, false],
      [{}, {}, { userSettingsFlags: { send_anonymous_usage_stats: false }, profileConfig: { send_anonymous_usage_stats: true } }, false],
      [{}, {}, { profileConfig: { send_anonymous_usage_stats: false } }, false],
      [{ DO_NOT_TRACK: "1" }, { sendAnonymousUsageStats: true }, {}, false],
    ];
    for (const [index, [env, options, settings, enabled]] of cases.entries()) {
      const output = path.join(root, `events-${index}.jsonl`);
      await environment(
        {
          VORTEX_DEV_MODE: "true",
          VORTEX_DEV_MODE_OUTPUT_PATH: output,
          DO_NOT_TRACK: undefined,
          DBT_ENGINE_SEND_ANONYMOUS_USAGE_STATS: undefined,
          ...env,
        },
        async () => {
          const restore = beginAnonymousUsageTelemetry({
            invocationId: "run",
            command: "run",
            projectRoot: root,
            profilesDirectory: root,
            invocationStartedAt: new Date(),
            ...options,
          });
          try {
            configureAnonymousUsageTelemetry(settings);
            await finishAnonymousUsageTelemetry(0);
          } finally {
            restore();
          }
        },
      );
      if (enabled) assert.equal(JSON.parse((await readFile(output, "utf8")).split("\n")[0]).message.progress, "start");
      else await assert.rejects(readFile(output, "utf8"), { code: "ENOENT" });
    }
  }));

test("recovers anonymous usage identifiers from invalid or unwritable cookies", async () =>
  workspace(async (root) => {
    for (const [name, cookie] of [
      ["valid", "id: existing-id\n"],
      ["invalid", "id: [\n"],
      ["empty", "id: ''\n"],
      ["directory", undefined],
    ]) {
      const directory = path.join(root, name);
      await mkdir(directory);
      await writeFile(path.join(directory, "profiles.yml"), "{}\n");
      const cookiePath = path.join(directory, ".user.yml");
      if (cookie === undefined) await mkdir(cookiePath);
      else await writeFile(cookiePath, cookie);
      const output = path.join(directory, "events.jsonl");
      await environment({ VORTEX_DEV_MODE: "true", VORTEX_DEV_MODE_OUTPUT_PATH: output, DO_NOT_TRACK: undefined }, async () => {
        const restore = beginAnonymousUsageTelemetry({
          invocationId: "run",
          command: "run",
          projectRoot: root,
          profilesDirectory: directory,
          invocationStartedAt: new Date(),
          sendAnonymousUsageStats: true,
        });
        try {
          await finishAnonymousUsageTelemetry(0);
        } finally {
          restore();
        }
      });
      const event = JSON.parse((await readFile(output, "utf8")).split("\n")[0]);
      if (name === "valid") assert.equal(event.message.user_id, "existing-id");
      else assert.match(event.message.user_id, /^[0-9a-f-]{36}$/);
    }
  }));

test("encodes anonymous usage batches and reports failed delivery", async (t) =>
  workspace(async (root) => {
    await environment(
      {
        VORTEX_DEV_MODE: undefined,
        VORTEX_BASE_URL: "https://usage.example.test/",
        VORTEX_INGEST_ENDPOINT: "/ingest",
        DO_NOT_TRACK: undefined,
        DBT_ENGINE_SEND_ANONYMOUS_USAGE_STATS: undefined,
      },
      async () => {
        const requests = [];
        let status = 200;
        t.mock.method(globalThis, "fetch", async (url, options) => {
          requests.push({ url, ...options });
          return new Response("", { status });
        });
        const options = { invocationId: "run-1", command: "build", projectRoot: root, profilesDirectory: root, invocationStartedAt: new Date() };
        let restore = beginAnonymousUsageTelemetry(options);
        try {
          configureAnonymousUsageTelemetry({ projectName: "shop", projectFlags: { SEND_ANONYMOUS_USAGE_STATS: true } });
          recordAnonymousUsageResource({
            uniqueId: "model.shop.orders",
            status: "skipped",
            executionTime: -1,
            compiledCode: null,
            skipped: true,
            skipReason: "upstream",
          });
          await finishAnonymousUsageTelemetry(1);
          assert.equal(requests[0].url, "https://usage.example.test/ingest");
          assert.equal(requests[0].headers["content-type"], "application/vnd.google.protobuf");
          assert.ok(requests[0].body instanceof Uint8Array);
          assert.ok(Buffer.from(requests[0].body).includes(Buffer.from("model")));
        } finally {
          restore();
        }
        status = 503;
        restore = beginAnonymousUsageTelemetry({ ...options, sendAnonymousUsageStats: true });
        try {
          await assert.rejects(finishAnonymousUsageTelemetry(1), /HTTP 503/);
        } finally {
          restore();
        }
      },
    );
  }));

test("aborts stalled anonymous usage delivery within the CLI shutdown budget", async (t) =>
  workspace(async (root) => {
    await environment({ VORTEX_DEV_MODE: undefined, DO_NOT_TRACK: undefined }, async () => {
      const timeout = t.mock.method(AbortSignal, "timeout");
      t.mock.method(
        globalThis,
        "fetch",
        async (_, { signal }) =>
          new Promise((_, reject) => {
            const guard = setTimeout(() => reject(new Error("delivery stalled")), 2000);
            signal.addEventListener(
              "abort",
              () => {
                clearTimeout(guard);
                reject(signal.reason);
              },
              { once: true },
            );
          }),
      );
      const restore = beginAnonymousUsageTelemetry({
        invocationId: "offline",
        command: "parse",
        projectRoot: root,
        profilesDirectory: root,
        invocationStartedAt: new Date(),
        sendAnonymousUsageStats: true,
      });
      try {
        await assert.rejects(finishAnonymousUsageTelemetry(0), { name: "TimeoutError" });
        assert.equal(timeout.mock.calls[0].arguments[0], 500);
      } finally {
        restore();
      }
    });
  }));
