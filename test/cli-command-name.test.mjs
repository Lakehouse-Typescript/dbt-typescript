import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { commandHelpText, generateShellCompletions, HELP_TEXT } from "../dist/cli/arguments.js";
import { isMetricFlowExecutablePath } from "../dist/cli/command-name.js";

test("uses the package command names in CLI help", () => {
  assert.match(HELP_TEXT, /^dbt-typescript\n\nUsage: dbt-typescript <command>/);
  assert.doesNotMatch(HELP_TEXT, /dbt-ts/);

  const initHelp = commandHelpText("init");
  assert.match(initHelp, /^dbt-typescript\n\nUsage: dbt-typescript init/);
  assert.doesNotMatch(initHelp, /dbt-ts/);
});

test("recognizes the unique MetricFlow executable name", () => {
  assert.equal(isMetricFlowExecutablePath("/usr/local/bin/mf-typescript"), true);
  assert.equal(isMetricFlowExecutablePath("C:\\tools\\mf-typescript.cmd"), true);
  assert.equal(isMetricFlowExecutablePath("/usr/local/bin/dbt-typescript"), false);
  assert.equal(isMetricFlowExecutablePath(undefined), false);
});

test("uses unique package command names in shell completions", () => {
  assert.match(generateShellCompletions("bash"), /complete -F _dbt_typescript_completions dbt-ts dbt-typescript/);
  assert.match(generateShellCompletions("zsh"), /#compdef dbt-ts dbt-typescript/);
  assert.doesNotMatch(generateShellCompletions("fish"), /complete -c dbt(?:\s|$)/);
  assert.doesNotMatch(generateShellCompletions("powershell"), /-CommandName dbt,/);
  assert.doesNotMatch(generateShellCompletions("elvish"), /\[dbt\]/);
});

test("declares installable CLI entry points with normalized paths", async () => {
  const { bin } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.deepEqual(Object.keys(bin), ["dbt-typescript", "dbt-ts", "mf-typescript"]);
  for (const path of Object.values(bin)) {
    assert.equal(path.startsWith("./"), false);
    const source = await readFile(new URL(`../${path}`, import.meta.url), "utf8");
    assert.match(source, /^#!\/usr\/bin\/env node/);
  }
});
