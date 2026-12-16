import assert from "node:assert/strict";
import test from "node:test";
import { resolveManageStateEnabled } from "../dist/config/state.js";

test("resolves state management settings in priority order", () => {
  for (const value of ["1", "true", " T ", "yes", "Y", "on"]) {
    assert.equal(resolveManageStateEnabled({ environment: { DBT_ENGINE_MANAGE_STATE: value } }), true, value);
  }
  for (const value of ["0", "false", " F ", "no", "N", "off"]) {
    assert.equal(resolveManageStateEnabled({ environment: { DBT_ENGINE_MANAGE_STATE: value }, defaultEnabled: true }), false, value);
  }
  const environment = { DBT_ENGINE_MANAGE_STATE: "yes" };
  assert.equal(resolveManageStateEnabled({ environment, noManageState: true, manageState: true }), false);
  assert.equal(resolveManageStateEnabled({ environment, manageState: true, projectFlags: { manage_state: false } }), true);
  assert.equal(resolveManageStateEnabled({ environment, projectFlags: { manage_state: false }, userSettingsFlags: { manage_state: true } }), false);
  assert.equal(resolveManageStateEnabled({ environment: {}, userSettingsFlags: { manage_state: true } }), true);
  assert.equal(resolveManageStateEnabled({ environment: { DBT_ENGINE_MANAGE_STATE: " " }, defaultEnabled: true }), true);
  assert.equal(resolveManageStateEnabled({ environment: {} }), false);
  assert.throws(() => resolveManageStateEnabled({ environment: { DBT_ENGINE_MANAGE_STATE: "sometimes" } }), { code: "CLI_USAGE" });
});
