import assert from "node:assert/strict";
import test from "node:test";
import { buildSampleWindow } from "../dist/project/sample.js";

test("builds relative sample windows in UTC and clamps calendar periods", () => {
  const now = new Date("2024-03-31T12:34:56.123Z");
  const cases = [
    ["2 hours", "2024-03-31 10:34:56.123+00:00"],
    [" 2 DAYS ", "2024-03-29 12:34:56.123+00:00"],
    ["1 month", "2024-02-29 12:34:56.123+00:00"],
    ["2 months", "2024-01-31 12:34:56.123+00:00"],
    ["1 year", "2023-03-31 12:34:56.123+00:00"],
    ["2 years", "2022-03-31 12:34:56.123+00:00"],
  ];
  for (const [specification, start] of cases) {
    assert.deepEqual(buildSampleWindow(specification, now), {
      eventTimeStart: start,
      eventTimeEnd: "2024-03-31 12:34:56.123+00:00",
    });
  }
  assert.equal(now.toISOString(), "2024-03-31T12:34:56.123Z");
  assert.equal(buildSampleWindow("1 year", new Date("2024-02-29T00:00:00Z")).eventTimeStart, "2023-02-28 00:00:00+00:00");
});

test("normalizes fixed sample windows and rejects invalid specifications", () => {
  assert.deepEqual(buildSampleWindow("{start: '2025-01-01', end: '2025-01-02T03:00:00+03:00'}"), {
    eventTimeStart: "2025-01-01 00:00:00+00:00",
    eventTimeEnd: "2025-01-02 00:00:00+00:00",
  });
  const invalid = [
    "",
    "0 days",
    "999999999999999999999 years",
    "not a window",
    "[2025-01-01, 2025-01-02]",
    "{start: '2025-01-01'}",
    "{start: 42, end: '2025-01-02'}",
    "{start: '2025-02-30', end: '2025-03-01'}",
    "{start: '2025-01-02', end: '2025-01-01'}",
    "{start: '2025-01-01', end: '2025-01-01'}",
    "{start: '2025-01-01', end: '2025-01-02', extra: true}",
    "{start: '2025-01-01', start: '2025-01-02'}",
    "{start: [",
  ];
  for (const specification of invalid) {
    assert.throws(() => buildSampleWindow(specification), { code: "INVALID_SAMPLE_CONFIG" }, specification);
  }
  assert.throws(() => buildSampleWindow("1 day", new Date(NaN)), { code: "INVALID_SAMPLE_CONFIG" });
});
