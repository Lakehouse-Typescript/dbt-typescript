import assert from "node:assert/strict";
import test from "node:test";
import { commandHelpText, HELP_TEXT } from "../dist/cli/arguments.js";

test("uses dbt as the primary command in CLI help", () => {
  assert.match(HELP_TEXT, /^dbt\n\nUsage: dbt <command>/);
  assert.doesNotMatch(HELP_TEXT, /dbt-ts/);

  const initHelp = commandHelpText("init");
  assert.match(initHelp, /^dbt\n\nUsage: dbt init/);
  assert.doesNotMatch(initHelp, /dbt-ts/);
});
