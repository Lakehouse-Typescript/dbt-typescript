import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { commandHelpText, HELP_TEXT } from "../dist/cli/arguments.js";

test("uses dbt as the primary command in CLI help", () => {
  assert.match(HELP_TEXT, /^dbt\n\nUsage: dbt <command>/);
  assert.doesNotMatch(HELP_TEXT, /dbt-ts/);

  const initHelp = commandHelpText("init");
  assert.match(initHelp, /^dbt\n\nUsage: dbt init/);
  assert.doesNotMatch(initHelp, /dbt-ts/);
});

test("declares installable CLI entry points with normalized paths", async () => {
  const { bin } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.deepEqual(Object.keys(bin), ["dbt", "dbt-ts", "dbt-typescript", "mf", "snowflake-analytics"]);
  for (const path of Object.values(bin)) {
    assert.equal(path.startsWith("./"), false);
    const source = await readFile(new URL(`../${path}`, import.meta.url), "utf8");
    assert.match(source, /^#!\/usr\/bin\/env node/);
  }
});
