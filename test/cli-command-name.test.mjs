import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { commandHelpText, generateShellCompletions, HELP_TEXT } from "../dist/cli/arguments.js";
import { isMetricFlowExecutablePath } from "../dist/cli/command-name.js";

test("uses the default command name in CLI help", () => {
  assert.match(HELP_TEXT, /^dbt\n\nUsage: dbt <command>/);
  assert.doesNotMatch(HELP_TEXT, /dbt-ts/);

  const initHelp = commandHelpText("init");
  assert.match(initHelp, /^dbt\n\nUsage: dbt init/);
  assert.doesNotMatch(initHelp, /dbt-ts/);
});

test("recognizes the unique MetricFlow executable name", () => {
  for (const name of ["mf", "mf-ts", "mf-typescript", "mf.js"]) {
    assert.equal(isMetricFlowExecutablePath("/usr/local/bin/" + name), true);
  }
  assert.equal(isMetricFlowExecutablePath("C:\\tools\\mf-ts.cmd"), true);
  assert.equal(isMetricFlowExecutablePath("C:\\tools\\mf-typescript.cmd"), true);
  assert.equal(isMetricFlowExecutablePath("/usr/local/bin/dbt-typescript"), false);
  assert.equal(isMetricFlowExecutablePath(undefined), false);
});

test("registers the default and aliases in shell completions", () => {
  assert.match(generateShellCompletions("bash"), /complete -F _dbt_typescript_completions dbt dbt-ts dbt-typescript/);
  assert.match(generateShellCompletions("zsh"), /#compdef dbt dbt-ts dbt-typescript/);
  assert.match(generateShellCompletions("fish"), /complete -c dbt(?:\s|$)/);
  assert.match(generateShellCompletions("powershell"), /-CommandName dbt,/);
  assert.match(generateShellCompletions("elvish"), /\[dbt\]/);
});

test("declares installable CLI entry points with normalized paths", async () => {
  const { bin } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.deepEqual(Object.keys(bin), ["dbt", "dbt-ts", "dbt-typescript", "mf", "mf-ts", "mf-typescript"]);
  assert.notEqual(bin.dbt, bin.mf);
  for (const name of ["dbt", "mf"]) {
    assert.equal(bin[name + "-ts"], bin[name]);
    assert.equal(bin[name + "-typescript"], bin[name]);
  }
  for (const path of new Set(Object.values(bin))) {
    assert.equal(path.startsWith("./"), false);
    const source = await readFile(new URL(`../${path}`, import.meta.url), "utf8");
    assert.match(source, /^#!\/usr\/bin\/env node/);
  }
});
