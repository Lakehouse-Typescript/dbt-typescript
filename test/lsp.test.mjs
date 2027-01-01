import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import { SqlDocument } from "sqllens";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runDbtLanguageServer } from "../dist/lsp/server.js";
import { registerAdapter } from "../dist/adapter/registry.js";
import { parseArguments } from "../dist/cli/arguments.js";
import { runCommand } from "../dist/cli/commands.js";

function frame(message) {
  const body = JSON.stringify(message);
  return `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`;
}

function createMessageReader(stream, child, diagnostics = () => "") {
  let buffer = Buffer.alloc(0);
  const messages = [];
  const waiters = [];
  let stderr = "";

  stream.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (true) {
      const headerEnd = buffer.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const header = buffer.subarray(0, headerEnd).toString("ascii");
      const contentLength = Number(/(?:^|\r\n)Content-Length:\s*(\d+)/i.exec(header)?.[1]);
      const bodyStart = headerEnd + 4;
      if (!Number.isSafeInteger(contentLength) || buffer.length < bodyStart + contentLength) return;
      const message = JSON.parse(buffer.subarray(bodyStart, bodyStart + contentLength).toString("utf8"));
      buffer = buffer.subarray(bodyStart + contentLength);
      messages.push(message);
      for (const waiter of [...waiters]) {
        if (waiter.predicate(message)) {
          waiters.splice(waiters.indexOf(waiter), 1);
          clearTimeout(waiter.timeout);
          waiter.resolve(message);
        }
      }
    }
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });

  return {
    waitFor(predicate, description = "a language server message") {
      const existing = messages.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const waiter = {
          predicate,
          resolve,
          timeout: setTimeout(() => {
            waiters.splice(waiters.indexOf(waiter), 1);
            const received = messages.map((message) =>
              message.id !== undefined
                ? `response ${message.id}${message.error ? ` error ${message.error.code}` : ""}`
                : `notification ${message.method ?? "unknown"}`,
            );
            reject(new Error(`Timed out waiting for ${description}. Received: ${received.join(", ") || "none"}. stderr: ${stderr}. Debug: ${diagnostics()}`));
          }, 120000),
        };
        waiters.push(waiter);
      });
    },
  };
}

