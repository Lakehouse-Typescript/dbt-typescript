import assert from "node:assert/strict";
import { test } from "node:test";
import { DbtError, isDbtError } from "dbt-typescript/errors";
import { isDbtError as fromRoot } from "dbt-typescript";

test("isDbtError matches the public class and code", () => {
  assert.equal(fromRoot, isDbtError);
  const error = new DbtError("Missing model", { code: "MODEL_NOT_FOUND" });
  assert.ok(isDbtError(error));
  assert.ok(isDbtError(error, "MODEL_NOT_FOUND"));
  assert.ok(isDbtError(error, "different", "MODEL_NOT_FOUND"));
  assert.equal(isDbtError(error, "different"), false);
  assert.equal(isDbtError({ code: "MODEL_NOT_FOUND" }), false);
  assert.equal(isDbtError(null), false);
});
