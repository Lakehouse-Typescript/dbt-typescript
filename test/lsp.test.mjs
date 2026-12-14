import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

function frame(message) {
  const body = JSON.stringify(message);
  return `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`;
}

function createMessageReader(stream, child) {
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
    waitFor(predicate) {
      const existing = messages.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const waiter = {
          predicate,
          resolve,
          timeout: setTimeout(() => {
            waiters.splice(waiters.indexOf(waiter), 1);
            reject(new Error(`Timed out waiting for a language server response. stderr: ${stderr}`));
          }, 8000),
        };
        waiters.push(waiter);
      });
    },
  };
}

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