test("routes language server options through the command runner", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-lsp-command-"));
  const input = new PassThrough();
  const output = new PassThrough();
  const stdinDescriptor = Object.getOwnPropertyDescriptor(process, "stdin");
  let server;
  const warnings = [];
  t.mock.method(console, "warn", (message) => warnings.push(message));
  try {
    await mkdir(path.join(root, "models"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: example\nversion: '1.0'\nconfig-version: 2\n");
    await writeFile(path.join(root, "models", "orders.sql"), "select 1 as id");
    await writeFile(path.join(root, "profiles.yml"), "example:\n  target: dev\n  outputs:\n    dev:\n      type: duckdb\n      path: ':memory:'\n");
    const args = { ...parseArguments(["lsp"]), userSettingsFlags: {} };
    await assert.rejects(runCommand({ ...args, adapter: "duckdb" }), { code: "CLI_USAGE" });
    await assert.rejects(runCommand({ ...args, positional: ["extra"] }), { code: "CLI_USAGE" });
    Object.defineProperty(process, "stdin", { configurable: true, value: input });
    t.mock.method(process.stdout, "write", (chunk) => {
      output.write(chunk);
      return true;
    });
    const reader = createMessageReader(output, { stderr: new PassThrough() });
    server = runCommand({
      ...args,
      projectDirectory: root,
      profilesDirectory: root,
      profileName: "example",
      targetName: "dev",
      targetPath: "target",
      staticAnalysis: "off",
      vars: { region: "north" },
      features: ["unknown_lsp_flag=on"],
      noVersionCheck: true,
      versionCheck: false,
    });
    const send = (message) => input.write(frame({ jsonrpc: "2.0", ...message }));
    const initialized = reader.waitFor((message) => message.id === 1);
    send({ id: 1, method: "initialize", params: {} });
    assert.equal((await initialized).result.serverInfo.name, "dbt-typescript");
    const shutdown = reader.waitFor((message) => message.id === 2);
    send({ id: 2, method: "shutdown" });
    await shutdown;
    send({ method: "exit" });
    assert.equal(await server, 0);
    assert.ok(warnings.some((message) => /Unknown feature flag 'unknown_lsp_flag'/.test(message)));
  } finally {
    if (server) {
      input.end();
      await server;
    }
    t.mock.restoreAll();
    if (stdinDescriptor) Object.defineProperty(process, "stdin", stdinDescriptor);
    input.destroy();
    output.destroy();
    await rm(root, { recursive: true, force: true });
  }
});

test("initializes the language server and resolves project model references", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-lsp-"));
  let child;
  try {
    await mkdir(path.join(root, "models"), { recursive: true });
    await writeFile(path.join(root, "dbt_project.yml"), ["name: lsp_fixture", "version: '1.0.0'", "config-version: 2"].join("\n"));
    await writeFile(path.join(root, "models", "orders.sql"), "select 1 as id\n");
    const reportSql = "select * from {{ ref('orders') }}\n";
    const reportPath = path.join(root, "models", "report.sql");
    await writeFile(reportPath, reportSql);

    child = spawn(process.execPath, [fileURLToPath(new URL("../dist/cli.js", import.meta.url)), "lsp", "--project-dir", root], {
      cwd: root,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const reader = createMessageReader(child.stdout, child);

    const initializeResponse = reader.waitFor((message) => message.id === 1);
    child.stdin.write(
      frame({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { rootUri: pathToFileURL(root).href, capabilities: {} },
      }),
    );
    const initialized = await initializeResponse;
    assert.equal(initialized.result.serverInfo.name, "dbt-typescript");
    assert.equal(initialized.result.capabilities.definitionProvider, true);
    assert.equal(initialized.result.capabilities.hoverProvider, true);

    child.stdin.write(frame({ jsonrpc: "2.0", method: "initialized", params: {} }));
    child.stdin.write(
      frame({
        jsonrpc: "2.0",
        method: "textDocument/didOpen",
        params: { textDocument: { uri: pathToFileURL(reportPath).href, languageId: "sql", version: 1, text: reportSql } },
      }),
    );
    const hoverResponse = reader.waitFor((message) => message.id === 2);
    child.stdin.write(
      frame({
        jsonrpc: "2.0",
        id: 2,
        method: "textDocument/hover",
        params: { textDocument: { uri: pathToFileURL(reportPath).href }, position: { line: 0, character: 24 } },
      }),
    );
    const hover = await hoverResponse;
    assert.match(hover.result.contents.value, /lsp_fixture\.orders/);

    const definitionResponse = reader.waitFor((message) => message.id === 3);
    child.stdin.write(
      frame({
        jsonrpc: "2.0",
        id: 3,
        method: "textDocument/definition",
        params: { textDocument: { uri: pathToFileURL(reportPath).href }, position: { line: 0, character: 24 } },
      }),
    );
    assert.equal((await definitionResponse).result.uri, pathToFileURL(path.join(root, "models", "orders.sql")).href);

    const shutdownResponse = reader.waitFor((message) => message.id === 4);
    child.stdin.write(frame({ jsonrpc: "2.0", id: 4, method: "shutdown", params: null }));
    await shutdownResponse;
    child.stdin.write(frame({ jsonrpc: "2.0", method: "exit", params: null }));
    child.stdin.end();
    const [exitCode] = await once(child, "exit");
    assert.equal(exitCode, 0);
  } finally {
    if (child && child.exitCode === null) child.kill();
    await rm(root, { recursive: true, force: true });
  }
});

test("serves editor requests and document changes in process", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-lsp-requests-"));
  const input = new PassThrough();
  const output = new PassThrough();
  const stdinDescriptor = Object.getOwnPropertyDescriptor(process, "stdin");
  let server;
  let stopped = false;
  try {
    await mkdir(path.join(root, "models"));
    await mkdir(path.join(root, "macros"));
    await mkdir(path.join(root, "seeds"));
    await writeFile(path.join(root, "seeds", "regions.csv"), "id,name\n1,North\n");
    await writeFile(
      path.join(root, "models", "seed_properties.yml"),
      "version: 2\nseeds:\n  - name: regions\n    columns: [{name: id, data_type: SMALLINT}]\n",
    );
    await writeFile(path.join(root, "dbt_project.yml"), "name: lsp_fixture\nversion: '1.0'\nconfig-version: 2\n");
    await writeFile(
      path.join(root, "profiles.yml"),
      "lsp_fixture:\n  target: dev\n  outputs:\n    dev:\n      type: duckdb\n      path: ':memory:'\n      schema: main\n",
    );
    await writeFile(path.join(root, "models", "orders.sql"), "select 1 as id");
    await writeFile(path.join(root, "models", "untyped.sql"), "select * from unknown_table");
    await writeFile(path.join(root, "models", "payments_v1.sql"), "select 1 as id");
    await writeFile(path.join(root, "models", "payments_v2.sql"), "select 2 as id");
    await writeFile(
      path.join(root, "models", "schema.yml"),
      "version: 2\nmodels:\n  - name: orders\n    columns:\n      - name: id\n        data_type: INTEGER\n        data_tests: [not_null]\n  - name: payments\n    latest_version: 2\n    versions:\n      - v: 1\n      - v: 2\n",
    );
    await writeFile(path.join(root, "models", "sources.yml"), "version: 2\nsources:\n  - name: raw\n    tables: [{name: orders}]\n");
    const docsPath = path.join(root, "models", "docs.md");
    const docsText = "# Documentation\n{% docs other %}Other{% enddocs %}\n  {% docs order_details %}Order details{% enddocs %}\n";
    await writeFile(docsPath, docsText);
    await writeFile(path.join(root, "macros", "label.sql"), "{% macro label(x) %}{{ x }}{% endmacro %}");
    const reportPath = path.join(root, "models", "report.sql");
    const sql = "with cte as (select * from {{ ref('orders') }}) select * from cte";
    await writeFile(reportPath, sql);
    const consumerPath = path.join(root, "models", "consumer.sql");
    await writeFile(consumerPath, "select * from {{ ref('orders') }}");
    Object.defineProperty(process, "stdin", { configurable: true, value: input });
    t.mock.method(process.stdout, "write", (chunk) => {
      output.write(chunk);
      return true;
    });
    const errors = [];
    t.mock.method(process.stderr, "write", (chunk) => {
      errors.push(String(chunk));
      return true;
    });
    const reader = createMessageReader(output, { stderr: new PassThrough() });
    server = runDbtLanguageServer({ projectDirectory: root, profilesDirectory: root, noVersionCheck: true, userSettingsFlags: {} });
    const send = (message) => input.write(frame({ jsonrpc: "2.0", ...message }));
    const request = async (id, method, params) => {
      const response = reader.waitFor((message) => message.id === id);
      send({ id, method, params });
      return response;
    };
    const initialized = await request(1, "initialize", { rootUri: pathToFileURL(root).href });
    assert.equal(initialized.result.capabilities.referencesProvider, true);
    input.write("Invalid-Header: 1\r\n\r\n");
    input.write("Content-Length: 1\r\n\r\n{");
    assert.ok(errors.length > 0);
    const splitResponse = reader.waitFor((message) => message.id === 30);
    const splitFrame = Buffer.from(frame({ jsonrpc: "2.0", id: 30, method: "missing/method" }));
    input.write(splitFrame.subarray(0, 8));
    input.write(splitFrame.subarray(8));
    assert.equal((await splitResponse).error.code, -32601);
    const uri = pathToFileURL(reportPath).href;
    send({ method: "textDocument/didOpen", params: { textDocument: { uri, version: 1, text: sql, languageId: "sql" } } });
    const document = { textDocument: { uri } };
    assert.ok(Array.isArray((await request(2, "textDocument/documentSymbol", document)).result));
    const lenses = (await request(3, "textDocument/codeLens", document)).result;
    assert.ok(lenses.some((lens) => lens.command.title.includes("cte")));
    const position = { line: 0, character: sql.indexOf("orders") + 2 };
    assert.ok((await request(4, "textDocument/definition", { ...document, position })).result.uri.endsWith("orders.sql"));
    assert.ok((await request(5, "textDocument/references", { ...document, position })).result.length > 0);
    assert.ok((await request(6, "textDocument/hover", { ...document, position })).result.contents);
    assert.ok(Array.isArray((await request(7, "textDocument/completion", { ...document, position })).result.items));
    send({
      method: "textDocument/didChange",
      params: {
        textDocument: { uri, version: 2 },
        contentChanges: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: sql.length } }, text: "select 2 as id" }],
      },
    });
    assert.ok(Array.isArray((await request(8, "textDocument/documentSymbol", document)).result));
    const invalid = await request(9, "workspace/executeCommand", { command: "unknown" });
    assert.equal(invalid.error.code, -32602);
    const preview = await request(10, "workspace/executeCommand", { command: "dbt-typescript.previewCte", arguments: [{ uri, limit: 0 }] });
    assert.equal(preview.error.code, -32001);
    assert.equal((await request(11, "missing/method", {})).error.code, -32601);
    send({
      method: "textDocument/didChange",
      params: { textDocument: { uri, version: 3 }, contentChanges: [{ text: "with answer as (select 42 as value) select * from answer" }] },
    });
    const successfulPreview = await request(12, "workspace/executeCommand", {
      command: "dbt-typescript.previewCte",
      arguments: [{ uri, name: "answer", limit: 5 }],
    });
    assert.equal(successfulPreview.result.cte, "answer");
    assert.deepEqual(successfulPreview.result.rows, [[42]]);
    assert.match(successfulPreview.result.sql, /LIMIT 5/);
    const typedPreviewSql = "with typed as (select 123::bigint as n, date '2025-01-02' as d, 'abc'::blob as b, [1::bigint] as a) select * from typed";
    send({ method: "textDocument/didChange", params: { textDocument: { uri, version: 30 }, contentChanges: [{ text: typedPreviewSql }] } });
    const binaryPreview = await request(1000, "workspace/executeCommand", {
      command: "dbt-typescript.previewCte",
      arguments: [{ uri, name: "typed" }],
    });
    assert.deepEqual(binaryPreview.result.rows, [["123", "2025-01-02T00:00:00.000Z", "YWJj", ["1"]]]);
    const missingCte = await request(13, "workspace/executeCommand", {
      command: "dbt-typescript.previewCte",
      arguments: [{ uri, name: "missing" }],
    });
    assert.equal(missingCte.error.code, -32001);
    send({
      method: "textDocument/didChange",
      params: {
        textDocument: { uri, version: 31 },
        contentChanges: [{ text: "with broken as (select * from {{ ref('missing_model') }}) select * from broken" }],
      },
    });
    const failedPreview = await request(1004, "workspace/executeCommand", {
      command: "dbt-typescript.previewCte",
      arguments: [{ uri, name: "broken" }],
    });
    assert.equal(failedPreview.error.code, -32001);
    assert.match(failedPreview.error.message, /missing_model/);
    const yamlUri = pathToFileURL(path.join(root, "models", "edit.yml")).href;
    const invalidYaml = reader.waitFor(
      (message) => message.method === "textDocument/publishDiagnostics" && message.params.uri === yamlUri && message.params.version === 1,
    );
    send({ method: "textDocument/didOpen", params: { textDocument: { uri: yamlUri, version: 1, languageId: "yaml", text: "models: [" } } });
    assert.ok((await invalidYaml).params.diagnostics.length > 0);
    const validYaml = reader.waitFor(
      (message) => message.method === "textDocument/publishDiagnostics" && message.params.uri === yamlUri && message.params.version === 2,
    );
    send({ method: "textDocument/didChange", params: { textDocument: { uri: yamlUri, version: 2 }, contentChanges: [{ text: "models: []" }] } });
    assert.deepEqual((await validYaml).params.diagnostics, []);
    assert.deepEqual((await request(16, "textDocument/documentSymbol", { textDocument: { uri: yamlUri } })).result, []);
    const sourceSql = "select * from {{ source('raw', 'orders') }}";
    send({ method: "textDocument/didChange", params: { textDocument: { uri, version: 4 }, contentChanges: [{ text: sourceSql }] } });
    const sourcePosition = { line: 0, character: sourceSql.indexOf("orders") + 2 };
    const sourceDefinition = await request(17, "textDocument/definition", { ...document, position: sourcePosition });
    assert.ok(sourceDefinition.result.uri.endsWith("sources.yml"));
    const sourceHover = await request(18, "textDocument/hover", { ...document, position: sourcePosition });
    assert.match(sourceHover.result.contents.value, /raw.orders/);
    const sourceReferences = await request(19, "textDocument/references", { ...document, position: sourcePosition, context: { includeDeclaration: false } });
    assert.ok(sourceReferences.result.some((location) => location.uri === uri));
    for (const [index, source] of [
      "select * from {{ source(source_name='raw', table_name='orders') }}",
      "select * from {{ source('raw', table_name='orders') }}",
    ].entries()) {
      send({ method: "textDocument/didChange", params: { textDocument: { uri, version: 40 + index }, contentChanges: [{ text: source }] } });
      const position = { line: 0, character: source.indexOf("orders") + 2 };
      const references = await request(11001 + index, "textDocument/references", { ...document, position, context: { includeDeclaration: false } });
      const location = references.result.find((entry) => entry.uri === uri);
      assert.ok(location);
      assert.match(source.slice(location.range.start.character, location.range.end.character), /orders/);
      assert.ok((await request(11003 + index, "textDocument/definition", { ...document, position })).result.uri.endsWith("sources.yml"));
    }
    const templateSql = "select {{ doc('order_details') }}, {{ label('x') }}";
    send({ method: "textDocument/didChange", params: { textDocument: { uri, version: 5 }, contentChanges: [{ text: templateSql }] } });
    const docDefinition = await request(20, "textDocument/definition", {
      ...document,
      position: { line: 0, character: templateSql.indexOf("order_details") + 2 },
    });
    assert.ok(docDefinition.result.uri.endsWith("docs.md"));
    assert.deepEqual(docDefinition.result.range, { start: { line: 2, character: 10 }, end: { line: 2, character: 23 } });
    await writeFile(docsPath, "{% docs other %}Other{% enddocs %}");
    const docPosition = { ...document, position: { line: 0, character: templateSql.indexOf("order_details") + 2 } };
    assert.equal((await request(11010, "textDocument/definition", docPosition)).result, null);
    await rm(docsPath);
    assert.equal((await request(11011, "textDocument/definition", docPosition)).result, null);
    await writeFile(docsPath, docsText);
    const macroDefinition = await request(21, "textDocument/definition", { ...document, position: { line: 0, character: templateSql.indexOf("label") + 2 } });
    assert.ok(macroDefinition.result.uri.endsWith("label.sql"));
    const cteSql = "with answer as (select 42 as value)\nselect value from answer";
    send({ method: "textDocument/didChange", params: { textDocument: { uri, version: 6 }, contentChanges: [{ text: cteSql }] } });
    const ctePosition = { line: 1, character: 20 };
    const cteDefinition = await request(23, "textDocument/definition", { ...document, position: ctePosition });
    assert.equal(cteDefinition.result.range.start.line, 0);
    assert.equal(cteSql.slice(cteDefinition.result.range.start.character, cteDefinition.result.range.end.character), "answer");
    const cteHover = await request(75, "textDocument/hover", { ...document, position: ctePosition });
    assert.match(cteHover.result.contents.value, /CTE answer/);
    assert.match(cteHover.result.contents.value, /value/);
    for (const [id, includeDeclaration] of [
      [80, true],
      [81, false],
    ]) {
      const localReferences = await request(id, "textDocument/references", {
        ...document,
        position: ctePosition,
        context: { includeDeclaration },
      });
      assert.ok(localReferences.result.every((location) => location.uri === uri));
      assert.equal(
        localReferences.result.some((location) => location.range.start.line === 0),
        includeDeclaration,
      );
      assert.ok(localReferences.result.some((location) => location.range.start.line === 1));
    }
    const windowsSql = "with answer as (select 42 as value)\r\nselect value from answer as a";
    send({ method: "textDocument/didChange", params: { textDocument: { uri, version: 82 }, contentChanges: [{ text: windowsSql }] } });
    send({
      method: "textDocument/didChange",
      params: {
        textDocument: { uri, version: 83 },
        contentChanges: [{ range: { start: { line: 1, character: 7 }, end: { line: 1, character: 12 } }, text: "value + 1 as incremented" }],
      },
    });
    const symbols = (await request(12001, "textDocument/documentSymbol", document)).result;
    assert.ok(symbols.some((symbol) => symbol.name === "answer" && symbol.kind === 23));
    assert.ok(symbols.some((symbol) => symbol.name === "a" && symbol.kind === 7));
    assert.ok(symbols.some((symbol) => symbol.name === "incremented" && symbol.kind === 8 && symbol.range.start.line === 1));
    const refSql = "select * from {{ ref('orders') }}";
    send({ method: "textDocument/didChange", params: { textDocument: { uri, version: 7 }, contentChanges: [{ text: refSql }] } });
    const completions = await request(24, "textDocument/completion", { ...document, position: { line: 0, character: refSql.indexOf("orders") + 2 } });
    assert.ok(completions.result.items.some((item) => item.label === "orders"));
    const namedSql = "select id\nfrom {{ ref(name='orders') }}";
    send({ method: "textDocument/didChange", params: { textDocument: { uri, version: 8 }, contentChanges: [{ text: namedSql }] } });
    const namedPosition = { line: 1, character: namedSql.split("\n")[1].indexOf("orders") + 2 };
    assert.ok((await request(31, "textDocument/definition", { ...document, position: namedPosition })).result.uri.endsWith("orders.sql"));
    const columnHover = await request(32, "textDocument/hover", { ...document, position: { line: 0, character: 8 } });
    assert.match(columnHover.result.contents.value, /`int`/i);
    assert.match(columnHover.result.contents.value, /Lineage: `[^`]*orders\.id`/);
    send({
      method: "textDocument/didChange",
      params: {
        textDocument: { uri, version: 9 },
        contentChanges: [{ range: { start: { line: 1, character: 0 }, end: { line: 1, character: 4 } }, text: "FROM" }],
      },
    });
    assert.ok((await request(33, "textDocument/definition", { ...document, position: namedPosition })).result.uri.endsWith("orders.sql"));
    const derivedSql =
      "with base as (select id + 1 as id from {{ ref('orders') }}), left_step as (select id * 2 as id from base), " +
      "right_step as (select id * 3 as id from base), combined as (select left_step.id + right_step.id as id from left_step join right_step on left_step.id = right_step.id) " +
      "select id from combined";
    send({ method: "textDocument/didChange", params: { textDocument: { uri, version: 91 }, contentChanges: [{ text: derivedSql }] } });
    const derivedHover = await request(12002, "textDocument/hover", {
      ...document,
      position: { line: 0, character: derivedSql.lastIndexOf("select id") + "select ".length },
    });
    assert.match(derivedHover.result.contents.value, /Lineage: `[^`]*orders\.id`$/);
    const typedCte = "with typed as (select 9007199254740993::bigint as n, [1, 2] as items, {'key': 'value'} as obj) select * from typed";
    send({ method: "textDocument/didChange", params: { textDocument: { uri, version: 10 }, contentChanges: [{ text: typedCte }] } });
    const typedPreview = await request(35, "workspace/executeCommand", {
      command: "dbt-typescript.previewCte",
      arguments: [{ uri, name: "typed", limit: 1 }],
    });
    assert.equal(typedPreview.result.rowCount, 1);
    assert.deepEqual(typedPreview.result.rows, [["9007199254740993", [1, 2], { key: "value" }]]);
    send({ method: "textDocument/didChange", params: { textDocument: { uri, version: 11 }, contentChanges: [{ text: refSql }] } });
    const refPosition = { line: 0, character: refSql.indexOf("orders") + 2 };
    const references = await request(41, "textDocument/references", { ...document, position: refPosition, context: { includeDeclaration: true } });
    const referenceUris = new Set(references.result.map((location) => location.uri));
    assert.ok(referenceUris.has(uri));
    assert.ok(referenceUris.has(pathToFileURL(consumerPath).href));
    assert.ok(referenceUris.has(pathToFileURL(path.join(root, "models", "orders.sql")).href));
    assert.equal(referenceUris.has(pathToFileURL(path.join(root, "models", "schema.yml")).href), false);
    const consumerUri = pathToFileURL(consumerPath).href;
    send({
      method: "textDocument/didOpen",
      params: { textDocument: { uri: consumerUri, version: 1, languageId: "sql", text: "select 1" } },
    });
    const editedReferences = await request(42, "textDocument/references", {
      ...document,
      position: refPosition,
      context: { includeDeclaration: false },
    });
    assert.equal(
      editedReferences.result.some((location) => location.uri === consumerUri),
      false,
    );
    assert.equal(editedReferences.result.length, 1);

    const sourceSqlForCompletion = "select * from {{ source('raw', 'orders') }}";
    send({ method: "textDocument/didChange", params: { textDocument: { uri, version: 12 }, contentChanges: [{ text: sourceSqlForCompletion }] } });
    const sourceCompletions = await request(43, "textDocument/completion", {
      ...document,
      position: { line: 0, character: sourceSqlForCompletion.indexOf("orders") + 2 },
    });
    assert.ok(sourceCompletions.result.items.some((item) => item.label === "orders"));
    for (const [index, [text, cursor, expectedFile]] of [
      ["select * from {{ ref('lsp_fixture', 'orders') }}", "orders", "orders.sql"],
      ["select * from {{ ref(name='orders', package='lsp_fixture') }}", "orders", "orders.sql"],
      ["select * from {{ source('raw', table_name='orders') }}", "orders", "sources.yml"],
    ].entries()) {
      send({ method: "textDocument/didChange", params: { textDocument: { uri, version: 150 + index }, contentChanges: [{ text }] } });
      const position = { line: 0, character: text.indexOf(cursor) + 2 };
      const definition = await request(15000 + index * 2, "textDocument/definition", { ...document, position });
      assert.ok(definition.result.uri.endsWith(expectedFile), text);
      const references = await request(15001 + index * 2, "textDocument/references", {
        ...document,
        position,
        context: { includeDeclaration: false },
      });
      const location = references.result.find((entry) => entry.uri === uri);
      assert.ok(location, text);
      assert.equal(text.slice(location.range.start.character, location.range.end.character), cursor);
    }
    send({ method: "textDocument/didChange", params: { textDocument: { uri, version: 153 }, contentChanges: [{ text: sourceSqlForCompletion }] } });
    const sourceNames = await request(15010, "textDocument/completion", {
      ...document,
      position: { line: 0, character: sourceSqlForCompletion.indexOf("raw") + 1 },
    });
    assert.ok(sourceNames.result.items.some((item) => item.label === "raw"));
    for (const [id, argument, message] of [
      [50, { uri, limit: 501 }, /between 1 and 500/],
      [51, { uri, limit: 1.5 }, /between 1 and 500/],
      [52, { uri: yamlUri, name: "answer" }, /Open an enabled dbt model/],
      [53, { uri: "file:///missing.sql", name: "answer" }, /Open an enabled dbt model/],
    ]) {
      const response = await request(id, "workspace/executeCommand", { command: "dbt-typescript.previewCte", arguments: [argument] });
      assert.equal(response.error.code, -32001);
      assert.match(response.error.message, message);
    }
    const previewText = "with answer as (select 1 as value) select * from answer";
    const valueOffset = previewText.indexOf("1");
    send({
      method: "textDocument/didChange",
      params: {
        textDocument: { uri, version: 13 },
        contentChanges: [
          { text: previewText },
          { range: { start: { line: 0, character: valueOffset }, end: { line: 0, character: valueOffset + 1 } }, text: "9" },
        ],
      },
    });
    const defaultPreview = await request(54, "workspace/executeCommand", {
      command: "dbt-typescript.previewCte",
      arguments: [{ uri, name: "ANSWER" }],
    });
    assert.deepEqual(defaultPreview.result.rows, [[9]]);
    assert.match(defaultPreview.result.sql, /LIMIT 100/);
    const multiline = "with answer as (select 9 as value)\r\nselect * from answer";
    const valueColumn = multiline.indexOf("9");
    send({
      method: "textDocument/didChange",
      params: {
        textDocument: { uri, version: 19 },
        contentChanges: [
          { text: multiline },
          { range: { start: { line: 0, character: valueColumn }, end: { line: 0, character: 999 } }, text: "8 as value)" },
          { range: { start: { line: 99, character: 0 }, end: { line: 99, character: 0 } }, text: " -- end" },
        ],
      },
    });
    const clampedPreview = await request(82, "workspace/executeCommand", {
      command: "dbt-typescript.previewCte",
      arguments: [{ uri, name: "answer" }],
    });
    assert.deepEqual(clampedPreview.result.rows, [[8]]);
    const requestPreview = (id, name) => request(id, "workspace/executeCommand", { command: "dbt-typescript.previewCte", arguments: [{ uri, name }] });
    assert.match((await requestPreview(83, "missing")).error.message, /CTE "missing" was not found/);
    for (const [index, text] of ["", "{{ '' }}"].entries()) {
      send({
        method: "textDocument/didChange",
        params: { textDocument: { uri, version: 200 + index }, contentChanges: [{ text }] },
      });
      assert.match((await requestPreview(16000 + index, "answer")).error.message, /did not produce compiled SQL/);
    }
    send({
      method: "textDocument/didChange",
      params: { textDocument: { uri, version: 20 }, contentChanges: [{ text: "with broken as (select {{ var('missing') }} as id) select * from broken" }] },
    });
    assert.match((await requestPreview(84, "broken")).error.message, /Required var/);
    send({
      method: "textDocument/didChange",
      params: {
        textDocument: { uri, version: 21 },
        contentChanges: [{ text: "with broken as (select {{ run_query('select * from absent_preview_table') }} as id) select * from broken" }],
      },
    });
    assert.match((await requestPreview(85, "broken")).error.message, /absent_preview_table/);
    send({ method: "textDocument/didClose", params: { textDocument: { uri: consumerUri } } });
    const unopened = { textDocument: { uri: pathToFileURL(path.join(root, "missing.sql")).href }, position: { line: 0, character: 0 } };
    assert.deepEqual((await request(25, "textDocument/completion", unopened)).result.items, []);
    assert.equal((await request(26, "textDocument/hover", unopened)).result, null);
    assert.equal((await request(27, "textDocument/definition", unopened)).result, null);
    const closed = reader.waitFor(
      (message) => message.method === "textDocument/publishDiagnostics" && message.params.uri === yamlUri && message.params.version === undefined,
    );
    send({ method: "textDocument/didClose", params: { textDocument: { uri: yamlUri } } });
    assert.deepEqual((await closed).params.diagnostics, []);
    const docsSql = "select {{ doc('order_details') }}";
    send({ method: "textDocument/didChange", params: { textDocument: { uri, version: 14 }, contentChanges: [{ text: docsSql }] } });
    const docsCompletion = await request(60, "textDocument/completion", {
      ...document,
      position: { line: 0, character: docsSql.indexOf("order_details") + 3 },
    });
    assert.ok(docsCompletion.result.items.some((item) => item.label === "order_details"));
    const docPackageSql = "select {{ doc('order_details', 'lsp_fixture') }}";
    send({ method: "textDocument/didChange", params: { textDocument: { uri, version: 16 }, contentChanges: [{ text: docPackageSql }] } });
    const docPackages = await request(72, "textDocument/completion", {
      ...document,
      position: { line: 0, character: docPackageSql.indexOf("lsp_fixture") + 3 },
    });
    assert.ok(docPackages.result.items.some((item) => item.label === "lsp_fixture"));
    const macroSql = "select {{ label('x') }}";
    send({ method: "textDocument/didChange", params: { textDocument: { uri, version: 17 }, contentChanges: [{ text: macroSql }] } });
    const macros = await request(73, "textDocument/completion", {
      ...document,
      position: { line: 0, character: macroSql.indexOf("label") + 2 },
    });
    assert.ok(macros.result.items.some((item) => item.label === "label"));
    const malformed = { textDocument: { uri }, position: { line: "bad", character: 0 } };
    assert.deepEqual((await request(61, "textDocument/completion", malformed)).result.items, []);
    assert.equal((await request(62, "textDocument/hover", malformed)).result, null);
    assert.equal((await request(63, "textDocument/definition", malformed)).result, null);
    assert.deepEqual((await request(64, "textDocument/references", malformed)).result, []);
    const physicalSql = "select id from main.orders";
    const tableSql = "select * from ";
    send({ method: "textDocument/didChange", params: { textDocument: { uri, version: 15 }, contentChanges: [{ text: tableSql }] } });
    const tables = await request(1014, "textDocument/completion", { ...document, position: { line: 0, character: tableSql.length } });
    assert.ok(tables.result.items.some((item) => item.label === "orders" && item.kind === 7));
    send({ method: "textDocument/didChange", params: { textDocument: { uri, version: 15 }, contentChanges: [{ text: physicalSql }] } });
    const physicalHover = await request(70, "textDocument/hover", { ...document, position: { line: 0, character: 8 } });
    assert.match(physicalHover.result.contents.value, /`int`/i);
    const physicalDefinition = await request(71, "textDocument/definition", {
      ...document,
      position: { line: 0, character: physicalSql.indexOf("orders") + 2 },
    });
    assert.equal(physicalDefinition.result.uri, uri);
    assert.ok(physicalSql.slice(physicalDefinition.result.range.start.character, physicalDefinition.result.range.end.character).includes("orders"));
    send({ method: "textDocument/didChange", params: { textDocument: { uri }, contentChanges: [null, { text: "select 1" }] } });
    assert.ok(Array.isArray((await request(65, "textDocument/documentSymbol", document)).result));
    const seedSql = "select * from {{ ref('regions') }}";
    send({ method: "textDocument/didChange", params: { textDocument: { uri, version: 18 }, contentChanges: [{ text: seedSql }] } });
    const seedHover = await request(74, "textDocument/hover", {
      ...document,
      position: { line: 0, character: seedSql.indexOf("regions") + 2 },
    });
    assert.match(seedHover.result.contents.value, /regions/);
    assert.match(seedHover.result.contents.value, /\| `id` \|/i);
    assert.match(seedHover.result.contents.value, /\| `name` \|/i);
    assert.match(seedHover.result.contents.value, /\| `id` \| `SMALLINT` \|/i);
    assert.match(seedHover.result.contents.value, /\| `name` \| `VARCHAR` \|/i);
    for (const [index, [text, cursor, expected]] of [
      ["select * from {{ ref('lsp_fixture', 'orders') }}", "orders", "orders"],
      ["select * from {{ ref(name='orders') }}", "orders", "orders"],
      ["select * from {{ source('raw', 'orders') }}", "orders", "orders"],
      ["select * from {{ source(source_name='raw', table_name='orders') }}", "orders", "orders"],
      ["select {{ doc(name='order_details', package='lsp_fixture') }}", "order_details", "order_details"],
    ].entries()) {
      send({ method: "textDocument/didChange", params: { textDocument: { uri, version: 20 + index }, contentChanges: [{ text }] } });
      const completion = await request(90 + index, "textDocument/completion", {
        ...document,
        position: { line: 0, character: text.indexOf(cursor) + 2 },
      });
      assert.ok(
        completion.result.items.some((item) => item.label === expected),
        text,
      );
    }
    const partialSql = "select * fro";
    send({ method: "textDocument/didChange", params: { textDocument: { uri, version: 40 }, contentChanges: [{ text: partialSql }] } });
    const partial = await request(1001, "textDocument/completion", { ...document, position: { line: 0, character: partialSql.length } });
    const from = partial.result.items.find((item) => item.label === "FROM");
    assert.deepEqual(from.textEdit, { range: { start: { line: 0, character: 9 }, end: { line: 0, character: 12 } }, newText: "FROM" });
    for (const [index, [reference, filename]] of [
      ["ref('payments')", "payments_v2.sql"],
      ["ref('payments', version=1)", "payments_v1.sql"],
      ["ref('payments', v=2)", "payments_v2.sql"],
    ].entries()) {
      const text = `select * from {{ ${reference} }}`;
      send({ method: "textDocument/didChange", params: { textDocument: { uri, version: 42 + index }, contentChanges: [{ text }] } });
      const definition = await request(1010 + index, "textDocument/definition", {
        ...document,
        position: { line: 0, character: text.indexOf("payments") + 2 },
      });
      assert.ok(definition.result.uri.endsWith(filename), reference);
    }
    const unknownVersion = "select * from {{ ref('payments', version=9) }}";
    send({ method: "textDocument/didChange", params: { textDocument: { uri, version: 45 }, contentChanges: [{ text: unknownVersion }] } });
    const unresolved = await request(1013, "textDocument/definition", {
      ...document,
      position: { line: 0, character: unknownVersion.indexOf("payments") + 2 },
    });
    assert.equal(unresolved.result.uri, uri);
    for (const [index, [text, offset, method]] of [
      ["select lo", 9, "textDocument/completion"],
      ["select missing_value", 10, "textDocument/hover"],
      ["select * from {{ ref('untyped') }}", 25, "textDocument/hover"],
    ].entries()) {
      send({ method: "textDocument/didChange", params: { textDocument: { uri, version: 50 + index }, contentChanges: [{ text }] } });
      const response = await request(13000 + index, method, { ...document, position: { line: 0, character: offset } });
      if (index === 0) assert.ok(response.result.items.some((item) => item.label === "lower" && item.kind === 3));
      else if (index === 1) assert.equal(response.result, null);
      else assert.match(response.result.contents.value, /Column details appear/);
    }
    const multilineSql = "with old_name as (\r\n select 1 as id\r\n)\r\nselect * from old_name";
    send({ method: "textDocument/didChange", params: { textDocument: { uri }, contentChanges: [{ text: multilineSql }] } });
    send({
      method: "textDocument/didChange",
      params: {
        textDocument: { uri },
        contentChanges: [
          { range: { start: { line: 0, character: 5 }, end: { line: 0, character: 13 } }, text: "renamed" },
          { range: { start: { line: 3, character: 14 }, end: { line: 3, character: 22 } }, text: "renamed" },
          { range: { start: { line: 99, character: 0 }, end: { line: 99, character: 0 } }, text: "\r\n-- end" },
        ],
      },
    });
    const renamedLens = await request(14000, "textDocument/codeLens", document);
    assert.ok(Array.isArray(renamedLens.result), JSON.stringify(renamedLens));
    assert.ok(renamedLens.result.some((lens) => lens.command.title.includes("renamed")));
    const scratchUri = pathToFileURL(path.join(root, "models", "new_model.sql")).href;
    const scratch = { textDocument: { uri: scratchUri } };
    const opened = reader.waitFor((message) => message.method === "textDocument/publishDiagnostics" && message.params.uri === scratchUri);
    send({ method: "textDocument/didOpen", params: { textDocument: { uri: scratchUri, text: refSql } } });
    assert.equal((await opened).params.version, 0);
    for (const [index, [text, word, label, target]] of [
      [refSql, "orders", "orders", "orders.sql"],
      [sourceSqlForCompletion, "orders", "orders", "sources.yml"],
      [templateSql, "order_details", "order_details", "docs.md"],
    ].entries()) {
      send({ method: "textDocument/didChange", params: { textDocument: { uri: scratchUri }, contentChanges: [{ text }] } });
      const position = { line: 0, character: text.indexOf(word) + 2 };
      const completion = await request(20000 + index * 2, "textDocument/completion", { ...scratch, position });
      assert.ok(
        completion.result.items.some((item) => item.label === label),
        text,
      );
      const definition = await request(20001 + index * 2, "textDocument/definition", { ...scratch, position });
      assert.ok(definition.result.uri.endsWith(target), text);
    }
    send({ method: "textDocument/didClose", params: scratch });
    const create = t.mock.method(SqlDocument, "create", () => {
      throw new Error("document analysis failed");
    });
    const failed = await request(1002, "textDocument/didOpen", { textDocument: { uri, version: 41, text: "select 1" } });
    assert.equal(failed.error.code, -32603);
    assert.ok(errors.some((message) => message.includes("document analysis failed")));
    create.mock.restore();
    assert.ok(Array.isArray((await request(1003, "textDocument/documentSymbol", document)).result));
    send({ method: "textDocument/didClose", params: document });
    await request(14, "shutdown", null);
    send({ method: "exit", params: null });
    assert.equal(await server, 0);
    stopped = true;
  } finally {
    if (server && !stopped) input.write(frame({ jsonrpc: "2.0", method: "exit", params: null }));
    input.end();
    if (server) await server;
    t.mock.restoreAll();
    if (stdinDescriptor) Object.defineProperty(process, "stdin", stdinDescriptor);
    output.destroy();
    await rm(root, { recursive: true, force: true });
  }
});

