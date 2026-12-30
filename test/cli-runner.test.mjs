import assert from "node:assert/strict";
import test from "node:test";
import { DbtRunner, runDbtCommand } from "../dist/cli/runner.js";
import { parseArguments } from "../dist/cli/arguments.js";

test("runs dbt version routes for raw arguments and parsed CLI arguments", async () => {
  assert.equal(await runDbtCommand(["--version"]), 0);
  assert.equal(await runDbtCommand(["--version", "--format", "json"]), 0);
  assert.equal(await runDbtCommand(["mf", "--help"]), 0);
  assert.equal(await runDbtCommand(["sl", "--help"]), 0);

  const args = parseArguments(["--version"]);
  const originalPositionals = [...args.positional];
  assert.equal(await runDbtCommand(args, { output: "json", positional: ["unused"] }), 0);
  assert.deepEqual(args.positional, originalPositionals);
});

test("captures runner success results and command parsing failures", async () => {
  const runner = new DbtRunner();
  const success = await runner.invoke(["--version"]);
  assert.deepEqual(success, { success: true, exitCode: 0 });

  const metricflow = await runner.invoke(["mf", "--help"]);
  assert.deepEqual(metricflow, { success: true, exitCode: 0 });

  const failure = await runner.invoke(["--version", "--format", "text"]);
  assert.equal(failure.success, false);
  assert.equal(failure.exitCode, 2);
  assert.equal(failure.exception.code, "CLI_USAGE");
  assert.match(failure.exception.message, /format must be json/);
});

test("prints shell completions and validates the requested shell", async (t) => {
  const output = [];
  t.mock.method(process.stdout, "write", (value) => {
    output.push(String(value));
    return true;
  });
  const runner = new DbtRunner();
  assert.equal((await runner.invoke(["completions", "bash"])).exitCode, 0);
  assert.match(output.join(""), /complete .*dbt/);
  for (const args of [["completions"], ["completions", "bash", "zsh"], ["completions", "unknown"]]) {
    const result = await runner.invoke(args);
    assert.equal(result.exitCode, 2);
    assert.equal(result.exception.code, "CLI_USAGE");
  }
});

test("output and cancellation belong to the calling runner", async () => {
  const first = [],
    second = [];
  const a = new DbtRunner({ onOutput: (_, text) => first.push(text) });
  const b = new DbtRunner({ onOutput: (_, text) => second.push(text) });
  const results = await Promise.all([a.invoke(["--version"]), b.invoke(["completions", "bash"])]);
  assert.ok(results.every((result) => result.success));
  assert.match(first.join(""), /^dbt /);
  assert.doesNotMatch(first.join(""), /complete /);
  assert.match(second.join(""), /complete .*dbt/);
  const cancelled = new DbtRunner({ signal: AbortSignal.abort(), onOutput: () => assert.fail("ran cancelled command") });
  assert.deepEqual(await cancelled.invoke(["--version"]), { success: false, exitCode: 2 });
});
