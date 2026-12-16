import assert from "node:assert/strict";
import test from "node:test";
import {
  emitDbtWarning,
  emitDbtWarningOnce,
  getDbtWarningPolicy,
  parseWarnErrorOptions,
  resolveDbtWarningPolicy,
  setDbtWarningPolicy,
  shouldPromoteDbtWarning,
  validateWarnErrorOptions,
} from "../dist/core/warnings.js";

test("validates warning rules with source-specific errors", () => {
  assert.deepEqual(parseWarnErrorOptions("error: [A, ' B ']\nwarn: [C]\nsilence: [D]", "CLI"), { error: ["A", "B"], warn: ["C"], silence: ["D"] });
  for (const error of ["all", "*"]) assert.deepEqual(validateWarnErrorOptions({ error }, "CLI"), { error });
  for (const value of [null, [], { other: true }, { error: true }, { warn: [""] }, { silence: "A" }]) {
    for (const [source, code] of [
      ["dbt_project.yml", "INVALID_PROJECT_CONFIG"],
      ["user_settings.yml", "INVALID_USER_SETTINGS"],
      ["CLI", "CLI_USAGE"],
    ]) {
      assert.throws(() => validateWarnErrorOptions(value, source), { code });
    }
  }
  assert.throws(() => parseWarnErrorOptions("error: [", "CLI"), { code: "CLI_USAGE" });
  assert.throws(() => resolveDbtWarningPolicy({}, { flags: [] }, {}), { code: "INVALID_PROJECT_CONFIG" });
  assert.throws(() => resolveDbtWarningPolicy({}, {}, { WARN_ERROR: "maybe" }), { code: "CLI_USAGE" });
  assert.throws(() => resolveDbtWarningPolicy({ warnError: true, warnErrorOptions: {} }, {}, {}), { code: "CLI_USAGE" });
});

test("resolves warning policy precedence and promotion", () => {
  const project = { flags: { warn_error_options: { error: ["project"] }, require_all_warnings_handled_by_warn_error: false } };
  const user = { warn_error_options: { error: ["user"] } };
  assert.deepEqual(resolveDbtWarningPolicy({}, project, {}, user).warnErrorOptions, { error: ["project"] });
  assert.deepEqual(resolveDbtWarningPolicy({}, project, { DBT_WARN_ERROR_OPTIONS: "error: [env]" }, user).warnErrorOptions, { error: ["env"] });
  const policy = resolveDbtWarningPolicy({ warnErrorOptions: { error: "all", warn: ["allowed"], silence: ["hidden"] } }, project, {}, user);
  assert.equal(shouldPromoteDbtWarning(policy, "failure"), true);
  assert.equal(shouldPromoteDbtWarning(policy, "allowed"), false);
  assert.equal(shouldPromoteDbtWarning(policy, "hidden"), false);
  assert.equal(shouldPromoteDbtWarning(policy, "JinjaLogWarning"), false);
  assert.equal(shouldPromoteDbtWarning(undefined, "failure"), false);
  assert.equal(resolveDbtWarningPolicy({}, {}, { WARN_ERROR: "yes" }).warnError, true);
  assert.equal(resolveDbtWarningPolicy({}, {}, { WARN_ERROR: "no" }).warnError, false);
  assert.equal(resolveDbtWarningPolicy({}, { flags: { warn_error: false } }, { WARN_ERROR: "true" }).warnError, true);
  assert.equal(resolveDbtWarningPolicy({}, { flags: { warn_error: true } }, {}).warnError, true);
});

test("emits, suppresses, promotes and deduplicates warnings", (t) => {
  const messages = [];
  t.mock.method(console, "warn", (message) => messages.push(message));
  const previous = setDbtWarningPolicy(undefined);
  try {
    emitDbtWarningOnce("A", "one");
    emitDbtWarningOnce("A", "one");
    setDbtWarningPolicy({ warnError: false, warnErrorOptions: { error: ["error"], silence: ["hidden"] }, showAllDeprecations: true });
    emitDbtWarning("hidden", "hidden");
    assert.throws(() => emitDbtWarning("error", "failed"), { code: "DBT_WARNING_AS_ERROR" });
    emitDbtWarningOnce("A", "one");
    emitDbtWarningOnce("A", "one");
    emitDbtWarningOnce("ExampleDeprecation", "old");
    emitDbtWarningOnce("ExampleDeprecation", "old");
    setDbtWarningPolicy({ warnError: true, requireAllWarningsHandledByWarnError: false });
    emitDbtWarning("JinjaLogWarning", "legacy", "display");
    assert.ok(getDbtWarningPolicy().warnError);
    assert.deepEqual(messages, ["one", "one", "one", "old", "old", "display"]);
  } finally {
    setDbtWarningPolicy(previous);
  }
});