test("reports unavailable projects and preview prerequisites", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-lsp-prerequisites-"));
  const stdinDescriptor = Object.getOwnPropertyDescriptor(process, "stdin");
  let input;
  let output;
  let server;
  t.mock.method(process.stdout, "write", (chunk) => {
    output.write(chunk);
    return true;
  });
  t.mock.method(process.stderr, "write", () => true);
  try {
    for (const scenario of ["no_project", "no_profile", "analysis_off", "missing_adapter"]) {
      const directory = path.join(root, scenario);
      await mkdir(directory);
      if (scenario !== "no_project") {
        await mkdir(path.join(directory, "models"));
        await writeFile(path.join(directory, "dbt_project.yml"), "name: preview_fixture\nversion: '1.0'\nconfig-version: 2\n");
        await writeFile(path.join(directory, "models", "orders.sql"), "with a as (select 1 as id) select * from a");
      }
      if (scenario === "analysis_off") {
        await writeFile(
          path.join(directory, "profiles.yml"),
          "preview_fixture:\n  target: dev\n  outputs:\n    dev:\n      type: duckdb\n      path: ':memory:'\n      schema: main\n",
        );
      }
      if (scenario === "missing_adapter") {
        await writeFile(path.join(directory, "profiles.yml"), "preview_fixture:\n  target: dev\n  outputs:\n    dev: {type: missing_adapter, schema: main}\n");
      }
      input = new PassThrough();
      output = new PassThrough();
      Object.defineProperty(process, "stdin", { configurable: true, value: input });
      const reader = createMessageReader(output, { stderr: new PassThrough() });
      server = runDbtLanguageServer({
        projectDirectory: directory,
        profilesDirectory: directory,
        staticAnalysis: scenario === "missing_adapter" ? "baseline" : "off",
        noVersionCheck: true,
      });
      const send = (message) => input.write(frame({ jsonrpc: "2.0", ...message }));
      const request = async (id, method, params) => {
        const response = reader.waitFor((message) => message.id === id);
        send({ id, method, params });
        return response;
      };
      await request(1, "initialize", { rootUri: pathToFileURL(directory).href });
      const uri = pathToFileURL(path.join(directory, "models", "orders.sql")).href;
      send({
        method: "textDocument/didOpen",
        params: { textDocument: { uri, version: 1, languageId: "sql", text: "with a as (select 1 as id) select * from a" } },
      });
      const response = await request(2, "workspace/executeCommand", { command: "dbt-typescript.previewCte", arguments: [{ uri, name: "a" }] });
      assert.equal(response.error.code, -32001);
      assert.match(
        response.error.message,
        scenario === "no_project"
          ? /Open an enabled/
          : scenario === "no_profile"
            ? /configured profile/
            : scenario === "missing_adapter"
              ? /No adapter is registered for missing_adapter/
              : /static analysis is enabled/,
      );
      await request(3, "shutdown", null);
      send({ method: "exit" });
      assert.equal(await server, 0);
      input.end();
      output.destroy();
      server = undefined;
    }
  } finally {
    input?.end();
    if (server) await server;
    t.mock.restoreAll();
    if (stdinDescriptor) Object.defineProperty(process, "stdin", stdinDescriptor);
    output?.destroy();
    await rm(root, { recursive: true, force: true });
  }
});

test("previews quoted CTEs with a registered SQL Server adapter", async (t) => {
  const calls = [];
  let fail = false;
  const unused = async () => {
    throw new Error("Unexpected adapter operation");
  };
  registerAdapter("tsql", () => ({
    type: "tsql",
    connect: async () => calls.push("connect"),
    close: async () => calls.push("close"),
    execute: async (sql, options) => {
      calls.push({ sql, options });
      if (fail) throw new Error("preview failed");
      return { columns: ["id"], rows: [[42n]], rowCount: 1 };
    },
    quote: (name) => "[" + name.replaceAll("]", "]]") + "]",
    renderRelation: ({ database, schema, identifier }) =>
      [database, schema, identifier]
        .filter(Boolean)
        .map((name) => "[" + name + "]")
        .join("."),
    relationExists: async () => false,
    getRelationMetadata: async () => null,
    getColumnsInRelation: async () => [],
    createSchema: unused,
    dropSchema: unused,
    dropRelation: unused,
    renameRelation: unused,
    expandTargetColumnTypes: unused,
    createModel: unused,
    createSnapshot: unused,
    loadSeed: unused,
  }));
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-lsp-tsql-"));
  const input = new PassThrough();
  const output = new PassThrough();
  const stdinDescriptor = Object.getOwnPropertyDescriptor(process, "stdin");
  let server;
  try {
    await mkdir(path.join(root, "models"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: preview_fixture\nversion: '1.0'\nconfig-version: 2\n");
    await writeFile(path.join(root, "profiles.yml"), "preview_fixture:\n  target: dev\n  outputs:\n    dev: {type: tsql, schema: dbo}\n");
    const file = path.join(root, "models", "orders.sql");
    const sql = "WITH [order summary] AS (SELECT 42 AS id) SELECT * FROM [order summary]";
    await writeFile(file, sql);
    Object.defineProperty(process, "stdin", { configurable: true, value: input });
    t.mock.method(process.stdout, "write", (chunk) => output.write(chunk));
    t.mock.method(process.stderr, "write", () => true);
    const reader = createMessageReader(output, { stderr: new PassThrough() });
    const send = (message) => input.write(frame({ jsonrpc: "2.0", ...message }));
    const request = (id, method, params) => {
      const response = reader.waitFor((message) => message.id === id);
      send({ id, method, params });
      return response;
    };
    server = runDbtLanguageServer({
      projectDirectory: root,
      profilesDirectory: root,
      noVersionCheck: true,
      userSettingsFlags: {},
      variables: { preview_value: 73 },
    });
    await request(1, "initialize", {});
    const uri = pathToFileURL(file).href;
    send({ method: "textDocument/didOpen", params: { textDocument: { uri, version: 1, text: sql } } });
    const preview = () => ({ command: "dbt-typescript.previewCte", arguments: [{ uri, name: "order summary", limit: 7 }] });
    const response = await request(2, "workspace/executeCommand", preview());
    assert.ok(response.result, JSON.stringify(response));
    assert.deepEqual(response.result.rows, [["42"]]);
    assert.match(response.result.sql, /SELECT TOP \(7\) \* FROM \[order summary\]$/);
    assert.deepEqual(calls.splice(0), ["connect", { sql: response.result.sql, options: { fetch: true } }, "close"]);
    const lenses = (await request(5, "textDocument/codeLens", { textDocument: { uri } })).result;
    const lens = lenses.find((entry) => entry.command.title.includes("order summary"));
    assert.ok(lens);
    const lensPreview = await request(6, "workspace/executeCommand", lens.command);
    assert.match(lensPreview.result.sql, /SELECT TOP \(100\) \* FROM \[order summary\]$/);
    calls.length = 0;
    fail = true;
    const failure = await request(3, "workspace/executeCommand", preview());
    assert.match(failure.error.message, /preview failed/);
    assert.deepEqual(calls.splice(0), ["connect", { sql: response.result.sql, options: { fetch: true } }, "close"]);
    const missing = await request(7, "workspace/executeCommand", {
      command: "dbt-typescript.previewCte",
      arguments: [{ uri, name: "missing" }],
    });
    assert.match(missing.error.message, /CTE "missing" was not found/);
    assert.deepEqual(calls.splice(0), ["connect", "close"]);
    send({
      method: "textDocument/didChange",
      params: { textDocument: { uri, version: 2 }, contentChanges: [{ text: "WITH a AS (SELECT * FROM {{ ref('missing') }}) SELECT * FROM a" }] },
    });
    const compilation = await request(8, "workspace/executeCommand", preview());
    assert.match(compilation.error.message, /missing/);
    assert.deepEqual(calls.splice(0), ["connect", "close"]);
    send({
      method: "textDocument/didChange",
      params: {
        textDocument: { uri, version: 3 },
        contentChanges: [{ text: "WITH [order summary] AS (SELECT {{ var('missing_preview_value') }} AS id) SELECT * FROM [order summary]" }],
      },
    });
    const renderFailure = await request(9, "workspace/executeCommand", preview());
    assert.match(renderFailure.error.message, /missing_preview_value/);
    assert.deepEqual(calls.splice(0), ["connect", "close"]);
    fail = false;
    send({
      method: "textDocument/didChange",
      params: {
        textDocument: { uri, version: 4 },
        contentChanges: [{ text: "WITH [order summary] AS (SELECT {{ var('preview_value') }} AS id) SELECT * FROM [order summary]" }],
      },
    });
    const configured = await request(10, "workspace/executeCommand", preview());
    assert.match(configured.result.sql, /SELECT 73 AS id/);
    assert.deepEqual(calls.splice(0), ["connect", { sql: configured.result.sql, options: { fetch: true } }, "close"]);
    await request(4, "shutdown", null);
    send({ method: "exit" });
    assert.equal(await server, 0);
  } finally {
    input.end();
    if (server) await server;
    t.mock.restoreAll();
    if (stdinDescriptor) Object.defineProperty(process, "stdin", stdinDescriptor);
    output.destroy();
    await rm(root, { recursive: true, force: true });
  }
});

test("reports declared SQL variables as document symbols", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-lsp-variables-"));
  const input = new PassThrough();
  const output = new PassThrough();
  const stdinDescriptor = Object.getOwnPropertyDescriptor(process, "stdin");
  let server;
  try {
    await mkdir(path.join(root, "models"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: variables\nversion: '1.0'\nconfig-version: 2\n");
    await writeFile(path.join(root, "profiles.yml"), "variables:\n  target: dev\n  outputs:\n    dev: {type: tsql, schema: dbo}\n");
    const file = path.join(root, "models", "script.sql");
    const sql = "DECLARE @amount INT = 1; SELECT @amount AS total;";
    await writeFile(file, sql);
    Object.defineProperty(process, "stdin", { configurable: true, value: input });
    t.mock.method(process.stdout, "write", (chunk) => output.write(chunk));
    t.mock.method(process.stderr, "write", () => true);
    const reader = createMessageReader(output, { stderr: new PassThrough() });
    const send = (message) => input.write(frame({ jsonrpc: "2.0", ...message }));
    const request = (id, method, params) => {
      const response = reader.waitFor((message) => message.id === id);
      send({ id, method, params });
      return response;
    };
    server = runDbtLanguageServer({ projectDirectory: root, profilesDirectory: root, noVersionCheck: true, userSettingsFlags: {} });
    await request(1, "initialize", {});
    const uri = pathToFileURL(file).href;
    send({ method: "textDocument/didOpen", params: { textDocument: { uri, version: 1, text: sql } } });
    const symbols = (await request(2, "textDocument/documentSymbol", { textDocument: { uri } })).result;
    assert.ok(symbols.some((symbol) => symbol.name === "amount" && symbol.kind === 13));
    assert.ok(symbols.some((symbol) => symbol.name === "total" && symbol.kind === 8));
    const query = "WITH totals AS (SELECT id FROM orders) SELECT id AS item FROM (SELECT id FROM totals) AS sub";
    send({ method: "textDocument/didChange", params: { textDocument: { uri, version: 2 }, contentChanges: [{ text: query }] } });
    const querySymbols = (await request(4, "textDocument/documentSymbol", { textDocument: { uri } })).result;
    for (const [name, kind] of [
      ["totals", 23],
      ["sub", 7],
      ["item", 8],
    ]) {
      assert.ok(
        querySymbols.some((symbol) => symbol.name === name && symbol.kind === kind),
        name,
      );
    }
    send({
      method: "textDocument/didChange",
      params: {
        textDocument: { uri },
        contentChanges: [
          { text: "SELECT 1 AS first_col\r\n, 2 AS second_col" },
          { range: { start: { line: 1, character: 7 }, end: { line: 1, character: 999 } }, text: "renamed_col" },
          { text: null },
          { range: { start: { line: 99, character: 0 }, end: { line: 99, character: 0 } }, text: " -- end" },
        ],
      },
    });
    const editedSymbols = (await request(5, "textDocument/documentSymbol", { textDocument: { uri } })).result;
    assert.ok(editedSymbols.some((symbol) => symbol.name === "first_col"));
    assert.ok(editedSymbols.some((symbol) => symbol.name === "renamed_col"));
    assert.equal(
      editedSymbols.some((symbol) => symbol.name === "second_col"),
      false,
    );
    await request(3, "shutdown", null);
    send({ method: "exit" });
    assert.equal(await server, 0);
  } finally {
    input.end();
    if (server) await server;
    t.mock.restoreAll();
    if (stdinDescriptor) Object.defineProperty(process, "stdin", stdinDescriptor);
    output.destroy();
    await rm(root, { recursive: true, force: true });
  }
});

test("finishes on input closure, early exit, and stream errors", async (t) => {
  const stdinDescriptor = Object.getOwnPropertyDescriptor(process, "stdin");
  const errors = [];
  t.mock.method(process.stderr, "write", (chunk) => {
    errors.push(String(chunk));
    return true;
  });
  try {
    for (const outcome of ["closed", "exit", "error"]) {
      const input = new PassThrough();
      Object.defineProperty(process, "stdin", { configurable: true, value: input });
      const server = runDbtLanguageServer({ userSettingsFlags: {} });
      if (outcome === "closed") input.end();
      else if (outcome === "exit") input.write(frame({ jsonrpc: "2.0", method: "exit" }));
      else input.emit("error", new Error("input failed"));
      assert.equal(await server, 1, outcome);
      assert.equal(input.listenerCount("data"), 0);
      input.destroy();
    }
    assert.ok(errors.some((message) => message.includes("input failed")));
  } finally {
    if (stdinDescriptor) Object.defineProperty(process, "stdin", stdinDescriptor);
  }
});

test("publishes SQL diagnostics at the configured analysis level", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-lsp-diagnostics-"));
  const stdinDescriptor = Object.getOwnPropertyDescriptor(process, "stdin");
  let input;
  let output;
  let server;
  t.mock.method(process.stdout, "write", (chunk) => {
    output.write(chunk);
    return true;
  });
  t.mock.method(process.stderr, "write", () => true);
  try {
    await mkdir(path.join(root, "models"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: diagnostics_fixture\nversion: '1.0'\nconfig-version: 2\n");
    await writeFile(path.join(root, "models", "orders.sql"), "select 1 as id");
    for (const mode of ["strict", "baseline", "off"]) {
      input = new PassThrough();
      output = new PassThrough();
      Object.defineProperty(process, "stdin", { configurable: true, value: input });
      const reader = createMessageReader(output, { stderr: new PassThrough() });
      server = runDbtLanguageServer({ projectDirectory: root, profilesDirectory: root, staticAnalysis: mode, noVersionCheck: true });
      const send = (message) => input.write(frame({ jsonrpc: "2.0", ...message }));
      const request = async (id, method, params) => {
        const response = reader.waitFor((message) => message.id === id);
        send({ id, method, params });
        return response;
      };
      await request(1, "initialize", { rootUri: pathToFileURL(root).href });
      const uri = pathToFileURL(path.join(root, "models", "orders.sql")).href;
      const diagnostics = reader.waitFor((message) => message.method === "textDocument/publishDiagnostics" && message.params.uri === uri);
      send({ method: "textDocument/didOpen", params: { textDocument: { uri, version: 1, text: "select missing from nonexistent" } } });
      const entries = (await diagnostics).params.diagnostics;
      if (mode === "off") assert.deepEqual(entries, []);
      else if (mode === "strict") {
        assert.ok(entries.length > 0);
        assert.ok(entries.every((entry) => entry.severity === 1 && entry.range.end && entry.message));
      } else {
        assert.ok(Array.isArray(entries));
        assert.ok(entries.every((entry) => entry.severity === 2));
      }
      await request(2, "shutdown", null);
      send({ method: "exit" });
      assert.equal(await server, 0);
      server = undefined;
      input.end();
      output.destroy();
    }
  } finally {
    input?.end();
    if (server) await server;
    t.mock.restoreAll();
    if (stdinDescriptor) Object.defineProperty(process, "stdin", stdinDescriptor);
    output?.destroy();
    await rm(root, { recursive: true, force: true });
  }
});

test("recovers from fragmented frames and malformed editor messages", async () => {
  const serverModuleUrl = new URL("../dist/lsp/server.js", import.meta.url).href;
  const script = `import { runDbtLanguageServer } from ${JSON.stringify(serverModuleUrl)}; process.exitCode = await runDbtLanguageServer({ staticAnalysis: "off", userSettingsFlags: {} });`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["pipe", "pipe", "pipe"] });
  const reader = createMessageReader(child.stdout, child);
  const send = (message) => child.stdin.write(frame({ jsonrpc: "2.0", ...message }));
  try {
    child.stdin.write("Content-Length: invalid\r\n\r\n");
    child.stdin.write("Content-Length: 1\r\n\r\n{");
    const message = Buffer.from(frame({ jsonrpc: "2.0", id: 1, method: "unknown/é" }));
    const response = reader.waitFor((entry) => entry.id === 1, "unknown-method response (id 1)");
    child.stdin.write(message.subarray(0, 12));
    child.stdin.write(message.subarray(12, message.length - 1));
    child.stdin.write(message.subarray(message.length - 1));
    assert.equal((await response).error.code, -32601);

    let recoveryId = 20;
    for (const [index, textDocument] of [{}, { uri: "untitled:orders.sql", text: "select 1" }, { uri: "file:///tmp/orders.txt", text: "select 1" }].entries()) {
      send({ method: "textDocument/didOpen", params: { textDocument } });
      const openResponse = reader.waitFor((entry) => entry.id === recoveryId, `completion after malformed open ${index + 1}`);
      send({ id: recoveryId, method: "textDocument/completion", params: {} });
      assert.deepEqual((await openResponse).result, { isIncomplete: false, items: [] });
      recoveryId += 1;
      send({ method: "textDocument/didChange", params: { textDocument, contentChanges: null } });
      const changeResponse = reader.waitFor((entry) => entry.id === recoveryId, `completion after malformed change ${index + 1}`);
      send({ id: recoveryId, method: "textDocument/completion", params: {} });
      assert.deepEqual((await changeResponse).result, { isIncomplete: false, items: [] });
      recoveryId += 1;
    }
    for (const [id, method, expected] of [
      [2, "textDocument/completion", { isIncomplete: false, items: [] }],
      [3, "textDocument/hover", null],
      [4, "textDocument/definition", null],
      [5, "textDocument/references", []],
      [6, "textDocument/documentSymbol", []],
      [7, "textDocument/codeLens", []],
    ]) {
      const pending = reader.waitFor((entry) => entry.id === id, `${method} response (id ${id})`);
      send({ id, method, params: {} });
      assert.deepEqual((await pending).result, expected, method);
    }
    const unsupportedCommand = reader.waitFor((entry) => entry.id === 9, "unsupported-command response (id 9)");
    send({ id: 9, method: "workspace/executeCommand", params: { command: "unsupported" } });
    assert.equal((await unsupportedCommand).error.code, -32602);
    const invalidPreviewLimit = reader.waitFor((entry) => entry.id === 10, "invalid-preview response (id 10)");
    send({ id: 10, method: "workspace/executeCommand", params: { command: "dbt-typescript.previewCte", arguments: [{ limit: 501 }] } });
    assert.equal((await invalidPreviewLimit).error.code, -32001);
    const missingPreviewDocument = reader.waitFor((entry) => entry.id === 11, "missing-preview-document response (id 11)");
    send({
      id: 11,
      method: "workspace/executeCommand",
      params: { command: "dbt-typescript.previewCte", arguments: [{ uri: "file:///tmp/orders.sql", name: "orders" }] },
    });
    assert.match((await missingPreviewDocument).error.message, /Open an enabled dbt model/);
    const closeNotification = reader.waitFor(
      (entry) => entry.method === "textDocument/publishDiagnostics" && entry.params.uri === "file:///tmp/closed.sql",
      "closed-document diagnostics notification",
    );
    send({ method: "textDocument/didClose", params: { textDocument: { uri: "file:///tmp/closed.sql" } } });
    assert.deepEqual((await closeNotification).params.diagnostics, []);
    const shutdown = reader.waitFor((entry) => entry.id === 8, "shutdown response (id 8)");
    send({ id: 8, method: "shutdown" });
    send({ id: 8, method: "shutdown" });
    await shutdown;
    const exit = once(child, "exit");
    send({ method: "exit" });
    child.stdin.end();
    assert.equal((await exit)[0], 0);
  } finally {
    if (child.exitCode === null) {
      child.kill();
      await once(child, "exit");
    }
  }
});

test("discovers projects from editor roots and reports invalid project configuration", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-lsp-roots-"));
  const stdinDescriptor = Object.getOwnPropertyDescriptor(process, "stdin");
  const previousDirectory = process.env.DBT_ENGINE_PROJECT_DIR;
  delete process.env.DBT_ENGINE_PROJECT_DIR;
  let output;
  t.mock.method(process.stdout, "write", (chunk) => output.write(chunk));
  t.mock.method(process.stderr, "write", () => true);
  try {
    await mkdir(path.join(root, "models"));
    await mkdir(path.join(root, "nested"));
    await mkdir(path.join(root, "invalid"));
    await writeFile(path.join(root, "dbt_project.yml"), "name: editor_fixture\nversion: '1.0'\nconfig-version: 2\n");
    await writeFile(path.join(root, "invalid", "dbt_project.yml"), "name: [\n");
    await writeFile(path.join(root, "models", "orders.sql"), "select 1 as id");
    const reportPath = path.join(root, "models", "report.sql");
    const sql = "select * from {{ ref('orders') }}";
    await writeFile(reportPath, sql);
    for (const [params, valid] of [
      [{ rootUri: pathToFileURL(path.join(root, "nested")).href }, true],
      [{ workspaceFolders: [{ uri: pathToFileURL(root).href, name: "project" }] }, true],
      [{ rootUri: pathToFileURL(path.join(root, "invalid")).href }, false],
    ]) {
      const input = new PassThrough();
      output = new PassThrough();
      Object.defineProperty(process, "stdin", { configurable: true, value: input });
      const reader = createMessageReader(output, { stderr: new PassThrough() });
      const server = runDbtLanguageServer({ profilesDirectory: root, noVersionCheck: true });
      const send = (message) => input.write(frame({ jsonrpc: "2.0", ...message }));
      const request = (id, method, requestParams) => {
        const response = reader.waitFor((message) => message.id === id);
        send({ id, method, params: requestParams });
        return response;
      };
      try {
        const log = valid ? undefined : reader.waitFor((message) => message.method === "window/logMessage");
        assert.ok((await request(1, "initialize", params)).result.capabilities);
        if (valid) {
          const uri = pathToFileURL(reportPath).href;
          send({ method: "textDocument/didOpen", params: { textDocument: { uri, version: 1, text: sql } } });
          const definition = await request(2, "textDocument/definition", {
            textDocument: { uri },
            position: { line: 0, character: sql.indexOf("orders") + 2 },
          });
          assert.ok(definition.result.uri.endsWith("orders.sql"));
        } else {
          assert.match((await log).params.message, /Project index is unavailable/);
          const uri = pathToFileURL(path.join(root, "invalid", "scratch.sql")).href;
          const text = "with draft as (select 1 as id) select id from draft";
          const document = { textDocument: { uri } };
          send({ method: "textDocument/didOpen", params: { textDocument: { uri, text } } });
          const position = { line: 0, character: text.lastIndexOf("draft") + 2 };
          const definition = await request(4, "textDocument/definition", { ...document, position });
          assert.equal(definition.result.uri, uri);
          assert.equal(text.slice(definition.result.range.start.character, definition.result.range.end.character), "draft");
          const references = await request(5, "textDocument/references", { ...document, position });
          assert.ok(references.result.every((location) => location.uri === uri));
          assert.ok(references.result.length > 0);
          assert.ok((await request(6, "textDocument/documentSymbol", document)).result.some((symbol) => symbol.name === "draft"));
        }
        await request(3, "shutdown", null);
        send({ method: "exit" });
        assert.equal(await server, 0);
      } finally {
        input.end();
        await server;
        output.destroy();
      }
    }
  } finally {
    t.mock.restoreAll();
    if (stdinDescriptor) Object.defineProperty(process, "stdin", stdinDescriptor);
    if (previousDirectory === undefined) delete process.env.DBT_ENGINE_PROJECT_DIR;
    else process.env.DBT_ENGINE_PROJECT_DIR = previousDirectory;
    await rm(root, { recursive: true, force: true });
  }
});

test("resolves documentation, macros, and references across installed packages", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dbt-lsp-packages-"));
  const packageRoot = path.join(root, "dbt_packages", "warehouse");
  const stdinDescriptor = Object.getOwnPropertyDescriptor(process, "stdin");
  const input = new PassThrough();
  const output = new PassThrough();
  let server;
  let stopped = false;
  try {
    for (const directory of [root, packageRoot]) {
      await mkdir(path.join(directory, "models"), { recursive: true });
      await mkdir(path.join(directory, "macros"), { recursive: true });
    }
    await writeFile(path.join(root, "dbt_project.yml"), "name: analytics\nversion: '1.0'\nconfig-version: 2\n");
    await writeFile(path.join(packageRoot, "dbt_project.yml"), "name: warehouse\nversion: '1.0'\nconfig-version: 2\n");
    for (const directory of [root, packageRoot]) {
      await writeFile(path.join(directory, "models", "orders.sql"), "select 1 as id");
      const block = directory === root ? "root_details" : "shared";
      await writeFile(path.join(directory, "models", "docs.md"), `{% docs ${block} %}Documentation{% enddocs %}`);
      await writeFile(path.join(directory, "models", "sources.yml"), "version: 2\nsources:\n  - name: raw\n    tables: [{name: orders}]\n");
    }
    await writeFile(path.join(packageRoot, "macros", "label.sql"), "{% macro label(value) %}{{ value }}{% endmacro %}");
    const rootSql = "select * from {{ ref('warehouse', 'orders') }}";
    const packageSql = "select * from {{ ref('warehouse', 'orders') }}";
    const rootPath = path.join(root, "models", "report.sql");
    const packagePath = path.join(packageRoot, "models", "report.sql");
    await writeFile(rootPath, rootSql);
    await writeFile(packagePath, packageSql);
    Object.defineProperty(process, "stdin", { configurable: true, value: input });
    t.mock.method(process.stdout, "write", (chunk) => {
      output.write(chunk);
      return true;
    });
    const reader = createMessageReader(output, { stderr: new PassThrough() });
    server = runDbtLanguageServer({ projectDirectory: root, profilesDirectory: root, noVersionCheck: true, userSettingsFlags: {} });
    const send = (message) => input.write(frame({ jsonrpc: "2.0", ...message }));
    const request = (id, method, params) => {
      const response = reader.waitFor((message) => message.id === id);
      send({ id, method, params });
      return response;
    };
    await request(1, "initialize", {});
    const rootUri = pathToFileURL(rootPath).href;
    const packageUri = pathToFileURL(packagePath).href;
    for (const [uri, text] of [
      [rootUri, rootSql],
      [packageUri, packageSql],
    ]) {
      send({ method: "textDocument/didOpen", params: { textDocument: { uri, text, version: 1 } } });
    }
    const at = (uri, text, token) => ({ textDocument: { uri }, position: { line: 0, character: text.indexOf(token) + 1 } });
    const packageOrder = pathToFileURL(path.join(packageRoot, "models", "orders.sql")).href;
    assert.equal((await request(2, "textDocument/definition", at(rootUri, rootSql, "orders"))).result.uri, packageOrder);
    const references = (await request(3, "textDocument/references", { ...at(packageUri, packageSql, "orders"), context: { includeDeclaration: false } }))
      .result;
    assert.deepEqual(new Set(references.map((entry) => entry.uri)), new Set([rootUri, packageUri]));
    for (const [index, [uri, text, expected]] of [
      [rootUri, "select {{ doc('root_details') }}", path.join(root, "models", "docs.md")],
      [packageUri, "select {{ doc('shared') }}", path.join(packageRoot, "models", "docs.md")],
      [rootUri, "select {{ doc('shared', 'warehouse') }}", path.join(packageRoot, "models", "docs.md")],
      [rootUri, "select {{ warehouse.label('x') }}", path.join(packageRoot, "macros", "label.sql")],
      [packageUri, "select * from {{ source('raw', 'orders') }}", path.join(packageRoot, "models", "sources.yml")],
    ].entries()) {
      const token = text.includes("label") ? "label" : text.includes("source") ? "orders" : text.includes("root_details") ? "root_details" : "shared";
      send({ method: "textDocument/didChange", params: { textDocument: { uri, version: index + 2 }, contentChanges: [{ text }] } });
      const definition = await request(10 + index, "textDocument/definition", at(uri, text, token));
      assert.equal(definition.result?.uri, pathToFileURL(expected).href, text);
    }
    for (const [index, [text, token, labels]] of [
      ["select {{ doc('shared') }}", "shared", ["shared", "root_details"]],
      ["select {{ doc('shared', 'warehouse') }}", "warehouse", ["warehouse"]],
      ["select * from {{ ref('warehouse', 'orders') }}", "orders", ["warehouse.orders"]],
    ].entries()) {
      send({ method: "textDocument/didChange", params: { textDocument: { uri: rootUri, version: 10 + index }, contentChanges: [{ text }] } });
      const completion = await request(30 + index, "textDocument/completion", at(rootUri, text, token));
      const candidates = completion.result.items.map((item) => item.label);
      for (const label of labels) assert.ok(candidates.includes(label), `${text}: ${label}`);
    }
    await request(20, "shutdown", null);
    send({ method: "exit" });
    assert.equal(await server, 0);
    stopped = true;
  } finally {
    if (server && !stopped) input.write(frame({ jsonrpc: "2.0", method: "exit" }));
    input.end();
    if (server) await server;
    t.mock.restoreAll();
    if (stdinDescriptor) Object.defineProperty(process, "stdin", stdinDescriptor);
    output.destroy();
    await rm(root, { recursive: true, force: true });
  }
});

test("language server framing handles split UTF-8, adjacent messages and partial headers", async () => {
  const { MessageReader } = await import("../dist/lsp/framing.js");
  const messages = [{ text: "é🚲\r\n\r\n" }, { text: "模型" }, { text: "" }];
  const wire = Buffer.from("Content-Type: application/vscode-jsonrpc; charset=utf-8\r\n" + messages.map(frame).join(""));
  for (let size = 1; size <= wire.length; size++) {
    const reader = new MessageReader();
    const bodies = [];
    for (let offset = 0; offset < wire.length; offset += size) {
      bodies.push(...reader.push(wire.subarray(offset, offset + size)));
    }
    assert.deepEqual(bodies.map((body) => JSON.parse(body.toString("utf8"))), messages);
  }
});

test("language server skips malformed lengths without consuming the next frame", async () => {
  const { MessageReader } = await import("../dist/lsp/framing.js");
  for (const invalid of ["3xyz", "3.5", "\r\n3"]) {
    const wire = Buffer.from("Content-Length: " + invalid + "\r\n\r\ncontent-length:\t2 \r\n\r\n{}");
    for (let split = 0; split <= wire.length; split++) {
      const reader = new MessageReader();
      const bodies = [...reader.push(wire.subarray(0, split)), ...reader.push(wire.subarray(split))];
      assert.deepEqual(bodies.map((body) => body.toString()), ["{}"]);
    }
  }
});
